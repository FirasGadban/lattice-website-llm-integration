"""Tests for the chat events, driven through real Socket.IO clients. They need no engine.

The last test asks the real model from .env.local. It runs only when LLM_LIVE is set.
"""
import base64
import os
import sqlite3
import threading
import time

import pytest
from flask import Flask
from flask_socketio import SocketIO
from socketio import packet
from test_lattice_ai_agent import calls, config_for, model, says  # noqa: F401 (model is a fixture)

from lattice_ai.agent import LLMConfig
from lattice_ai.engine import SURFACES
from lattice_ai.web import MAX_MESSAGE_LENGTH, MAX_RUNNING, OFFLINE, register_chat
from lattice_ai.workspace import Workspace

DEFAULTS = Workspace().values() | {"surfaces": []}


class Tab:
    """One browser tab."""

    def __init__(self, site, workspace_id=None, timeout=10):
        self.site, self.client = site, site.test_client(site.app)
        self.timeout = timeout
        self.seen = []
        self.answered = 0
        self.emit("workspace_open", {"workspace_id": workspace_id})
        self.opened = self.wait_for("workspace_opened")
        self.id = self.opened.get("workspace_id")

    def emit(self, event, data):
        return self.client.emit(event, data, callback=True)

    def edit(self, **changes):
        return self.emit("ui_action", {"type": "set_fields", "changes": changes})

    def say(self, text, conversation_id=None, message_id="m1", **changes):
        """Send a message with the settings on the server, except for `changes`."""
        return self.emit("chat_message", {
            "conversation_id": conversation_id, "message_id": message_id, "text": text,
            "settings": self.settings() | changes})

    def events(self, name, event_type=None):
        self.seen += [(message["name"], (message["args"] or [{}])[0]) for message in self.client.get_received()]
        return [data for seen, data in self.seen if seen == name and event_type in (None, data.get("type"))]

    def wait_for(self, name, *event_types, count=1):
        """Return the payload of the `count`th event of this kind."""
        deadline = time.monotonic() + self.timeout
        while time.monotonic() < deadline:
            found = [data for data in self.events(name) if not event_types or data["type"] in event_types]
            if len(found) >= count:
                return found[count - 1]
            time.sleep(0.01)
        raise AssertionError(f"{name} {event_types} did not arrive. Received: {self.seen}")

    def answer(self, request, answer, count=1):
        """Answer the server's `count`th build_request or export_request, as the page does."""
        self.wait_for(request, count=count)
        self.answered += 1  # the test client hides the ID of a request, but they count up from 1
        ack = packet.Packet(packet.ACK, data=[answer], id=self.answered)
        self.site.server._handle_eio_message(self.client.eio_sid, ack.encode())

    def ended(self, count=1):
        return self.wait_for("chat_event", "done", "error", count=count)

    def settings(self):
        """Return the settings that the server has for this tab."""
        return Tab(self.site, self.id).opened["settings"]


def make_site(config, folder):
    app = Flask("test")
    app.config["SECRET_KEY"] = "test"
    site = SocketIO(app, async_mode="threading")
    site.app = app
    register_chat(site, config, folder / "llm_data" / "lattice.db")
    return site


@pytest.fixture
def open_tab(model, tmp_path):  # noqa: F811
    """Return a function that opens a tab. With `restarted`, the server has forgotten everything that is not stored."""
    sites = []

    def open_one(workspace_id=None, restarted=False):
        if restarted or not sites:
            sites.append(make_site(config_for(model), tmp_path))
        return Tab(sites[-1], workspace_id)
    return open_one


def test_a_chat_message_moves_the_control_in_the_page(open_tab, model):  # noqa: F811
    model.answers = [calls("set_parameters", {"changes": {"nt2": 4}}), says("Four tiles in Y.")]
    tab = open_tab()
    assert tab.say("Put more tiles in Y") == {}
    done = tab.ended()
    assert (done["text"], done["cancelled"], done["message_id"]) == ("Four tiles in Y.", False, "m1")
    assert tab.events("workspace_state_patch") == [{"changes": {"nt2": 4}}]
    assert tab.events("chat_event", "action")[0]["changes"] == [{"field": "nt2", "from": 1, "to": 4}]
    assert [event["type"] for event in tab.events("chat_event")] == ["status", "action", "done"]


def test_the_model_sees_what_the_user_changed_before_the_message(open_tab, model):  # noqa: F811
    model.answers = [says("Hello.")]
    tab = open_tab()
    assert tab.edit(nt2=8) == {}
    tab.say("half of that", nt2=8, g1=2.5)
    tab.ended()
    system = model.requests[0]["messages"][0]["content"]
    assert '"nt2":8' in system.replace(" ", "") and '"g1":2.5' in system.replace(" ", "")
    assert '"source":"ui"' in system.replace(" ", "")
    assert tab.events("workspace_state_patch") == []  # the page already has its own values


def test_the_page_can_hold_a_combination_that_the_chat_may_not_set(open_tab):
    tab = open_tab()
    assert tab.edit(end_arm_size=0.5, g1=2.5) == {}
    assert tab.settings()["g1"] == 2.5


@pytest.mark.parametrize(("changes", "name"), [
    ({"nt1": 2.5}, "nt1"), ({"background_color": "#ff"}, "background_color"), ({"surfaces": ["../secret"]}, "surfaces"),
    ({"inner_radius": 0.1}, "inner_radius"), ({"path": "x"}, "path"),
])
def test_a_wrong_value_from_the_page_is_named_and_changes_nothing(open_tab, model, changes, name):  # noqa: F811
    tab = open_tab()
    assert name in tab.edit(**{"nt2": 5} | changes)["error"]
    assert name in tab.say("hi", **{"nt2": 5} | changes)["error"]
    assert tab.settings() == DEFAULTS and model.requests == []


@pytest.mark.parametrize("payload", [None, "text", [1], {}, {"type": "reset"}])
def test_a_malformed_payload_gets_an_error(open_tab, payload):
    tab = open_tab()
    assert tab.emit("ui_action", payload)["error"]
    assert tab.emit("chat_message", payload)["error"]
    assert tab.emit("chat_cancel", payload)["error"]


@pytest.mark.parametrize("call", [
    calls("set_parameters", {"changes": {"nt2": 2}}), calls("undo", {}), calls("reset", {"scope": "all"}),
    calls("set_parameters", {"changes": {"tile_type": "cross"}}),
])
def test_a_value_that_the_user_sets_during_a_turn_stays(open_tab, model, call):  # noqa: F811
    tab = open_tab()

    def user_moves_two_sliders():
        assert tab.edit(nt2=9, center_size=0.4) == {}
        return call
    model.answers = [user_moves_two_sliders, says("You changed it.")]
    tab.say("two tiles in Y")
    tab.ended()
    assert (tab.settings()["nt2"], tab.settings()["center_size"]) == (9, 0.4)
    assert "Nothing was changed. The user has just set" in model.requests[1]["messages"][-1]["content"]

    # The next message may change it again.
    model.answers = [calls("set_parameters", {"changes": {"nt2": 3}}), says("Done.")]
    tab.say("now three", tab.ended()["conversation_id"], "m2", nt2=9, center_size=0.4)
    tab.ended(count=2)
    assert tab.settings()["nt2"] == 3


def test_one_turn_runs_at_a_time_and_a_repeated_message_runs_once(open_tab, model):  # noqa: F811
    release = threading.Event()
    model.answers = [lambda: release.wait(10) and says("First.")]
    tab = open_tab()
    tab.say("one")
    assert "still working" in tab.say("two", message_id="m2")["error"]
    assert tab.say("one") == {}
    release.set()
    conversation = tab.ended()["conversation_id"]
    assert tab.say("one", conversation) == {}
    assert len(model.requests) == 1


def test_the_whole_site_runs_a_few_turns_at_a_time(open_tab, model):  # noqa: F811
    release = threading.Event()
    model.answers = [lambda: release.wait(10) and says("Done.")]
    tabs = [open_tab() for _ in range(MAX_RUNNING + 1)]
    answers = [tab.say("hi") for tab in tabs]
    assert answers[:-1] == [{}] * MAX_RUNNING
    assert "busy with other visitors" in answers[-1]["error"]
    release.set()
    for tab in tabs[:-1]:
        tab.ended()
    assert tabs[-1].say("hi", message_id="m2") == {}
    assert tabs[-1].ended()["text"] == "Done."


def test_a_message_longer_than_the_message_box_allows_is_refused(open_tab, model):  # noqa: F811
    model.answers = [says("Long.")]
    tab = open_tab()
    assert "text" in tab.say("a" * (MAX_MESSAGE_LENGTH + 1))["error"]
    assert tab.say("a" * MAX_MESSAGE_LENGTH) == {}
    tab.ended()


def test_cancel_stops_the_turn_and_keeps_what_was_done(open_tab, model):  # noqa: F811
    release = threading.Event()
    model.answers = [calls("set_parameters", {"changes": {"nt2": 4}}), lambda: release.wait(10) and says("Late.")]
    tab = open_tab()
    tab.say("four tiles in Y")
    conversation = tab.wait_for("chat_event", "action")["conversation_id"]
    tab.emit("chat_cancel", {"conversation_id": "another"})
    assert tab.events("chat_event", "done") == []
    tab.emit("chat_cancel", {"conversation_id": conversation})
    done = tab.ended()
    release.set()
    assert (done["cancelled"], done["text"], tab.settings()["nt2"]) == (True, "", 4)
    model.answers = [says("Still here.")]
    tab.say("hello?", conversation, "m2", nt2=4)
    assert tab.ended(count=2)["text"] == "Still here."


def test_a_cancel_right_after_the_message_is_not_lost(open_tab, model):  # noqa: F811
    release = threading.Event()
    model.answers = [lambda: release.wait(10) and says("Late.")]
    tab = open_tab()
    tab.say("hi")
    tab.emit("chat_cancel", {"conversation_id": tab.wait_for("chat_event", "status")["conversation_id"]})
    assert tab.ended()["cancelled"]
    release.set()


def test_a_model_failure_reaches_the_user_and_the_next_message_works(open_tab, model):  # noqa: F811
    model.answers = [429]
    tab = open_tab()
    tab.say("hi")
    error = tab.ended()
    assert (error["type"], "limiting requests" in error["message"]) == ("error", True)
    model.answers = [says("Hello.")]
    tab.say("try again", error["conversation_id"], "m2")
    assert tab.ended(count=2)["text"] == "Hello."
    _, first, note, second = model.requests[-1]["messages"]
    assert (first["content"], "did not finish" in note["content"], second["content"]) == ("hi", True, "try again")


@pytest.mark.parametrize(("status", "kind"), [
    (401, "AuthenticationError"), (402, "APIStatusError"), (500, "InternalServerError")])
def test_an_offline_model_gives_the_user_a_clear_message_and_the_log_the_kind_of_error(open_tab, model, caplog, status, kind):  # noqa: F811
    model.answers = [status]
    tab = open_tab()
    tab.say("hi")
    assert tab.ended()["message"] == OFFLINE
    [failure] = [record.getMessage() for record in caplog.records if "a turn failed" in record.getMessage()]
    assert failure == f"[CHAT] a turn failed: {kind}"


@pytest.mark.parametrize("restarted", [False, True])
def test_settings_history_and_conversation_return_after_a_reload(open_tab, model, restarted):  # noqa: F811
    model.answers = [calls("set_parameters", {"changes": {"tile_type": "cross", "nt2": 4}}), says("Done.")]
    tab = open_tab()
    tab.say("four cross tiles in Y")
    conversation = tab.ended()["conversation_id"]
    tab.client.disconnect()

    again = open_tab(tab.id, restarted)
    assert (again.id, again.opened["conversation_id"], again.opened["settings"]["nt2"]) == (tab.id, conversation, 4)
    [turn] = again.opened["turns"]
    assert (turn["id"], turn["ask"], turn["reply"], turn["status"]) == ("m1", "four cross tiles in Y", "Done.", "done")
    assert {"field": "nt2", "from": 1, "to": 4} in turn["changes"]

    model.answers = [says("Four.")]
    again.say("how many?", conversation, "m2")
    again.ended()
    assert "four cross tiles in Y" in [message.get("content") for message in model.requests[-1]["messages"]]
    assert again.emit("ui_action", {"type": "undo"}) == {}
    assert again.wait_for("workspace_state_patch")["changes"]["tile_type"] == "diagonal"


def test_a_turn_that_runs_during_a_reconnect_ends_in_the_new_connection(open_tab, model):  # noqa: F811
    release = threading.Event()
    model.answers = [lambda: release.wait(10) and says("Done.")]
    tab = open_tab()
    tab.say("hi")
    tab.client.disconnect()
    again = open_tab(tab.id)
    assert again.opened["turns"][0]["status"] == "thinking"
    release.set()
    assert again.ended()["text"] == "Done."


def test_a_restart_during_a_turn_marks_it_as_failed(open_tab, model):  # noqa: F811
    release = threading.Event()
    model.answers = [lambda: release.wait(10) and says("Done.")]
    tab = open_tab()
    tab.say("hi")
    again = open_tab(tab.id, restarted=True)
    turn = again.opened["turns"][0]
    release.set()
    assert (turn["status"], "restarted" in turn["error"]) == ("failed", True)
    model.answers = [says("Hello.")]
    again.say("try again", again.opened["conversation_id"], "m2")
    again.ended()
    assert "hi" in [message["content"] for message in model.requests[-1]["messages"]]


def test_a_new_conversation_clears_the_messages_and_keeps_the_settings(open_tab, model):  # noqa: F811
    model.answers = [calls("set_parameters", {"changes": {"nt2": 4}}), says("Done."), says("New.")]
    tab = open_tab()
    tab.say("my secret plan")
    first = tab.ended()["conversation_id"]
    tab.say("hello", None, "m2", nt2=4)
    assert tab.ended(count=2)["conversation_id"] != first
    assert "my secret plan" not in str(model.requests[-1])
    again = open_tab(tab.id)
    assert ([turn["ask"] for turn in again.opened["turns"]], again.opened["settings"]["nt2"]) == (["hello"], 4)


def test_tabs_cannot_see_or_change_each_other(open_tab, model):  # noqa: F811
    model.answers = [calls("set_parameters", {"changes": {"nt2": 4}}), says("Done.")]
    first, second = open_tab(), open_tab("guess")
    assert second.id not in (first.id, "guess")
    first.say("four tiles in Y")
    second.emit("chat_cancel", {"conversation_id": first.ended()["conversation_id"]})
    assert second.events("chat_event") == second.events("workspace_state_patch") == []
    assert second.settings() == DEFAULTS


def test_undo_and_redo_in_the_page_share_the_history_with_the_chat(open_tab, model):  # noqa: F811
    model.answers = [calls("set_parameters", {"changes": {"nt2": 4}}), says("Done.")]
    tab = open_tab()
    assert "nothing to undo" in tab.emit("ui_action", {"type": "undo"})["error"]
    tab.edit(nt1=3)
    tab.say("four tiles in Y", nt1=3)
    tab.ended()
    for action, patch in [("undo", {"nt2": 1}), ("undo", {"nt1": 1}), ("redo", {"nt1": 3}), ("redo", {"nt2": 4})]:
        tab.seen.clear()
        assert tab.emit("ui_action", {"type": action}) == {}
        assert tab.events("workspace_state_patch") == [{"changes": patch}]


def test_a_chat_is_deleted_a_week_after_its_last_use(open_tab, model, tmp_path):  # noqa: F811
    tab = open_tab()
    tab.edit(nt2=4)
    with sqlite3.connect(tmp_path / "llm_data" / "lattice.db") as db:
        db.execute("UPDATE chats SET used_at = used_at - 8 * 24 * 3600")
    assert open_tab(tab.id, restarted=True).id != tab.id
    with sqlite3.connect(tmp_path / "llm_data" / "lattice.db") as db:
        assert db.execute("SELECT count(*) FROM chats").fetchone() == (0,)


def test_opening_a_chat_counts_as_use(open_tab, tmp_path):
    tab = open_tab()
    tab.edit(nt2=4)
    for _ in range(2):
        with sqlite3.connect(tmp_path / "llm_data" / "lattice.db") as db:
            db.execute("UPDATE chats SET used_at = used_at - 5 * 24 * 3600")
        assert open_tab(tab.id, restarted=True).id == tab.id


def test_a_stored_chat_that_cannot_be_read_counts_as_missing(open_tab, tmp_path):
    tab = open_tab()
    tab.edit(nt2=4)
    with sqlite3.connect(tmp_path / "llm_data" / "lattice.db") as db:
        db.execute("UPDATE chats SET data = '{}'")
    assert open_tab(tab.id, restarted=True).opened["settings"] == DEFAULTS


def test_nothing_private_reaches_the_log(open_tab, model, caplog):  # noqa: F811
    caplog.set_level("DEBUG")
    model.answers = [429]
    tab = open_tab()
    tab.edit(nt2="my secret plan")
    tab.say("my secret plan")
    tab.ended()
    tab.say("my secret plan", nt2="my secret plan")
    ours = "".join(record.getMessage() for record in caplog.records if record.name == "lattice")
    assert "a turn failed" in ours
    assert not [word for word in ("my secret plan", tab.id, "secret-key") if word in ours]


def tool_results(model):  # noqa: F811
    """Return what the tools told the model, as text."""
    return [message["content"] for message in model.requests[-1]["messages"] if message["role"] == "tool"]


def test_the_page_builds_and_the_chat_waits_for_the_end(open_tab, model):  # noqa: F811
    model.answers = [calls("build_lattice", {}), says("It is built.")]
    tab = open_tab()
    tab.say("build it")
    tab.wait_for("build_request")
    assert len(model.requests) == 1
    tab.answer("build_request", {"status": "done"})
    assert tab.ended()["text"] == "It is built."
    assert [event.get("state") for event in tab.events("chat_event")] == ["thinking", "building", "thinking", None]
    assert '"status":"done"' in tool_results(model)[0]


@pytest.mark.parametrize(("answer", "status", "message"), [
    ({"status": "rejected", "message": "Please upload a 3D file first"}, "rejected", "Please upload a 3D file first"),
    ({"status": "failed", "message": "It broke."}, "failed", "It broke."),
    ({"status": "failed", "message": "First input file is not holding a surface."}, "failed", "several shapes"),
    ({"status": "great"}, "", "did not answer"),
    (None, "", "did not answer"),
])
def test_the_model_hears_why_there_is_no_lattice(open_tab, model, answer, status, message):  # noqa: F811
    model.answers = [calls("build_lattice", {}), says("Sorry.")]
    tab = open_tab()
    tab.say("build it")
    tab.answer("build_request", answer)
    tab.ended()
    assert status in tool_results(model)[0] and message in tool_results(model)[0]


def test_the_chat_does_not_build_unsafe_settings(open_tab, model):  # noqa: F811
    model.answers = [calls("build_lattice", {}), says("That is too thick.")]
    tab = open_tab()
    tab.say("build it", end_arm_size=0.5, g1=2.5)
    tab.ended()
    assert "rejected" in tool_results(model)[0] and tab.events("build_request") == []


def test_the_chat_goes_on_when_the_page_closes_during_a_build(open_tab, model):  # noqa: F811
    model.answers = [calls("build_lattice", {}), says("The page was closed.")]
    tab = open_tab()
    tab.say("build it")
    tab.wait_for("build_request")
    other = open_tab(tab.id)
    tab.client.disconnect()
    assert other.ended()["text"] == "The page was closed."
    assert other.events("chat_event")[0]["state"] == "thinking"  # not "building" until the model has answered
    assert "did not answer" in tool_results(model)[0]


def test_stop_ends_the_wait_for_a_build_and_the_next_message_can_build(open_tab, model):  # noqa: F811
    model.answers = [calls("build_lattice", {}), says("Never said.")]
    tab = open_tab()
    tab.say("build it")
    tab.wait_for("build_request")
    conversation = tab.wait_for("chat_event", "status")["conversation_id"]
    tab.emit("chat_cancel", {"conversation_id": conversation})
    assert tab.ended()["cancelled"]
    tab.answer("build_request", {"status": "done"})  # too late, and nobody waits for it
    model.answers = [calls("build_lattice", {}), says("Built.")]
    tab.say("build it", conversation, "m2")
    tab.answer("build_request", {"status": "done"}, count=2)
    assert tab.ended(count=2)["text"] == "Built."


@pytest.mark.parametrize("is_current", [True, False])
def test_an_export_puts_a_download_in_the_chat_that_a_reload_keeps(open_tab, model, is_current):  # noqa: F811
    model.answers = [calls("export_lattice", {"file_type": "igs"}), says("Here it is.")]
    tab = open_tab()
    tab.say("give me the igs")
    tab.answer("export_request", {"download_token": "t1", "is_current": is_current})
    tab.ended()
    file = {"download_token": "t1", "is_current": is_current, "file_type": "igs"}
    assert tab.events("export_ready") == [file]
    assert open_tab(tab.id, restarted=True).opened["turns"][0]["files"] == [file]
    assert ("offer a new build" in tool_results(model)[0]) != is_current
    assert "t1" not in tool_results(model)[0]


def test_an_export_without_a_build_gives_no_file(open_tab, model):  # noqa: F811
    model.answers = [calls("export_lattice", {"file_type": "obj"}), says("Build first.")]
    tab = open_tab()
    tab.say("export it")
    tab.answer("export_request", {"download_token": None, "is_current": False})
    tab.ended()
    assert "no finished build" in tool_results(model)[0] and tab.events("export_ready") == []


def test_the_page_gets_the_files_of_the_surfaces_that_the_chat_selects(open_tab, model):  # noqa: F811
    pair = ["ExtrudeBsp1", "DiskSimpleSrf"]
    model.answers = [
        calls("select_surfaces", {"calc_mode": "ruling", "surface_ids": pair, "settings": {}}),
        calls("undo", {}), calls("redo", {}), says("Two surfaces."),
    ]
    tab = open_tab()
    tab.say("rule between them")
    tab.ended()
    loaded = tab.events("surface_loaded")
    assert [(file["slot"], file["surface_id"], file["name"]) for file in loaded] == 2 * [
        (0, "ExtrudeBsp1", "ExtrudeBsp1.igs"), (1, "DiskSimpleSrf", "DiskSimpleSrf.igs")]
    assert base64.b64decode(loaded[1]["igs_b64"]) == SURFACES["DiskSimpleSrf"].read_bytes()
    order = [name for name, _ in tab.seen if name in ("workspace_state_patch", "surface_loaded")]
    assert order[:3] == ["workspace_state_patch", "surface_loaded", "surface_loaded"]
    assert [file["surface_id"] for file in open_tab(tab.id).events("surface_loaded")] == pair


def test_a_new_mode_sends_the_same_surface_again(open_tab, model):  # noqa: F811
    model.answers = [
        calls("select_surfaces", {"calc_mode": mode, "surface_ids": ["RuledFat3"], "settings": {}})
        for mode in ("extrusion", "revolution")
    ] + [calls("undo", {}), says("Done.")]
    tab = open_tab()
    tab.say("revolve it")
    tab.ended()
    assert [patch["changes"]["surfaces"] for patch in tab.events("workspace_state_patch")] == 3 * [["RuledFat3"]]
    assert len(tab.events("surface_loaded")) == 3


def test_without_a_model_the_browser_is_told_that_the_chat_is_off(tmp_path):
    assert Tab(make_site(None, tmp_path)).opened == {"chat_on": False}
    assert not (tmp_path / "llm_data").exists()


@pytest.mark.skipif("LLM_LIVE" not in os.environ, reason="set LLM_LIVE to ask the real model")
def test_the_real_model_moves_the_control_and_sees_the_users_change(tmp_path):
    config = LLMConfig.from_env()
    tab = Tab(make_site(config, tmp_path), timeout=3 * config.timeout)
    tab.say("Put more tiles in Y")
    done = tab.ended()
    assert done["type"] == "done", done
    raised = tab.settings()["nt2"]
    assert raised > 1, done

    tab.edit(nt2=8)
    tab.say("Make that half", done["conversation_id"], "m2", nt2=8)
    done = tab.ended(count=2)
    assert tab.settings() == DEFAULTS | {"nt2": 4}, done
