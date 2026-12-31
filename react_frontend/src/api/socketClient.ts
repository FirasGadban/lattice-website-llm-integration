import { io, Socket } from 'socket.io-client';
import type {
  CalculatePayload,
  CalculateTilePayload,
  ResultPayload,
  TileOBJResult,
  ModelOBJResult,
  ErrorPayload,
  UpdatePayload,
  LogLine,
  QueueStatusPayload,
  QueueRejectedPayload,
  ChatMessagePayload,
  ChatEvent,
  ExportReadyPayload,
  WorkspacePatchPayload,
  SurfaceLoadedPayload,
  BuildAnswer,
  ExportAnswer,
  Ack,
  UiActionPayload,
  WorkspaceOpenedPayload,
} from './types';

// ─── Raw server-emitted shapes (before normalisation) ────────────────────────

interface RawResult {
  kind?: string;
  filename?: string;
  obj_gz_b64?: string;
  timings?: TileOBJResult['timings'];
  args_echo?: ModelOBJResult['args_echo'];
  download_token?: string;
  saved_input_paths?: ModelOBJResult['saved_input_paths'];
  silent?: boolean;
}

interface RawError {
  msg?: string;
  message?: string;
  silent?: boolean;
}

// ─── Public callback types ────────────────────────────────────────────────────

type ResultHandler = (payload: ResultPayload) => void;
type ErrorHandler = (payload: ErrorPayload) => void;
type LogHandler = (line: LogLine) => void;
type ConnectHandler = () => void;
type DisconnectHandler = (reason: string) => void;

const ACK_TIMEOUT_MS = 5000;
const NO_ANSWER = 'The server did not answer. Check your connection and try again.';

// ─── LatticeSocketClient ──────────────────────────────────────────────────────

export class LatticeSocketClient {
  private socket: Socket;

  // '||' (not '??') deliberately: VITE_BACKEND_URL is left blank in .env for
  // local dev, and '??' doesn't treat an empty string as missing.
  constructor(serverUrl = import.meta.env.VITE_BACKEND_URL || import.meta.env.VITE_BACKEND_LOCAL_URL || '') {
    this.socket = io(serverUrl);
    this.socket.on('result', this.handleRawResult.bind(this));
    // The chat waits for an answer, so without a tool page to give one, it gets an empty one.
    for (const event of ['build_request', 'export_request']) {
      this.socket.on(event, (answer: (nothing: null) => void) => {
        if (this.socket.listeners(event).length === 1) answer(null);
      });
    }
    if (import.meta.env.DEV) {
      this.socket.on('[DEV] connect', () => console.log('[socket] connected', this.socket.id))
      this.socket.on('[DEV] disconnect', (reason) => console.log('[socket] disconnected:', reason))
    }
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  disconnect(): void {
    this.socket.disconnect();
  }

  get connected(): boolean {
    return this.socket.connected;
  }

  // ── Client → Server ───────────────────────────────────────────────────────

  calculate(payload: CalculatePayload): void {
    if (import.meta.env.DEV) {
      console.log('[socket] emit calculate:', { filename: payload.filename, args: payload.args, silent: payload.silent });
    }
    this.socket.emit('calculate', payload);
  }

  calculateTile(payload: CalculateTilePayload): void {
    if (import.meta.env.DEV) {
      console.log('[socket] emit calculate_tile:', payload);
    }
    this.socket.emit('calculate_tile', payload);
  }

  /** Without an ID the server makes a new workspace. onWorkspaceOpened() gets the answer. */
  openWorkspace(workspaceId?: string): void {
    this.socket.emit('workspace_open', { workspace_id: workspaceId });
  }

  sendUiAction(payload: UiActionPayload): Promise<Ack> {
    return this.request('ui_action', payload);
  }

  sendChatMessage(payload: ChatMessagePayload): Promise<Ack> {
    return this.request('chat_message', payload);
  }

  cancelChat(conversationId: string): void {
    this.socket.emit('chat_cancel', { conversation_id: conversationId });
  }

  // ── Server → Client ───────────────────────────────────────────────────────

  onConnect(handler: ConnectHandler): () => void {
    this.socket.on('connect', handler);
    return () => this.socket.off('connect', handler);
  }

  onDisconnect(handler: DisconnectHandler): () => void {
    this.socket.on('disconnect', handler);
    return () => this.socket.off('disconnect', handler);
  }

  /**
   * Unified result handler — receives TileOBJResult and ModelOBJResult.
   * Use the `kind` discriminant to branch:
   *   if (payload.kind === 'tile_obj') { ... }
   *   if (payload.kind === 'model_obj') { ... }
   */
  onResult(handler: ResultHandler): () => void {
    this.resultHandlers.add(handler);
    return () => this.resultHandlers.delete(handler);
  }

  onError(handler: ErrorHandler): () => void {
    this.socket.on('error', (raw: RawError) => {
      handler({ message: raw.msg ?? raw.message ?? 'Unknown server error', silent: raw.silent });
    });
    return () => this.socket.off('error', handler);
  }

  onUpdate(handler: (payload: UpdatePayload) => void): () => void {
    this.socket.on('update', handler);
    return () => this.socket.off('update', handler);
  }

  onLogUpdate(handler: LogHandler): () => void {
    this.socket.on('log_update', handler);
    return () => this.socket.off('log_update', handler);
  }

  onLogError(handler: LogHandler): () => void {
    this.socket.on('log_error', handler);
    return () => this.socket.off('log_error', handler);
  }

  onQueueStatus(handler: (payload: QueueStatusPayload) => void): () => void {
    this.socket.on('queue_status', handler);
    return () => this.socket.off('queue_status', handler);
  }

  onQueueRejected(handler: (payload: QueueRejectedPayload) => void): () => void {
    this.socket.on('queue_rejected', handler);
    return () => this.socket.off('queue_rejected', handler);
  }

  onWorkspaceOpened(handler: (payload: WorkspaceOpenedPayload) => void): () => void {
    this.socket.on('workspace_opened', handler);
    return () => this.socket.off('workspace_opened', handler);
  }

  onChatEvent(handler: (event: ChatEvent) => void): () => void {
    this.socket.on('chat_event', handler);
    return () => this.socket.off('chat_event', handler);
  }

  onExportReady(handler: (payload: ExportReadyPayload) => void): () => void {
    this.socket.on('export_ready', handler);
    return () => this.socket.off('export_ready', handler);
  }

  onWorkspacePatch(handler: (payload: WorkspacePatchPayload) => void): () => void {
    this.socket.on('workspace_state_patch', handler);
    return () => this.socket.off('workspace_state_patch', handler);
  }

  onSurfaceLoaded(handler: (payload: SurfaceLoadedPayload) => void): () => void {
    this.socket.on('surface_loaded', handler);
    return () => this.socket.off('surface_loaded', handler);
  }

  /** The chat asks the page to build what it shows. Call `answer` once, when the build has ended. */
  onBuildRequest(handler: (answer: (answer: BuildAnswer) => void) => void): () => void {
    this.socket.on('build_request', handler);
    return () => this.socket.off('build_request', handler);
  }

  /** The chat asks for the last finished build. */
  onExportRequest(handler: (answer: (answer: ExportAnswer) => void) => void): () => void {
    this.socket.on('export_request', handler);
    return () => this.socket.off('export_request', handler);
  }

  // ── Internal ──────────────────────────────────────────────────────────────

  private resultHandlers = new Set<ResultHandler>();

  /** Fails at once when offline. Socket.IO would keep the request and send it much later. */
  private async request(event: string, payload: object): Promise<Ack> {
    if (!this.socket.connected) return { error: NO_ANSWER };
    try {
      return await this.socket.timeout(ACK_TIMEOUT_MS).emitWithAck(event, payload);
    } catch {
      return { error: NO_ANSWER };
    }
  }

  private handleRawResult(raw: RawResult): void {
    const payload: ResultPayload = raw.kind === 'model_obj'
      ? {
          kind: 'model_obj',
          filename: raw.filename ?? '',
          obj_gz_b64: raw.obj_gz_b64 ?? '',
          download_token: raw.download_token ?? '',
          timings: raw.timings!,
          args_echo: raw.args_echo,
          saved_input_paths: raw.saved_input_paths,
          silent: raw.silent,
        }
      : {
          kind: 'tile_obj',
          filename: raw.filename ?? '',
          obj_gz_b64: raw.obj_gz_b64 ?? '',
          timings: raw.timings!,
        };

    this.resultHandlers.forEach((h) => h(payload));
  }
}

// ─── Singleton ────────────────────────────────────────────────────────────────

let _client: LatticeSocketClient | null = null;

export function getLatticeSocket(): LatticeSocketClient {
  if (!_client) _client = new LatticeSocketClient();
  return _client;
}