"""Command-line chat. Run `python -m lattice_ai.chat`."""
import asyncio
import logging
import sys

from mcp import Client

from lattice_ai.agent import LLMConfig, LLMError, run_turn
from lattice_ai.mcp_server import make_server
from lattice_ai.surface_tools import register_surface_tools
from lattice_ai.workspace import Workspace, changed


async def chat() -> None:
    """Read messages until the user sends an empty line or closes the input."""
    config = LLMConfig.from_env()
    workspace = Workspace()
    server = make_server(workspace)
    register_surface_tools(server, workspace)
    history: list = []
    print(f"Model: {config.model}. Send an empty line to stop.")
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
        asyncio.run(chat())
    except LLMError as error:
        sys.exit(f"Error: {error}")
    except KeyboardInterrupt:
        pass
