"""Tests that every hard case can be solved with the real tools, and that wrong answers fail."""
import asyncio
import json
from types import SimpleNamespace

import pytest

from lattice_ai.agent import MAX_ROUNDS, LLMConfig
from lattice_ai.check_hard import CASES, run_case

BUILD = ("build_lattice", {})
OBJ, IGS = ("export_lattice", {"file_type": "obj"}), ("export_lattice", {"file_type": "igs"})


def put(**changes):
    return "set_parameters", {"changes": changes}


def view(**changes):
    return "set_viewer", {"changes": changes}


def select(mode, *surfaces, **settings):
    return "select_surfaces", {"calc_mode": mode, "surface_ids": surfaces, "settings": settings}


RED, BLACK = view(mesh_color="#ff0000"), view(background_color="#000000")
ORTHOGRAPHIC = view(camera_mode="orthographic")
UNDO = ("undo", {"steps": 1})

# One list of tool calls for each message of the case.
PERFECT = {
    "everything at once": [[
        select("extrusion", "ExtrudeSrf", tile_type="cross", nt1=3, nt2=3, nt3=4), RED, ORTHOGRAPHIC, BUILD, OBJ]],
    "two versions, two files": [[put(nt1=2), BUILD, OBJ, put(nt1=4), BUILD, IGS]],
    "three builds to compare": [[put(nt1=2), BUILD, put(nt1=4), BUILD, put(nt1=6), BUILD, IGS]],
    "every tile shape": [[
        put(tile_type="cross"), BUILD, put(tile_type="diagonal"), BUILD, put(tile_type="cross_diagonal"), BUILD]],
    "Hebrew, four steps": [[put(tile_type="cross", nt1=3, nt2=3, nt3=4), RED, BUILD, OBJ]],
    "repeat until big enough": [[BUILD, put(nt1=2), BUILD, put(nt1=3), BUILD, put(nt1=4), BUILD]],
    "condition that is true": [[BUILD, put(nt3=5), BUILD]],
    "condition that is false": [[BUILD, OBJ, IGS]],
    "choose from the list": [[("list_surfaces", {}), select("revolution", "ExtrudeBsp1")]],
    "long design session": [
        [select("revolution", "RevolveSrf")], [put(tile_type="cross", nt1=4, nt2=4, nt3=6)], [RED], [put(nt2=5)],
        [BUILD], [put(outer_radius=0.1)], [UNDO], [OBJ], [ORTHOGRAPHIC], [BLACK]],
    "undo and redo": [[put(nt1=3)], [put(nt2=4)], [put(nt3=5)], [("undo", {"steps": 2})], [("redo", {"steps": 1})], [RED]],
    "undo only one kind of change": [[RED], [put(nt1=5)], [BLACK], [put(nt1=1)]],
    "return to a named version": [
        [put(tile_type="cross", nt1=2, nt2=2, nt3=3, outer_radius=0.2)],
        [put(tile_type="diagonal", nt1=4, nt2=4, nt3=4, end_arm_size=0.3)],
        [RED], [put(tile_type="cross", nt1=2, nt2=2, nt3=3, outer_radius=0.2), BUILD]],
    "remember an old value": [[put(nt1=7)], [put(nt2=2)], [put(nt1=3)], [put(nt1=7, nt2=7)]],
    "the user moved a slider": [[put(nt1=4)], [put(nt1=3), BUILD]],
    "wait with the build": [[BUILD], [put(nt2=4)], [BUILD, OBJ]],
    "total number of tiles": [[put(nt1=3, nt2=4, nt3=5)]],
    "four changes from the current values": [
        [put(tile_type="cross", nt1=2, nt2=3, nt3=4, outer_radius=0.2)], [put(nt1=4, nt2=5, nt3=2, outer_radius=0.3)]],
    "the user corrects themselves": [[put(nt1=5, nt2=5)]],
    "one bad value stops everything": [[put(tile_type="cross", nt1=3, nt2=3, nt3=12)]],
    "surfaces that do not fit together": [[select("ruling", "DiskSimpleSrf", "ExtrudeSrf")]],
    "refused, then the maximum": [[put(nt1=50)], [put(nt1=10), BUILD]],
}


class Answer(SimpleNamespace):
    def model_dump(self, exclude_none):
        calls = [{"id": call.id, "type": "function", "function": vars(call.function)} for call in self.tool_calls]
        return {"role": "assistant", "content": self.content} | ({"tool_calls": calls} if calls else {})


def play(monkeypatch, case, turns):
    """Run the case with a model that makes one tool call per answer, and then says "Done."."""
    answers = []
    for turn in turns:
        for name, arguments in turn:
            function = SimpleNamespace(name=name, arguments=json.dumps(arguments))
            answers.append(Answer(content="", tool_calls=[SimpleNamespace(id="c1", function=function)]))
        answers.append(Answer(content="Done.", tool_calls=[]))

    async def ask(*_):
        return answers.pop(0)

    monkeypatch.setattr("lattice_ai.agent._ask", ask)
    result = asyncio.run(run_case(LLMConfig("http://unused", "fake", "none"), case))
    assert not answers
    return result


@pytest.mark.parametrize("case", CASES, ids=lambda case: case.name)
def test_the_perfect_answer_passes(monkeypatch, case):
    turns = PERFECT[case.name]
    result = play(monkeypatch, case, turns)
    assert result.problems == []
    assert result.calls == sum(map(len, turns))
    assert max(map(len, turns)) < MAX_ROUNDS


@pytest.mark.parametrize("case", [case for case in CASES if case.changes or case.engine], ids=lambda case: case.name)
def test_doing_nothing_fails(monkeypatch, case):
    assert play(monkeypatch, case, [[] for _ in PERFECT[case.name]]).problems


def test_builds_with_the_wrong_settings_fail(monkeypatch):
    case = next(case for case in CASES if case.name == "three builds to compare")
    result = play(monkeypatch, case, [[put(nt1=6), BUILD, BUILD, BUILD, IGS]])
    assert [problem.split(":")[0] for problem in result.problems] == ["build 1", "build 2"]
