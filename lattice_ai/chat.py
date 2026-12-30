"""Command-line chat. Run `python -m lattice_ai.chat`."""
import asyncio
import logging
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from mcp import Client

from dll_instance import DllInstance
from lattice_ai.agent import LLMConfig, LLMError, run_turn
from lattice_ai.engine_tools import DllEngine, Engine, register_engine_tools
from lattice_ai.mcp_server import make_server
from lattice_ai.workspace import Workspace, changed

ROOT = Path(__file__).resolve().parent.parent
EXPORTS = ROOT / "last_results" / "chat"


async def chat(engine: Engine) -> None:
    """Read messages until the user sends an empty line or closes the input."""
    config = LLMConfig.from_env()
    workspace = Workspace()
    history: list = []
    print(f"Model: {config.model}. Send an empty line to stop.")
    server = make_server(workspace)
    register_engine_tools(server, workspace, engine)
    async with Client(server) as client:
        while text := _read_line():
            before = workspace.values()
            try:
                turn = await run_turn(config, client, history, text)
                history = turn.history
                print(f"Agent: {turn.reply}")
            except LLMError as error:
                print(f"Error: {error}")
            changes = changed(before, workspace.values())
            print("Changed:", ", ".join(f"{name}={value}" for name, value in changes.items()) or "nothing")


def _read_line() -> str:
    """Return the next message, or an empty string at the end of the input."""
    try:
        return input("You: ").strip()
    except EOFError:
        return ""


if __name__ == "__main__":
    # The model handles refused calls, so the SDK's log line about each one is noise here.
    logging.getLogger("mcp").setLevel(logging.CRITICAL)
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        dll = DllInstance(str(ROOT / "gershon" / "MSDLL64.dll"), emit=lambda *event: None)
        EXPORTS.mkdir(parents=True, exist_ok=True)
        print(f"Exported files go to {EXPORTS}")
        with TemporaryDirectory(dir=EXPORTS) as builds:
            asyncio.run(chat(DllEngine(dll, Path(builds), EXPORTS)))
    except (LLMError, OSError) as error:
        sys.exit(f"Error: {error}")
    except KeyboardInterrupt:
        pass
