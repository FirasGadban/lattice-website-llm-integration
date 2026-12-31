"""MCP tools that build and export the lattice."""
import asyncio
import shutil
from datetime import datetime
from pathlib import Path
from typing import Annotated, Literal, Protocol

from mcp.server import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from pydantic import BaseModel, Field

from dll_instance import DllInstance
from lattice_ai.engine import Build, BuildFailed, BuildRefused, build
from lattice_ai.state import LatticeState
from lattice_ai.workspace import Workspace

BUILD_WAIT = 120  # seconds; the largest lattices take over four minutes, and the DLL cannot be interrupted

FileType = Annotated[Literal["obj", "igs"], Field(description="obj is a mesh. igs is a CAD surface file.")]


class Engine(Protocol):
    """What the tools need from an engine."""

    async def build(self, state: LatticeState) -> int | None:
        """Build the lattice and return its face count, if known. Raises BuildRefused or BuildFailed."""

    async def export(self, file_type: FileType, state: LatticeState) -> tuple[str, bool] | None:
        """Give the user a file of the last finished build, or return None if there is none.

        Returns its name, without the path, and whether it was built from `state`.
        """


class DllEngine:
    """Builds with a DLL that nothing else uses. Builds go to `builds` and exported files to `exports`."""

    def __init__(self, dll: DllInstance, builds: Path, exports: Path) -> None:
        self._dll, self._builds, self._exports = dll, builds, exports
        self._last: tuple[Build, LatticeState] | None = None

    async def build(self, state: LatticeState) -> int:
        """Build in a worker thread, so that the event loop stays free. Keeps only the files of the last good build."""
        folder = self._builds / f"{datetime.now():%Y%m%d-%H%M%S-%f}"
        try:
            finished = await asyncio.to_thread(build, self._dll, state, folder)
        except Exception:
            shutil.rmtree(folder, ignore_errors=True)
            raise
        previous, self._last = self._last, (finished, state)
        if previous:
            shutil.rmtree(previous[0].obj.parent, ignore_errors=True)
        return finished.faces

    async def export(self, file_type: FileType, state: LatticeState) -> tuple[str, bool] | None:
        """Copy a file of the last finished build to the exports folder."""
        if self._last is None:
            return None
        finished, built = self._last
        source: Path = getattr(finished, file_type)
        name = f"lattice-{source.parent.name}.{file_type}"
        shutil.copyfile(source, self._exports / name)
        return name, built == state


class BuildResult(BaseModel):
    """How a build ended, or that it has not ended yet."""

    status: Literal["done", "failed", "rejected", "running"]
    faces: int | None = None
    message: str | None = None


class ExportResult(BaseModel):
    """The exported file. `warning` is set when it does not match the current settings."""

    file_name: str
    warning: str | None = None


def register_engine_tools(
    server: MCPServer, workspace: Workspace, engine: Engine, has_time_limit: bool = True
) -> None:
    """Add the build and export tools to `server`. They build the settings in `workspace`.

    Without the time limit, build_lattice always waits for the end of the build.
    """
    # The build whose result no tool call has returned yet, with its settings.
    pending: tuple[LatticeState, asyncio.Task[BuildResult]] | None = None

    @server.tool()
    async def build_lattice() -> BuildResult:
        """Build the lattice from the current settings. A build can take minutes.

        Call it only when the user's latest message asks for a build. An earlier request does not count, so do not
        rebuild after a settings change. Offer a new build instead.

        The lattice is built only if the status is "done". "rejected" means that the settings cannot be built.
        "running" means that the build is not finished. Tell the user, and call this again only when they ask about it.

        Call it also when `surfaces` is empty, because the user may have uploaded a file. It says if one is missing.
        """
        nonlocal pending
        if pending is None:
            pending = workspace.lattice, asyncio.create_task(_build(engine, workspace.lattice))
        state, task = pending
        # Unlike wait_for, this leaves the build running after the time limit or a cancelled call.
        await asyncio.wait([task], timeout=BUILD_WAIT if has_time_limit else None)
        if task.done():
            # Another call may have started a newer build since this one ended.
            if pending and pending[1] is task:
                pending = None
            result = task.result()
        else:
            result = BuildResult(status="running", message=(
                "The build takes longer than usual and continues. Only build_lattice can tell when it is done, "
                "so call it again when the user asks about the build."
            ))
        if state == workspace.lattice:
            return result
        note = (
            "This is the build of earlier settings. The current settings were not built. "
            "If the user's latest message asks to build them, call build_lattice again."
        )
        return result.model_copy(update={"message": f"{result.message or ''} {note}".strip()})

    @server.tool()
    async def export_lattice(file_type: FileType) -> ExportResult:
        """Export the last finished build as a file for the user. This never starts a build."""
        exported = await engine.export(file_type, workspace.lattice)
        if exported is None:
            raise ToolError("There is no finished build to export. Offer to build the lattice.")
        file_name, is_current = exported
        return ExportResult(file_name=file_name, warning=None if is_current else (
            "The settings changed after this build, so the file does not match them. "
            "Tell the user, and offer a new build."
        ))


async def _build(engine: Engine, state: LatticeState) -> BuildResult:
    """Run one build and return how it ended."""
    try:
        return BuildResult(status="done", faces=await engine.build(state))
    except BuildRefused as error:
        return BuildResult(status="rejected", message=str(error))
    except BuildFailed as error:
        return BuildResult(status="failed", message=str(error))
