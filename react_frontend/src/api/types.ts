import type { CalcMode, TileType } from "../calculation_params";
import type { ShadingMode, TileSizeField } from "../lib/parameters";
import type { ChatTurn } from "../lib/chat";

export interface CalculateArgs {
  tileType: TileType;
  calcMode: CalcMode;
  nt1: number;
  nt2: number;
  nt3: number;
  /** Tile shape parameters, any length (one per slider of the chosen tile type). */
  tileParams: number[];
  g1: number;
  g2: number;
  extrudeLength?: number;  // extrusion mode only; backend defaults to 10.0 when absent
}

export interface CalculatePayload {
  filename: string;
  /** base64-encoded bytes of the uploaded surface IGS file. */
  surface_b64: string;
  /** base64-encoded bytes of the second surface, ruling mode only. */
  surface2_b64?: string;
  /** performance.now() value captured just before emit, for round-trip timing */
  client_ts: number;
  args: CalculateArgs;
  tolerance: number;
  /**
   * True for the frontend's own automatic macro-shape-preview calls (fired
   * on upload / calc-mode change / extrude-length debounce), as opposed to
   * the user's explicit Calculate click. Silent requests still queue for
   * real on the server (DLL serialization is unaffected) but never surface
   * queue_status/queue_rejected UI. Absent/false for a real Calculate click.
   */
  silent?: boolean;
}

// ─── calculate_tile event ────────────────────────────────────────────────────

export interface CalculateTilePayload {
  type: TileType;
  /** Tile shape parameters, any length (one per slider of the chosen tile type). */
  values: number[];
  tolerance: number;
}

// ─── result event (server → client) ──────────────────────────────────────────
//
// calculate_tile  → one TileOBJResult  (kind: 'tile_obj')
// calculate       → one ModelOBJResult (kind: 'model_obj', carries OBJ + download_token)

export interface Timings {
  /** null when client_ts was not provided in the request */
  client_to_server_ms: number | null;
  time_processed_ms: number;
  time_compress_ms: number;
  time_parsed_ms: number;
  overall_ms: number;
}

/** Emitted by calculate_tile — tile preview geometry only. */
export interface TileOBJResult {
  kind: 'tile_obj';
  filename: string;
  /** base64( gzip( OBJ ) ) */
  obj_gz_b64: string;
  timings: Timings;
}

/** Emitted by calculate — full lattice result with download token (empty for a silent preview). */
export interface ModelOBJResult {
  kind: 'model_obj';
  filename: string;
  /** base64( gzip( OBJ ) ) */
  obj_gz_b64: string;
  download_token: string;
  timings: Timings;
  args_echo?: CalculateArgs;
  /** Paths (server-side) to the original surface file(s) this calculation used. */
  saved_input_paths?: string[];
  /** The request's own `silent` flag. */
  silent?: boolean;
}

export type ResultPayload = TileOBJResult | ModelOBJResult;

// ─── queue_status / queue_rejected events (server → client) ─────────────────
//
// calculate can now be served immediately, wait in a bounded (max 10) queue,
// or be rejected outright if the waiting room is full. `silent` mirrors the
// request's own `silent` flag so the frontend can tell a background
// macro-preview call apart from the user's own Calculate click.

export type QueueStatusPayload =
  | { state: 'waiting'; position: number; aheadCount: number; silent: boolean }
  | { state: 'calculating'; silent: boolean };

export interface QueueRejectedPayload {
  message: string;
  silent: boolean;
}

// ─── error event (server → client) ───────────────────────────────────────────
//
// The server uses two inconsistent shapes; ErrorPayload normalises them.

export interface ErrorPayload {
  /** normalised message (from either `msg` or `message` field) */
  message: string;
  /** Set when a silent preview failed, not the user's own calculation. */
  silent?: boolean;
}

// ─── update event (server → client) ─────────────────────────────────────────

export type UpdatePayload =
  | { type: 'progress_start';   message: string }
  | { type: 'progress_update';  progress: number }
  | { type: 'progress_end';     progress: 100 }
  | { type: 'progress_sending' };

// ─── chat events (docs/llm_mcp_architecture.md, section 5.3) ─────────────────

/** The server's answer to a request. `error` can be shown to the user. */
export interface Ack {
  error?: string;
}

export interface UiActionPayload {
  type: 'set_fields' | 'undo' | 'redo';
  changes?: WorkspaceChanges;
}

export type WorkspaceOpenedPayload =
  | { chat_on: false }
  | {
      chat_on: true;
      workspace_id: string;
      settings: WorkspaceChanges;
      conversation_id: string | null;
      turns: ChatTurn[];
    };

export interface ChatMessagePayload {
  /** Absent in the first message: the server then starts a new conversation. */
  conversation_id?: string;
  message_id: string;
  text: string;
  /** All the settings that the page shows. WorkspaceSync adds them. */
  settings?: WorkspaceChanges;
}

export interface ChatChange {
  /** A name from the server's Workspace.values(), such as nt1 or inner_radius. */
  field: string;
  from: unknown;
  to: unknown;
}

export type ChatEventBody =
  | { type: 'status'; state: 'thinking' | 'building' }
  | { type: 'action'; action_id: string; changes: ChatChange[] }
  | { type: 'delta'; text: string }
  /** `text` is the whole reply, so a server that sends no deltas works too. */
  | { type: 'done'; text: string; cancelled?: boolean }
  | { type: 'error'; message: string };

export type ChatEvent = ChatEventBody & { conversation_id: string; message_id: string };

export interface ExportReadyPayload {
  download_token: string;
  file_type: 'obj' | 'igs';
  /** False when the settings changed after the build. */
  is_current: boolean;
}

/** How the build that the chat asked for ended. 'rejected' means that it did not start. */
export interface BuildAnswer {
  status: 'done' | 'failed' | 'rejected';
  message?: string;
}

/** The last finished build on the page, if any. */
export interface ExportAnswer {
  download_token: string | null;
  /** Whether that build matches the settings and files on the page. */
  is_current: boolean;
}

/** New values by their names in the server's Workspace.values(). */
export type WorkspaceChanges = Partial<Record<TileSizeField, number>> & {
  calc_mode?: CalcMode;
  surfaces?: string[];
  extrude_length?: number;
  nt1?: number;
  nt2?: number;
  nt3?: number;
  g1?: number;
  g2?: number;
  tile_type?: TileType;
  mesh_color?: string;
  background_color?: string;
  shading_mode?: ShadingMode;
  specular_gray?: number;
  shininess?: number;
  camera_mode?: 'perspective' | 'orthographic';
};

export interface WorkspacePatchPayload {
  changes: WorkspaceChanges;
}

/** Follows a patch with `surfaces`, once for each surface. */
export interface SurfaceLoadedPayload {
  slot: 0 | 1;
  surface_id: string;
  /** File name, ending in .igs. */
  name: string;
  igs_b64: string;
}

// ─── log events (server → client) ────────────────────────────────────────────

export interface LogLine {
  data: string;
}

// ─── HTTP download ────────────────────────────────────────────────────────────

export interface DownloadRequest {
  token: string;
  file_type: 'obj' | 'igs';
}

// ─── Client-side validation ───────────────────────────────────────────────────

/**
 * A validation error raised by a UI component that blocks the calculate action.
 * Components report errors via onValidationChange(source, errors).
 * ToolPage aggregates by source key and blocks calculate when any errors exist.
 */
export interface ValidationError {
  message: string;
}


