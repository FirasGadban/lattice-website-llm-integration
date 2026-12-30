"""Tests for the build function: with a fake engine for the failures, and with the real DLL."""
import threading
import time
from pathlib import Path

import pytest

from dll_instance import DllInstance
from lattice_ai.engine import BuildFailed, BuildRefused, build
from lattice_ai.state import TILE_MODELS, CrossTile, LatticeState

DLL = Path(__file__).resolve().parent.parent / "gershon" / "MSDLL64.dll"
DISK = LatticeState(surfaces=("DiskSimpleSrf",), nt1=2, nt2=2, nt3=2)
SURFACES = {"extrusion": ("DiskSimpleSrf",), "revolution": ("RevolveSrf",), "ruling": ("RuledSrf1", "RuledSrf2")}


class FakeDll:
    """An engine that writes the given OBJ text, or returns or raises the given error."""

    def __init__(self, obj="v 0 0 0\nf 1 1 1\n", error=None, crash=None):
        self.obj, self.error, self.crash = obj, error, crash
        self.calls = self.running = self.most_running = 0

    def from_extrusion(self, *arguments):
        self.calls += 1
        self.running += 1
        self.most_running = max(self.most_running, self.running)
        time.sleep(0.02)
        self.running -= 1
        if self.crash:
            raise self.crash
        igs, obj = arguments[-3:-1]
        if self.obj is not None:
            Path(obj.decode()).write_text(self.obj)
            Path(igs.decode()).write_text("igs")
        return self.error


# Session scope: the DLL keeps calling the last instance's callbacks, so freeing it early can crash later tests.
@pytest.fixture(scope="session")
def dll():
    return DllInstance(str(DLL), emit=lambda *event: None)


@pytest.mark.parametrize("tile_type", TILE_MODELS)
@pytest.mark.parametrize("calc_mode", SURFACES)
def test_the_real_engine_builds_every_mode_with_every_tile(dll, tmp_path, calc_mode, tile_type):
    state = LatticeState(
        calc_mode=calc_mode, surfaces=SURFACES[calc_mode], nt1=2, nt2=2, nt3=2, tile=TILE_MODELS[tile_type]()
    )
    result = build(dll, state, tmp_path / "build")
    assert result.faces > 1000
    assert result.obj.stat().st_size and result.igs.stat().st_size


def test_the_settings_reach_the_real_engine(dll, tmp_path):
    def size(name, **changes):
        """Return the size of the built lattice along X, Y and Z."""
        obj = build(dll, DISK.model_copy(update=changes), tmp_path / name).obj
        points = [[float(n) for n in line.split()[1:4]] for line in obj.open() if line.startswith("v ")]
        return [max(axis) - min(axis) for axis in zip(*points)]

    short, long = size("short", extrude_length=5.0), size("long", extrude_length=20.0)
    assert long[2] - short[2] == pytest.approx(15, abs=0.5)
    assert long[:2] == pytest.approx(short[:2], abs=0.5)


def test_an_error_from_the_real_engine_is_a_failure(dll, tmp_path):
    with pytest.raises(BuildFailed):
        build(dll, DISK.model_copy(update={"surfaces": ("KnotVas1",)}), tmp_path / "build")


@pytest.mark.parametrize("fake, message", [
    (FakeDll(error="bad surface"), "bad surface"),
    (FakeDll(crash=OSError("access violation")), "crashed: access violation"),
    (FakeDll(obj=None), "did not write"),
    (FakeDll(obj="v 0 0 0\n"), "without faces"),
])
def test_an_unusable_result_is_a_failure(tmp_path, fake, message):
    with pytest.raises(BuildFailed, match=message):
        build(fake, DISK, tmp_path / "build")
    assert build(FakeDll(), DISK, tmp_path / "next").faces == 1


@pytest.mark.parametrize("changes, message", [
    ({"tile": CrossTile(outer_radius=0.1, inner_radius=0.2)}, "inner_radius"),
    ({"surfaces": ()}, "needs 1"),
    ({"calc_mode": "ruling"}, "needs 2"),
    ({"surfaces": ("../../secret",)}, "Unknown surface"),
])
def test_settings_that_cannot_be_built_never_reach_the_engine(tmp_path, changes, message):
    fake = FakeDll()
    with pytest.raises(BuildRefused, match=message):
        build(fake, DISK.model_copy(update=changes), tmp_path / "build")
    assert fake.calls == 0


def test_an_older_build_is_never_overwritten(tmp_path):
    build(FakeDll(), DISK, tmp_path / "build")
    with pytest.raises(FileExistsError):
        build(FakeDll(), DISK, tmp_path / "build")


def test_builds_run_one_at_a_time(tmp_path):
    fake = FakeDll()
    threads = [threading.Thread(target=build, args=(fake, DISK, tmp_path / str(n))) for n in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert (fake.calls, fake.most_running) == (4, 1)
