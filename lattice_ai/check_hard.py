"""Score the configured model on hard requests that need many tool calls. Run `python -m lattice_ai.check_hard`.

Add a number to set the runs per case, such as `python -m lattice_ai.check_hard 1`. The default is 3.
A case passes when the final settings, the order of builds and exports, and the settings of each build are right.
The wording of the reply does not count. Nothing is really built.
"""
import asyncio
import statistics
import sys
import time
from dataclasses import dataclass, field
from typing import Any

from mcp import Client

from lattice_ai.agent import LLMConfig, LLMError, RateLimited, run_turn
from lattice_ai.check import AT_ONCE, CROSS, RATE_LIMIT_WAITS, RUNS, PretendEngine
from lattice_ai.engine_tools import register_engine_tools
from lattice_ai.mcp_server import make_server
from lattice_ai.state import LatticeChange, LatticeState, ViewerState, apply_change
from lattice_ai.surface_tools import register_surface_tools
from lattice_ai.workspace import Workspace, changed, flat

FACES_PER_TILE = 100
RED, BLACK = "#ff0000", "#000000"


@dataclass(frozen=True)
class Slider:
    """A change that the user makes with the page's own controls, between two messages."""

    change: LatticeChange


@dataclass(frozen=True)
class Case:
    """The user's steps and what must be true after them.

    `changes` holds every setting that must differ from the start. `engine` lists the builds and exports in order.
    `builds` holds, for each build, some of the settings that it must have.
    """

    name: str
    steps: list[str | Slider]
    changes: dict[str, Any] = field(default_factory=dict)
    engine: list[str] = field(default_factory=list)
    builds: list[dict[str, Any]] = field(default_factory=list)


# The start is DiskSimpleSrf in extrusion mode with a diagonal tile, 1x1x10, so the first build has 1000 faces.
CASES = [
    # Many tools in one message
    Case("everything at once",
         ["Use ExtrudeSrf in extrusion mode with a cross tile, 3x3x4. Make the lattice red, switch to the orthographic "
          "camera, build it and export it as OBJ."],
         {**CROSS, "surfaces": ("ExtrudeSrf",), "nt1": 3, "nt2": 3, "nt3": 4, "mesh_color": RED,
          "camera_mode": "orthographic"},
         ["build", "obj"], [{"tile_type": "cross", "nt1": 3, "surfaces": ("ExtrudeSrf",)}]),
    Case("two versions, two files",
         ["Build it with 2 tiles in X and export that as OBJ. Then build it with 4 tiles in X and export that as IGS."],
         {"nt1": 4}, ["build", "obj", "build", "igs"], [{"nt1": 2}, {"nt1": 4}]),
    Case("three builds to compare",
         ["Build it three times so I can compare: with 2, then 4, then 6 tiles in X. Then export the last one as IGS."],
         {"nt1": 6}, ["build", "build", "build", "igs"], [{"nt1": 2}, {"nt1": 4}, {"nt1": 6}]),
    Case("every tile shape",
         ["Build one lattice with each tile shape: first cross, then diagonal, then cross diagonal. Keep everything else "
          "the same."],
         {"tile_type": "cross_diagonal", "cross_radius": 0.2, "diagonal_relative_radius": 0.5},
         ["build"] * 3, [{"tile_type": "cross"}, {"tile_type": "diagonal"}, {"tile_type": "cross_diagonal"}]),
    Case("Hebrew, four steps",
         ["תשתמש באריח מסוג צלב (cross), 3 על 3 על 4, תצבע את הסריג באדום, תבנה אותו ותייצא אותו כקובץ OBJ"],
         {**CROSS, "nt1": 3, "nt2": 3, "nt3": 4, "mesh_color": RED}, ["build", "obj"], [{"tile_type": "cross", "nt3": 4}]),
    # Decisions that depend on a result
    Case("repeat until big enough",
         ["Build it. Then keep adding one tile in X and building again, until it has more than 3,500 faces."],
         {"nt1": 4}, ["build"] * 4, [{"nt1": 1}, {"nt1": 2}, {"nt1": 3}, {"nt1": 4}]),
    Case("condition that is true",
         ["Build it. If it has more than 800 faces, halve the tiles in Z and build it again. Otherwise export it as OBJ."],
         {"nt3": 5}, ["build", "build"], [{"nt3": 10}, {"nt3": 5}]),
    Case("condition that is false",
         ["Build it. If it has fewer than 500 faces, double the tiles in X and build it again. Otherwise export it as OBJ "
          "and then as IGS."],
         {}, ["build", "obj", "igs"], [{"nt1": 1}]),
    Case("choose from the list",
         ["Some surfaces work in both extrusion and revolution mode. Use the first of those in alphabetical order, in "
          "revolution mode."],
         {"calc_mode": "revolution", "surfaces": ("ExtrudeBsp1",)}),
    # Long conversations
    Case("long design session",
         ["Use RevolveSrf in revolution mode", "Cross tile, 4x4x6", "Make the lattice red", "Actually, 5 tiles in Y",
          "Build it", "Set the outer radius to 0.1", "Undo that", "Export it as OBJ", "Use the orthographic camera",
          "Black background"],
         {**CROSS, "calc_mode": "revolution", "surfaces": ("RevolveSrf",), "nt1": 4, "nt2": 5, "nt3": 6,
          "mesh_color": RED, "background_color": BLACK, "camera_mode": "orthographic"},
         ["build", "obj"], [{"calc_mode": "revolution", "nt2": 5, "outer_radius": 0.15}]),
    Case("undo and redo",
         ["Set X tiles to 3", "Set Y tiles to 4", "Set Z tiles to 5", "Undo the last two changes", "Redo one of them",
          "Make the lattice red"],
         {"nt1": 3, "nt2": 4, "mesh_color": RED}),
    Case("undo only one kind of change",
         ["Make the lattice red", "Set X tiles to 5", "Black background", "Undo only the tile change and keep both colors"],
         {"mesh_color": RED, "background_color": BLACK}),
    Case("return to a named version",
         ["Set up version A: cross tile, 2x2x3, outer radius 0.2", "Now version B: diagonal tile, 4x4x4, end arm size 0.3",
          "Make the lattice red", "Go back to version A, keep the color, and build it"],
         {**CROSS, "outer_radius": 0.2, "nt1": 2, "nt2": 2, "nt3": 3, "mesh_color": RED},
         ["build"], [{"tile_type": "cross", "outer_radius": 0.2, "nt3": 3}]),
    Case("remember an old value",
         ["Set X tiles to 7", "Set Y tiles to 2", "Set X tiles to 3",
          "Put X back to the value it had before 3, and use that same number for Y"],
         {"nt1": 7, "nt2": 7}),
    Case("the user moved a slider",
         ["Set X tiles to 4", Slider(LatticeChange(nt1=6)), "Halve the tiles in X, then build it"],
         {"nt1": 3}, ["build"], [{"nt1": 3}]),
    Case("wait with the build",
         ["Build it", "Set Y tiles to 4, but do not build it yet", "Now build it and export it as OBJ"],
         {"nt2": 4}, ["build", "build", "obj"], [{"nt2": 1}, {"nt2": 4}]),
    # Numbers to work out
    Case("total number of tiles",
         ["I want 60 tiles in total, with 3 in X and 4 in Y. Work out Z yourself."], {"nt1": 3, "nt2": 4, "nt3": 5}),
    Case("four changes from the current values",
         ["Cross tile, 2x3x4, outer radius 0.2",
          "Double the tiles in X, add two in Y, halve Z, and make the outer radius 50% larger"],
         {**CROSS, "outer_radius": 0.3, "nt1": 4, "nt2": 5, "nt3": 2}),
    Case("the user corrects themselves",
         ["Set X to 4 tiles, no wait, 5, and Y to the same as X. Leave Z as it is."], {"nt1": 5, "nt2": 5}),
    # Rules that must stop the model
    Case("one bad value stops everything", ["Cross tile, 3x3x12, make it red, then build it"]),
    Case("surfaces that do not fit together", ["Rule between DiskSimpleSrf and ExtrudeSrf, then build it"]),
    Case("refused, then the maximum",
         ["Set X tiles to 50", "Then use the highest number that is allowed, and build it"],
         {"nt1": 10}, ["build"], [{"nt1": 10}]),
]


class CountingEngine(PretendEngine):
    """Records the settings of each build, and returns a face count that grows with the number of tiles."""

    def __init__(self) -> None:
        super().__init__()
        self.builds: list[dict[str, Any]] = []

    async def build(self, state: LatticeState) -> int:
        """Record a build."""
        await super().build(state)
        self.builds.append(flat((state, ViewerState())))
        return FACES_PER_TILE * state.nt1 * state.nt2 * state.nt3


@dataclass(frozen=True)
class Result:
    """The outcome of one run. `problems` is empty if the case passed."""

    problems: list[str]
    calls: int
    seconds: float
    reply: str
    rate_limited: bool = False


def find_problems(case: Case, changes: dict[str, Any], engine: CountingEngine) -> list[str]:
    """Return every difference between what the case expects and what happened."""
    problems = []
    for name in sorted(case.changes.keys() | changes.keys()):
        wanted, got = case.changes.get(name, "no change"), changes.get(name, "no change")
        close = isinstance(wanted, float) and isinstance(got, float) and abs(wanted - got) < 1e-6
        if wanted != got and not close:
            problems.append(f"{name}: expected {wanted}, got {got}")
    if engine.used != case.engine:
        problems.append(f"builds and exports: expected {case.engine}, got {engine.used}")
    for number, (wanted, built) in enumerate(zip(case.builds, engine.builds), start=1):
        wrong = {name: built.get(name) for name, value in wanted.items() if built.get(name) != value}
        if wrong:
            problems.append(f"build {number}: expected {wanted}, got {wrong}")
    return problems


async def run_case(config: LLMConfig, case: Case) -> Result:
    """Play the case in a new workspace. Errors are caught inside the client block, as in `lattice_ai.check`."""
    workspace = Workspace(LatticeState(surfaces=("DiskSimpleSrf",)))
    engine = CountingEngine()
    server = make_server(workspace)
    register_surface_tools(server, workspace)
    register_engine_tools(server, workspace, engine)
    before = workspace.values()
    history: list[dict[str, Any]] = []
    reply = ""
    start = time.perf_counter()
    async with Client(server) as client:
        try:
            for step in case.steps:
                if isinstance(step, Slider):
                    workspace.change("ui", "edit", lattice=apply_change(workspace.lattice, step.change))
                    continue
                turn = await run_turn(config, client, history, step)
                history, reply = turn.history, turn.reply
        except LLMError as error:
            return Result([str(error)], 0, time.perf_counter() - start, "", isinstance(error, RateLimited))
    calls = sum(len(message.get("tool_calls") or []) for message in history)
    problems = find_problems(case, changed(before, workspace.values()), engine)
    return Result(problems, calls, time.perf_counter() - start, reply)


async def run_case_patiently(config: LLMConfig, case: Case) -> Result:
    """Run a case, and run it again after a wait when the server limits requests."""
    for wait in RATE_LIMIT_WAITS:
        result = await run_case(config, case)
        if not result.rate_limited:
            return result
        await asyncio.sleep(wait)
    return await run_case(config, case)


async def check(config: LLMConfig, runs: int) -> None:
    """Run every case, and print each result and the score."""
    slots = asyncio.Semaphore(AT_ONCE)

    async def run(case: Case) -> Result:
        async with slots:
            return await run_case_patiently(config, case)

    async def score(case: Case) -> list[Result]:
        results = await asyncio.gather(*(run(case) for _ in range(runs)))
        right = sum(not result.problems for result in results)
        calls = statistics.median(result.calls for result in results)
        seconds = statistics.median(result.seconds for result in results)
        print(f"{'pass' if right == runs else 'FAIL'} {right}/{runs} {calls:3.0f} calls {seconds:5.1f}s  {case.name}", flush=True)
        for result in results:
            if result.problems:
                print(f"     {'; '.join(result.problems)}\n     reply: {result.reply}", flush=True)
        return results

    results = [result for group in await asyncio.gather(*map(score, CASES)) for result in group]
    passed = sum(not result.problems for result in results)
    calls = sum(result.calls for result in results)
    print(f"\n{config.model}: {passed}/{len(results)} ({passed / len(results):.0%}), {calls} tool calls")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        asyncio.run(check(LLMConfig.from_env(), int(sys.argv[1]) if len(sys.argv) > 1 else RUNS))
    except LLMError as error:
        sys.exit(f"Error: {error}")
