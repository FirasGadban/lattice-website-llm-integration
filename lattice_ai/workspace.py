"""The settings of one user, shared by the chat and the website, with history, undo and redo."""
from collections import deque
from collections.abc import Callable, MutableSequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from threading import RLock
from typing import Any, Literal

from pydantic import BaseModel

from lattice_ai.state import ChangeRefused, LatticeState, ViewerState

HISTORY_LIMIT = 100

Source = Literal["ui", "llm"]
Scope = Literal["viewer", "all"]
Settings = tuple[LatticeState, ViewerState]


class Action(BaseModel):
    """One recorded action. `changes` maps each setting to its values before and after."""

    at: datetime
    source: Source
    name: str
    changes: dict[str, tuple[Any, Any]] = {}
    refused: str | None = None


def flat(settings: Settings) -> dict[str, Any]:
    """Return every setting in one flat dictionary, with the tile sizes next to the other settings."""
    lattice = settings[0].model_dump()
    return lattice | lattice.pop("tile") | settings[1].model_dump()


def changed(before: dict[str, Any], after: dict[str, Any]) -> dict[str, Any]:
    """Return the settings in `after` that differ from `before`."""
    return {name: value for name, value in after.items() if name not in before or before[name] != value}


class Snapshot(BaseModel):
    """A workspace in a form that can be stored."""

    lattice: LatticeState
    viewer: ViewerState
    actions: list[Action]
    past: list[Settings]
    future: list[Settings]


@dataclass
class Workspace:
    """The current settings. Every change goes through a method here, so every change is recorded.

    The website and the chat use it from different threads. Hold `lock` from reading the settings to storing new ones.
    To let the user's changes win during a chat turn, set `user_fields` to an empty set. It then collects the
    settings that the user changes, and the chat cannot replace them.
    """

    lattice: LatticeState = field(default_factory=LatticeState)
    viewer: ViewerState = field(default_factory=ViewerState)
    actions: deque[Action] = field(default_factory=lambda: deque(maxlen=HISTORY_LIMIT), compare=False)
    _past: deque[Settings] = field(default_factory=lambda: deque(maxlen=HISTORY_LIMIT), compare=False, repr=False)
    _future: list[Settings] = field(default_factory=list, compare=False, repr=False)
    lock: RLock = field(default_factory=RLock, compare=False, repr=False)
    user_fields: set[str] | None = field(default=None, compare=False, repr=False)
    on_change: Callable[[Action], None] | None = field(default=None, compare=False, repr=False)

    @classmethod
    def restore(cls, snapshot: Snapshot) -> "Workspace":
        """Return the workspace that `snapshot` was made from."""
        workspace = cls(snapshot.lattice, snapshot.viewer)
        workspace.actions.extend(snapshot.actions)
        workspace._past.extend(snapshot.past)
        workspace._future.extend(snapshot.future)
        return workspace

    def snapshot(self) -> Snapshot:
        """Return the settings and their history."""
        return Snapshot(
            lattice=self.lattice, viewer=self.viewer,
            actions=list(self.actions), past=list(self._past), future=list(self._future),
        )

    def values(self) -> dict[str, Any]:
        """Return every current setting in one flat dictionary."""
        return flat((self.lattice, self.viewer))

    def change(
        self, source: Source, name: str, lattice: LatticeState | None = None, viewer: ViewerState | None = None
    ) -> dict[str, Any]:
        """Store new settings as one undo step and return what changed. Check the safety rules before this call.

        Like undo, redo and reset, raises ChangeRefused if the chat would replace a value in `user_fields`.
        """
        current = (self.lattice, self.viewer)
        new = (lattice or self.lattice, viewer or self.viewer)
        if new == current:
            return {}
        self._keep_user_values(source, new)
        self._past.append(current)
        self._future.clear()
        return self._store(source, name, new)

    def refuse(self, source: Source, name: str, reason: str) -> None:
        """Record an action that was not allowed."""
        self.actions.append(Action(at=datetime.now(UTC), source=source, name=name, refused=reason))

    def reset(self, source: Source, scope: Scope) -> dict[str, Any]:
        """Return the viewer, or everything, to the defaults. This is one undo step."""
        return self.change(source, "reset", LatticeState() if scope == "all" else None, ViewerState())

    def undo(self, source: Source, steps: int = 1) -> dict[str, Any]:
        """Go back up to `steps` changes, whoever made them, and return what changed."""
        return self._travel(source, "undo", self._past, self._future, steps)

    def redo(self, source: Source, steps: int = 1) -> dict[str, Any]:
        """Repeat up to `steps` undone changes and return what changed."""
        return self._travel(source, "redo", self._future, self._past, steps)

    def _travel(
        self, source: Source, name: str, origin: MutableSequence[Settings], other: MutableSequence[Settings], steps: int
    ) -> dict[str, Any]:
        """Move through saved settings, from `origin` to `other`, and store the last one reached."""
        moves = min(steps, len(origin))
        if not moves:
            return {}
        self._keep_user_values(source, origin[-moves])
        target = (self.lattice, self.viewer)
        for _ in range(moves):
            other.append(target)
            target = origin.pop()
        return self._store(source, name, target)

    def _keep_user_values(self, source: Source, new: Settings) -> None:
        """Refuse new settings from the chat that replace what the user set meanwhile."""
        if source == "ui" or not self.user_fields:
            return
        after = flat(new)
        lost = [
            f"{name} to {value}" for name, value in self.values().items()
            if name in self.user_fields and (name not in after or after[name] != value)
        ]
        if lost:
            raise ChangeRefused(f"The user has just set {', '.join(lost)}, and the user's value stays.")

    def _store(self, source: Source, name: str, new: Settings) -> dict[str, Any]:
        """Make `new` the current settings, record the action and return what changed."""
        before = self.values()
        self.lattice, self.viewer = new
        changes = changed(before, self.values())
        pairs = {key: (before.get(key), value) for key, value in changes.items()}
        action = Action(at=datetime.now(UTC), source=source, name=name, changes=pairs)
        self.actions.append(action)
        if source == "ui" and self.user_fields is not None:
            self.user_fields.update(changes)
        if self.on_change:
            self.on_change(action)
        return changes
