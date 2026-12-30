"""The settings of one user, shared by the chat and the website, with history, undo and redo."""
from collections import deque
from collections.abc import MutableSequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Literal

from pydantic import BaseModel

from lattice_ai.state import LatticeState, ViewerState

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


@dataclass
class Workspace:
    """The current settings. Every change goes through a method here, so every change is recorded."""

    lattice: LatticeState = field(default_factory=LatticeState)
    viewer: ViewerState = field(default_factory=ViewerState)
    actions: deque[Action] = field(default_factory=lambda: deque(maxlen=HISTORY_LIMIT), compare=False)
    _past: deque[Settings] = field(default_factory=lambda: deque(maxlen=HISTORY_LIMIT), compare=False, repr=False)
    _future: list[Settings] = field(default_factory=list, compare=False, repr=False)

    def values(self) -> dict[str, Any]:
        """Return every current setting in one flat dictionary."""
        return flat((self.lattice, self.viewer))

    def change(
        self, source: Source, name: str, lattice: LatticeState | None = None, viewer: ViewerState | None = None
    ) -> dict[str, Any]:
        """Store new settings as one undo step and return what changed. Check the safety rules before this call."""
        current = (self.lattice, self.viewer)
        new = (lattice or self.lattice, viewer or self.viewer)
        if new == current:
            return {}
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
        target = (self.lattice, self.viewer)
        moves = min(steps, len(origin))
        for _ in range(moves):
            other.append(target)
            target = origin.pop()
        return self._store(source, name, target) if moves else {}

    def _store(self, source: Source, name: str, new: Settings) -> dict[str, Any]:
        """Make `new` the current settings, record the action and return what changed."""
        before = self.values()
        self.lattice, self.viewer = new
        changes = changed(before, self.values())
        pairs = {key: (before.get(key), value) for key, value in changes.items()}
        self.actions.append(Action(at=datetime.now(UTC), source=source, name=name, changes=pairs))
        return changes
