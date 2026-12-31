"""Tests for the agent loop against a small local server that speaks the OpenAI protocol."""
import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from mcp import Client

from lattice_ai.agent import MAX_ROUNDS, MAX_TURNS, NO_REPLY, OUT_OF_ROUNDS, LLMConfig, LLMError, run_turn
from lattice_ai.chat import chat
from lattice_ai.check import PretendEngine, run_case, run_case_patiently
from lattice_ai.mcp_server import make_server
from lattice_ai.state import LatticeState
from lattice_ai.workspace import Workspace


def says(text):
    return {"role": "assistant", "content": text}


def calls(name, arguments):
    function = {"name": name, "arguments": arguments if isinstance(arguments, str) else json.dumps(arguments)}
    return {"role": "assistant", "content": None, "tool_calls": [{"id": "c1", "type": "function", "function": function}]}


@pytest.fixture
def model():
    """A fake model. Put its answers in `answers`; an integer is an HTTP error, a string is a web page, and a function is called for its answer. `requests` holds what it received."""
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            fake.requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            answer = fake.answers.pop(0) if len(fake.answers) > 1 else fake.answers[0]
            answer = answer() if callable(answer) else answer
            failed = isinstance(answer, int)
            body = {"error": {"message": "secret-key"}} if failed else {
                "id": "1", "object": "chat.completion", "created": 0, "model": "fake",
                "choices": [{"index": 0, "finish_reason": "stop", "message": answer}] if answer else []}
            self.send_response(answer if failed else 200)
            page = isinstance(answer, str)
            self.send_header("Content-Type", "text/html" if page else "application/json")
            self.end_headers()
            self.wfile.write(answer.encode() if page else json.dumps(body).encode())

        def log_message(self, *args):
            pass

    fake = HTTPServer(("127.0.0.1", 0), Handler)
    fake.answers, fake.requests = [], []
    threading.Thread(target=fake.serve_forever, daemon=True).start()
    yield fake
    fake.shutdown()
    fake.server_close()


def config_for(model):
    return LLMConfig(f"http://127.0.0.1:{model.server_port}/v1", "fake", "secret-key", timeout=10)


def send(model, text="hi", workspace=None, history=()):
    async def run():
        async with Client(make_server(workspace or Workspace())) as client:
            try:
                return await run_turn(config_for(model), client, list(history), text)
            except LLMError as error:
                return error
    result = asyncio.run(run())
    if isinstance(result, LLMError):
        raise result
    return result


def test_tool_call_changes_the_state_and_the_model_sees_the_result(model):
    workspace = Workspace()
    model.answers = [calls("set_parameters", {"changes": {"nt2": 4}}), says("Done.")]
    assert send(model, "more tiles in Y", workspace).reply == "Done."
    assert workspace.lattice == LatticeState(nt2=4)
    assert json.loads(model.requests[1]["messages"][-1]["content"])["changed"] == {"nt2": 4}


def test_half_an_emoji_in_an_answer_is_replaced(model):
    model.answers = [calls("bad\ud83d", {}), calls("set_parameters", {"changes": {"\ud83d": 1}}), says("Done \ud83d") | {"reasoning": "\ud83d"}]
    turn = send(model)
    assert (turn.reply, turn.history[-1]["reasoning"]) == ("Done ?", "?")
    assert "bad?" in turn.history[2]["content"]
    assert turn.history[4]["content"].startswith("Error")


def test_text_answer_changes_nothing(model):
    workspace = Workspace()
    model.answers = [says("Me too.")]
    assert send(model, "I love geometry", workspace).reply == "Me too."
    assert workspace == Workspace()


def test_model_receives_the_tools_the_settings_and_the_latest_actions(model):
    model.answers = [says("ok")]
    workspace = Workspace()
    workspace.change("ui", "edit", lattice=LatticeState(nt1=7))
    send(model, workspace=workspace)
    request = model.requests[0]
    names = {tool["function"]["name"] for tool in request["tools"]}
    assert names == {"get_state", "set_parameters", "set_viewer", "get_history", "undo", "redo", "reset"}
    prompt = request["messages"][0]["content"].replace(" ", "")
    assert '"nt1":7' in prompt, "the current settings"
    assert '"nt1":[1,7]' in prompt, "what the user changed outside the chat"


def test_local_servers_cannot_force_a_different_value_or_a_second_call(model):
    model.answers = [says("ok")]
    send(model)
    tools = {tool["function"]["name"]: tool["function"]["parameters"] for tool in model.requests[0]["tools"]}
    assert '"minimum"' not in json.dumps(tools) and '"maximum"' not in json.dumps(tools)
    fields = tools["set_parameters"]["$defs"]["LatticeChange"]["properties"]
    assert "Allowed: 1 to 10." in json.dumps(fields["nt1"])
    order = list(fields)
    spoken = ["extrude_length", "tile_type", "nt1", "nt3", "outer_radius", "g2"]
    assert sorted(spoken, key=order.index) == spoken


def test_next_turn_includes_the_conversation(model):
    model.answers = [says("first answer"), says("second answer")]
    first = send(model, "first")
    send(model, "second", history=first.history)
    sent = [message["content"] for message in model.requests[1]["messages"][1:]]
    assert sent == ["first", "first answer", "second"]


def test_next_message_says_what_the_user_set_after_the_model(model):
    workspace = Workspace()
    model.answers = [calls("set_parameters", {"changes": {"nt1": 2, "nt2": 3}}), says("Done.")]
    history = send(model, "more tiles", workspace).history
    workspace.change("ui", "edit", lattice=workspace.lattice.model_copy(update={"nt2": 5}))
    workspace.change("ui", "edit", lattice=workspace.lattice.model_copy(update={"nt2": 8}))
    history = send(model, "half of that in Y", workspace, history).history
    assert model.requests[-1]["messages"][-1]["content"] == '(On the page I have set: {"nt2": 8})\nhalf of that in Y'
    workspace.change("llm", "set_parameters", lattice=workspace.lattice.model_copy(update={"nt2": 4}))
    send(model, "thanks", workspace, history)
    assert model.requests[-1]["messages"][-1]["content"] == "thanks"


def test_the_note_keeps_old_changes_and_drops_the_sizes_of_other_tiles(model):
    workspace = Workspace()
    model.answers = [calls("set_parameters", {"changes": {"nt1": 2}}), says("Done.")]
    history = send(model, "more tiles", workspace).history
    sizes = LatticeState(nt1=7, tile={"tile_type": "diagonal", "center_size": 0.4})
    for lattice in (sizes, LatticeState(nt1=7, tile={"tile_type": "cross", "outer_radius": 0.2})):
        workspace.change("ui", "edit", lattice=lattice)
    for shininess in range(12):
        workspace.change("ui", "edit", viewer=workspace.viewer.model_copy(update={"shininess": shininess}))
    workspace.change("llm", "set_parameters", lattice=workspace.lattice.model_copy(update={"nt2": 4}))
    send(model, "more in X", workspace, history)
    note = model.requests[-1]["messages"][-1]["content"]
    assert '"nt1": 7' in note and '"tile_type": "cross"' in note
    assert "center_size" not in note and "nt2" not in note


def test_long_conversation_keeps_only_the_latest_whole_turns(model):
    turn = [{"role": "user", "content": "change"}, calls("get_state", {}),
            {"role": "tool", "tool_call_id": "c1", "content": "{}"}, says("done")]
    model.answers = [says("ok")]
    send(model, "new", history=turn * (MAX_TURNS + 5))
    sent = model.requests[0]["messages"][1:]
    assert len(sent) == len(turn) * MAX_TURNS + 1
    assert sent[0]["role"] == "user"


def test_answer_without_text_still_gives_a_reply(model):
    model.answers = [says(None)]
    turn = send(model)
    assert turn.reply == turn.history[-1]["content"] == NO_REPLY


@pytest.mark.parametrize("name, arguments, reason", [
    ("set_parameters", "{not json", "not valid JSON"),
    ("set_parameters", "[1]", "JSON object"),
    ("set_parameters", {"changes": {"nt1": 50}}, "nt1"),
    ("set_parameters", {"changes": {"g2": 2.5}}, "end_arm_size"),
    ("delete_everything", {}, "delete_everything"),
])
def test_bad_call_changes_nothing_and_the_model_learns_why(model, name, arguments, reason):
    workspace = Workspace()
    model.answers = [calls(name, arguments), says("Sorry.")]
    assert send(model, workspace=workspace).reply == "Sorry."
    result = model.requests[1]["messages"][-1]["content"]
    assert result.startswith("Error") and reason in result
    assert workspace == Workspace()


def test_loop_stops_after_the_round_limit(model):
    model.answers = [calls("get_state", {})]
    turn = send(model)
    assert (turn.reply, len(model.requests)) == (OUT_OF_ROUNDS, MAX_ROUNDS)
    assert turn.history[-1] == says(OUT_OF_ROUNDS)


def test_last_round_makes_the_model_answer_instead_of_calling_tools(model):
    model.answers = [calls("get_state", {})] * (MAX_ROUNDS - 1) + [says("I set four tiles.")]
    assert send(model).reply == "I set four tiles."
    choices = [request["tool_choice"] for request in model.requests]
    assert choices == ["auto"] * (MAX_ROUNDS - 1) + ["none"]


@pytest.mark.parametrize("answer, reason", [
    (401, "API key"), (429, "limiting"), (404, "404"), (500, "500"), ({}, "no usable answer"), ("<html>", "LLM_BASE_URL"),
])
def test_server_failure_is_one_clear_line_without_the_key(model, answer, reason):
    model.answers = [answer]
    with pytest.raises(LLMError, match=reason) as error:
        send(model)
    assert "\n" not in str(error.value) and "secret-key" not in str(error.value)


def test_unreachable_server_is_reported(model):
    model.shutdown()
    model.server_close()
    with pytest.raises(LLMError, match="Cannot reach"):
        send(model)


def test_check_counts_a_server_failure_as_a_failed_case(model):
    model.answers = [401]
    result = asyncio.run(run_case(config_for(model), ["I love geometry."]))
    assert result.changes is None and "API key" in result.reply


def test_check_waits_when_the_server_limits_requests(model, monkeypatch):
    monkeypatch.setattr("lattice_ai.check.RATE_LIMIT_WAITS", (0, 0))
    model.answers = [429, 429, says("Me too.")]
    result = asyncio.run(run_case_patiently(config_for(model), ["I love geometry."]))
    assert result.changes == {} and result.reply == "Me too."


def test_check_reports_builds_and_exports_next_to_the_settings(model):
    model.answers = [
        calls("set_parameters", {"changes": {"nt2": 4}}), calls("build_lattice", {}),
        calls("export_lattice", {"file_type": "obj"}), says("Done."),
    ]
    result = asyncio.run(run_case(config_for(model), ["Four tiles in Y, build it and export it as OBJ"]))
    assert result.changes == {"nt2": 4, "engine": ["build", "obj"]}

    model.answers = [calls("build_lattice", {}), calls("set_parameters", {"changes": {"nt2": 4}}), says("Done.")]
    result = asyncio.run(run_case(config_for(model), ["Four tiles in Y, and build it"]))
    assert result.changes == {"nt2": 4, "engine": ["build"], "outdated": True}


def test_chat_builds_and_exports(model, monkeypatch):
    lines = iter(["Build it and export it as IGS", ""])
    monkeypatch.setattr("builtins.input", lambda prompt: next(lines))
    monkeypatch.setattr(LLMConfig, "from_env", lambda: config_for(model))
    model.answers = [calls("build_lattice", {}), calls("export_lattice", {"file_type": "igs"}), says("Done.")]
    engine = PretendEngine()
    asyncio.run(chat(engine))
    assert engine.used == ["build", "igs"]


def test_chat_keeps_the_conversation_and_prints_what_changed(model, monkeypatch, capsys):
    lines = iter(["Four tiles in Y", "Thanks", ""])
    monkeypatch.setattr("builtins.input", lambda prompt: next(lines))
    monkeypatch.setattr(LLMConfig, "from_env", lambda: config_for(model))
    model.answers = [calls("set_parameters", {"changes": {"nt2": 4}}), says("Done."), 401]
    asyncio.run(chat(PretendEngine()))
    printed = capsys.readouterr().out
    assert "Agent: Done.\nChanged: nt2=4\n" in printed
    assert "Error: The model server rejected the API key. Check LLM_API_KEY.\nChanged: nothing\n" in printed
    assert "Four tiles in Y" in json.dumps(model.requests[2])


def test_config_hides_the_key_and_requires_it(monkeypatch, tmp_path):
    monkeypatch.setattr("lattice_ai.agent.ENV_FILE", tmp_path / ".env.local")
    monkeypatch.setenv("LLM_API_KEY", "secret-key")
    assert "secret-key" not in repr(LLMConfig.from_env())
    for timeout in ("60s", "0", "-5", "nan", "inf"):
        monkeypatch.setenv("LLM_TIMEOUT", timeout)
        with pytest.raises(LLMError, match="LLM_TIMEOUT"):
            LLMConfig.from_env()
    monkeypatch.delenv("LLM_API_KEY")
    with pytest.raises(LLMError, match="LLM_API_KEY"):
        LLMConfig.from_env()
