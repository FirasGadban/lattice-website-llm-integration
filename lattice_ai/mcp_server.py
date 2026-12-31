"""MCP server for the lattice and viewer settings.

Run `python -m lattice_ai.mcp_server` to serve the tools over stdio.
"""
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Annotated, Any

from mcp.server import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from pydantic import BaseModel, Field

from lattice_ai.state import (
    ChangeRefused,
    LatticeChange,
    LatticeState,
    ViewerChange,
    ViewerState,
    apply_change,
    apply_viewer_change,
    safety_problems,
)
from lattice_ai.workspace import Action, Scope, Workspace

Steps = Annotated[int, Field(ge=1, le=20, description="How many changes to go through.")]
Limit = Annotated[int, Field(ge=1, le=100, description="How many actions to return.")]


class State(BaseModel):
    """All current settings. While `build_blockers` is not empty, the lattice cannot be built."""

    lattice: LatticeState
    viewer: ViewerState
    build_blockers: list[str]


class Outcome(BaseModel):
    """What a tool changed. An empty `changed` means that nothing changed."""

    changed: dict[str, Any]
    build_blockers: list[str]


def make_server(workspace: Workspace) -> MCPServer:
    """Return an MCP server whose tools read and change `workspace`.

    The tools are async so that they run one at a time on the event loop. The SDK
    runs plain functions in worker threads, where two changes could overwrite each other.
    log_level=None stops the SDK from changing the logging of the whole process.
    """
    server = MCPServer("lattice-maker", log_level=None)
    _add_setting_tools(server, workspace)
    _add_history_tools(server, workspace)
    return server


@contextmanager
def changing(workspace: Workspace, tool: str) -> Iterator[None]:
    """Keep the user from changing the settings while `tool` does, and tell the model when its change is refused."""
    with workspace.lock:
        try:
            yield
        except ChangeRefused as error:
            workspace.refuse("llm", tool, str(error))
            raise ToolError(f"Nothing was changed. {error}") from error


def _add_setting_tools(server: MCPServer, workspace: Workspace) -> None:
    """Register the tools that read and change the settings."""

    @server.tool()
    async def get_state() -> State:
        """Return the current lattice settings, the viewer settings and anything that blocks a build."""
        with workspace.lock:
            blockers = safety_problems(workspace.lattice)
            return State(lattice=workspace.lattice, viewer=workspace.viewer, build_blockers=blockers)

    @server.tool()
    async def set_parameters(changes: LatticeChange) -> Outcome:
        """Change one or more lattice settings in one step. If any part is not allowed, nothing changes."""
        with changing(workspace, "set_parameters"):
            lattice = apply_change(workspace.lattice, changes)
            return _outcome(workspace, workspace.change("llm", "set_parameters", lattice=lattice))

    @server.tool()
    async def set_viewer(changes: ViewerChange) -> Outcome:
        """Change colors, shading or the camera. This never changes the geometry."""
        with changing(workspace, "set_viewer"):
            viewer = apply_viewer_change(workspace.viewer, changes)
            return _outcome(workspace, workspace.change("llm", "set_viewer", viewer=viewer))


def _add_history_tools(server: MCPServer, workspace: Workspace) -> None:
    """Register the tools that read the history and move through it."""

    @server.tool()
    async def get_history(limit: Limit = 10) -> list[Action]:
        """Return the latest actions, oldest first. Source "ui" is the user's own controls and "llm" is the chat."""
        with workspace.lock:
            return list(workspace.actions)[-limit:]

    @server.tool()
    async def undo(steps: Steps = 1) -> Outcome:
        """Undo the latest changes, whether the user or the chat made them."""
        with changing(workspace, "undo"):
            return _outcome(workspace, workspace.undo("llm", steps))

    @server.tool()
    async def redo(steps: Steps = 1) -> Outcome:
        """Repeat changes that were undone."""
        with changing(workspace, "redo"):
            return _outcome(workspace, workspace.redo("llm", steps))

    @server.tool()
    async def reset(scope: Scope) -> Outcome:
        """Return to the defaults: "viewer" for colors, shading and camera only, or "all" for everything."""
        with changing(workspace, "reset"):
            return _outcome(workspace, workspace.reset("llm", scope))


def _outcome(workspace: Workspace, changes: dict[str, Any]) -> Outcome:
    """Return the tool result for these changes."""
    return Outcome(changed=changes, build_blockers=safety_problems(workspace.lattice))


if __name__ == "__main__":
    make_server(Workspace()).run()
