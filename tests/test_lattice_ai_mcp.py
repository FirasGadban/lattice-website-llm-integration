"""Tests for the MCP tools, driven through a real MCP client."""
import asyncio
import json
import sys
import time
from pathlib import Path

from mcp import Client, StdioServerParameters

from lattice_ai.mcp_server import make_server
from lattice_ai.state import LatticeState, ViewerState, apply_change
from lattice_ai.workspace import Workspace

ROOT = Path(__file__).resolve().parent.parent


def call(workspace, name, arguments=None):
    """Call one tool and return (is_error, text)."""
    async def run():
        async with Client(make_server(workspace)) as client:
            result = await client.call_tool(name, arguments or {})
            return bool(result.is_error), result.content[0].text
    return asyncio.run(run())


def test_get_state_returns_the_settings_and_what_blocks_a_build():
    state = json.loads(call(Workspace(LatticeState(nt1=3), ViewerState(shininess=9)), "get_state")[1])
    assert (state["lattice"]["nt1"], state["viewer"]["shininess"], state["build_blockers"]) == (3, 9, [])
    unsafe = json.loads(call(Workspace(LatticeState(g2=2.5)), "get_state")[1])
    assert "end_arm_size" in unsafe["build_blockers"][0]


def test_set_parameters_changes_the_workspace_and_says_what_changed():
    workspace = Workspace()
    is_error, text = call(workspace, "set_parameters", {"changes": {"nt2": 5}})
    assert not is_error
    assert workspace.lattice == LatticeState(nt2=5)
    assert json.loads(text)["changed"] == {"nt2": 5}


def test_refused_change_says_why_and_applies_no_part_of_it():
    workspace = Workspace()
    is_error, text = call(workspace, "set_parameters", {"changes": {"nt2": 5, "g2": 2.5}})
    assert is_error and "end_arm_size" in text
    assert workspace == Workspace()


def test_out_of_range_and_unknown_fields_are_errors():
    workspace = Workspace()
    for changes in ({"nt1": 50}, {"radius": 0.2}):
        is_error, text = call(workspace, "set_parameters", {"changes": changes})
        assert is_error and next(iter(changes)) in text
    assert workspace == Workspace()


def test_set_viewer_changes_only_the_viewer():
    workspace = Workspace()
    call(workspace, "set_viewer", {"changes": {"mesh_color": "#f00", "camera_mode": "orthographic"}})
    assert workspace == Workspace(viewer=ViewerState(mesh_color="#ff0000", camera_mode="orthographic"))


def test_changes_sent_at_the_same_time_all_apply(monkeypatch):
    workspace = Workspace()

    def slow_change(state, change):
        time.sleep(0.05)
        return apply_change(state, change)
    monkeypatch.setattr("lattice_ai.mcp_server.apply_change", slow_change)

    async def run():
        async with Client(make_server(workspace)) as client:
            await asyncio.gather(*[
                client.call_tool("set_parameters", {"changes": {name: 7}}) for name in ("nt1", "nt2", "nt3")
            ])
    asyncio.run(run())
    assert workspace.lattice == LatticeState(nt1=7, nt2=7, nt3=7)


def test_undo_redo_and_reset_tools_move_the_workspace():
    workspace = Workspace()
    call(workspace, "set_parameters", {"changes": {"nt2": 5}})
    call(workspace, "set_viewer", {"changes": {"mesh_color": "#ff0000"}})
    call(workspace, "undo", {"steps": 2})
    assert workspace == Workspace()
    call(workspace, "redo")
    assert workspace == Workspace(LatticeState(nt2=5))
    call(workspace, "reset", {"scope": "all"})
    assert workspace == Workspace()


def test_history_tool_shows_both_sources_and_refusals():
    workspace = Workspace()
    workspace.change("ui", "edit", lattice=LatticeState(nt1=2))
    call(workspace, "set_parameters", {"changes": {"g2": 2.5}})
    call(workspace, "set_parameters", {"changes": {"nt1": 3}})

    async def run():
        async with Client(make_server(workspace)) as client:
            result = await client.call_tool("get_history", {"limit": 3})
            return [json.loads(part.text) for part in result.content]
    first, refused, last = asyncio.run(run())
    assert (first["source"], first["changes"]) == ("ui", {"nt1": [1, 2]})
    assert "end_arm_size" in refused["refused"] and refused["changes"] == {}
    assert (last["source"], last["changes"]) == ("llm", {"nt1": [2, 3]})


def test_server_runs_over_stdio():
    async def run():
        server = StdioServerParameters(command=sys.executable, args=["-m", "lattice_ai.mcp_server"], cwd=str(ROOT))
        async with Client(server) as client:
            await client.call_tool("set_parameters", {"changes": {"nt1": 4}})
            return (await client.call_tool("get_state", {})).content[0].text
    assert json.loads(asyncio.run(run()))["lattice"]["nt1"] == 4
