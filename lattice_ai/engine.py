"""Build a lattice with the native engine."""
from ctypes import c_double, c_int
from dataclasses import dataclass
from pathlib import Path
from threading import Lock

from dll_instance import DllInstance
from lattice_ai.state import LatticeState, safety_problems

SURFACES = {path.stem: path for path in (Path(__file__).parents[1] / "samples" / "igs").glob("*.igs")}
SURFACES_NEEDED = {"extrusion": 1, "revolution": 1, "ruling": 2}
TILE_NUMBERS = {"cross": 0, "diagonal": 1, "cross_diagonal": 2}
FINENESS = 20  # what the website's tolerance slider sends by default

_one_build = Lock()  # calls into one loaded DLL corrupt each other when they overlap


class BuildRefused(Exception):
    """The settings cannot be built, so the engine was not called. The message says what to change."""


class BuildFailed(Exception):
    """The engine was called and gave no usable lattice."""


@dataclass(frozen=True)
class Build:
    """The files of a finished build."""

    obj: Path
    igs: Path
    faces: int


def build(dll: DllInstance, state: LatticeState, folder: Path) -> Build:
    """Build the lattice into `folder`, which must not exist yet, so an old file cannot pass for a new one.

    Waits while another build is running. Raises BuildRefused or BuildFailed.
    """
    if problems := _problems(state):
        raise BuildRefused(" ".join(problems))
    folder.mkdir(parents=True)
    obj, igs = folder / "lattice.obj", folder / "lattice.igs"
    sizes = state.tile.model_dump(exclude={"tile_type"}).values()
    arguments = [
        *(_dll_path(SURFACES[surface]) for surface in state.surfaces),
        *([state.extrude_length] if state.calc_mode == "extrusion" else []),
        (c_int * 3)(state.nt1, state.nt2, state.nt3),
        (c_double * 2)(state.g1, state.g2),
        TILE_NUMBERS[state.tile.tile_type],
        (c_double * 3)(*sizes),
        _dll_path(igs),
        _dll_path(obj),
        FINENESS,
    ]
    generate = getattr(dll, f"from_{state.calc_mode}")
    with _one_build:
        try:
            error = generate(*arguments)
        except OSError as crash:
            raise BuildFailed(f"The engine crashed: {crash}") from crash
    if error:
        raise BuildFailed(error)
    if not (obj.exists() and igs.exists()):
        raise BuildFailed("The engine did not write both files.")
    with obj.open() as lines:
        faces = sum(line.startswith("f ") for line in lines)
    if not faces:
        raise BuildFailed("The engine wrote a lattice without faces.")
    return Build(obj, igs, faces)


def _problems(state: LatticeState) -> list[str]:
    """Return one message for each reason not to build."""
    problems = safety_problems(state)
    needed = SURFACES_NEEDED[state.calc_mode]
    if len(state.surfaces) != needed:
        problems.append(f"{state.calc_mode} needs {needed} surface(s), and {len(state.surfaces)} are selected.")
    if unknown := [surface for surface in state.surfaces if surface not in SURFACES]:
        problems.append(f"Unknown surface: {', '.join(unknown)}.")
    return problems


def _dll_path(path: Path) -> bytes:
    return str(path).encode("ascii")
