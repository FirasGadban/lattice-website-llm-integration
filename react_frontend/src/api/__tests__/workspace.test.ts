import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkspaceSync, type WorkspaceTransport } from '../workspace'
import type { Ack, WorkspaceChanges, WorkspaceOpenedPayload } from '../types'

const DIAGONAL = { tile_type: 'diagonal', center_size: 0.25, end_arm_size: 0.25, arm_smoothing: 0.3 }
const PAGE: WorkspaceChanges = { nt1: 1, nt2: 1, surfaces: [], ...DIAGONAL }
const QUIET = 300

let server: {
  connect: () => void
  opened: (answer: WorkspaceOpenedPayload) => void
  patch: (payload: { changes: WorkspaceChanges }) => void
}
let transport: WorkspaceTransport
let shown: WorkspaceChanges[]
let sync: WorkspaceSync
let stop: () => void

const sendUiAction = vi.fn<WorkspaceTransport['sendUiAction']>()
const sendChatMessage = vi.fn<WorkspaceTransport['sendChatMessage']>()
const openWorkspace = vi.fn<WorkspaceTransport['openWorkspace']>()
const cancelChat = vi.fn<WorkspaceTransport['cancelChat']>()

const open = (workspace_id: string, settings: WorkspaceChanges) =>
  server.opened({ chat_on: true, workspace_id, settings, conversation_id: null, turns: [] })
const wait = (ms = QUIET) => vi.advanceTimersByTimeAsync(ms)
const sent = () => sendUiAction.mock.calls.map(([action]) => action)

function visit() {
  shown = []
  sync = new WorkspaceSync(transport)
  sync.onWorkspacePatch(changes => shown.push(changes))
  sync.setPage(PAGE)
  stop = sync.start()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  sessionStorage.clear()
  sendUiAction.mockResolvedValue({})
  sendChatMessage.mockResolvedValue({})
  server = {} as typeof server
  const off = () => {}
  transport = {
    connected: true, sendUiAction, sendChatMessage, openWorkspace, cancelChat,
    onConnect: handler => { server.connect = handler; return off },
    onWorkspaceOpened: handler => { server.opened = handler; return off },
    onWorkspacePatch: handler => { server.patch = handler; return off },
    onChatEvent: () => off, onExportReady: () => off, onSurfaceLoaded: () => off,
    onBuildRequest: () => off, onExportRequest: () => off,
  }
  visit()
})
afterEach(() => { stop(); vi.useRealTimers() })

it('returns to the same workspace after a reload and shows its settings', async () => {
  expect(openWorkspace).toHaveBeenLastCalledWith(undefined)
  open('w1', PAGE)
  stop()
  visit()
  expect(openWorkspace).toHaveBeenLastCalledWith('w1')
  open('w1', { ...PAGE, nt2: 4 })
  expect(shown).toEqual([{ nt2: 4 }])
  await wait()
  expect(sent()).toEqual([])
})

it('gives a new workspace what the page already shows', async () => {
  sync.setPage({ ...PAGE, nt1: 3 })
  open('w1', PAGE)
  await wait()
  expect(shown).toEqual([])
  expect(sent()).toEqual([{ type: 'set_fields', changes: { nt1: 3 } }])
})

it('sends a slider change once, after the user releases the slider', async () => {
  open('w1', PAGE)
  window.dispatchEvent(new Event('pointerdown'))
  for (const nt1 of [2, 3, 4]) { sync.setPage({ ...PAGE, nt1 }); await wait(1000) }
  expect(sent()).toEqual([])
  window.dispatchEvent(new Event('pointerup'))
  await wait()
  expect(sent()).toEqual([{ type: 'set_fields', changes: { nt1: 4 } }])
  await wait(1000)
  expect(sent()).toHaveLength(1)
})

it('does not send a change of the chat back to the server', async () => {
  open('w1', PAGE)
  server.patch({ changes: { tile_type: 'cross', outer_radius: 0.2, inner_radius: 0.1 } })
  expect(shown).toEqual([{ tile_type: 'cross', outer_radius: 0.2, inner_radius: 0.1 }])
  sync.setPage({ nt1: 1, nt2: 1, surfaces: [], tile_type: 'cross', outer_radius: 0.2, inner_radius: 0.1 })
  await wait()
  expect(sent()).toEqual([])
})

it('keeps a value that the user is changing when the chat changes the same one', async () => {
  open('w1', PAGE)
  sync.setPage({ ...PAGE, nt1: 5 })
  server.patch({ changes: { nt1: 2, nt2: 2 } })
  expect(shown).toEqual([{ nt2: 2 }])
  await wait()
  expect(sent()).toEqual([{ type: 'set_fields', changes: { nt1: 5 } }])
})

it('keeps the tile and its sizes together when the chat changes the tile during a size change', async () => {
  open('w1', PAGE)
  sync.setPage({ ...PAGE, center_size: 0.4 })
  server.patch({ changes: { nt2: 2, tile_type: 'cross', outer_radius: 0.2, inner_radius: 0.1 } })
  expect(shown).toEqual([{ nt2: 2 }])
  await wait()
  expect(sent()).toEqual([{ type: 'set_fields', changes: { ...DIAGONAL, center_size: 0.4 } }])
})

it('shows a size from the chat while the user changes another size of the same tile', async () => {
  open('w1', PAGE)
  sync.setPage({ ...PAGE, center_size: 0.4 })
  server.patch({ changes: { end_arm_size: 0.3 } })
  expect(shown).toEqual([{ end_arm_size: 0.3 }])
  await wait()
  expect(sent()).toEqual([{ type: 'set_fields', changes: { center_size: 0.4 } }])
})

it('lets the chat change a value that only the message brought to the server', async () => {
  open('w1', PAGE)
  sendChatMessage.mockImplementationOnce(async () => {
    server.patch({ changes: { nt2: 4 } })
    return {}
  })
  sendUiAction.mockImplementationOnce(async () => {
    sync.setPage({ ...PAGE, nt1: 3, nt2: 8 })
    return {}
  })
  sync.setPage({ ...PAGE, nt1: 3 })
  await sync.sendChatMessage({ message_id: 'm1', text: 'half of that' })
  expect(shown).toEqual([{ nt2: 4 }])
  await wait()
  expect(sent()).toEqual([{ type: 'set_fields', changes: { nt1: 3 } }])
})

it('sends the other settings while the user types a color', async () => {
  const page = { ...PAGE, mesh_color: '#00aaff' }
  sync.setPage(page)
  open('w1', page)
  sync.setPage({ ...page, mesh_color: '#ff', nt1: 3 })
  await wait()
  sync.setPage({ ...page, mesh_color: '#ff0', nt1: 3 })
  await wait()
  expect(sent().map(({ changes }) => changes)).toEqual([{ nt1: 3 }, { mesh_color: '#ff0' }])
})

it('sends a waiting change before a message, and all the settings with it', async () => {
  open('w1', PAGE)
  sync.setPage({ ...PAGE, nt2: 4 })
  let answer: (ack: Ack) => void
  sendUiAction.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
  void sync.sendChatMessage({ message_id: 'm1', text: 'half of that' })
  sync.cancelChat('c1')
  await wait()
  expect(sendChatMessage).not.toHaveBeenCalled()
  answer!({})
  await wait()
  expect(sendChatMessage).toHaveBeenCalledWith({ message_id: 'm1', text: 'half of that', settings: { ...PAGE, nt2: 4 } })
  expect(cancelChat.mock.invocationCallOrder[0]).toBeGreaterThan(sendChatMessage.mock.invocationCallOrder[0])
})

it('sends a refused change again, together with its correction', async () => {
  open('w1', PAGE)
  sendUiAction.mockResolvedValueOnce({ error: 'This value is not allowed: nt1.' })
  sync.setPage({ ...PAGE, nt1: 2.5, nt2: 3 })
  await wait()
  sync.setPage({ ...PAGE, nt1: 2, nt2: 3 })
  await wait()
  expect(sent()[1]).toEqual({ type: 'set_fields', changes: { nt1: 2, nt2: 3 } })
})

it('keeps what the user changed while the connection was gone', async () => {
  open('w1', PAGE)
  sendUiAction.mockResolvedValueOnce({ error: 'offline' })
  sync.setPage({ ...PAGE, nt1: 3 })
  await wait()
  server.connect()
  open('w1', { ...PAGE, nt2: 2 })
  expect(shown).toEqual([{ nt2: 2 }])
  await wait()
  expect(sent()[1]).toEqual({ type: 'set_fields', changes: { nt1: 3 } })
})

it('refuses a message until the workspace is open again, so an offline change is not lost', async () => {
  open('w1', PAGE)
  sendUiAction.mockResolvedValueOnce({ error: 'offline' })
  sync.setPage({ ...PAGE, nt1: 3 })
  await wait()
  server.connect()
  expect((await sync.sendChatMessage({ message_id: 'm1', text: 'half of that' })).error).toBeTruthy()
  expect(sendChatMessage).not.toHaveBeenCalled()
  open('w1', PAGE)
  expect(shown).toEqual([])
  await wait()
  expect(sent()[1]).toEqual({ type: 'set_fields', changes: { nt1: 3 } })
})

it('sends a waiting change before undo and returns the server\'s answer', async () => {
  open('w1', PAGE)
  sync.setPage({ ...PAGE, nt1: 3 })
  sendUiAction.mockResolvedValueOnce({}).mockResolvedValueOnce({ error: 'There is nothing to undo.' })
  expect(await sync.travel('undo')).toEqual({ error: 'There is nothing to undo.' })
  expect(sent().map(({ type }) => type)).toEqual(['set_fields', 'undo'])
})

it('sends nothing when the chat is off', async () => {
  server.opened({ chat_on: false })
  sync.setPage({ ...PAGE, nt1: 3 })
  await wait()
  expect(sent()).toEqual([])
})

it('loads the same surfaces again only when the mode changes, because the page then drops its files', () => {
  sync.setPage({ ...PAGE, calc_mode: 'extrusion' })
  open('w1', { ...PAGE, calc_mode: 'extrusion' })
  server.patch({ changes: { surfaces: ['Fat'] } })
  server.patch({ changes: { surfaces: ['Fat'], nt1: 2 } })
  server.patch({ changes: { calc_mode: 'revolution', surfaces: ['Fat'] } })
  expect(shown).toEqual([{ surfaces: ['Fat'] }, { nt1: 2 }, { calc_mode: 'revolution', surfaces: ['Fat'] }])
})
