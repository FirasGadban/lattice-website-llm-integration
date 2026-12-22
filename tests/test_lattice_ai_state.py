"""Tests for the lattice settings and their rules. They need no MCP, model or DLL."""
import re
from pathlib import Path

import pytest
from pydantic import ValidationError

from lattice_ai.state import (
    TILE_MODELS,
    ChangeRefused,
    CrossTile,
    DiagonalTile,
    LatticeChange,
    LatticeState,
    ViewerChange,
    ViewerState,
    apply_change,
    apply_viewer_change,
)

FRONTEND = Path(__file__).resolve().parent.parent / "react_frontend" / "src"


def limits(model, name):
    """Return the (lowest, highest) allowed value of a field."""
    schema = model.model_json_schema()["properties"][name]
    return schema["minimum"], schema["maximum"]


def test_change_sets_only_the_given_fields():
    after = apply_change(LatticeState(), LatticeChange(nt2=4))
    assert after == LatticeState(nt2=4)


def test_new_tile_type_starts_from_its_defaults():
    after = apply_change(LatticeState(), LatticeChange(tile_type="cross", outer_radius=0.2))
    assert after.tile == CrossTile(outer_radius=0.2, inner_radius=0.05)


def test_repeating_the_tile_type_keeps_its_sizes():
    before = LatticeState(tile=DiagonalTile(center_size=0.4))
    after = apply_change(before, LatticeChange(tile_type="diagonal", nt1=2))
    assert after.tile.center_size == 0.4


def test_size_of_another_tile_is_refused():
    with pytest.raises(ChangeRefused, match="outer_radius"):
        apply_change(LatticeState(), LatticeChange(outer_radius=0.2))


def test_new_mode_clears_the_surfaces_and_the_same_mode_keeps_them():
    before = LatticeState(surfaces=("disk",))
    assert apply_change(before, LatticeChange(calc_mode="ruling")).surfaces == ()
    assert apply_change(before, LatticeChange(calc_mode="extrusion")).surfaces == ("disk",)


@pytest.mark.parametrize(
    "change",
    [
        LatticeChange(tile_type="cross", inner_radius=0.2, outer_radius=0.2),
        LatticeChange(tile_type="cross", outer_radius=0.2, g1=2.5, g2=1),
        LatticeChange(tile_type="cross", outer_radius=0.21, g2=2.5),
        LatticeChange(g1=2.01),
        LatticeChange(end_arm_size=0.26, g2=2),
    ],
)
def test_safety_limit(change):
    """Exactly 0.5 is allowed. Anything above it, or an inner radius that is not smaller, is refused."""
    if change.outer_radius == 0.2 and change.g1 == 2.5:
        assert apply_change(LatticeState(), change).g1 == 2.5
    else:
        with pytest.raises(ChangeRefused):
            apply_change(LatticeState(), change)


def test_refusal_names_the_allowed_values():
    with pytest.raises(ChangeRefused, match=r"g1 and g2 up to 1\.66, or outer_radius up to 0\.2\."):
        apply_change(LatticeState(), LatticeChange(tile_type="cross", outer_radius=0.3, g2=2.5))


def test_unsafe_slider_values_do_not_block_other_changes():
    """The website stores what the sliders say, so the chat can start from an unsafe state."""
    unsafe = LatticeState(g1=2.5, g2=2.5)
    assert apply_change(unsafe, LatticeChange(nt2=5)).nt2 == 5
    assert apply_change(unsafe, LatticeChange(g2=1)).g2 == 1
    assert apply_change(unsafe, LatticeChange(tile_type="cross")).tile == CrossTile()
    with pytest.raises(ChangeRefused):
        apply_change(unsafe, LatticeChange(end_arm_size=0.3))
    with pytest.raises(ChangeRefused):
        apply_change(unsafe, LatticeChange(tile_type="cross", outer_radius=0.3))


def test_cross_diagonal_has_no_grading_limit():
    change = LatticeChange(tile_type="cross_diagonal", cross_radius=0.4, diagonal_relative_radius=2, g1=2.5, g2=2.5)
    assert apply_change(LatticeState(), change).g2 == 2.5


NUMERIC_FIELDS = [name for name in LatticeChange.model_fields if name not in ("calc_mode", "tile_type")]


@pytest.mark.parametrize("name", NUMERIC_FIELDS)
def test_change_accepts_the_range_limits_and_nothing_beyond(name):
    owner = LatticeState if name in LatticeState.model_fields else next(
        tile for tile in TILE_MODELS.values() if name in tile.model_fields)
    low, high = limits(owner, name)
    LatticeChange(**{name: low})
    LatticeChange(**{name: high})
    for value in (low - 0.001, high + 0.001):
        with pytest.raises(ValidationError):
            LatticeChange(**{name: value})


def test_unknown_field_is_rejected():
    with pytest.raises(ValidationError):
        LatticeChange(radius=0.2)


def test_colors_are_stored_in_one_format():
    viewer = apply_viewer_change(ViewerState(), ViewerChange(mesh_color="#F00"))
    assert viewer == ViewerState(mesh_color="#ff0000")
    with pytest.raises(ValidationError):
        ViewerChange(mesh_color="red")


def test_tile_ranges_and_defaults_match_the_frontend():
    source = (FRONTEND / "calculation_params.ts").read_text(encoding="utf-8")
    source = "\n".join(line for line in source.splitlines() if not line.strip().startswith("//"))
    number = r"([\d.]+)"
    sliders = re.findall(rf"min: {number}, max: {number}, defaultValue: {number}", source)
    ours = [
        (*limits(tile, name), tile.model_fields[name].default)
        for tile in TILE_MODELS.values() for name in tile.model_fields if name != "tile_type"
    ]
    assert [tuple(map(float, slider)) for slider in sliders] == ours


def test_other_ranges_match_the_frontend():
    menu = (FRONTEND / "components" / "ui" / "LatticeMenu.tsx").read_text(encoding="utf-8")
    params = (FRONTEND / "calculation_params.ts").read_text(encoding="utf-8")
    longest = re.search(r"MAX_EXTRUSION_LENGTH = (\d+)", params).group(1)
    found = re.findall(r"min=\{([\d.]+)\}\s+max=\{([\w.]+)\}", menu)
    found = [(float(low), float(longest if high == "MAX_EXTRUSION_LENGTH" else high)) for low, high in found]
    lattice = [limits(LatticeState, name) for name in ("nt1", "nt2", "nt3", "extrude_length", "g1", "g2")]
    viewer = [limits(ViewerState, name) for name in ("specular_gray", "shininess")]
    # The last slider in the menu is the tessellation tolerance, which has no effect in the DLL.
    assert found[:-1] == lattice + viewer


def test_other_defaults_match_the_frontend():
    source = (FRONTEND / "lib" / "parameters.ts").read_text(encoding="utf-8")
    ts = dict(re.findall(r"export const (DEFAULT_\w+)(?:: \w+)? = [\"']?([^\"'\s]+)", source))
    lattice, viewer = LatticeState(), ViewerState()
    counts = [int(ts[f"DEFAULT_{axis}_COUNT"]) for axis in "XYZ"]
    assert counts == [lattice.nt1, lattice.nt2, lattice.nt3]
    assert (float(ts["DEFAULT_G1"]), float(ts["DEFAULT_G2"])) == (lattice.g1, lattice.g2)
    assert (ts["DEFAULT_CALC_MODE"].lower(), ts["DEFAULT_TILE_TYPE"].lower()) == ("extrusion", lattice.tile.tile_type)
    colors = ViewerState(mesh_color=ts["DEFAULT_MODEL_COLOR"], background_color=ts["DEFAULT_BACKGROUND_COLOR"])
    assert colors == viewer
    assert (int(ts["DEFAULT_SPECULAR_GRAY"]), int(ts["DEFAULT_SHININESS"])) == (viewer.specular_gray, viewer.shininess)
    assert (ts["DEFAULT_SHADING_MODE"].lower(), ts["DEFAULT_CAMERA_MODE"]) == (viewer.shading_mode, viewer.camera_mode)
