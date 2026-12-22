"""Tests for the shared settings, their history, undo and redo."""
from lattice_ai.state import CrossTile, LatticeState, ViewerState
from lattice_ai.workspace import HISTORY_LIMIT, Workspace

RED = ViewerState(mesh_color="#ff0000")


def test_undo_returns_to_the_exact_earlier_state_whoever_made_the_change():
    workspace = Workspace(LatticeState(surfaces=("disk",)))
    workspace.change("ui", "edit", lattice=LatticeState(nt1=3, surfaces=("disk",)))
    workspace.change("llm", "set_parameters", lattice=LatticeState(calc_mode="ruling", tile=CrossTile()))
    workspace.change("ui", "edit", viewer=RED)
    workspace.undo("llm", steps=2)
    assert workspace == Workspace(LatticeState(nt1=3, surfaces=("disk",)))


def test_redo_repeats_undone_changes_until_a_new_change_is_made():
    workspace = Workspace()
    workspace.change("llm", "set_viewer", viewer=RED)
    workspace.undo("ui")
    assert workspace.redo("ui") == {"mesh_color": "#ff0000"}
    workspace.undo("ui")
    workspace.change("ui", "edit", lattice=LatticeState(nt1=2))
    assert workspace.redo("ui") == {}
    assert workspace == Workspace(LatticeState(nt1=2))


def test_undo_with_nothing_to_undo_changes_nothing_and_is_not_recorded():
    workspace = Workspace()
    assert workspace.undo("llm", steps=5) == {}
    assert not workspace.actions


def test_same_settings_are_not_an_undo_step():
    workspace = Workspace()
    workspace.change("ui", "edit", lattice=LatticeState(nt1=2))
    assert workspace.change("ui", "edit", lattice=LatticeState(nt1=2)) == {}
    workspace.undo("ui")
    assert workspace == Workspace()


def test_reset_is_one_undo_step_and_can_leave_the_lattice_alone():
    before = Workspace(LatticeState(nt1=3, surfaces=("disk",)), RED)
    workspace = Workspace(before.lattice, before.viewer)
    workspace.reset("llm", "viewer")
    assert workspace == Workspace(before.lattice)
    workspace.reset("llm", "all")
    assert workspace == Workspace()
    workspace.undo("llm", steps=2)
    assert workspace == before


def test_history_records_the_source_the_values_and_the_reason():
    workspace = Workspace()
    workspace.change("ui", "edit", lattice=LatticeState(nt1=3))
    workspace.refuse("llm", "set_parameters", "too thick")
    edit, refusal = workspace.actions
    assert (edit.source, edit.changes, edit.refused) == ("ui", {"nt1": (1, 3)}, None)
    assert (refusal.source, refusal.changes, refusal.refused) == ("llm", {}, "too thick")


def test_history_has_a_limit():
    workspace = Workspace()
    for count in range(HISTORY_LIMIT + 10):
        workspace.change("ui", "edit", lattice=LatticeState(nt1=count % 2 + 2))
    assert len(workspace.actions) == HISTORY_LIMIT
