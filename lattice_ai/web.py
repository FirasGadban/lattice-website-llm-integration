"""Connects the website to the chat: Socket.IO events, one workspace per browser tab, and storage.

Workspace IDs and chat text must not reach the log, because every visitor can read it.
"""
import asyncio
import base64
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

from flask import request as http_request
from flask import session
from flask_socketio import SocketIO, emit, join_room, leave_room
from mcp import Client
from mcp.server.mcpserver.exceptions import ToolError
from pydantic import AfterValidator, BaseModel, Field, ValidationError

from lattice_ai.agent import LLMConfig, LLMError, ModelOffline, Turn, run_turn
from lattice_ai.engine import SURFACES, BuildFailed, BuildRefused
from lattice_ai.engine_tools import Engine, FileType, register_engine_tools
from lattice_ai.mcp_server import make_server
from lattice_ai.state import (
    ChangeRefused, LatticeChange, LatticeState, ViewerChange, apply_viewer_change, merge_change, safety_problems,
)
from lattice_ai.surface_tools import MODES, register_surface_tools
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
OFFLINE = "The AI model is offline right now. You can keep working with Settings, or try again later."
NO_PAGE = "The page did not answer, so the result is not known. The user may have closed or reloaded it."
NOT_ONE_SURFACE = (
    "The file does not hold a single surface. It may have several shapes. The user needs a file with one surface."
)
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


class BuildAnswer(BaseModel):
    """How the page's build ended. "rejected" means that it did not start."""

    status: Literal["done", "failed", "rejected"]
    message: Annotated[str, Field(max_length=1000)] = ""


class ExportAnswer(BaseModel):
    """The page's last finished build, if any, and whether it matches the settings and files on the page."""

    download_token: Annotated[str, Field(min_length=1, max_length=100)] | None
    is_current: bool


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
    `page` is the Socket.IO ID of the page that sent the last message. It builds and exports.
    """

    id: str = field(default_factory=lambda: secrets.token_urlsafe(24), repr=False)
    workspace: Workspace = field(default_factory=Workspace)
    conversation_id: str | None = None
    history: list[dict[str, Any]] = field(default_factory=list)
    turns: list[dict[str, Any]] = field(default_factory=list)
    running: asyncio.Task | None = None
    page: str | None = field(default=None, repr=False)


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

    def send_surfaces(chat: Chat, to: str) -> None:
        """Send the files of the selected sample surfaces. The page needs them to show and build the lattice."""
        for slot, surface in enumerate(chat.workspace.lattice.surfaces):
            content = base64.b64encode(SURFACES[surface].read_bytes()).decode()
            fields = {"slot": slot, "surface_id": surface, "name": f"{surface}.igs", "igs_b64": content}
            socketio.emit("surface_loaded", fields, to=to)

    class PageEngine:
        """Builds and exports with the page's own Calculate and Export, so the chat gives the same results."""

        def __init__(self, chat: Chat) -> None:
            self._chat = chat

        async def build(self, state: LatticeState) -> None:
            """Ask the page to build what it shows. Unlike the user, the chat may not build unsafe settings."""
            if problems := safety_problems(state):
                raise BuildRefused(" ".join(problems))
            send_event(self._chat, "status", state="building")
            try:
                answer = await self._ask_page("build_request", BuildAnswer)
            finally:
                send_event(self._chat, "status", state="thinking")
            if answer.status == "rejected":
                raise BuildRefused(answer.message)
            if answer.status == "failed":
                raise BuildFailed(NOT_ONE_SURFACE if "not holding a surface" in answer.message else answer.message)

        async def export(self, file_type: FileType, state: LatticeState) -> tuple[str, bool] | None:
            """Put a download button in the chat."""
            answer = await self._ask_page("export_request", ExportAnswer)
            if answer.download_token is None:
                return None
            file = answer.model_dump() | {"file_type": file_type}
            with self._chat.workspace.lock:
                self._chat.turns[-1]["files"].append(file)
                store.save(self._chat)
                socketio.emit("export_ready", file, to=self._chat.id)
            return f"lattice.{file_type}", answer.is_current

        async def _ask_page(self, event: str, model: type[BaseModel]) -> Any:
            """Send a request to the page and wait for its answer, as long as the page is connected."""
            answers: list[Any] = []
            page = self._chat.page
            socketio.emit(event, to=page, callback=lambda answer=None, *_: answers.append(answer))
            while not answers:
                if not socketio.server.manager.is_connected(page, "/"):
                    raise ToolError(NO_PAGE)
                await asyncio.sleep(0.1)
            try:
                return model.model_validate(answers[0])
            except ValidationError:
                raise ToolError(NO_PAGE) from None

    def on_change(chat: Chat, action: Action) -> None:
        """Tell the browser about a change that it did not make itself, and store it."""
        if action.source == "llm":
            changes = [{"field": name, "from": old, "to": new} for name, (old, new) in action.changes.items()]
            chat.turns[-1]["changes"] += changes
            send_event(chat, "action", action_id=secrets.token_hex(8), changes=changes)
        if action.source == "llm" or action.name in ("undo", "redo"):
            patch = {name: new for name, (_, new) in action.changes.items()}
            loads_surfaces = "surfaces" in patch or "calc_mode" in patch  # a page that changes its mode drops its files
            if loads_surfaces:
                patch["surfaces"] = chat.workspace.values()["surfaces"]
            socketio.emit("workspace_state_patch", {"changes": patch}, to=chat.id)
            if loads_surfaces:
                send_surfaces(chat, chat.id)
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
            send_surfaces(chat, http_request.sid)  # a reloaded page has lost them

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
            chat.page = http_request.sid
            store.save(chat)
            send_event(chat, "status", state="thinking")
            loop = asyncio.new_event_loop()
            chat.running = loop.create_task(_answer(config, chat, PageEngine(chat), message.text))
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
                reason = str(error) if isinstance(error, LLMError) else FAILED
                end = {"status": "failed", "error": OFFLINE if isinstance(error, ModelOffline) else reason}
                # Only the kind of error: the message can name the model, and every visitor can read the log.
                logger.error("[CHAT] a turn failed: %s", type(error.__cause__ or error).__name__)
        # A stopped turn can leave its build_lattice task behind.
        if tasks := asyncio.all_tasks(loop):
            for left in tasks:
                left.cancel()
            loop.run_until_complete(asyncio.wait(tasks))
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


async def _answer(config: LLMConfig, chat: Chat, engine: Engine, text: str) -> Turn:
    """Run one turn of the agent on this workspace."""
    failure = None
    server = make_server(chat.workspace)
    register_surface_tools(server, chat.workspace)
    # The page is asked in this turn's event loop, so a build cannot go on into the next turn.
    register_engine_tools(server, chat.workspace, engine, has_time_limit=False)
    async with Client(server) as client:
        try:
            return await run_turn(config, client, chat.history, text)
        except LLMError as error:  # caught here, because the client wraps errors that leave it
            failure = error
    raise failure
