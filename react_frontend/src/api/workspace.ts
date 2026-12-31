import type { LatticeSocketClient } from './socketClient'
import type { Ack, ChatMessagePayload, UiActionPayload, WorkspaceChanges, WorkspaceOpenedPayload } from './types'
import { TILE_DEFS } from '../calculation_params'

/** Where the tab keeps its workspace ID, which works like a password: keep it out of URLs and logs. */
const STORAGE_KEY = 'lattice-workspace'
const QUIET_MS = 300

/** The part of the socket client that the chat uses, so a fake can stand in for it. */
export type WorkspaceTransport = Pick<LatticeSocketClient,
  | 'connected' | 'openWorkspace' | 'sendUiAction' | 'sendChatMessage' | 'cancelChat' | 'onConnect' | 'onWorkspaceOpened'
  | 'onChatEvent' | 'onExportReady' | 'onWorkspacePatch' | 'onSurfaceLoaded'
  | 'onBuildRequest' | 'onExportRequest'>

type Settings = Record<string, unknown>

const TILE_SIZES = Object.values(TILE_DEFS).flatMap(tile => tile.sliders.map(({ field }) => field as string))
const TILE_FIELDS = ['tile_type', ...TILE_SIZES]
const COLORS = ['mesh_color', 'background_color']

/** The settings without the sizes of other tiles. */
function withoutOtherSizes(settings: Settings): Settings {
  const own = TILE_DEFS[settings.tile_type as string]?.sliders.map(({ field }) => field as string) ?? []
  return Object.fromEntries(Object.entries(settings).filter(([name]) => !TILE_SIZES.includes(name) || own.includes(name)))
}

const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** Keeps the settings on the page and on the server the same. A change that the user made and the server does not have yet wins. */
export class WorkspaceSync {
  /** What the page shows. */
  private page: Settings = {}
  /** What the server has, as far as the page knows. */
  private synced: Settings | undefined
  private isOpen = false
  private isPointerDown = false
  private timer: number | undefined
  private applyToPage: (changes: WorkspaceChanges) => void = () => {}
  /** One request at a time, because the server handles each one in its own thread. */
  private queue: Promise<unknown> = Promise.resolve()
  private transport: WorkspaceTransport

  constructor(transport: WorkspaceTransport) {
    this.transport = transport
  }

  /** Connect. Call it after everything that listens has subscribed. */
  start(): () => void {
    const open = () => {
      this.isOpen = false
      this.transport.openWorkspace(sessionStorage.getItem(STORAGE_KEY) ?? undefined)
    }
    const listeners = new AbortController()
    const setPointer = (isDown: boolean) => () => { this.isPointerDown = isDown; this.sendSoon() }
    window.addEventListener('pointerdown', setPointer(true), { capture: true, signal: listeners.signal })
    window.addEventListener('pointerup', setPointer(false), { capture: true, signal: listeners.signal })
    window.addEventListener('pointercancel', setPointer(false), { capture: true, signal: listeners.signal })
    const unsubscribe = [
      this.transport.onConnect(open),
      this.transport.onWorkspaceOpened(answer => this.handleOpened(answer)),
      this.transport.onWorkspacePatch(({ changes }) => this.receive(changes)),
    ]
    if (this.transport.connected) open()
    return () => {
      unsubscribe.forEach(off => off())
      listeners.abort()
      window.clearTimeout(this.timer)
      void this.sendChanges()
    }
  }

  /** Report all the settings that the page shows. They are sent when the user pauses or releases the slider. */
  setPage(settings: WorkspaceChanges): void {
    // A half-typed color would make the server refuse the other settings too, so the last whole one stays.
    this.page = Object.fromEntries(Object.entries(settings).map(([name, value]) =>
      [name, COLORS.includes(name) && !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value as string) ? this.page[name] : value]))
    this.synced ??= this.page
    this.sendSoon()
  }

  /** `handler` gets the changes that the page does not show yet. */
  onWorkspacePatch(handler: (changes: WorkspaceChanges) => void): void {
    this.applyToPage = handler
  }

  sendChatMessage(message: ChatMessagePayload): Promise<Ack> {
    void this.sendChanges()
    return this.enqueue(async () => {
      if (!this.isOpen) return { error: 'The chat is not connected yet. Try again.' }
      const before = this.synced
      // Set before the answer, because the changes of the model can overtake it.
      const sent = this.synced = withoutOtherSizes({ ...before, ...this.page })
      const answer = await this.transport.sendChatMessage({ ...message, settings: this.page })
      if (answer.error && this.synced === sent) this.synced = before
      return answer
    })
  }

  /** Queued, so that it cannot overtake the message that it cancels. */
  cancelChat(conversationId: string): void {
    void this.enqueue(async () => this.transport.cancelChat(conversationId))
  }

  travel(type: 'undo' | 'redo'): Promise<Ack> {
    void this.sendChanges()
    return this.enqueue(() => this.transport.sendUiAction({ type }))
  }

  onChatEvent: WorkspaceTransport['onChatEvent'] = handler => this.transport.onChatEvent(handler)
  onExportReady: WorkspaceTransport['onExportReady'] = handler => this.transport.onExportReady(handler)
  onSurfaceLoaded: WorkspaceTransport['onSurfaceLoaded'] = handler => this.transport.onSurfaceLoaded(handler)
  onBuildRequest: WorkspaceTransport['onBuildRequest'] = handler => this.transport.onBuildRequest(handler)
  onExportRequest: WorkspaceTransport['onExportRequest'] = handler => this.transport.onExportRequest(handler)
  onWorkspaceOpened: WorkspaceTransport['onWorkspaceOpened'] = handler => this.transport.onWorkspaceOpened(handler)

  private handleOpened(answer: WorkspaceOpenedPayload): void {
    if (!answer.chat_on) return
    const isKnown = answer.workspace_id === sessionStorage.getItem(STORAGE_KEY)
    sessionStorage.setItem(STORAGE_KEY, answer.workspace_id)
    this.isOpen = true
    // A new workspace has only defaults, so there the page wins.
    if (isKnown) this.receive(answer.settings)
    else this.synced = { ...answer.settings }
    this.sendSoon()
  }

  private receive(changes: WorkspaceChanges): void {
    const synced = this.synced ?? {}
    const isUnsent = (name: string) => name in this.page && !isSame(this.page[name], synced[name])
    // A size has no meaning without its tile, so with an unsent one the page also keeps its tile and all the sizes.
    const keepsTile = TILE_FIELDS.some(isUnsent) && this.page.tile_type !== (changes.tile_type ?? synced.tile_type)
    const isNew = (name: string, value: unknown) => !isUnsent(name) && !isSame(this.page[name], value)
    // The page drops its files when the mode changes, so then the same surfaces have to load again.
    const reloads = changes.calc_mode !== undefined && isNew('calc_mode', changes.calc_mode)
    const news = Object.fromEntries(Object.entries(changes).filter(([name, value]) =>
      !(keepsTile && TILE_FIELDS.includes(name)) && (isNew(name, value) || (reloads && name === 'surfaces' && !isUnsent(name)))))
    this.synced = withoutOtherSizes({ ...synced, ...changes })
    this.sendSoon()
    if (Object.keys(news).length === 0) return
    this.page = withoutOtherSizes({ ...this.page, ...news })
    this.applyToPage(news)
  }

  private sendSoon(): void {
    window.clearTimeout(this.timer)
    if (!this.isPointerDown) this.timer = window.setTimeout(() => void this.sendChanges(), QUIET_MS)
  }

  /** A refused change stays unsent. The next chat message names the wrong value. */
  private sendChanges(): Promise<void> {
    return this.enqueue(async () => {
      const synced = this.synced ?? {}
      const changes = Object.fromEntries(Object.entries(this.page).filter(([name, value]) => !isSame(value, synced[name])))
      if (!this.isOpen || Object.keys(changes).length === 0) return
      const action: UiActionPayload = { type: 'set_fields', changes }
      const { error } = await this.transport.sendUiAction(action)
      if (!error) this.synced = withoutOtherSizes({ ...this.synced, ...changes })
    })
  }

  private enqueue<T>(request: () => Promise<T>): Promise<T> {
    const result = this.queue.then(request)
    this.queue = result
    return result
  }
}

/** What useChat() needs. */
export type ChatBackend = Pick<WorkspaceSync,
  'sendChatMessage' | 'cancelChat' | 'onChatEvent' | 'onExportReady' | 'onWorkspaceOpened'>
