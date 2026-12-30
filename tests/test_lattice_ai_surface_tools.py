"""Tests for the surface tools, driven through a real MCP client."""
import asyncio
import json

import pytest
from mcp import Client
from mcp.server import MCPServer

from lattice_ai.engine import SURFACES
from lattice_ai.state import LatticeState
from lattice_ai.surface_tools import MODES, register_surface_tools
from lattice_ai.workspace import Workspace


def call(workspace, name, arguments=None):
    """Call one tool on a server that has only the surface tools and return (is_error, text)."""
    server = MCPServer("surfaces", log_level=None)
    register_surface_tools(server, workspace)

    async def run():
        async with Client(server) as client:
            result = await client.call_tool(name, arguments or {})
            return bool(result.is_error), result.content[0].text
    return asyncio.run(run())


def select(workspace, calc_mode, *surface_ids, **settings):
    arguments = {"calc_mode": calc_mode, "surface_ids": surface_ids} | ({"settings": settings} if settings else {})
    return call(workspace, "select_surfaces", arguments)


def test_list_surfaces_returns_the_modes_of_each_surface_and_no_paths():
    text = call(Workspace(), "list_surfaces")[1]
    surfaces = json.loads(text)
    assert surfaces["DiskSimpleSrf"] == ["extrusion", "ruling"]
    assert surfaces["RevolveSrf"] == ["revolution", "ruling"]
    assert ".igs" not in text and "/" not in text and "\\" not in text


def test_every_sample_file_is_listed_except_the_one_that_never_works():
    assert set(MODES["ruling"]) == SURFACES.keys() - {"KnotVas1"}


@pytest.mark.parametrize("calc_mode, surface_ids", [
    ("extrusion", ("DiskSimpleSrf",)),
    ("revolution", ("RevolveSrf",)),
    ("ruling", ("RuledSrf2", "RuledSrf1")),
])
def test_selecting_sets_the_mode_and_the_surfaces_as_one_undo_step(calc_mode, surface_ids):
    before = LatticeState(calc_mode="ruling", surfaces=("RuledFat1", "RuledFat2"), nt1=3)
    workspace = Workspace(before)
    is_error, text = select(workspace, calc_mode, *surface_ids)
    assert not is_error
    assert json.loads(text)["changed"]["surfaces"] == list(surface_ids)
    assert workspace.lattice == LatticeState(calc_mode=calc_mode, surfaces=surface_ids, nt1=3)
    workspace.undo("ui")
    assert workspace.lattice == before


def test_surfaces_and_other_settings_are_one_undo_step():
    workspace = Workspace()
    assert not select(workspace, "revolution", "RevolveSrf", tile_type="cross", nt1=2)[0]
    assert (workspace.lattice.surfaces, workspace.lattice.tile.tile_type) == (("RevolveSrf",), "cross")
    assert (workspace.lattice.calc_mode, workspace.lattice.nt1) == ("revolution", 2)
    workspace.undo("ui")
    assert workspace == Workspace()


@pytest.mark.parametrize("settings", [{"nt1": 50}, {"tile_type": "cross", "outer_radius": 0.3, "g2": 2.5}])
def test_a_refused_setting_also_leaves_the_surfaces_unchanged(settings):
    workspace = Workspace()
    assert select(workspace, "extrusion", "ExtrudeSrf", **settings)[0]
    assert workspace == Workspace()


@pytest.mark.parametrize("calc_mode, surface_ids, reason", [
    ("extrusion", ["../../secret"], "Not an available surface: ../../secret"),
    ("extrusion", ["KnotVas1"], "Not an available surface: KnotVas1"),
    ("extrusion", [], "needs 1"),
    ("revolution", ["RevolveSrf", "SimpleRevolve"], "needs 1"),
    ("ruling", ["RuledSrf1"], "needs 2"),
    ("revolution", ["DiskSimpleSrf"], "does not work in revolution. These do: ExtrudeBsp1"),
    ("ruling", ["RuledSrf1", "RuledFat1"], "RuledSrf1 works with: ExtrudeBsp1"),
    ("ruling", ["RuledSrf2", "RuledSrf2"], "does not work between"),
])
def test_a_refused_selection_says_why_and_changes_nothing(calc_mode, surface_ids, reason):
    workspace = Workspace()
    is_error, text = select(workspace, calc_mode, *surface_ids)
    assert is_error and reason in text
    assert workspace == Workspace()
    assert reason in workspace.actions[-1].refused
