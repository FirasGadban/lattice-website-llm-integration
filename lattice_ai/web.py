"""Connects the website to the chat: Socket.IO events, one workspace per browser tab, and storage.

Workspace IDs and chat text must not reach the log, because every visitor can read it.
"""
import asyncio
import logging
import secrets
import sqlite3
import time
from collections.abc import Callable
from contextlib import closing
from dataclasses import dataclass, field
from pathlib import Path
from threading import BoundedSemaphore, Lock, Thread
from typing import Annotated, Any, Literal
from weakref import WeakValueDictionary

from flask import session
from flask_socketio import SocketIO, emit, join_room, leave_room
from mcp import Client
from pydantic import AfterValidator, BaseModel, Field, ValidationError

from lattice_ai.agent import LLMConfig, LLMError, Turn, run_turn
from lattice_ai.mcp_server import make_server
from lattice_ai.state import ChangeRefused, LatticeChange, ViewerChange, apply_viewer_change, merge_change
from lattice_ai.surface_tools import MODES
from lattice_ai.workspace import Action, Snapshot, Workspace

KEEP_SECONDS = 7 * 24 * 3600
MAX_MESSAGE_LENGTH = 2000  # the message box in ChatPanel.tsx has the same limit
MAX_RUNNING = 4
CREATE_TABLE = "CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, data TEXT NOT NULL, used_at REAL NOT NULL)"
BUSY = "The assistant is still working on your last message."
SITE_BUSY = "The assistant is busy with other visitors. Try again in a minute."
NOT_OPEN = "The chat is not connected. Reload the page."
INTERRUPTED = "The server restarted during this request. Some of the changes may already be applied."
FAILED = "Something went wrong during this request. Some of the changes may already be applied."
UNFINISHED = "I did not finish this request. Some of the changes may already be applied."

logger = logging.getLogger("lattice")


def _known_surface(surface: str) -> str:
    """Accept only the ID of a sample surface."""
    if surface not in MODES["ruling"]:
        raise ValueError("unknown surface")
    return surface


class Edit(LatticeChange, ViewerChange):
    """New values from the page's own controls."""

    surfaces: Annotated[tuple[Annotated[str, AfterValidator(_known_surface)], ...], Field(max_length=2)] | None = None


class OpenRequest(BaseModel):
    """The browser connected. It sends the ID it was given before, if any."""

    workspace_id: str | None = None


class UiAction(BaseModel):
    """The user changed something with the page's own controls."""

    type: Literal["set_fields", "undo", "redo"]
    changes: Edit = Edit()


class ChatMessage(BaseModel):
    """A chat message, with all the settings that the page shows."""

    conversation_id: str | None = None
    message_id: Annotated[str, Field(min_length=1, max_length=100)]
    text: Annotated[str, Field(min_length=1, max_length=MAX_MESSAGE_LENGTH)]
    settings: Edit


class ChatCancel(BaseModel):
    """The user stopped the running message."""

    conversation_id: str


class Record(BaseModel):
    """One stored chat."""

    workspace: Snapshot
    conversation_id: str | None
    history: list[dict[str, Any]]
    turns: list[dict[str, Any]]


@dataclass(eq=False)
class Chat:
    """The workspace of one browser tab and its conversation. `workspace.lock` guards all of it.

    `history` is for the model. `turns` is for the page, in the form of ChatTurn in react_frontend/src/lib/chat.ts.
    """

    id: str = field(default_factory=lambda: secrets.token_urlsafe(24), repr=False)
    workspace: Workspace = field(default_factory=Workspace)
    conversation_id: str | None = None
    history: list[dict[str, Any]] = field(default_factory=list)
    turns: list[dict[str, Any]] = field(default_factory=list)
    running: asyncio.Task | None = None


class ChatStore:
    """The chats in memory and in a SQLite file. A chat leaves memory when no browser tab and no turn uses it."""

    def __init__(self, path: Path, on_change: Callable[[Chat, Action], None]) -> None:
        self._path = path
        self._on_change = on_change
        self._live: WeakValueDictionary[str, Chat] = WeakValueDictionary()
        self._lock = Lock()

    def open(self, chat_id: str | None) -> Chat:
        """Return the chat with this ID, or a new one with a new ID if there is none."""
        with self._lock:
            chat = self._live.get(chat_id) or self._load(chat_id) or Chat()
            self._live[chat.id] = chat
            chat.workspace.on_change = lambda action: self._on_change(chat, action)
        return chat

    def save(self, chat: Chat) -> None:
        """Store the chat. If that fails, the chat goes on without being stored."""
        record = Record(
            workspace=chat.workspace.snapshot(), conversation_id=chat.conversation_id,
            history=chat.history, turns=chat.turns,
        )
        try:
            with closing(self._connect()) as db, db:
                db.execute("REPLACE INTO chats VALUES (?, ?, ?)", (chat.id, record.model_dump_json(), time.time()))
        except (OSError, sqlite3.Error, ValueError) as error:
            logger.error("[CHAT] could not store a chat: %s", type(error).__name__)

    def _load(self, chat_id: str | None) -> Chat | None:
        """Return a stored chat. One that an earlier version stored in another form counts as missing."""
        try:
            with closing(self._connect()) as db:
                row = db.execute("SELECT data FROM chats WHERE id = ?", (chat_id,)).fetchone()
            record = Record.model_validate_json(row[0]) if row else None
        except (OSError, sqlite3.Error, ValidationError) as error:
            logger.error("[CHAT] could not load a chat: %s", type(error).__name__)
            return None
        if record is None:
            return None
        if record.turns and record.turns[-1]["status"] == "thinking":
            record.turns[-1] |= {"status": "failed", "error": INTERRUPTED}
            record.history += _unfinished(record.turns[-1])
        workspace = Workspace.restore(record.workspace)
        return Chat(chat_id, workspace, record.conversation_id, record.history, record.turns)

    def _connect(self) -> sqlite3.Connection:
        """Open the file and delete the chats that nobody used for a week."""
        self._path.parent.mkdir(exist_ok=True)
        db = sqlite3.connect(self._path)
        with db:
            db.execute(CREATE_TABLE)
            db.execute("DELETE FROM chats WHERE used_at < ?", (time.time() - KEEP_SECONDS,))
        return db


def register_chat(socketio: SocketIO, config: LLMConfig | None, database: Path) -> None:
    """Add the chat events to `socketio`. Without a config, the browser is told that the chat is off."""

    def on(event: str, model: type[BaseModel]) -> Callable:
        """Register a handler that gets the checked payload. The browser gets its result, or an error it can show."""
        def register(handler: Callable[[Any], dict | None]) -> None:
            def handle(data: Any = None) -> dict:
                try:
                    return handler(model.model_validate(data or {})) or {}
                except ValidationError as error:
                    names = sorted({name for problem in error.errors() for name in problem["loc"] if isinstance(name, str)} - {"settings", "changes"})
                    return {"error": f"This value is not allowed: {', '.join(names) or event}."}
                except ChangeRefused as error:
                    return {"error": str(error)}
            socketio.on_event(event, handle)
        return register

    if config is None:
        on("workspace_open", OpenRequest)(lambda _: emit("workspace_opened", {"chat_on": False}))
        return

    def send_event(chat: Chat, event_type: str, **fields: Any) -> None:
        """Send one chat event about the running message to the browser."""
        ids = {"conversation_id": chat.conversation_id, "message_id": chat.turns[-1]["id"]}
        socketio.emit("chat_event", ids | {"type": event_type} | fields, to=chat.id)

    def on_change(chat: Chat, action: Action) -> None:
        """Tell the browser about a change that it did not make itself, and store it."""
        if action.source == "llm":
            changes = [{"field": name, "from": old, "to": new} for name, (old, new) in action.changes.items()]
            chat.turns[-1]["changes"] += changes
            send_event(chat, "action", action_id=secrets.token_hex(8), changes=changes)
        if action.source == "llm" or action.name in ("undo", "redo"):
            patch = {name: new for name, (_, new) in action.changes.items()}
            socketio.emit("workspace_state_patch", {"changes": patch}, to=chat.id)
        store.save(chat)

    store = ChatStore(database, on_change)
    # shortcut: one limit for all visitors, add one per visitor if somebody takes all the places
    places = BoundedSemaphore(MAX_RUNNING)

    @on("workspace_open", OpenRequest)
    def open_workspace(request: OpenRequest) -> None:
        if old := session.get("chat"):
            leave_room(old.id)
        # shortcut: a duplicated tab has the same ID and shares the workspace, give it a new one if users notice
        chat = session["chat"] = store.open(request.workspace_id)
        with chat.workspace.lock:  # a running turn waits, so no event can overtake this answer
            join_room(chat.id)
            if chat.id == request.workspace_id:
                store.save(chat)  # opening counts as use
            emit("workspace_opened", {
                "chat_on": True, "workspace_id": chat.id, "settings": chat.workspace.values(),
                "conversation_id": chat.conversation_id, "turns": chat.turns,
            })

    @on("ui_action", UiAction)
    def ui_action(request: UiAction) -> None:
        workspace = _open_chat().workspace
        with workspace.lock:
            if request.type == "set_fields":
                _store_edit(workspace, request.changes)
            elif not getattr(workspace, request.type)("ui"):
                raise ChangeRefused(f"There is nothing to {request.type}.")

    @on("chat_message", ChatMessage)
    def chat_message(message: ChatMessage) -> None:
        chat = _open_chat()
        with chat.workspace.lock:
            if any(turn["id"] == message.message_id for turn in chat.turns):
                return
            if chat.running:
                raise ChangeRefused(BUSY)
            _store_edit(chat.workspace, message.settings)
            if not places.acquire(blocking=False):
                raise ChangeRefused(SITE_BUSY)
            if not message.conversation_id or message.conversation_id != chat.conversation_id:
                chat.conversation_id, chat.history, chat.turns = secrets.token_urlsafe(12), [], []
            chat.turns.append({
                "id": message.message_id, "ask": message.text, "reply": "",
                "status": "thinking", "changes": [], "files": [],
            })
            chat.workspace.user_fields = set()
            store.save(chat)
            send_event(chat, "status", state="thinking")
            loop = asyncio.new_event_loop()
            chat.running = loop.create_task(_answer(config, chat, message.text))
            Thread(target=run, args=(chat, chat.running), daemon=True).start()

    @on("chat_cancel", ChatCancel)
    def chat_cancel(request: ChatCancel) -> None:
        chat = _open_chat()
        with chat.workspace.lock:
            if chat.running and request.conversation_id == chat.conversation_id:
                chat.running.get_loop().call_soon_threadsafe(chat.running.cancel)

    def run(chat: Chat, task: asyncio.Task) -> None:
        """Run one turn in this thread and send its end to the browser."""
        loop, started, history = task.get_loop(), time.monotonic(), chat.history + _unfinished(chat.turns[-1])
        try:
            turn = loop.run_until_complete(task)
            history, end = turn.history, {"status": "done", "reply": turn.reply}
        except (Exception, asyncio.CancelledError) as error:
            if task.cancelling():
                end = {"status": "stopped"}
            else:
                end = {"status": "failed", "error": str(error) if isinstance(error, LLMError) else FAILED}
                logger.error("[CHAT] a turn failed: %s", type(error).__name__)
        places.release()
        with chat.workspace.lock:
            chat.running = chat.workspace.user_fields = None
            loop.close()
            chat.history = history
            chat.turns[-1] |= end
            store.save(chat)
            if end["status"] == "failed":
                send_event(chat, "error", message=end["error"])
            else:
                send_event(chat, "done", text=end.get("reply", ""), cancelled=end["status"] == "stopped")
        logger.info("[CHAT] a turn ended after %.1f s: %s", time.monotonic() - started, end["status"])


def _open_chat() -> Chat:
    """Return the chat of the browser tab that sent the current event."""
    if chat := session.get("chat"):
        return chat
    raise ChangeRefused(NOT_OPEN)


def _unfinished(turn: dict[str, Any]) -> list[dict[str, Any]]:
    """Return what the model remembers of a turn that did not end, so that "try again" has a meaning."""
    return [{"role": "user", "content": turn["ask"]}, {"role": "assistant", "content": UNFINISHED}]


def _store_edit(workspace: Workspace, edit: Edit) -> None:
    """Store what the user set in the page. The page allows unsafe combinations, so they are stored too."""
    given = edit.model_dump(exclude_none=True)
    surfaces = given.pop("surfaces", None)
    viewer = {name: given.pop(name) for name in ViewerChange.model_fields if name in given}
    lattice = merge_change(workspace.lattice, LatticeChange(**given))
    if surfaces is not None:
        lattice = lattice.model_copy(update={"surfaces": surfaces})
    workspace.change("ui", "edit", lattice, apply_viewer_change(workspace.viewer, ViewerChange(**viewer)))


async def _answer(config: LLMConfig, chat: Chat, text: str) -> Turn:
    """Run one turn of the agent on this workspace."""
    failure = None
    async with Client(make_server(chat.workspace)) as client:
        try:
            return await run_turn(config, client, chat.history, text)
        except LLMError as error:  # caught here, because the client wraps errors that leave it
            failure = error
    raise failure
