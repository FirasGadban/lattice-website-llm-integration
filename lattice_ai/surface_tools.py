"""MCP tools that list the sample surfaces and select them for the lattice."""
from typing import Annotated

from mcp.server import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from pydantic import Field

from lattice_ai.engine import SURFACES_NEEDED
from lattice_ai.mcp_server import Outcome
from lattice_ai.state import CalcMode, ChangeRefused, LatticeChange, apply_change, safety_problems
from lattice_ai.workspace import Workspace

# Measured by building every sample. The others crash the engine or give a flat lattice in that mode.
# KnotVas1 is missing because it works in no mode.
EXTRUSION = [
    "BspDisk", "DiskBsplineSrf", "DiskRuled", "DiskSimpleSrf", "ExampleArch", "ExtrudeBsp1", "ExtrudeBsp2",
    "ExtrudeBsp3", "ExtrudeSrf", "RuledFat1", "RuledFat2", "RuledFat3", "RuledFat4", "RuledOvel1", "RuledOvel2",
    "RuledSrf1", "RuledSrf2", "SquareRuled",
]
REVOLUTION = ["ExtrudeBsp1", "RevolveOve2", "RevolveOvel1", "RevolveSrf", "RuledFat3", "RuledFat4", "SimpleRevolve"]
MODES = {
    "extrusion": EXTRUSION,
    "revolution": REVOLUTION,
    "ruling": sorted({*EXTRUSION, *REVOLUTION}),
}
# Ruling between two surfaces in one plane also crashes the engine or gives a flat lattice.
SAME_PLANE = [
    {"BspDisk", "DiskBsplineSrf", "DiskRuled", "DiskSimpleSrf", "ExampleArch", "ExtrudeBsp2", "ExtrudeSrf",
     "RuledFat1", "RuledOvel2", "RuledSrf1"},
    {"RevolveOve2", "RevolveOvel1"},
    {"RevolveSrf", "SimpleRevolve"},
]

SELECT_DESCRIPTION = f"""Set the mode, its surfaces and any other lattice settings in one step. If any part is not allowed, nothing changes.

IDs for extrusion: {', '.join(EXTRUSION)}.
IDs for revolution: {', '.join(REVOLUTION)}.
Ruling takes two different IDs from either list that are not in the same plane."""

SurfaceIds = Annotated[list[str], Field(description="One ID for extrusion or revolution, two for ruling.")]
OtherSettings = Annotated[
    LatticeChange, Field(default_factory=LatticeChange, description="Other lattice settings the user asked for.")
]


def register_surface_tools(server: MCPServer, workspace: Workspace) -> None:
    """Add the surface tools to `server`. They are async for the reason given in `make_server`."""

    @server.tool()
    async def list_surfaces() -> dict[str, list[str]]:
        """Return the ID of each available surface and the modes it works in."""
        return {surface: [mode for mode in MODES if surface in MODES[mode]] for surface in MODES["ruling"]}

    @server.tool(description=SELECT_DESCRIPTION)
    async def select_surfaces(calc_mode: CalcMode, surface_ids: SurfaceIds, settings: OtherSettings) -> Outcome:
        try:
            if problem := _problem(calc_mode, surface_ids):
                raise ChangeRefused(problem)
            lattice = apply_change(workspace.lattice, settings)
        except ChangeRefused as error:
            workspace.refuse("llm", "select_surfaces", str(error))
            raise ToolError(f"Nothing was changed. {error}") from error
        lattice = lattice.model_copy(update={"calc_mode": calc_mode, "surfaces": tuple(surface_ids)})
        changes = workspace.change("llm", "select_surfaces", lattice=lattice)
        return Outcome(changed=changes, build_blockers=safety_problems(lattice))


def _problem(calc_mode: str, surface_ids: list[str]) -> str | None:
    """Return why these surfaces cannot be used in this mode, or None."""
    if unknown := [surface for surface in surface_ids if surface not in MODES["ruling"]]:
        return f"Not an available surface: {', '.join(unknown)}. Available: {', '.join(MODES['ruling'])}."
    if len(surface_ids) != SURFACES_NEEDED[calc_mode]:
        return f"{calc_mode} needs {SURFACES_NEEDED[calc_mode]} surface(s), and {len(surface_ids)} were given."
    first, last = surface_ids[0], surface_ids[-1]
    if calc_mode != "ruling":
        works = MODES[calc_mode]
        return None if first in works else f"{first} does not work in {calc_mode}. These do: {', '.join(works)}."
    plane = next((plane for plane in SAME_PLANE if first in plane), {first})
    partners = [surface for surface in MODES["ruling"] if surface not in plane]
    if last not in partners:
        return f"Ruling does not work between {first} and {last}. {first} works with: {', '.join(partners)}."
    return None
