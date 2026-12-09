# Lattice Maker — LLM & MCP Architecture (Milestone 1)

> **Scope:** Architecture & LLM interface only — **no implementation code**.
> **Reference:** `docs/הטמעה של מודל שפה באתר.docx`
> **Stack:** **Official Python `mcp` SDK** (local-only) · **Pydantic** (built into `mcp`) · **Thin OpenAI-Compatible Agent Loop** (OpenRouter cloud + Ollama / vLLM / LM Studio local)

---

## 1. Core Stack & "On-Top" Principle

Our LLM/MCP system is a **non-invasive layer on top of the existing Lattice Maker app**:

- **Normal users (no chat):** Use the **exact existing code** (`ToolPage.tsx` → `main.py` → `MSDLL64.dll`) untouched — zero extra calls, zero LLM dependency, all existing tests stay green. If the LLM is offline, the site still works 100% normally.
- **Chat users:** Sending a prompt activates the layer on top. React attaches a lightweight snapshot of its current state (`current_ui_state` + `recent_ui_edits`), the Agent + Local MCP executes validated actions against the existing engine, and pushes `workspace_state_patch` + 3D results back to React.

| Piece | Role | Why |
| :--- | :--- | :--- |
| **Python `mcp` SDK** *(local-only)* | Internal MCP Server (`stdio` / loopback) exposing all app capabilities as Tools & Resources. Never exposed externally. | Standard, clean boundary between the LLM and app; easy to test locally in Milestone 2–3. |
| **Pydantic** *(built into `mcp`)* | **Quality control:** generates MCP JSON schemas and validates every action (types, bounds, geometric invariants). | Single source of truth; blocks invalid inputs before touching state or `MSDLL64.dll`. |
| **Thin OpenAI-Compatible Agent (`openai` SDK)** | **Brain:** dynamically loads tools via `mcp.list_tools()`, sends prompt + state to LLM, handles Pydantic retries, streams reply. | One standard API covers **OpenRouter** (cloud) AND **Ollama / vLLM / LM Studio** (local) via `base_url` + `api_key` + `model`. |

> **Note on DSPy:** Evaluated per project guidelines. Modern OpenRouter and local Ollama/vLLM models support native MCP tool calling directly over the OpenAI-compatible API, so a thin native loop avoids extra abstraction and keeps debugging/streaming simple (*"Prefer simplicity over clever solutions"*). Because the agent is decoupled from the MCP server, DSPy can still be plugged into `agent/` later (Milestone 3) *only if* small local models need automated few-shot optimization.

---

## 2. System Architecture

```mermaid
flowchart TD
    subgraph Browser["React Frontend (react_frontend)"]
        GUI["Existing GUI (LatticeMenu, TileMenu, Toolbar)"]
        Viewer["Existing 3D Viewer (ViewerScene + TileCard)"]
        Chat["Chat Panel (Future Milestone 5-6)"]
    end

    subgraph OnTop["New Layer ON TOP (Activates Only on Chat)"]
        Agent["Thin Agent Loop + Chat/Session Manager"]
        Models["OpenAI-Compatible LLM (OpenRouter Cloud | Ollama / vLLM / LM Studio Local)"]
        Pydantic["Pydantic Quality Control (Schemas, Bounds, Geometry Rules)"]
        MCP["Local MCP Server (Internal Only — Python mcp SDK: Tools & Resources)"]
        Actions["Action Layer + Session WorkspaceState & Undo History"]
    end

    subgraph Existing["Existing Lattice Maker Backend (Unchanged Core)"]
        Routes["Existing Flask / Socket.IO Handlers (main.py)"]
        LaneA["Lane A: CalcQueueManager -> dll_main (Full Lattice Build)"]
        LaneB["Lane B: BackgroundDllLane -> dll_background (Tile, IGS->OBJ, Macro)"]
        Disk["Disk (samples/igs, client_data, last_results, calc_log)"]
    end

    %% Untouched Normal Path
    GUI -->|"Normal clicks (no chat): existing path untouched"| Routes
    Routes --> LaneA
    Routes --> LaneB

    %% On-Top Chat & MCP Path
    Chat -->|"Prompt + current UI state snapshot"| Agent
    Agent <-->|"Chat + Tool Calls"| Models
    Agent -->|"Local MCP Tool Call"| Pydantic
    Agent -->|"Local MCP Resource Read"| MCP
    Pydantic -->|"Valid"| MCP
    Pydantic -.->|"Validation Error (Self-Correct)"| Agent
    MCP -->|"Action (source: llm)"| Actions
    Actions -->|"Heavy Build"| LaneA
    Actions -->|"Fast Preview"| LaneB

    LaneA <--> Disk
    LaneB <--> Disk

    %% Live Sync Back to Browser
    Actions -->|"Socket.IO: workspace_state_patch"| GUI
    Actions -->|"Socket.IO: workspace_state_patch"| Viewer
    LaneA -->|"Existing Socket.IO: queue_status, update, result"| Viewer
    LaneB -->|"Existing Socket.IO: result (tile / macro)"| Viewer
    Agent -->|"Reply + Action Summary"| Chat
```

---

## 3. Synchronized GUI + Chat Without Slowing Down Normal Use

- **Lazy State Sync on Chat:** While the user clicks normally in React, `ToolPage.tsx` works as usual (recording a tiny local log of committed UI edits). The instant the user sends a chat message, React sends `{prompt, current_ui_state, recent_ui_edits}` so the backend's `WorkspaceState` + `ActionHistory` immediately reflects every manual slider/color/file change.
- **Unified Action History & Undo:** Both manual edits (`source: "ui"`) and MCP tool calls (`source: "llm"`) share one `WorkspaceState` schema and undo/redo stack.
- **Live LLM → UI Push:** Every MCP tool execution emits `workspace_state_patch` (and normal `result` mesh events) over Socket.IO, updating `LatticeMenu`, `TileMenu`, `Toolbar`, and `ViewerScene` live so the user can grab any slider right after.
- **No Heavy Payloads in LLM Context:** Raw `.igs` files stay on disk (`samples/igs/` or `client_data/<session_id>/`); `.obj` meshes stream over Socket.IO. The LLM only sees compact IDs, parameter diffs, timings, and download tokens.

### End-to-End Flow (Chat Build → Normal GUI Edit → Chat Follow-Up → Undo)

```mermaid
sequenceDiagram
    actor User
    participant UI as React UI (Existing + Chat)
    participant Agent as Thin Agent + LLM
    participant MCP as Local MCP + Pydantic
    participant Core as Action Layer + State
    participant DLL as Existing Engine (Lane A / B)

    User->>UI: "Extrude DiskSimpleSrf by 15, cross tile 4x4x6, blue, build it"
    UI->>Agent: chat_message(prompt + current_ui_state)
    Agent->>MCP: Call configure_lattice(...)
    MCP->>Core: Validate & apply Action(source="llm")
    Core->>DLL: Lane B previews (iges2obj, macro, tile)
    Core-->>UI: workspace_state_patch + preview meshes
    Agent->>MCP: Call calculate_lattice()
    MCP->>DLL: Lane A CalcQueueManager -> dll_main
    DLL-->>UI: Existing queue_status / progress / result (OBJ + token)
    Agent-->>UI: "Built 4x4x6 cross lattice (export ready)."

    Note over User,DLL: User works normally in GUI (existing code only!)
    User->>UI: Drags Outer Radius slider to 0.30
    UI->>DLL: Existing calculate_tile -> preview updates (zero LLM calls)

    Note over User,DLL: User returns to Chat referencing their manual edit
    User->>UI: "Set inner radius to half of that"
    UI->>Agent: chat_message(prompt + current_ui_state [outer_radius=0.30])
    Agent->>MCP: Call set_tile_parameters(inner_radius=0.15)
    Core-->>UI: workspace_state_patch -> slider moves to 0.15 live!
```

---

## 4. Pydantic State & Validation Rules

All constraints match `main.py`, `calculation_params.ts`, `parameters.ts`, `LatticeMenu.tsx`, and `TileMenu.tsx`:

| Field | Type & Domain | Default | Rules |
| :--- | :--- | :--- | :--- |
| `calc_mode` | `"extrusion"` \| `"revolution"` \| `"ruling"` | `"extrusion"` | Changing mode clears loaded surfaces & active result |
| `extrude_length` | float `[0.1, 100.0]` | `10.0` | Valid only in `"extrusion"` mode |
| `surfaces` | list of `SurfaceRef` (`.igs` only) | `[]` | **1** file for extrusion/revolution, **2** for ruling; strict allowlisted path (no traversal) |
| `tile_type` | `"cross"` \| `"diagonal"` \| `"cross_diagonal"` | `"diagonal"` | Maps to DLL enum `0`, `1`, `2` |
| `tile_params` | Named union (converted to 3-double DLL array):<br>• `cross`: `outer_radius [0.01,0.5]`, `inner_radius [0.0,0.5]`<br>• `diagonal`: `center_size [0.01,0.49]`, `end_arm_size [0.01,0.5]`, `arm_smoothing [0.0,1.0]`<br>• `cross_diagonal`: `cross_radius [0.01,0.4]`, `diagonal_relative_radius [0.01,2.0]` | `0.15, 0.05`<br>`0.25, 0.25, 0.30`<br>`0.20, 0.50` | **`cross` invariant:** `inner_radius < outer_radius` (strict). Rejects unknown fields (`extra="forbid"`). |
| `nt1`, `nt2`, `nt3` | integers `[1, 10]` | `1, 1, 10` | `0,0,0` reserved strictly for internal silent macro preview |
| `g1`, `g2` | floats `[0.1, 2.5]` | `1.0, 1.0` | Linear arm-thickness grading along Z |
| `mesh_color`, `background_color` | Hex `#RGB` / `#RRGGBB` | `#00aaff`, `#ffffff` | Applied to main viewer & tile preview |
| `shading_mode` | `"normal"` \| `"gouraud"` \| `"phong"` | `"phong"` | `specular_gray [0,255]` (17) & `shininess [0,200]` (50) apply to `phong` |
| `camera_mode` | `"perspective"` \| `"orthographic"` | `"perspective"` | Preserves camera transform on switch |
| `tessellation_tolerance` | float `[0.0, 1.0]` (step `0.05`) | `0.0` | Display preview only (mirrors existing UI; DLL global `MSDLLSetPolyTolerance` kept isolated) |

**Validation Failures:** Pydantic returns `{error_code, field, message, allowed_constraint, recoverable}`. The Agent retries up to 2 times on LLM schema/formatting mistakes; impossible user requests (e.g., `inner_radius >= outer_radius`) are explained cleanly with zero state mutation.

---

## 5. Local MCP Server Specification (Tools & Resources)

### 5.1 MCP Resources (Read-Only Context)

| Resource URI | Returns |
| :--- | :--- |
| `lattice://catalog/capabilities` | Dynamically generated from registries/Pydantic: modes, tile types, parameter ranges, defaults, invariants |
| `lattice://catalog/samples` | All 23 built-in `.igs` files in `samples/igs/` with compatible `calc_mode` tags |
| `lattice://session/{id}/state` | Current `WorkspaceState` JSON + `state_version` |
| `lattice://session/{id}/history` | Recent `ActionHistory` (both `"ui"` and `"llm"` actions) |
| `lattice://system/queue` | Live Lane A queue depth (`waiting / 10`) & busy flag |

### 5.2 MCP Tools (18 Tools — Full App Coverage)

| Group | Tool | Inputs | Engine Lane | Behavior |
| :--- | :--- | :--- | :--- | :--- |
| **Inspect** | `get_workspace_state` | *(session)* | State | Returns current `WorkspaceState` |
| | `list_sample_surfaces` | `calc_mode?` | State | Lists `samples/igs/` + uploaded session surfaces |
| | `get_action_history` | `limit?`, `source?` | State | Returns recent UI + LLM action records |
| | `get_queue_status` | *(none)* | State | Checks Lane A availability |
| **Macro & Surfaces** | `set_calc_mode` | `calc_mode`, `extrude_length?` | State | Switches mode; clears incompatible surfaces/result |
| | `set_extrusion_length` | `extrude_length` | Lane B | Updates extrusion depth + silent macro preview |
| | `load_surfaces` | `surfaces` (1 or 2 sample/upload refs) | Lane B | Runs `iges2obj` + silent macro preview (`nt=0,0,0`) |
| | `remove_surface` | `slot` (`1` \| `2` \| `"all"`) | State | Removes surface(s) & clears stale preview/result |
| **Tile** | `set_tile_type` | `tile_type`, `tile_params?` | Lane B | Switches tile type + runs `MSDLLGetTile` preview |
| | `set_tile_parameters` | Named partial params for active tile | Lane B | Merges, validates invariants, refreshes tile preview |
| **Grid & Grading** | `set_tile_counts` | `nt1?`, `nt2?`, `nt3?` | State | Updates X/Y/Z counts (`1..10`) |
| | `set_grading` | `g1?`, `g2?` | State | Updates Z grading (`0.1..2.5`) |
| **Viewer** | `set_viewer_appearance` | `mesh_color?`, `background_color?`, `shading_mode?`, `specular_gray?`, `shininess?`, `camera_mode?` | State (UI) | Instant Socket.IO visual patch |
| | `reset_display_settings` | *(none)* | State (UI) | Restores default colors & Phong settings |
| | `set_tessellation_tolerance` | `tolerance` (`0.0..1.0`) | Lane B | Sequential surface re-convert + tile refresh |
| **Batch** | `configure_lattice` | Any subset of `WorkspaceState` parameters | State + single Lane B pass | **Universal atomic setter:** sets multiple fields in 1 LLM round-trip + 1 undo step |
| **Build & Export** | `calculate_lattice` | `timeout_seconds?` | **Lane A** (`dll_main`) | Enqueues on `CalcQueueManager`, streams progress, emits OBJ + `download_token` |
| | `export_lattice` | `format` (`"obj"` \| `"igs"`) | Disk / HTTP | Returns download descriptor for active token (`MSExtrd`/`MSRevolv`/`MSRuled`) |
| **Recovery** | `undo_action` / `redo_action` | `steps?` (default `1`) | State + Lane B | Reverts/reapplies any `"ui"` or `"llm"` action & syncs UI |
| | `reset_workspace` | `keep_surfaces?` | State + Lane B | Resets workspace to clean defaults |

---

## 6. Extensibility Design (Easy for Future Engineers)

The architecture is **schema- and registry-driven** — the Agent Loop never hardcodes parameter lists, enum options, or tool names in its prompt. Instead, it discovers everything at runtime via `mcp.list_tools()` and `lattice://catalog/capabilities`:

| Future Feature Example | What the Next Engineer Edits | What Updates Automatically (Zero Agent / Prompt Edits) |
| :--- | :--- | :--- |
| **New 3D parameter** *(e.g., 3 filling types: `"solid" \| "hollow" \| "hybrid"`)* | Add **1 typed field** (+ description) to Pydantic `WorkspaceState` / `configure_lattice` + wire into DLL & React UI. | Validation, `configure_lattice` MCP schema, `get_workspace_state`, Undo/Redo, `workspace_state_patch` sync, and LLM awareness. *(Optional dedicated `set_filling_type` tool = 1 tiny wrapper.)* |
| **New variant of existing feature** *(e.g., 4th tile type or 4th calc mode)* | Add **1 entry** to the central registry (mirroring `TILE_DEFS` / `TILE_TYPE_MAP`). | `set_tile_type`, `set_tile_parameters`, `configure_lattice`, `capabilities` resource, and all validation. |
| **Brand-new standalone tool** *(e.g., `measure_volume` or `slice_model`)* | Add **1 Pydantic input model + 1 `@mcp.tool()` handler** in `llm_core/mcp_server/`. | Auto-discovered by `mcp.list_tools()` and immediately usable by the LLM. |

---

## 7. Integration Rules & Module Layout

### 7.1 Engine & UI Integration
- **Local-Only MCP Boundary:** Runs privately inside the backend (`stdio` / loopback); never exposed via nginx or to external users.
- **Two-Lane DLL Safety:** `calculate_lattice` uses **Lane A** (`CalcQueueManager` → `dll_main`, max 10 waiting); fast previews (`iges2obj`, `calculate_tile`, silent macro) run sequentially on **Lane B** (`BackgroundDllLane` → `dll_background`).
- **Chat & Session Storage:** Lightweight SQLite store for multi-turn conversations, scrollable history, and session bindings; disconnect/TTL cleanup prevents leaks in `client_data/` and `last_results/`.
- **Audit Log & React API:** `calc_log/log.jsonl` adds `source` (`"ui"` | `"llm"`) and `action_id`. New chat/sync hooks live strictly inside `react_frontend/src/api/` alongside existing Socket.IO events.

### 7.2 Proposed Module Boundaries (Milestone 2)

| Package | Responsibility |
| :--- | :--- |
| `llm_core/schemas/` | Central registries + Pydantic models, bounds, invariants, error contracts |
| `llm_core/state/` | `WorkspaceState`, `SurfaceStore`, `ActionHistory`, undo/redo, SQLite chat store |
| `llm_core/actions/` | Action Layer bridging validated actions to `main.py` Lane A / Lane B & Socket.IO patches |
| `llm_core/mcp_server/` | Local-only Python `mcp` SDK server (`stdio` / loopback) |
| `llm_core/agent/` | Thin OpenAI-compatible client loop (OpenRouter + Ollama/vLLM/LM Studio) & retry handler |

---

## 8. Milestones & Open Decisions

| Milestone | Deliverable |
| :-: | :--- |
| **1 (Done)** | Architecture & MCP/LLM interface (this document, no code) |
| **2** | Implement `llm_core/` (Pydantic + State + Action Layer + Local MCP Server + Thin Agent) + unit tests |
| **3** | Connect to real `MSDLL64.dll` and verify **12+ end-to-end prompt scenarios** (Extrusion, Revolution, Ruling, all 3 tiles, grading, viewer settings, invalid radius rejection, GUI→Chat sync, undo, export, Hebrew prompt) across cloud (OpenRouter) & local (Ollama) models |
| **4–6** | Wire minimal state-snapshot/patch hook in React, get Chat UI approved by Gershon & Boaz, build with mock then live backend |
| **7** | Joint end-to-end testing with Gershon & Boaz |

### Open Decisions for Supervisor Sign-Off
1. **Default Local Model:** Which Ollama/vLLM model runs on Technion hardware (e.g., `qwen2.5:14b` or `llama3.1:8b`) alongside OpenRouter cloud models?
2. **Auto-Calculate Behavior:** Auto-run `calculate_lattice` on creation prompts (*"build a lattice..."*), or confirm first before heavy `cross_diagonal` runs?
