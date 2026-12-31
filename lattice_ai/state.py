"""Lattice and viewer settings, and the rules for changing them.

Ranges and defaults match react_frontend/src/calculation_params.ts and
react_frontend/src/lib/parameters.ts. A test compares them.
"""
import math
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field

MAX_ARM_TIMES_GRADING = 0.5
ROUNDING = 1e-9

CalcMode = Annotated[
    Literal["extrusion", "revolution", "ruling"],
    Field(description="How the solid is made from its surfaces. Changing it clears the surfaces."),
]
ExtrudeLength = Annotated[float, Field(ge=0.1, le=100, description="Extrusion length. Used only in extrusion mode.")]
TilesX = Annotated[int, Field(ge=1, le=10, description="Number of tiles along X.")]
TilesY = Annotated[int, Field(ge=1, le=10, description="Number of tiles along Y.")]
TilesZ = Annotated[int, Field(ge=1, le=10, description="Number of tiles along Z.")]
GradingStart = Annotated[
    float, Field(ge=0.1, le=2.5, description="Arm thickness factor at the start of Z. 1 is normal, above 1 is thicker.")
]
GradingEnd = Annotated[
    float, Field(ge=0.1, le=2.5, description="Arm thickness factor at the end of Z. 1 is normal, above 1 is thicker.")
]
TileType = Annotated[
    Literal["cross", "diagonal", "cross_diagonal"],
    Field(description="Tile shape. Changing it resets the tile sizes to that shape's defaults."),
]
OuterRadius = Annotated[float, Field(ge=0.01, le=0.5, description="Cross tile only. Outer arm radius.")]
InnerRadius = Annotated[
    float, Field(ge=0, le=0.5, description="Cross tile only. Radius of the hollow core. Must be below outer_radius.")
]
CenterSize = Annotated[float, Field(ge=0.01, le=0.49, description="Diagonal tile only. Size of the center.")]
EndArmSize = Annotated[float, Field(ge=0.01, le=0.5, description="Diagonal tile only. Size of the arm ends.")]
ArmSmoothing = Annotated[float, Field(ge=0, le=1, description="Diagonal tile only. Smoothing of the arms.")]
CrossRadius = Annotated[float, Field(ge=0.01, le=0.4, description="Cross-diagonal tile only. Radius of the cross arms.")]
DiagonalRelativeRadius = Annotated[
    float,
    Field(ge=0.01, le=2, description="Cross-diagonal tile only. Diagonal arm radius relative to cross_radius."),
]


class ChangeRefused(Exception):
    """A change breaks a rule. The message says which rule and what is allowed."""


class _Settings(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class CrossTile(_Settings):
    """Straight arms with a hollow core."""

    tile_type: Literal["cross"] = "cross"
    outer_radius: OuterRadius = 0.15
    inner_radius: InnerRadius = 0.05


class DiagonalTile(_Settings):
    """Diagonal arms."""

    tile_type: Literal["diagonal"] = "diagonal"
    center_size: CenterSize = 0.25
    end_arm_size: EndArmSize = 0.25
    arm_smoothing: ArmSmoothing = 0.3


class CrossDiagonalTile(_Settings):
    """Straight and diagonal arms."""

    tile_type: Literal["cross_diagonal"] = "cross_diagonal"
    cross_radius: CrossRadius = 0.2
    diagonal_relative_radius: DiagonalRelativeRadius = 0.5


Tile = CrossTile | DiagonalTile | CrossDiagonalTile
TILE_MODELS: dict[str, type[Tile]] = {
    "cross": CrossTile,
    "diagonal": DiagonalTile,
    "cross_diagonal": CrossDiagonalTile,
}


class LatticeState(_Settings):
    """Everything that defines the lattice."""

    calc_mode: CalcMode = "extrusion"
    surfaces: tuple[str, ...] = ()
    extrude_length: ExtrudeLength = 10.0
    nt1: TilesX = 1
    nt2: TilesY = 1
    nt3: TilesZ = 10
    g1: GradingStart = 1.0
    g2: GradingEnd = 1.0
    tile: Annotated[Tile, Field(discriminator="tile_type")] = DiagonalTile()


class LatticeChange(_Settings):
    """The lattice fields to change. Leave out every field that stays the same."""

    # llama.cpp makes the model write the fields in this order. A field it skipped needs a second call, so keep the usual spoken order.
    calc_mode: CalcMode | None = None
    extrude_length: ExtrudeLength | None = None
    tile_type: TileType | None = None
    nt1: TilesX | None = None
    nt2: TilesY | None = None
    nt3: TilesZ | None = None
    outer_radius: OuterRadius | None = None
    inner_radius: InnerRadius | None = None
    center_size: CenterSize | None = None
    end_arm_size: EndArmSize | None = None
    arm_smoothing: ArmSmoothing | None = None
    cross_radius: CrossRadius | None = None
    diagonal_relative_radius: DiagonalRelativeRadius | None = None
    g1: GradingStart | None = None
    g2: GradingEnd | None = None


def _long_hex(color: str) -> str:
    """Return a color as lowercase #rrggbb."""
    digits = color[1:].lower()
    return "#" + (digits if len(digits) == 6 else "".join(digit * 2 for digit in digits))


Color = Annotated[
    str,
    Field(pattern=r"^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$", description="Hex color, such as #ff0000 for red."),
    AfterValidator(_long_hex),
]
Shading = Literal["normal", "gouraud", "phong"]
SpecularGray = Annotated[int, Field(ge=0, le=255, description="Brightness of highlights. Phong shading only.")]
Shininess = Annotated[int, Field(ge=0, le=200, description="Sharpness of highlights. Phong shading only.")]
Camera = Literal["perspective", "orthographic"]


class ViewerState(_Settings):
    """How the browser displays the lattice. None of it changes the geometry."""

    mesh_color: Color = "#00aaff"
    background_color: Color = "#ffffff"
    shading_mode: Shading = "phong"
    specular_gray: SpecularGray = 17
    shininess: Shininess = 50
    camera_mode: Camera = "perspective"


class ViewerChange(_Settings):
    """The viewer fields to change. Leave out every field that stays the same."""

    mesh_color: Color | None = None
    background_color: Color | None = None
    shading_mode: Shading | None = None
    specular_gray: SpecularGray | None = None
    shininess: Shininess | None = None
    camera_mode: Camera | None = None


def safety_problems(state: LatticeState) -> list[str]:
    """Return one message for each value combination that crashes the DLL or gives a broken mesh."""
    return [message for _, message in _broken_rules(state).values()]


def _broken_rules(state: LatticeState) -> dict[str, tuple[float, str]]:
    """Return, for each broken safety rule, how far it is over the limit and a message."""
    tile = state.tile
    broken = {}
    if isinstance(tile, CrossTile) and tile.inner_radius >= tile.outer_radius:
        message = f"inner_radius {tile.inner_radius:g} must be below outer_radius {tile.outer_radius:g}."
        broken["radii"] = (tile.inner_radius - tile.outer_radius, message)
    arm = {"cross": "outer_radius", "diagonal": "end_arm_size"}.get(tile.tile_type)
    if arm:
        size, grading = getattr(tile, arm), max(state.g1, state.g2)
        excess = size * grading - MAX_ARM_TIMES_GRADING
        if excess > ROUNDING:
            broken[arm] = (excess, (
                f"{arm} {size:g} x grading {grading:g} is above the limit of {MAX_ARM_TIMES_GRADING:g}. "
                f"Allowed: g1 and g2 up to {_limit(size)}, or {arm} up to {_limit(grading)}."
            ))
    return broken


def _limit(other: float) -> str:
    """Return the largest value, to two decimals, that is safe together with `other`."""
    return f"{math.floor(MAX_ARM_TIMES_GRADING / other * 100 + ROUNDING) / 100:g}"


def apply_change(state: LatticeState, change: LatticeChange) -> LatticeState:
    """Return a new state with the whole change applied.

    Raises ChangeRefused, and changes nothing, if any part of the change is not allowed.
    The website's sliders can already hold unsafe values. An unrelated change still applies
    then, but no change may break a safety rule or make a broken one worse.
    """
    new_state = merge_change(state, change)
    before = _broken_rules(state)
    refused = [
        message for rule, (excess, message) in _broken_rules(new_state).items()
        if rule not in before or excess > before[rule][0] + ROUNDING
    ]
    if refused:
        raise ChangeRefused(" ".join(refused))
    return new_state


def merge_change(state: LatticeState, change: LatticeChange) -> LatticeState:
    """Return a new state with the change applied, also when it breaks a safety rule.

    Raises ChangeRefused if a tile size does not belong to the tile.
    """
    given = change.model_dump(exclude_none=True)
    given["tile"] = _changed_tile(state.tile, given)
    if given.get("calc_mode", state.calc_mode) != state.calc_mode:
        given["surfaces"] = ()
    return state.model_copy(update=given)


def _changed_tile(tile: Tile, given: dict[str, Any]) -> Tile:
    """Move the tile fields out of `given` and return the resulting tile."""
    tile_type = given.pop("tile_type", tile.tile_type)
    new_tile = tile if tile_type == tile.tile_type else TILE_MODELS[tile_type]()
    sizes = {name: given.pop(name) for name in list(given) if name not in LatticeState.model_fields}
    if wrong := sizes.keys() - type(new_tile).model_fields.keys():
        raise ChangeRefused(
            f"{', '.join(sorted(wrong))} does not belong to the {tile_type} tile. "
            "Set tile_type in the same call if the user wants a different tile."
        )
    return new_tile.model_copy(update=sizes)


def apply_viewer_change(viewer: ViewerState, change: ViewerChange) -> ViewerState:
    """Return new viewer settings with the change applied."""
    return viewer.model_copy(update=change.model_dump(exclude_none=True))
