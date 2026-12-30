"""Check that a local model calls tools correctly. Run `python check_local_tools.py` while llama-server is running.

Needs only Python, so this one file can be copied to the machine with the model. `--runs 1` is a quick try.
For the full score with the real tools, run `python -m lattice_ai.check`.
"""
import argparse
import json
import statistics
import subprocess
import sys
import urllib.error
import urllib.request

COUNT = {"type": "integer", "minimum": 1, "maximum": 20}
TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "set_parameters",
            "description": "Change lattice settings. Send only the settings that the user asked for.",
            "parameters": {
                "type": "object",
                "properties": {
                    "tile_type": {"type": "string", "enum": ["cross", "diagonal", "cross_diagonal"]},
                    "nt1": COUNT | {"description": "Number of tiles in X"},
                    "nt2": COUNT | {"description": "Number of tiles in Y"},
                    "nt3": COUNT | {"description": "Number of tiles in Z"},
                    "outer_radius": {"type": "number", "description": "Outer radius of the cross tile"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "select_surfaces",
            "description": "Choose the mode and the surfaces to build from.",
            "parameters": {
                "type": "object",
                "properties": {
                    "calc_mode": {"type": "string", "enum": ["extrusion", "revolution", "ruling"]},
                    "surface_ids": {
                        "type": "array",
                        "items": {"type": "string", "enum": ["DiskSimpleSrf", "RuledSrf1", "RuledSrf2"]},
                    },
                },
                "required": ["calc_mode", "surface_ids"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "build_lattice",
            "description": "Build the lattice with the current settings.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
]
SYSTEM = (
    "You control a lattice design program through tools. When the user wants a change, call the tool. "
    "When the message is not about the lattice, answer in one short sentence and call no tools."
)
AFTER_A_TOOL = [
    {"role": "user", "content": "Set the Y tiles to 5"},
    {"role": "assistant", "content": "", "tool_calls": [
        {"id": "call1", "type": "function", "function": {"name": "set_parameters", "arguments": '{"nt2": 5}'}},
    ]},
    {"role": "tool", "tool_call_id": "call1", "content": "Changed nt2 from 1 to 5."},
]


def user(text: str) -> list[dict]:
    """Return a conversation with one user message."""
    return [{"role": "user", "content": text}]


CASES: list[tuple[str, list[dict], list[tuple[str, dict]]]] = [
    ("one number", user("Set the Y tiles to 5"), [("set_parameters", {"nt2": 5})]),
    ("several values", user("Cross tile, 4x4x6, outer radius 0.2"),
     [("set_parameters", {"tile_type": "cross", "nt1": 4, "nt2": 4, "nt3": 6, "outer_radius": 0.2})]),
    ("list of names", user("Rule between RuledSrf1 and RuledSrf2"),
     [("select_surfaces", {"calc_mode": "ruling", "surface_ids": ["RuledSrf1", "RuledSrf2"]})]),
    ("no arguments", user("Build it"), [("build_lattice", {})]),
    ("Hebrew", user("תגדיל את מספר האריחים בציר Y ל-5"), [("set_parameters", {"nt2": 5})]),
    ("no tool needed", user("I love geometry."), []),
    ("answer after a tool", AFTER_A_TOOL, []),
]


def ask(url: str, messages: list[dict]) -> dict:
    """Send one request to the model server and return its answer."""
    body = {"model": "local", "messages": [{"role": "system", "content": SYSTEM}, *messages], "tools": TOOLS}
    request = urllib.request.Request(
        f"{url}/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(request, timeout=300) as response:
        return json.load(response)


def problem(message: dict, expected: list[tuple[str, dict]]) -> str | None:
    """Return what is wrong with the model's message, or None if it is right."""
    calls = []
    for call in message.get("tool_calls") or []:
        name, arguments = call["function"]["name"], call["function"]["arguments"]
        try:
            calls.append((name, json.loads(arguments or "{}")))
        except json.JSONDecodeError:
            return f"{name} got arguments that are not JSON: {arguments}"
    if calls != expected:
        return f"expected {expected or 'no call'}, got {calls or 'no call'}"
    if not calls and not (message.get("content") or "").strip():
        return "the reply is empty"
    return None


def gpu_memory() -> str:
    """Return the memory in use on the NVIDIA card, or 'unknown' without one."""
    try:
        query = ["nvidia-smi", "--query-gpu=memory.used,memory.total", "--format=csv,noheader"]
        return subprocess.run(query, capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return "unknown"


def main() -> int:
    """Run every case and print the score, the speed and the memory."""
    parser = argparse.ArgumentParser(description="Check that a local model calls tools correctly.")
    parser.add_argument("--url", default="http://127.0.0.1:8099/v1")
    parser.add_argument("--runs", type=int, default=5, help="runs per case")
    options = parser.parse_args()
    passed, speeds, model = 0, [], ""
    for name, messages, expected in CASES:
        problems = []
        for _ in range(options.runs):
            try:
                answer = ask(options.url, messages)
            except urllib.error.HTTPError as error:
                problems.append(f"server error {error.code}: {error.read().decode(errors='replace')[:200]}")
                continue
            except OSError as error:
                sys.exit(f"Cannot reach the model server at {options.url}: {error}")
            model = answer.get("model", model)
            if "timings" in answer:
                speeds.append(answer["timings"]["predicted_per_second"])
            wrong = problem(answer["choices"][0]["message"], expected)
            if wrong:
                problems.append(wrong)
        right = options.runs - len(problems)
        passed += right
        print(f"{'pass' if not problems else 'FAIL'} {right}/{options.runs} {name}", flush=True)
        for wrong in dict.fromkeys(problems):
            print(f"     {wrong}", flush=True)
    total = len(CASES) * options.runs
    speed = f"{statistics.median(speeds):.0f} tokens per second" if speeds else "speed unknown"
    print(f"\n{model}: {passed}/{total} ({passed / total:.0%}), {speed}, graphics memory in use: {gpu_memory()}")
    return 0 if passed == total else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
