import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { userEvent, within } from 'storybook/test'
import { meshTextToGzB64 } from '../../lib/obj'
import type { BuildAnswer, ExportAnswer, ResultPayload, SurfaceLoadedPayload, WorkspaceChanges, WorkspaceOpenedPayload } from '../../api/types'

/* ─── The server, the chat and the 3D canvas are replaced. The page and its controls are real. ─── */

const server = vi.hoisted(() => ({
  patch: (() => {}) as (payload: { changes: object }) => void,
  surface: (() => {}) as (payload: object) => void,
  chatEvent: (() => {}) as (event: object) => void,
  result: (() => {}) as (payload: object) => void,
  opened: (() => {}) as (payload: object) => void,
  error: (() => {}) as (payload: object) => void,
  disconnect: (() => {}) as () => void,
  rejected: (() => {}) as (payload: object) => void,
  build: (() => {}) as (answer: (answer: BuildAnswer) => void) => void,
  export: (() => {}) as (answer: (answer: ExportAnswer) => void) => void,
  uiAction: vi.fn(),
  chatMessage: vi.fn(),
  cancelChat: vi.fn(),
  calculate: vi.fn(),
  calculateTile: vi.fn(),
  convert: vi.fn(),
  viewer: {} as { cameraMode?: string; cameraResetKey?: string; layers?: object[] },
}))

vi.mock('../../api/socketClient', () => {
  const off = () => () => {}
  const socket = {
    calculate: server.calculate, calculateTile: server.calculateTile,
    onResult: (handler: typeof server.result) => { server.result = handler; return () => {} },
    connected: true, openWorkspace: vi.fn(), sendUiAction: server.uiAction, sendChatMessage: server.chatMessage, cancelChat: server.cancelChat,
    onWorkspaceOpened: (handler: typeof server.opened) => {
      const others = server.opened
      server.opened = payload => { others(payload); handler(payload) }
      return () => {}
    },
    onWorkspacePatch: (handler: typeof server.patch) => { server.patch = handler; return () => {} },
    onSurfaceLoaded: (handler: typeof server.surface) => { server.surface = handler; return () => {} },
    onChatEvent: (handler: typeof server.chatEvent) => {
      const others = server.chatEvent
      server.chatEvent = event => { others(event); handler(event) }
      return () => {}
    },
    onConnect: off, onExportReady: off,
    onBuildRequest: (handler: typeof server.build) => { server.build = handler; return () => {} },
    onExportRequest: (handler: typeof server.export) => { server.export = handler; return () => {} },
    onError: (handler: typeof server.error) => { server.error = handler; return () => {} },
    onDisconnect: (handler: typeof server.disconnect) => { server.disconnect = handler; return () => {} },
    onQueueRejected: (handler: typeof server.rejected) => { server.rejected = handler; return () => {} },
    onUpdate: off, onQueueStatus: off,
  }
  return { getLatticeSocket: () => socket }
})
vi.mock('../../api/httpClient', () => ({ convertIgsToObj: server.convert, downloadResults: vi.fn(), logCalculation: vi.fn() }))
vi.mock('../../components/ViewerScene', () => ({ ViewerScene: (props: object) => { server.viewer = props; return null } }))
vi.mock('../../components/ui/TileCard', () => ({
  TileCard: ({ label, selected, onClick }: { label?: string; selected?: boolean; onClick?: () => void }) =>
    label ? createElement('button', { 'aria-label': label, 'aria-pressed': selected, onClick }) : null,
}))

let root: Root
let page: HTMLElement

beforeEach(async () => {
  vi.clearAllMocks()
  sessionStorage.clear()
  server.opened = () => {}
  server.chatEvent = () => {}
  server.uiAction.mockResolvedValue({})
  server.chatMessage.mockResolvedValue({})
  server.convert.mockResolvedValue({ objB64: btoa('v 0 0 0') })
  vi.stubEnv('VITE_CHAT', '')  // not the developer's own .env.local
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView = () => {}
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no network in tests')))
  let urls = 0
  URL.createObjectURL = () => `blob:${++urls}`
  URL.revokeObjectURL = () => {}
  const { ToolPage } = await import('../ToolPage')
  page = document.body.appendChild(document.createElement('div'))
  root = createRoot(page)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(ToolPage))))
})

afterEach(async () => {
  await act(async () => root.unmount())
  page.remove()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const patch = (...patches: WorkspaceChanges[]) => act(async () => patches.forEach(changes => server.patch({ changes })))
const surface = (name: string, slot: 0 | 1 = 0): SurfaceLoadedPayload =>
  ({ slot, surface_id: name, name: `${name}.igs`, igs_b64: btoa('igs') })
const load = (...surfaces: SurfaceLoadedPayload[]) => act(async () => {
  surfaces.forEach(s => server.surface(s))
  await new Promise(resolve => setTimeout(resolve, 20))  // FileReader is not a promise
})
const result = (extra: Partial<ResultPayload>) =>
  act(async () => server.result({ kind: 'model_obj', filename: 'x', obj_gz_b64: '', download_token: 't', ...extra }))
const slider = (label: string) => Number((within(page).getByLabelText(`${label} value`) as HTMLInputElement).value)
const tiles = (axis: string) => (within(page).getByLabelText(`${axis} tiles`) as HTMLInputElement).value
const canExport = () => !(within(page).getByRole('button', { name: 'Export Lattice' }) as HTMLButtonElement).disabled

it('moves only the controls that the patch names', async () => {
  await patch({ nt1: 3, g2: 1.5, camera_mode: 'orthographic' })
  expect([tiles('X'), tiles('Y'), tiles('Z')]).toEqual(['3', '1', '10'])
  expect([slider('Grading Start'), slider('Grading End')]).toEqual([1, 1.5])
  expect(server.viewer.cameraMode).toBe('orthographic')
  expect(server.calculateTile).not.toHaveBeenCalled()
})

it('shows a new tile and asks once for its preview, with the final sizes', async () => {
  await patch({ tile_type: 'cross', outer_radius: 0.12, inner_radius: 0.05 })
  expect(within(page).getByRole('button', { name: 'Cross' }).getAttribute('aria-pressed')).toBe('true')
  expect([slider('Outer Radius'), slider('Inner Radius')]).toEqual([0.12, 0.05])
  expect(server.calculateTile.mock.calls).toEqual([[{ type: 'cross', values: [0.12, 0.05], tolerance: 0.5 }]])
})

it('keeps the first of two changes that arrive before the page updates', async () => {
  await patch({ tile_type: 'cross' }, { outer_radius: 0.4 }, { inner_radius: 0.3 })
  expect([slider('Outer Radius'), slider('Inner Radius')]).toEqual([0.4, 0.3])
})

it('loads the surface of a new mode and asks for its shape preview', async () => {
  await patch({ calc_mode: 'revolution', surfaces: ['RevolveSrf'] })
  await load(surface('RevolveSrf'))
  expect(within(page).queryByText('RevolveSrf.obj')).not.toBeNull()
  expect(server.calculate).toHaveBeenCalledOnce()
  expect(server.calculate.mock.calls[0][0]).toMatchObject({ silent: true, args: { calcMode: 'revolution' } })
})

it('never pairs a new ruling surface with an old one', async () => {
  await patch({ calc_mode: 'ruling', surfaces: ['A', 'B'] })
  await load(surface('A', 0), surface('B', 1))
  server.calculate.mockClear()
  await patch({ surfaces: ['C', 'B'] })
  await load(surface('C', 0))
  expect(server.calculate).not.toHaveBeenCalled()
  await load(surface('B', 1))
  expect(server.calculate).toHaveBeenCalledOnce()
})

it('ignores a surface that finishes loading after it was replaced', async () => {
  let finish: (converted: object) => void
  server.convert.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await patch({ surfaces: ['Slow'] })
  await load(surface('Slow'))
  await patch({ surfaces: ['Fast'] })
  await load(surface('Fast'))
  await act(async () => finish!({ objB64: btoa('v 0 0 0') }))
  expect(within(page).queryByText('Slow.obj')).toBeNull()
  expect(within(page).queryByText('Fast.obj')).not.toBeNull()
})

/** The conversion of the next surface ends when the test calls the returned function. */
const holdConversion = () => {
  let end = { finish: () => {}, fail: () => {} }
  server.convert.mockReturnValueOnce(new Promise((resolve, reject) => {
    end = { finish: () => resolve({ objB64: btoa('v 0 0 0') }), fail: () => reject(new Error('No surface.')) }
  }))
  return end
}
const pickRevolution = () => act(async () => {
  within(page).getAllByRole('combobox')[0].focus()
  await userEvent.keyboard('rev')
})
const upload = () => act(async () => {
  await userEvent.upload(page.querySelector('input[type=file]')!, new File(['igs'], 'part.igs'))
  await new Promise(resolve => setTimeout(resolve, 20))
})

it.each([
  ['picks another mode', pickRevolution],
  ['uploads a file', upload],
])('drops a surface that is still loading when the user %s', async (_, act_) => {
  const conversion = holdConversion()
  await patch({ surfaces: ['Slow'] })
  await load(surface('Slow'))
  await act_()
  await act(async () => conversion.finish())
  expect(within(page).queryByText('Slow.obj')).toBeNull()
})

it('lets the chat select a surface again after it failed to load', async () => {
  await openChat()
  await click('Set it up by hand')
  await pause()
  const conversion = holdConversion()
  await patch({ surfaces: ['Disk'] })
  await load(surface('Disk'))
  await act(async () => conversion.fail())
  expect(within(page).getByRole('alert').textContent).toContain('No surface.')
  await pause()  // the server hears that the surface is gone
  await patch({ surfaces: ['Disk'] })
  await load(surface('Disk'))
  expect(within(page).queryByText('Disk.obj')).not.toBeNull()
})

it('keeps a late preview of a replaced surface from passing as a build', async () => {
  const shape = { obj_gz_b64: meshTextToGzB64('v 0 0 0') }
  await patch({ surfaces: ['A'] })
  await load(surface('A'))
  await patch({ surfaces: ['B'] })
  await result(shape)
  expect(canExport()).toBe(false)
  await load(surface('B'))
  await result(shape)
  expect(server.viewer.layers).toHaveLength(2)
  expect(canExport()).toBe(false)
})

/* ─── Builds and exports that the chat asks for ─── */

const askForBuild = async () => {
  const answer = vi.fn()
  await act(async () => { server.build(answer) })  // not awaited: it can wait for a surface
  return answer
}
const askForExport = async () => {
  const answer = vi.fn()
  await act(async () => server.export(answer))
  return answer.mock.calls[0][0]
}
const realBuilds = () => server.calculate.mock.calls.map(([payload]) => payload).filter(({ silent }) => !silent)
const loadDisk = async () => {
  await patch({ calc_mode: 'extrusion', surfaces: ['Disk'] })
  await load(surface('Disk'))
}

it('builds for the chat with everything that the chat changed just before, and says when it is done', async () => {
  const answer = vi.fn()
  await act(async () => {
    server.patch({ changes: { calc_mode: 'extrusion', surfaces: ['Disk'], nt2: 4 } })
    server.surface(surface('Disk'))
    server.build(answer)
    await new Promise(resolve => setTimeout(resolve, 20))
  })
  expect(realBuilds()).toHaveLength(1)
  expect(realBuilds()[0]).toMatchObject({ filename: 'Disk.obj', surface_b64: btoa('igs'), args: { calcMode: 'extrusion', nt2: 4 } })
  await result({ silent: true })
  expect(answer).not.toHaveBeenCalled()
  await result({ silent: false })
  expect(answer.mock.calls).toEqual([[{ status: 'done' }]])
  expect(canExport()).toBe(true)
})

it('tells the chat why a build did not start', async () => {
  expect((await askForBuild()).mock.calls).toEqual([[{ status: 'rejected', message: 'Please upload a 3D file first' }]])
  expect(server.calculate).not.toHaveBeenCalled()
})

it('does not build after the chat heard that there is no build', async () => {
  const conversion = holdConversion()
  await patch({ surfaces: ['Disk'] })
  await load(surface('Disk'))
  const answer = await askForBuild()
  await act(async () => server.disconnect())
  await act(async () => conversion.finish())
  expect(answer.mock.calls).toEqual([[{ status: 'failed', message: 'The page lost its connection.' }]])
  expect(realBuilds()).toEqual([])
})

it('does not build after Stop, and the next message can build', async () => {
  const conversion = holdConversion()
  await patch({ surfaces: ['Slow'] })
  await load(surface('Slow'))
  await askForBuild()
  await act(async () => server.chatEvent({ type: 'done', text: '', cancelled: true, message_id: 'm1' }))
  await act(async () => conversion.finish())
  await pause()
  expect(realBuilds()).toEqual([])
  expect(await askForBuild()).not.toHaveBeenCalled()
  expect(realBuilds()).toHaveLength(1)
})

it('does not mix a build of the user with one of the chat that still waits for a surface', async () => {
  const conversion = holdConversion()
  await patch({ surfaces: ['Slow'] })
  await load(surface('Slow'))
  const answer = await askForBuild()
  await click('Make Lattice')  // there is no file yet
  expect(answer).not.toHaveBeenCalled()
  await upload()
  await click('Make Lattice')
  expect(answer.mock.calls).toEqual([[{ status: 'rejected', message: 'Another build is already running.' }]])
  await act(async () => conversion.finish())
  expect(realBuilds().map(({ filename }) => filename)).toEqual(['part.obj'])
})

it('builds for the chat after the user clicked too early', async () => {
  const conversion = holdConversion()
  await patch({ surfaces: ['Slow'] })
  await load(surface('Slow'))
  const answer = await askForBuild()
  await click('Make Lattice')
  await act(async () => conversion.finish())
  await pause()
  await result({ silent: false })
  expect(answer.mock.calls).toEqual([[{ status: 'done' }]])
})

it('tells the chat why its surface did not load, until there is another surface', async () => {
  server.convert.mockRejectedValueOnce(new Error('Server busy.'))
  await patch({ surfaces: ['Disk'] })
  await load(surface('Disk'))
  expect((await askForBuild()).mock.calls).toEqual([[{ status: 'rejected', message: 'Server busy.' }]])
  expect(within(page).getByRole('alert').textContent).toContain('Server busy.')
  await upload()
  await askForBuild()
  expect(realBuilds()).toHaveLength(1)
})

it('builds with a correction that the chat made just before', async () => {
  await loadDisk()
  await patch({ tile_type: 'cross', outer_radius: 0.2, inner_radius: 0.3 })
  expect((await askForBuild()).mock.calls[0][0].status).toBe('rejected')
  await act(async () => {
    server.patch({ changes: { inner_radius: 0.05 } })
    server.build(vi.fn())
  })
  expect(realBuilds()).toHaveLength(1)
})

it('refuses a second build while one is running', async () => {
  await loadDisk()
  const first = await askForBuild()
  expect((await askForBuild()).mock.calls[0][0].status).toBe('rejected')
  expect(first).not.toHaveBeenCalled()
  expect(realBuilds()).toHaveLength(1)
})

it.each([
  ['failed', 'It broke.', () => server.error({ message: 'It broke.' })],
  ['failed', 'The page lost its connection.', () => server.disconnect()],
  ['rejected', 'Full.', () => server.rejected({ message: 'Full.', silent: false })],
])('tells the chat that a build %s: %s', async (status, message, end) => {
  await loadDisk()
  const answer = await askForBuild()
  await act(async () => server.error({ message: 'Only a preview.', silent: true }))
  expect(answer).not.toHaveBeenCalled()
  await act(async () => end())
  expect(answer.mock.calls).toEqual([[{ status, message }]])
})

it('gives the chat the last build, and says when the settings no longer match it', async () => {
  expect(await askForExport()).toEqual({ download_token: null, is_current: false })
  await loadDisk()
  await askForBuild()
  await result({ silent: false })
  expect(await askForExport()).toEqual({ download_token: 't', is_current: true })
  const answer = vi.fn()
  await act(async () => { server.patch({ changes: { nt1: 7 } }); server.export(answer) })
  expect(answer.mock.calls).toEqual([[{ download_token: 't', is_current: false }]])
  await askForBuild()
  await act(async () => server.error({ message: 'It broke.' }))
  expect(await askForExport()).toEqual({ download_token: 't', is_current: false })
  await patch({ nt1: 1 })
  expect(await askForExport()).toEqual({ download_token: 't', is_current: true })
  await act(async () => server.disconnect())
  expect((await askForExport()).download_token).toBeNull()
})

it('keeps the build when the server sends a surface again after a reconnect', async () => {
  await loadDisk()
  await askForBuild()
  await result({ silent: false })
  server.convert.mockClear()
  await load(surface('Disk'))
  expect(server.convert).not.toHaveBeenCalled()
  expect(canExport()).toBe(true)
})

/* ─── The chat ─── */

const opened: WorkspaceOpenedPayload = { chat_on: true, workspace_id: 'w1', settings: {}, conversation_id: null, turns: [] }
const openChat = () => act(async () => server.opened(opened))
const pause = () => act(() => new Promise(resolve => setTimeout(resolve, 350)))
const click = (name: string) => act(() => userEvent.click(within(page).getByRole('button', { name })))

it('shows the chat only when the server has a model', async () => {
  await act(async () => server.opened({ chat_on: false }))
  expect(within(page).queryByRole('textbox', { name: 'Message' })).toBeNull()
  await openChat()
  expect(within(page).queryByRole('textbox', { name: 'Message' })).not.toBeNull()
})

it('sends every setting with a message, by the names that the server uses', async () => {
  await patch({ tile_type: 'cross' })
  await openChat()
  await act(() => userEvent.type(within(page).getByRole('textbox', { name: 'Message' }), 'half of that{Enter}'))
  expect(server.chatMessage.mock.calls[0][0]).toMatchObject({
    text: 'half of that',
    settings: {
      calc_mode: 'extrusion', surfaces: [], extrude_length: 10, nt1: 1, nt2: 1, nt3: 10, g1: 1, g2: 1,
      tile_type: 'cross', outer_radius: 0.15, inner_radius: 0.05,
      mesh_color: expect.any(String), background_color: '#ffffff', shading_mode: expect.any(String),
      specular_gray: expect.any(Number), shininess: expect.any(Number), camera_mode: 'perspective',
    },
  })
})

it('loads the sample of the workspace again after a reload', async () => {
  await act(async () => root.unmount())
  sessionStorage.setItem('lattice-workspace', 'w1')
  const { ToolPage } = await import('../ToolPage')
  root = createRoot(page)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(ToolPage))))
  await act(async () => server.opened({ ...opened, settings: { calc_mode: 'revolution', surfaces: ['Disk'] } }))
  await click('Set it up by hand')
  await load(surface('Disk'))
  expect(within(page).queryByText('Disk.obj')).not.toBeNull()
})

it('reports that an upload replaced the sample, and does not send back what the chat changed', async () => {
  await openChat()
  await click('Set it up by hand')
  await pause()
  await loadDisk()
  await pause()
  server.uiAction.mockClear()
  await upload()
  await pause()
  await patch({ calc_mode: 'revolution', surfaces: [] })
  await click('perspective')
  await pause()
  expect(server.uiAction.mock.calls.map(([action]) => action.changes)).toEqual([
    { surfaces: [] }, { camera_mode: 'orthographic' },
  ])
})

/** What the server sends after a reload, when it has this conversation. */
const openConversation = (status = 'done') => act(async () => server.opened({
  ...opened, conversation_id: 'c1',
  turns: [{ id: 'm1', ask: 'my old message', reply: 'Hi', status, changes: [], files: [] }],
}))

it('starts a new chat and keeps the model and the settings', async () => {
  await openConversation()
  await pause()
  await patch({ nt1: 4 })
  await loadDisk()
  await result({ silent: true, obj_gz_b64: meshTextToGzB64('v 0 0 0') })
  const { layers } = server.viewer
  server.viewer = {}
  await click('New chat')
  expect(within(page).queryByText('my old message')).toBeNull()
  expect(layers).not.toEqual([])
  expect(server.viewer.layers).toEqual(layers)
  expect([tiles('X'), within(page).queryAllByText('Disk.igs').length]).toEqual(['4', 1])
  const message = within(page).getByRole('textbox', { name: 'Message' })
  expect(document.activeElement).toBe(message)
  await act(() => userEvent.type(message, 'hello{Enter}'))
  expect(server.chatMessage.mock.calls[0][0]).toMatchObject({ conversation_id: undefined, text: 'hello', settings: { nt1: 4 } })
})

it('goes on with an answer after a reload, and can stop it', async () => {
  await openConversation('thinking')
  expect(within(page).queryByText('my old message')).not.toBeNull()
  expect((within(page).getByRole('button', { name: 'New chat' }) as HTMLButtonElement).disabled).toBe(true)
  await click('Stop')
  expect(server.cancelChat).toHaveBeenCalledWith('c1')
})

it('does not pull the user down while they read earlier messages', async () => {
  let setEndInView: (isIntersecting: boolean) => void = () => {}
  vi.stubGlobal('IntersectionObserver', class {
    constructor(onChange: (entries: object[]) => void) { setEndInView = isIntersecting => onChange([{ isIntersecting }]) }
    observe() {} disconnect() {}
  })
  const scroll = Element.prototype.scrollIntoView = vi.fn()
  await openConversation('thinking')
  const answer = () => act(async () => server.chatEvent({ type: 'delta', text: 'more', conversation_id: 'c1', message_id: 'm1' }))
  scroll.mockClear()
  setEndInView(false)
  await answer()
  expect(scroll).not.toHaveBeenCalled()
  setEndInView(true)
  await answer()
  expect(scroll).toHaveBeenCalled()
})

it('keeps the page usable when the model is offline', async () => {
  await openConversation('thinking')
  await pause()
  await loadDisk()
  await act(async () => server.chatEvent({ type: 'error', message: 'The AI model is offline', conversation_id: 'c1', message_id: 'm1' }))
  expect(within(page).queryAllByText('The AI model is offline')).not.toEqual([])
  server.calculate.mockClear()
  await click('Make Lattice')
  expect(server.calculate).toHaveBeenCalledOnce()
})

it('says why undo did nothing', async () => {
  await openChat()
  await click('Set it up by hand')
  server.uiAction.mockResolvedValue({ error: 'There is nothing to undo.' })
  await click('Undo')
  expect(within(page).getByRole('alert').textContent).toContain('There is nothing to undo.')
})
