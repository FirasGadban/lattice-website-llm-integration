/* Prototype only: the same interface as the real socket client, answered in the browser. */
import type { CalculatePayload, CalculateTilePayload, ErrorPayload, LogLine, QueueRejectedPayload, QueueStatusPayload, ResultPayload, UpdatePayload } from './types'
import { meshTextToGzB64 } from '../lib/obj'
import { latticeObj, readIges, tileObj } from './sketchEngine'

type Events = { result: ResultPayload; error: ErrorPayload; update: UpdatePayload; queue: QueueStatusPayload; rejected: QueueRejectedPayload; connect: void; disconnect: void; log: LogLine }
const timings = { client_to_server_ms: null, time_processed_ms: 0, time_compress_ms: 0, time_parsed_ms: 0, overall_ms: 0 }
/** How long the sketch pretends to build. The real engine takes longer. */
const BUILD_MS = 2600

export class LatticeSocketClient {
  private handlers: { [K in keyof Events]?: Set<(p: Events[K]) => void> } = {}
  private on<K extends keyof Events>(k: K, h: (p: Events[K]) => void) { const set = (this.handlers[k] ??= new Set() as never) as Set<(p: Events[K]) => void>; set.add(h); return () => { set.delete(h) } }
  private emit<K extends keyof Events>(k: K, p: Events[K]) { (this.handlers[k] as Set<(p: Events[K]) => void> | undefined)?.forEach(h => h(p)) }
  private queue = Promise.resolve()

  disconnect() {}
  calculate(p: CalculatePayload) {
    this.queue = this.queue.then(async () => {
      if (!p.silent) { this.emit('queue', { state: 'calculating', silent: false }); await new Promise(r => setTimeout(r, BUILD_MS)); this.emit('update', { type: 'progress_end', progress: 100 }); await new Promise(r => setTimeout(r, 500)) }
      try {
        const obj = latticeObj(p.args, readIges(atob(p.surface_b64)), p.surface2_b64 ? readIges(atob(p.surface2_b64)) : undefined)
        this.emit('result', { kind: 'model_obj', filename: p.filename, obj_gz_b64: meshTextToGzB64(obj), download_token: `sketch-${Date.now()}`, timings })
      } catch (e) { this.emit('error', { message: e instanceof Error ? e.message : 'The lattice could not be made.' }) }
    })
  }
  calculateTile(p: CalculateTilePayload) { setTimeout(() => this.emit('result', { kind: 'tile_obj', filename: 'tile.obj', obj_gz_b64: meshTextToGzB64(tileObj(p.type, p.values)), timings }), 60) }
  onConnect(h: () => void) { return this.on('connect', h) }
  onDisconnect(h: () => void) { return this.on('disconnect', h) }
  onResult(h: (p: ResultPayload) => void) { return this.on('result', h) }
  onError(h: (p: ErrorPayload) => void) { return this.on('error', h) }
  onUpdate(h: (p: UpdatePayload) => void) { return this.on('update', h) }
  onLogUpdate(h: (p: LogLine) => void) { return this.on('log', h) }
  onLogError(h: (p: LogLine) => void) { return this.on('log', h) }
  onQueueStatus(h: (p: QueueStatusPayload) => void) { return this.on('queue', h) }
  onQueueRejected(h: (p: QueueRejectedPayload) => void) { return this.on('rejected', h) }
}
let shared: LatticeSocketClient | null = null
export function getLatticeSocket(): LatticeSocketClient { return (shared ??= new LatticeSocketClient()) }
