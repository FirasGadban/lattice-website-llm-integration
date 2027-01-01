"""Agent loop: lets any OpenAI-compatible model use the MCP tools."""
import json
import math
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import openai
from dotenv import load_dotenv
from mcp import Client

from lattice_ai.workspace import HISTORY_LIMIT

ENV_FILE = Path(__file__).resolve().parent.parent / ".env.local"
MAX_ROUNDS = 10
MAX_TURNS = 20
MAX_RETRIES = 1
OUT_OF_ROUNDS = "I stopped because this request took too many steps. Some of the changes may already be applied."
NO_REPLY = "The model finished without a reply."

SYSTEM_PROMPT = """You control a lattice design program through tools.

Current settings: {state}
Latest actions, oldest first ("ui" is the user, "llm" is you): {history}

Rules:
- When the user wants a change, call the tool. A question such as "can we increase it?" is a request to act.
- When the user gives no amount, choose a moderate step yourself. Do not ask for one.
- Put all the lattice settings that the user asked for into one set_parameters call. When the user names surfaces, use one
  select_surfaces call instead, with the other settings in it. If the call is refused, or part of the request is not allowed,
  do not apply the rest. Explain and stop.
- When the user names only a mode, change it with set_parameters and choose no surface.
- Change only what the user asked for.
- Send the user's exact values to the tool, even when they look wrong or are out of range. The tool checks them. Never correct,
  swap or limit them yourself. When a tool refuses a value, do not try a different one. Say why and offer the nearest allowed value.
- Use undo, redo and reset for those requests. Do not set the old values yourself.
- Say that something changed only after a tool result confirms it.
- When the message is not about the lattice or the viewer, answer in one short sentence and call no tools.
- Reply briefly, in the user's language."""


class LLMError(Exception):
    """The model could not answer. The message is safe to show to the user."""


class ModelOffline(LLMError):
    """The model server cannot be used now. The message is for the developer."""


class RateLimited(LLMError):
    """The model server refuses requests for now. Free models do this often."""


@dataclass(frozen=True)
class LLMConfig:
    """Where the model is and how to reach it."""

    base_url: str
    model: str
    api_key: str = field(repr=False)
    timeout: float = 60.0

    @classmethod
    def from_env(cls) -> "LLMConfig":
        """Read the LLM_* variables from the environment and .env.local."""
        load_dotenv(ENV_FILE)
        api_key = os.environ.get("LLM_API_KEY")
        if not api_key:
            raise LLMError(f"LLM_API_KEY is not set. Add it to {ENV_FILE.name}. Use 'none' for a local server.")
        try:
            timeout = float(os.environ.get("LLM_TIMEOUT", "60"))
        except ValueError:
            timeout = 0
        if not 0 < timeout < math.inf:
            raise LLMError("LLM_TIMEOUT must be a number of seconds above 0.")
        return cls(
            base_url=os.environ.get("LLM_BASE_URL", "https://openrouter.ai/api/v1"),
            model=os.environ.get("LLM_MODEL", "nvidia/nemotron-3.5-lightning:free"),
            api_key=api_key,
            timeout=timeout,
        )


@dataclass(frozen=True)
class Turn:
    """The model's reply and the conversation including this turn."""

    reply: str
    history: list[dict[str, Any]]


async def run_turn(config: LLMConfig, client: Client, history: list[dict[str, Any]], text: str) -> Turn:
    """Send one user message, run the tool calls that the model asks for, and return its reply.

    Raises LLMError if the model fails. Tool calls that ran before the failure stay applied.
    """
    system = {"role": "system", "content": await _system_prompt(client)}
    tools = await _openai_tools(client)
    if history:
        text = await _user_changes(client) + text
    messages = [*_recent(history), {"role": "user", "content": text}]
    async with openai.AsyncOpenAI(
        base_url=config.base_url, api_key=config.api_key, timeout=config.timeout, max_retries=MAX_RETRIES
    ) as llm:
        for round_number in range(1, MAX_ROUNDS + 1):
            # The last round allows no tools, so the model has to tell the user what it did.
            tool_choice = "none" if round_number == MAX_ROUNDS else "auto"
            answer = await _ask(llm, config, [system, *messages], tools, tool_choice)
            if not answer.tool_calls:
                answer.content = answer.content or NO_REPLY
            message = _encodable(answer.model_dump(exclude_none=True))
            messages.append(message)
            if not message.get("tool_calls"):
                return Turn(message["content"], messages)
            for call in message["tool_calls"]:
                result = await _run_tool(client, call["function"]["name"], call["function"]["arguments"])
                messages.append({"role": "tool", "tool_call_id": call["id"], "content": result})
    messages.append({"role": "assistant", "content": OUT_OF_ROUNDS})
    return Turn(OUT_OF_ROUNDS, messages)


def _encodable(message: Any) -> Any:
    """Replace half emojis, which some models send. They can be neither stored nor sent."""
    return json.loads(json.dumps(message, ensure_ascii=False).encode(errors="replace"))


def _recent(history: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Return the last MAX_TURNS turns. A turn is never cut, because each tool result needs its tool call."""
    starts = [index for index, message in enumerate(history) if message["role"] == "user"]
    return history[starts[-MAX_TURNS]:] if len(starts) > MAX_TURNS else history


async def _system_prompt(client: Client) -> str:
    """Return the system prompt with the current settings and the latest actions in it."""
    state = await client.call_tool("get_state", {})
    history = await client.call_tool("get_history", {})
    return SYSTEM_PROMPT.format(state=_text(state), history=_text(history) or "none")


async def _user_changes(client: Client) -> str:
    """Return a note with the current settings that the user set after the model did, or nothing.

    Models trust the conversation more than the system prompt, so they would go on with their own older values.
    """
    names: set[str] = set()
    for action in (await client.call_tool("get_history", {"limit": HISTORY_LIMIT})).structured_content["result"]:
        if action["source"] == "ui":
            names.update(action["changes"])
        else:
            names.difference_update(action["changes"])
    state = (await client.call_tool("get_state", {})).structured_content
    current = state["lattice"] | state["lattice"]["tile"] | state["viewer"]
    changes = {name: value for name, value in current.items() if name in names}
    return f"(On the page I have set: {json.dumps(changes)})\n" if changes else ""


async def _openai_tools(client: Client) -> list[dict[str, Any]]:
    """Return the server's tools in the OpenAI function format."""
    return [
        {
            "type": "function",
            "function": {"name": tool.name, "description": tool.description, "parameters": _limits_as_text(tool.input_schema)},
        }
        for tool in (await client.list_tools()).tools
    ]


def _limits_as_text(schema: Any) -> Any:
    """Move number limits into the descriptions. The tools still check them.

    llama.cpp stops the model from writing a number outside the limits, so a request for 50 becomes 5 and no tool refuses it.
    """
    if isinstance(schema, list):
        return [_limits_as_text(item) for item in schema]
    if not isinstance(schema, dict):
        return schema
    schema = {key: _limits_as_text(value) for key, value in schema.items()}
    if schema.get("type") in ("integer", "number") and "minimum" in schema and "maximum" in schema:
        limits = f"Allowed: {schema.pop('minimum')} to {schema.pop('maximum')}."
        schema["description"] = f"{schema.get('description', '')} {limits}".strip()
    return schema


async def _run_tool(client: Client, name: str, arguments: str) -> str:
    """Run one tool call and return the text for the model. Errors are text too, so the model can correct itself."""
    try:
        parsed = _encodable(json.loads(arguments or "{}"))
    except json.JSONDecodeError as error:
        return f"Error: the arguments are not valid JSON ({error})."
    if not isinstance(parsed, dict):
        return "Error: the arguments must be a JSON object."
    result = await client.call_tool(name, parsed)
    return f"Error: {_text(result)}" if result.is_error else _text(result)


def _text(result: Any) -> str:
    """Return the text content of a tool result."""
    return "\n".join(part.text for part in result.content if part.type == "text")


async def _ask(llm: openai.AsyncOpenAI, config: LLMConfig, messages: list, tools: list, tool_choice: str) -> Any:
    """Request one completion and turn every failure into a one-line LLMError."""
    try:
        completion = await llm.chat.completions.create(
            model=config.model, messages=messages, tools=tools, tool_choice=tool_choice
        )
    except openai.AuthenticationError as error:
        raise ModelOffline("The model server rejected the API key. Check LLM_API_KEY.") from error
    except openai.RateLimitError as error:
        raise RateLimited("The model server is limiting requests. Wait a minute and try again.") from error
    except openai.APITimeoutError as error:
        raise LLMError(f"The model did not answer within {config.timeout:g} seconds.") from error
    except openai.APIConnectionError as error:
        raise ModelOffline("Cannot reach the model server. Check LLM_BASE_URL.") from error
    except openai.APIStatusError as error:
        raise ModelOffline(f"The model server returned error {error.status_code} for model {config.model}.") from error
    if not getattr(completion, "choices", None):
        raise LLMError("The model server sent no usable answer. Check LLM_BASE_URL, or try again.")
    return completion.choices[0].message
