import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { userEvent, within } from 'storybook/test'
import { meshTextToGzB64 } from '../../lib/obj'
import type { ResultPayload, SurfaceLoadedPayload, WorkspaceChanges, WorkspaceOpenedPayload } from '../../api/types'

/* ─── The server, the chat and the 3D canvas are replaced. The page and its controls are real. ─── */

const server = vi.hoisted(() => ({
  patch: (() => {}) as (payload: { changes: object }) => void,
  surface: (() => {}) as (payload: object) => void,
  result: (() => {}) as (payload: object) => void,
  opened: (() => {}) as (payload: object) => void,
  uiAction: vi.fn(),
  chatMessage: vi.fn(),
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
    connected: true, openWorkspace: vi.fn(), sendUiAction: server.uiAction, sendChatMessage: server.chatMessage,
    onWorkspaceOpened: (handler: typeof server.opened) => {
      const others = server.opened
      server.opened = payload => { others(payload); handler(payload) }
      return () => {}
    },
    onWorkspacePatch: (handler: typeof server.patch) => { server.patch = handler; return () => {} },
    onSurfaceLoaded: (handler: typeof server.surface) => { server.surface = handler; return () => {} },
    onConnect: off, onChatEvent: off, onExportReady: off,
    onError: off, onDisconnect: off, onUpdate: off, onQueueStatus: off, onQueueRejected: off,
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
  await load(surface('Slow'))
  await patch({ surfaces: ['Fast'] })
  await load(surface('Fast'))
  await act(async () => finish!({ objB64: btoa('v 0 0 0') }))
  expect(within(page).queryByText('Slow.obj')).toBeNull()
  expect(within(page).queryByText('Fast.obj')).not.toBeNull()
})

it('keeps a late preview of a replaced surface from passing as a build', async () => {
  const shape = { obj_gz_b64: meshTextToGzB64('v 0 0 0') }
  await load(surface('A'))
  await patch({ surfaces: ['B'] })
  await result(shape)
  expect(canExport()).toBe(false)
  await load(surface('B'))
  await result(shape)
  expect(server.viewer.layers).toHaveLength(2)
  expect(canExport()).toBe(false)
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

it('reports an upload with the ID that the server gave it, and its removal', async () => {
  server.convert.mockResolvedValue({ objB64: btoa('v 0 0 0'), surfaceId: 's1' })
  await openChat()
  await click('Set it up by hand')
  await pause()
  server.uiAction.mockClear()
  await act(async () => {
    await userEvent.upload(page.querySelector('input[type=file]')!, new File(['igs'], 'part.igs'))
    await new Promise(resolve => setTimeout(resolve, 20))
  })
  await pause()
  expect(server.convert).toHaveBeenCalledWith(expect.any(File), 0.5, 'w1')
  await patch({ calc_mode: 'revolution', surfaces: [] })
  await click('perspective')
  await pause()
  expect(server.uiAction.mock.calls.map(([action]) => action.changes)).toEqual([
    { surfaces: ['s1'] }, { camera_mode: 'orthographic' },
  ])
})

it('says why undo did nothing', async () => {
  await openChat()
  await click('Set it up by hand')
  server.uiAction.mockResolvedValue({ error: 'There is nothing to undo.' })
  await click('Undo')
  expect(within(page).getByRole('alert').textContent).toContain('There is nothing to undo.')
})
