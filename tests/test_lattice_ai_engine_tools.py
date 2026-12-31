"""Tests for the build and export tools, driven through a real MCP client."""
import asyncio
import json
from pathlib import Path

import pytest
from mcp import Client
from mcp.server import MCPServer

from dll_instance import DllInstance
from lattice_ai import engine_tools
from lattice_ai.engine import BuildFailed, BuildRefused
from lattice_ai.engine_tools import DllEngine, register_engine_tools
from lattice_ai.state import LatticeState
from lattice_ai.workspace import Workspace

DLL = Path(__file__).resolve().parent.parent / "gershon" / "MSDLL64.dll"
DISK = LatticeState(surfaces=("DiskSimpleSrf",), nt1=2, nt2=2, nt3=2)
OTHER = DISK.model_copy(update={"nt1": 3})


class FakeEngine:
    """An engine whose builds end when the test sets `finish`. A build raises `error` if there is one."""

    def __init__(self, error=None):
        self.built, self.error = None, error
        self.started = []
        self.finish = asyncio.Event()
        self.finish.set()

    async def build(self, state):
        self.started.append(state)
        await self.finish.wait()
        if self.error:
            raise self.error
        self.built = state
        return 12

    async def export(self, file_type, state):
        return self.built and (f"lattice.{file_type}", self.built == state)


def drive(engine, steps, workspace=None):
    """Run `steps(call, workspace)`, where `call` runs one tool and returns its result, or the error text."""
    workspace = workspace or Workspace(DISK)

    async def run():
        server = MCPServer("test", log_level=None)
        register_engine_tools(server, workspace, engine)
        async with Client(server) as client:
            async def call(name, **arguments):
                result = await client.call_tool(name, arguments)
                text = result.content[0].text
                return text if result.is_error else json.loads(text)
            await steps(call, workspace)
    asyncio.run(run())


def test_build_returns_the_face_count_of_the_current_settings():
    engine = FakeEngine()

    async def steps(call, workspace):
        result = await call("build_lattice")
        assert (result["status"], result["faces"]) == ("done", 12)
        workspace.change("ui", "edit", lattice=OTHER)
        await call("build_lattice")
        assert engine.started == [DISK, OTHER]
    drive(engine, steps)


@pytest.mark.parametrize("error, status", [
    (BuildRefused("needs 1 surface"), "rejected"),
    (BuildFailed("needs 1 surface"), "failed"),
])
def test_a_build_without_a_lattice_says_why_and_can_be_repeated(error, status):
    engine = FakeEngine(error)

    async def steps(call, workspace):
        result = await call("build_lattice")
        assert (result["status"], result["faces"], result["message"]) == (status, None, "needs 1 surface")
        assert "no finished build" in await call("export_lattice", file_type="obj")
        engine.error = None
        assert (await call("build_lattice"))["status"] == "done"
    drive(engine, steps)


def test_an_unexpected_error_does_not_block_the_next_build():
    engine = FakeEngine(OSError("disk full"))

    async def steps(call, workspace):
        assert isinstance(await call("build_lattice"), str)
        engine.error = None
        assert (await call("build_lattice"))["status"] == "done"
    drive(engine, steps)


def test_a_long_build_continues_and_the_next_call_returns_its_result(monkeypatch):
    monkeypatch.setattr(engine_tools, "BUILD_WAIT", 0.01)
    engine = FakeEngine()
    engine.finish.clear()

    async def steps(call, workspace):
        assert (await call("build_lattice"))["status"] == "running"
        assert (await call("build_lattice"))["status"] == "running"
        assert "no finished build" in await call("export_lattice", file_type="obj")
        engine.finish.set()
        assert (await call("build_lattice"))["status"] == "done"
        assert engine.started == [DISK]
    drive(engine, steps)


@pytest.mark.parametrize("error, status, reason", [(None, "done", ""), (BuildFailed("It broke."), "failed", "It broke. ")])
def test_a_long_build_is_reported_before_changed_settings_are_built(monkeypatch, error, status, reason):
    monkeypatch.setattr(engine_tools, "BUILD_WAIT", 0.01)
    engine = FakeEngine(error)
    engine.finish.clear()

    async def steps(call, workspace):
        await call("build_lattice")
        workspace.change("ui", "edit", lattice=OTHER)
        result = await call("build_lattice")
        assert result["status"] == "running" and "earlier settings" in result["message"]
        engine.finish.set()
        result = await call("build_lattice")
        assert result["status"] == status
        assert result["message"].startswith(f"{reason}This is the build of earlier settings.")
        assert engine.started == [DISK]
        engine.error = None
        assert await call("build_lattice") == {"status": "done", "faces": 12, "message": None}
        assert engine.started == [DISK, OTHER]
    drive(engine, steps)


def test_a_late_answer_about_one_build_does_not_lose_the_next_build(monkeypatch):
    engine = FakeEngine()
    late, real_wait = asyncio.Event(), asyncio.wait

    async def late_first_wait(tasks, timeout):
        monkeypatch.setattr(asyncio, "wait", real_wait)
        await real_wait(tasks, timeout=timeout)
        await late.wait()

    async def steps(call, workspace):
        monkeypatch.setattr(asyncio, "wait", late_first_wait)
        first = asyncio.create_task(call("build_lattice"))
        while not engine.built:
            await asyncio.sleep(0)
        monkeypatch.setattr(engine_tools, "BUILD_WAIT", 0.01)
        engine.finish.clear()
        workspace.change("ui", "edit", lattice=OTHER)
        assert (await call("build_lattice"))["status"] == "done"
        assert (await call("build_lattice"))["status"] == "running"
        late.set()
        assert (await first)["status"] == "done"
        assert (await call("build_lattice"))["status"] == "running"
        assert engine.started == [DISK, OTHER]
        engine.finish.set()
    drive(engine, steps)


def test_export_warns_only_while_the_settings_differ_from_the_build():
    async def steps(call, workspace):
        await call("build_lattice")
        assert await call("export_lattice", file_type="igs") == {"file_name": "lattice.igs", "warning": None}
        workspace.change("ui", "edit", lattice=OTHER)
        outdated = await call("export_lattice", file_type="obj")
        assert outdated["file_name"] == "lattice.obj" and "offer a new build" in outdated["warning"]
        workspace.undo("ui")
        assert (await call("export_lattice", file_type="obj"))["warning"] is None
    drive(FakeEngine(), steps)


def test_export_refuses_other_file_types():
    async def steps(call, workspace):
        await call("build_lattice")
        assert "file_type" in await call("export_lattice", file_type="stl")
    drive(FakeEngine(), steps)


def test_the_real_engine_keeps_and_exports_only_the_last_good_build(tmp_path):
    engine = DllEngine(DllInstance(str(DLL), emit=lambda *event: None), tmp_path / "builds", tmp_path)

    async def steps(call, workspace):
        await call("build_lattice")
        faces = (await call("build_lattice"))["faces"]
        workspace.change("ui", "edit", lattice=DISK.model_copy(update={"surfaces": ("KnotVas1",)}))
        assert (await call("build_lattice"))["status"] == "failed"
        assert len(list((tmp_path / "builds").iterdir())) == 1
        workspace.undo("ui")
        obj, igs = [(await call("export_lattice", file_type=kind))["file_name"] for kind in ("obj", "igs")]
        assert Path(obj).name == obj
        assert sum(line.startswith("f ") for line in (tmp_path / obj).open()) == faces > 1000
        assert (tmp_path / igs).stat().st_size
    drive(engine, steps)
