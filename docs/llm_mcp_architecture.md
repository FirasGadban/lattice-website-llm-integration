# Lattice Maker: LLM & MCP Architecture (Milestone 1)

> **Scope:** Architecture and LLM interface only, no implementation code.
> **Brief:** `docs/הטמעה של מודל שפה באתר.docx`
> **Status:** Revision 2, ready for supervisor review. Decisions needed are in [section 10](#10-decisions-needed).
> **Stack:** Python `mcp` SDK 2.x, in-process · Pydantic · a small agent loop on the `openai` SDK (OpenRouter in the cloud; Ollama, vLLM or LM Studio locally)

---

## 1. What We Are Building

A user can create or edit a lattice by chatting, by using the existing controls, or by mixing both. Both routes change the same workspace, pass the same validation, and appear in the same history.

### Principles

1. **One state, one history.** Every committed change, from the GUI or the chat, becomes an `Action` on the server's `WorkspaceState`. This is the brief's core requirement, so it applies to users who never open the chat too.
2. **The site works without the LLM.** Nothing in the normal GUI path waits for the LLM. If the model is offline or `LLM_ENABLED=false`, only the chat is unavailable.
3. **Small, listed changes to existing code.** The core is not untouched: a few changes are required, and all of them are in [section 7](#7-changes-to-existing-code).
4. **The browser starts every preview.** The LLM changes state, React applies the change, and React's existing code requests the preview. The agent never competes for the preview lane.
5. **The LLM sees parameters, not geometry.** Surface files and meshes never enter the prompt.

### How this maps to the brief

| Brief | Here |
| :--- | :--- |
| LLM: prompt in, JSON work plan out | Agent loop. The "work plan" is the ordered list of JSON tool calls the model emits. |
| Executor | Action Layer + Engine Gateway |
| UI update | `workspace_state_patch` event applied by React |
| Chat and session management | Chat service + SQLite store |
| Shared Action Layer, source/parameters/result recorded | `Action` record ([section 4.3](#43-action-record)) |
| Local (several models) or cloud | `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` |

### Technology choices

| Piece | Why |
| :--- | :--- |
| **Python `mcp` SDK, pinned to 2.x** | Standard tool definitions and discovery, and other MCP clients could be supported later. The brief does not require MCP. If it proves to be overhead, tools can call the Action Layer directly without changing anything else. Version 2 renamed `FastMCP` to `MCPServer`, so most older examples do not apply. |
| **Pydantic** | One definition gives both the tool's JSON schema and its validation. |
| **`openai` SDK** | One client for OpenRouter, Ollama, vLLM and LM Studio. The agent converts MCP tool definitions to OpenAI function definitions; models do not speak MCP themselves. |
| **No DSPy for now** | A direct loop is simpler to debug. Reconsider in Milestone 3 only if small local models fail the test scenarios. |

---

## 2. System Architecture

```mermaid
flowchart TD
    subgraph Browser["React frontend"]
        GUI["Existing controls"]
        Viewer["Existing 3D viewer"]
        Chat["Chat panel (Milestone 6)"]
    end

    subgraph Flask["Flask process (main.py)"]
        Routes["Existing handlers"]
        Actions["Action Layer: validate, apply, record"]
        State["WorkspaceState + SurfaceStore"]
        DB["SQLite: chats, actions"]
        Agent["Agent loop"]
        MCP["MCP server (in-process)"]
        Gateway["Engine Gateway"]
        LaneA["Lane A: queue, dll_main (builds)"]
        LaneB["Lane B: dll_background (previews)"]
    end

    LLM["LLM: OpenRouter or local server"]

    GUI -->|"ui_action (record)"| Actions
    GUI -->|"existing calculate / preview events"| Routes
    Routes --> LaneA
    Routes --> LaneB
    Routes -->|"record GUI build"| Actions

    Chat -->|"chat_message"| Agent
    Agent <-->|"messages + tool calls"| LLM
    Agent -->|"call tool"| MCP
    MCP --> Actions
    Actions <--> State
    Actions --> DB
    Actions -->|"build"| Gateway
    Gateway --> LaneA

    Actions -->|"workspace_state_patch"| GUI
    LaneA -->|"queue_status, update, result"| Viewer
    LaneB -->|"preview result"| Viewer
    Agent -->|"chat_event"| Chat
```

### Why MCP runs in-process

The tools need the live queue, sockets and workspace state, which exist only inside the Flask process. A separate `stdio` process could not reach them, and importing `main.py` a second time fails because the background DLL copy is locked.

- The agent connects with the SDK's in-memory client: `Client(server)`. No port is opened.
- Each chat turn runs in its own worker thread with its own event loop. This was checked with `mcp` 2.4.0: two threads each ran a server and client side by side, and a blocking tool did not stall the loop.
- The server is created per turn and bound to one workspace. **Tools have no workspace or session argument**, so the model cannot reach another user's data.
- A `stdio` entry point with a fake engine can be added for trying tools in MCP Inspector. It must not import `main.py`.

---

## 3. Keeping GUI and Chat in Sync

### Who owns what

The server's `WorkspaceState` is the shared record. React keeps its current local state so controls stay instant, and the two exchange changes:

| Direction | How |
| :--- | :--- |
| **GUI → server** | React sends `ui_action` when a change is *committed* (mouse-up, Enter, file loaded), never while dragging. The server applies it, records it and acknowledges it. |
| **Chat → GUI** | Each applied action emits `workspace_state_patch`. React applies it to the same state the controls use, without sending a `ui_action` back. |
| **GUI build** | The existing `calculate` event is unchanged. The server records it as an action. If its arguments differ from the stored state, the event wins and the state is corrected. |

A failure while recording a GUI action is logged and never blocks the GUI. The next `calculate` or a full resync repairs any difference.

### Ordering and conflicts

- **Order:** Socket.IO handlers run on separate threads, so arrival order is not guaranteed. React sends `ui_action`s one at a time, waiting for each acknowledgement, and sends `chat_message` only when none are pending.
- **Versions:** every applied action increases `state_version`. If React sees a gap, it requests the full state.
- **The user wins:** if the user changes a field while the agent is working, an LLM action on that field is refused with `CONFLICT`. The agent then re-reads the state and decides again.
- **One turn at a time** per workspace. The user can cancel it. Actions already applied stay applied and can be undone.

### Previews after a chat change

Applying a patch uses React's existing paths:

- A new sample surface is handled like an upload: the server sends the file, then React converts it and requests the shape preview.
- A new extrusion length already triggers the shape preview.
- A tile change calls the existing `calculateTile`.

A GUI Calculate therefore also works on a surface the chat loaded.

### Undo and redo

- Covers parameters, surfaces and viewer settings, whichever side made the change. One tool call is one undo step, and a new action clears the redo list.
- Undo does not rebuild. Each build stores the geometry parameters and surfaces it used. It is **current** when they match the state and **out of date** when they do not.
- Exporting an out-of-date build is allowed, but the tool reports it and the agent must say so.

### Example

```mermaid
sequenceDiagram
    actor User
    participant UI as React
    participant Agent as Agent + LLM
    participant Act as Action Layer
    participant Eng as Engine (Lane A)

    User->>UI: "Extrude DiskSimpleSrf by 15, cross tile 4x4x6, blue, build it"
    UI->>Agent: chat_message
    Agent->>Act: configure_lattice(...)
    Act-->>UI: workspace_state_patch (React refreshes previews)
    Agent->>Act: set_viewer(mesh_color)
    Act-->>UI: workspace_state_patch
    Agent->>Act: calculate_lattice()
    Act->>Eng: enqueue build
    Eng-->>UI: queue_status, update, result
    Eng-->>Act: build finished (callback)
    Act-->>Agent: status done, face count
    Agent-->>UI: chat_event (reply)

    User->>UI: Drags Outer Radius to 0.30 and releases
    UI->>Act: ui_action (no LLM involved)

    User->>UI: "Set the inner radius to half of that"
    UI->>Agent: chat_message
    Agent->>Act: configure_lattice(inner_radius 0.15)
    Act-->>UI: workspace_state_patch (slider moves)
```

---

## 4. State, Validation and Records

### 4.1 `WorkspaceState` fields

Ranges and defaults follow the **frontend** (`calculation_params.ts`, `parameters.ts`, `LatticeMenu.tsx`). Today `main.py` checks no ranges and has different fallbacks (for example `nt=2`, `g1=0.2`).

| Field | Type and range | Default | Notes |
| :--- | :--- | :--- | :--- |
| `calc_mode` | `extrusion`, `revolution`, `ruling` | `extrusion` | Changing it clears surfaces and the current build, as the GUI does |
| `extrude_length` | float 0.1–100 | `10.0` | Extrusion only |
| `surfaces` | list of `surface_id` | `[]` | 1 for extrusion and revolution, 2 for ruling |
| `tile_type` | `cross`, `diagonal`, `cross_diagonal` | `diagonal` | Changing it resets tile parameters to that type's defaults unless given |
| `tile_params` (cross) | `outer_radius` 0.01–0.5, `inner_radius` 0–0.5 | `0.15`, `0.05` | |
| `tile_params` (diagonal) | `center_size` 0.01–0.49, `end_arm_size` 0.01–0.5, `arm_smoothing` 0–1 | `0.25`, `0.25`, `0.30` | |
| `tile_params` (cross_diagonal) | `cross_radius` 0.01–0.4, `diagonal_relative_radius` 0.01–2 | `0.20`, `0.50` | |
| `nt1`, `nt2`, `nt3` | int 1–10 | `1`, `1`, `10` | X, Y, Z counts. `0,0,0` is internal to the shape preview |
| `g1`, `g2` | float 0.1–2.5 | `1.0`, `1.0` | Arm thickness at the start and end of Z |
| `mesh_color`, `background_color` | `#RGB` or `#RRGGBB` | `#00aaff`, `#ffffff` | Stored as `#rrggbb` |
| `shading_mode` | `normal`, `gouraud`, `phong` | `phong` | |
| `specular_gray`, `shininess` | 0–255, 0–200 | `17`, `50` | Phong only |
| `camera_mode` | `perspective`, `orthographic` | `perspective` | |
| `build` | status, `build_id`, `is_current` | `null` | Set by the server only |

Tile parameters are named here and converted to the DLL's ordered array in one place. Unknown fields are rejected.

**Left out: tessellation tolerance.** The slider works on the website, but the chat has no field or tool for it yet. `lattice_ai/engine.py` always builds with fineness 20, which is the slider's default (0.5).

### 4.2 Build safety rules

Some values inside the slider ranges crash the DLL. A crash can end the whole Flask process and disconnect every user.

| Rule | Evidence |
| :--- | :--- |
| `cross`: `inner_radius < outer_radius` | Equal or larger values crashed or returned an error |
| `cross`: `outer_radius × max(g1, g2) ≤ 0.5` | No crash up to 0.50; every run crashed at 0.54 |
| `diagonal`: `end_arm_size × max(g1, g2) ≤ 0.5` | No crash up to 0.50; every run crashed at 0.525 |
| `cross_diagonal`: none found | No crash at the corners tested (`cross_radius` 0.2–0.4, `diagonal_relative_radius` 0.5–2, grading 1 and 2.5) |

*Measured on the repo DLL: extrusion of `DiskSimpleSrf`, 2×2×3 tiles, 5 runs per point. The limits must be repeated on the production DLL and in the other modes.*

With the default diagonal tile, this limits grading to 2.0, although the slider goes to 2.5.

- **LLM actions** that would break a rule are refused and change nothing.
- **GUI actions** are stored, because the user may be halfway through an edit, and are listed in `build_blockers`.
- **Builds that the chat starts** are refused while a rule is broken. Calculate works as before.

### 4.3 Action record

```json
{
  "action_id": "a_01H...",
  "source": "llm",
  "type": "configure_lattice",
  "conversation_id": "c_01H...",
  "changes": [{"field": "tile_params.inner_radius", "before": 0.05, "after": 0.15}],
  "result": "applied",
  "error": null,
  "state_version": 18,
  "created_at": "2026-12-20T10:15:00Z"
}
```

`source` is `ui` or `llm`. `result` is `applied`, `rejected` or `failed`. Builds also record `build_id`, duration and outcome.

### 4.4 Errors

```json
{
  "error_code": "UNSAFE_GRADING",
  "field": "g2",
  "message": "outer_radius 0.30 x grading 2.5 = 0.75, above the limit of 0.5.",
  "allowed": "g1 and g2 up to 1.66, or outer_radius up to 0.20",
  "retryable": true
}
```

| Code | Meaning | Agent response |
| :--- | :--- | :--- |
| `INVALID_VALUE` | Wrong type or out of range | Correct and retry, at most twice |
| `INVALID_RADII`, `UNSAFE_GRADING` | Breaks a build safety rule | Explain and offer the nearest valid values |
| `MISSING_SURFACE`, `UNKNOWN_SURFACE` | Not enough surfaces, or bad ID | List surfaces or ask the user |
| `CONFLICT` | User changed the field during the turn | Re-read the state |
| `QUEUE_FULL` | Lane A has no room | Tell the user to try later |
| `ENGINE_ERROR` | The DLL reported a failure | Report it, do not retry automatically |
| `NO_BUILD` | Nothing to export | Offer to build |

Simple type and range failures are caught by the MCP SDK, which returns Pydantic's own text. The agent wraps that text as `INVALID_VALUE`. Cross-field rules are checked in the Action Layer.

---

## 5. Interfaces

### 5.1 MCP tools (10)

A short list works better for small local models, so one tool sets all geometry fields.

| Tool | Inputs | Behaviour |
| :--- | :--- | :--- |
| `get_workspace` | none | Current state, blockers, build status and queue length |
| `get_history` | `limit?`, `source?` | Recent actions from both sources |
| `list_surfaces` | `calc_mode?` | Samples, with IDs |
| `configure_lattice` | any geometry fields, including `surfaces` | Sets one or many fields as **one action and one undo step**. All or nothing |
| `set_viewer` | any viewer fields | Colours, shading, camera |
| `reset_workspace` | `scope`: `viewer` or `all` | Back to defaults |
| `undo` | `steps?` | See section 3 |
| `redo` | `steps?` | See section 3 |
| `calculate_lattice` | none | Builds from the current state; see below |
| `export_lattice` | `format`: `obj` or `igs` | Sends the browser a download button; reports `is_current` |

**Order inside `configure_lattice`:** mode, then surfaces, then everything else. "Revolve RevolveSrf" is therefore one call.

**Waiting for a build:** `calculate_lattice` returns `done`, `failed`, `rejected` or `running`. A DLL call cannot be interrupted, so after 120 seconds the tool returns `running` and the build continues. The result still reaches the browser, and the agent says the build is in progress.

**In the website chat**, the page builds and exports with the same functions as its Calculate and Export buttons, so the results are the same. The tool waits for the end of the build without a time limit, and never returns `running`. It fails if the page is closed.

### 5.2 MCP resources (3)

| URI | Content |
| :--- | :--- |
| `lattice://capabilities` | Modes, tile types, ranges, defaults and safety rules, generated from the Pydantic models |
| `lattice://samples` | Built-in surfaces and the modes they work in |
| `lattice://workspace` | Same as `get_workspace` |

Models do not read resources by themselves. The agent reads the first and third and puts them in the system prompt at the start of each turn. It also writes what the user set on the page after the model next to the new message, because models trust the conversation more than the system prompt.

### 5.3 Socket.IO events

Socket.IO is already forwarded by nginx, so no new route is needed.

| Direction | Event | Payload |
| :--- | :--- | :--- |
| → server | `workspace_open` | `{workspace_id?}`, sent on every connect; answered with `workspace_opened` |
| → server | `ui_action` | `{type, changes?}`; acknowledged with `{}` or `{error}` |
| → server | `chat_message` | `{conversation_id?, message_id, text, settings}`; acknowledged with `{}` or `{error}`. No `conversation_id` starts a new chat |
| → server | `chat_cancel` | `{conversation_id}` |
| → browser | `workspace_opened` | `{chat_on: false}`, or `{chat_on: true, workspace_id, settings, conversation_id, turns}` |
| → browser | `workspace_state_patch` | `{changes}` |
| → browser | `surface_loaded` | `{slot, surface_id, name, igs_b64}` |
| → browser | `chat_event` | `{conversation_id, message_id, type, ...}` with type `status`, `action`, `delta`, `done` or `error` |
| → browser | `export_ready` | `{download_token, file_type, is_current}` |
| → browser | `build_request` | none. The page runs Calculate and acknowledges at the end with `{status, message?}`: `done`, `failed`, or `rejected` if the build did not start |
| → browser | `export_request` | none. Acknowledged with `{download_token, is_current}` of the last finished build, or a `null` token |

`chat_event` fields, by type. The browser code is `react_frontend/src/api/types.ts`:

| Type | Fields | Notes |
| :--- | :--- | :--- |
| `status` | `state`: `thinking` or `building` | Sent as soon as a message arrives. The browser learns the ID of a new conversation from it, and can only cancel after that. |
| `action` | `action_id`, `changes`: list of `{field, from, to}` | Field names from `Workspace.values()` |
| `delta` | `text` | Optional: a piece of the reply |
| `done` | `text`, `cancelled?` | The whole reply. After `chat_cancel`, `cancelled` is true and `text` may be empty. |
| `error` | `message` | Safe to show to the user |

`done` and `error` end the message. The browser ignores later events for it, except `export_ready`, which it adds to the latest message.

`workspace_state_patch` and `surface_loaded`, as the browser code expects them:

- `changes` maps each changed setting to its new value, without the sizes of other tiles. The server sends it after each change by the model, and after undo and redo.
- A patch with `surfaces` clears every loaded surface. Afterwards, the server sends one `surface_loaded` for each surface in the list, including those that stay. This also applies to undo, redo and reset. After `workspace_opened`, the server sends the files again, because a reloaded page has lost them. A page that did not lose them ignores them.
- `slot` is 0 or 1. `name` is the file name, ending in `.igs`.
- The server sends no patch for `set_fields`, because the browser already has those values.

`ui_action` types are `set_fields`, `undo` and `redo`. The browser sends `set_fields` when the user pauses or releases a slider. `settings` in `chat_message` holds every setting on the page, so the model always works on what the user sees. A workspace runs one message at a time. The browser code that keeps both sides the same is `react_frontend/src/api/workspace.ts`.

### 5.4 Agent loop

1. Load the capabilities, current state, changes since the last chat turn, and recent messages.
2. Send them to the model with the converted tool definitions.
3. Run the returned tool calls in order through MCP and return the results to the model.
4. Repeat until the model answers in text or a limit in section 8 is reached.

If the model fails mid-turn, completed actions remain and the user is told which ones ran. The reply must be based on tool results: the agent may only say "built" after a `done` status. It answers in the user's language, including Hebrew.

---

## 6. Surfaces, Sessions and Storage

### Surfaces

| Source | How it gets a `surface_id` |
| :--- | :--- |
| **Upload** | None. The file stays in the page, and the page builds with it. After a reload, the user uploads it again, as before the chat. |
| **Sample** | Fixed ID such as `sample:DiskSimpleSrf`. When used, the server sends the file to the browser with `surface_loaded`. |

Paths are never accepted from the browser or the model, only IDs. A file must hold one surface. The engine refuses to build a file with several, and the chat says why.

**Sample compatibility** is written down in `lattice_ai/surface_tools.py`, because the files have no mode tags. Checked by building every sample:

- Extrusion: 18 of 23 samples work. 4 give a flat lattice, and `KnotVas1` fails ("not holding a surface").
- Revolution: 7 of 23 samples work. 15 crash the engine or give a flat lattice, and `KnotVas1` fails.
- Ruling: any two different samples work, unless they lie in the same plane. `KnotVas1` fails here too, and can end the whole process.

### Sessions

- The Socket.IO ID changes on every reconnect, so it cannot identify a workspace. The server creates a random `workspace_id`, and the browser keeps it in `sessionStorage` (one per tab).
- The server maps each socket to its workspace. The ID works like a password: it is never logged, put in a URL or shown to the model.
- A conversation belongs to one workspace. A new conversation starts with empty chat history but keeps the current model.
- On reconnect, parameters, surfaces and chat return. Built files are still deleted on disconnect, as today, so `build` becomes `null` and the user must rebuild before exporting.

### Storage

| Data | Where | Kept for |
| :--- | :--- | :--- |
| State, chats, actions | SQLite, `llm_data/lattice.db` | 7 days after last use |
| Built files | `last_results/<token>/`, unchanged | Until disconnect or the next build |

Git ignores `llm_data/`.

---

## 7. Changes to Existing Code

All changes to payloads are additive, so the current frontend keeps working.

| # | Where | Change | Why |
| :-: | :--- | :--- | :--- |
| 1 | `main.py`: `result`, `error` | Add `silent` | `result` did not say whether it is a preview. The browser counted its own requests, and a preview dropped because Lane B was busy left that count wrong. A build could then be shown as a preview. |
| 2 | `main.py`: `_finish_calculate` | Silent previews no longer create a download token or delete the last build | Build → change extrusion length → export failed with a 404, also without the chat. |
| 3 | `main.py`: `handle_calculate` | None. Only the chat refuses unsafe values | Calculate must work as before. It can still crash the server with these values. |
| 4 | `ToolPage.tsx` | Answer `build_request` and `export_request` | The chat builds and exports with the page's own functions. |
| 5 | `main.py`: `/convert_igs_to_obj` | None | The page builds, so the server does not need to store uploads. |
| 6 | `main.py`: startup | Create the `llm_core` services and register their events | |
| 7 | `ToolPage.tsx` | Route results by `silent`; send `ui_action`; apply patches | |
| 8 | `ToolPage.tsx` | Keep the chat panel outside the area frozen during a build | The page is made `inert` while calculating. |

Changes 1 and 2 also fix existing problems without the chat.

**DLL rules stay as they are:** builds go through Lane A and previews through Lane B. The agent never calls the DLL directly.

### New modules

| Package | Responsibility |
| :--- | :--- |
| `llm_core/schemas/` | Pydantic models, tile and mode registries, safety rules, errors |
| `llm_core/state/` | `WorkspaceState`, `SurfaceStore`, history, undo, SQLite |
| `llm_core/actions/` | Action Layer |
| `llm_core/engine/` | Engine Gateway interface, real adapter and fake for tests |
| `llm_core/mcp_server/` | Tools and resources, thin wrappers over actions |
| `llm_core/agent/` | Model client, agent loop, limits |

`llm_core` never imports `main.py`. `main.py` creates the services and passes in the queue and socket functions, which also makes `llm_core` testable without the DLL.

### Adding features later

| Feature | Edit by hand | Follows automatically |
| :--- | :--- | :--- |
| New parameter | DLL wrapper, `main.py`, React control, one Pydantic field | Tool schema, validation, undo, patches, prompt |
| New tile type or mode | DLL, `main.py` maps, `TILE_DEFS` or `CALC_MODE_DEFS`, registry entry, safety rule if needed | Tool schema, capabilities, prompt |
| New tool | One input model and one handler | Discovery by the agent |

A test must compare the Python registry with the frontend definitions so ranges cannot drift apart.

---

## 8. Security, Privacy and Limits

The site is public and has no login, so anyone can use the chat and spend the API budget.

| Risk | Measure |
| :--- | :--- |
| Cost | Credit limit on the OpenRouter key itself, plus a daily limit in the app that turns off cloud chat |
| Abuse | Per-IP and per-workspace rate limits |
| Runaway agent | Per-turn limits on tool calls, builds and time |
| Queue flooding | A workspace can have one LLM build queued or running at a time |
| Key leak | Set `LLM_API_KEY` in the server environment. **Never in `.env`: that file is committed to git.** |
| Prompt injection | File names and chat text are treated as data. Tools offer no shell, file path, URL or other-workspace access. |
| Log exposure | `lattice.log` and `calc_log` are sent to every connected browser and shown at `/viewlog`. Chat text, prompts and workspace IDs must never be written there. Log only action type, duration and error code. |
| Privacy | The chat panel states when a cloud model is used. Chat text, parameters and file names are sent to it; geometry is not. |

**Starting limits** (configurable, to be tuned in Milestone 3):

| Limit | Value |
| :--- | :--- |
| Message length | 2,000 characters |
| Tool calls per turn | 8 |
| Builds per turn | 1 |
| Model response timeout | 60 s |
| Messages per workspace | 10 per minute |
| Messages per IP | 30 per minute |
| Agent turns at once, whole site | 4 |

**Ollama context size:** its OpenAI-style endpoint reportedly [ignores a context size sent with the request](https://github.com/ollama/ollama/issues/16814) and can cut long prompts without an error, which may remove the tool definitions. Set `OLLAMA_CONTEXT_LENGTH` on the server (start with 16384) and confirm the loaded value with `/api/ps`.

---

## 9. The DLL Used in Development

Development uses the DLL in this repository, which is reported not to be the production one. **Geometry results are provisional until repeated on the production DLL on a licensed machine.**

| Finding on the repo DLL | Effect on this project |
| :--- | :--- |
| The same input gives different meshes on different runs | Tests must not compare exact face counts or files. The likely cause is the machine check in `Interface.c`, which degrades output on unlicensed machines. |
| "Failed to create desired lattice" is recorded but not returned | The app can report success for a bad build. This needs a DLL fix. |
| Some allowed values crash the process | Covered by the rules in section 4.2; other combinations may exist. |

**Needed from Gershon or the site team:**

1. The production DLL's SHA-256 and matching `Interface.h`. The repo copy starts with `4e38c9b67f2b`. The server runbook says production uses the repo's DLL, so this should be confirmed.
2. A build licensed for a development machine, or access to a licensed one.
3. DLL fixes: return the lattice error, and reject unsafe size and grading combinations.

The DLL stays replaceable: it is called only through `dll_instance.py`.

---

## 10. Decisions Needed

| # | Question | Proposal |
| :-: | :--- | :--- |
| 1 | Which DLL is in production, and can we get a licensed setup? | Needed before Milestone 3 |
| 2 | GUI changes are recorded through the Action Layer, while GUI previews and builds keep their existing events. Does this meet the core requirement? | Yes: same state, rules and history, with low risk to the live site |
| 3 | May we block unsafe combinations for GUI users too? | Yes, they can crash the site for everyone |
| 4 | Should the chat build automatically? | Build only when the user asks to build, create or calculate. Otherwise update the settings and offer to build. |
| 5 | May chat text go to a cloud model, and what is the monthly budget? | Cloud for development; supervisors decide for production |
| 6 | Which local model, and on what hardware? | Choose by pass rate on the section 11 scenarios, not in advance |
| 7 | Should the DLL run in its own process, so a crash cannot stop the site? | Recommended, as separate work after Milestone 3 |

---

## 11. Milestones and Testing

Numbering follows the brief.

| # | Deliverable | Done when |
| :-: | :--- | :--- |
| **1** | This document | Section 10 is answered |
| **2** | Changes 1–6, then `llm_core` with a fake engine and fake model | Unit tests pass for every module and the existing test suite stays green |
| **3** | Real DLL and real models | The scenarios below have been run on one cloud and one local model, with results recorded |
| **4** | Study of the site's server and client sides | Started during Milestone 2, as changes 1–6 depend on it |
| **5** | Chat UI design | Approved by Gershon and Boaz |
| **6** | Chat UI and changes 7–8, first with a mock, then the live backend | Frontend and end-to-end tests pass |
| **7** | Joint testing with Gershon and Boaz | Sign-off |

### Milestone 3 scenarios

In Milestone 3, GUI steps are simulated by sending `ui_action` events.

| # | Scenario | Expected |
| :-: | :--- | :--- |
| 1 | "Extrude DiskSimpleSrf by 15, cross tile 4×4×6, blue, and build" | Correct state, build `done` |
| 2 | "Revolve RevolveSrf with diagonal tiles" | Mode and surface set in one action |
| 3 | "Rule between RuledSrf1 and RuledSrf2" | Two surfaces in the right order |
| 4 | Cross-diagonal tile, small counts, build | Build `done` |
| 5 | "Make it thicker towards the end" | Grading raised at the end, within the safety rule |
| 6 | Cross with inner radius 0.3 and outer 0.2 | Refused, nothing changed, alternative offered |
| 7 | Default diagonal tile with grading 2.5 | Refused; the server stays up |
| 8 | GUI sets outer radius to 0.30, then "set inner to half of that" | Inner radius 0.15 |
| 9 | Uploaded file, then "build it" | Uses the upload |
| 10 | Three mixed GUI and chat edits, then "undo the last two" | Exact earlier state |
| 11 | Build, change the length, "export as OBJ" | Export works and is reported out of date |
| 12 | Colours, shading and camera | Only viewer fields change |
| 13 | Scenario 1 in Hebrew | Same state, Hebrew reply |
| 14 | "What did I change?" after GUI edits | Matches the history |
| 15 | User edits a field while the agent is changing it | User's value is kept |
| 16 | Queue full, model offline, KnotVas1 | Clear message, no partial change |

Run each scenario several times per model, because model output varies. Check the final state and action records, not the wording of the reply.

### Coding standards

As set in the brief: PEP 8 and type hints, functions up to about 30–40 lines with one responsibility, docstrings with purpose, inputs and outputs, no duplicated code, clear error handling, and tests for every module. Work is done on a copy of the site, with a progress summary saved to GitHub every two weeks.
