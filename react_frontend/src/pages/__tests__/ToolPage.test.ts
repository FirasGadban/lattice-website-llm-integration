import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { within } from 'storybook/test'
import { meshTextToGzB64 } from '../../lib/obj'
import type { ResultPayload, SurfaceLoadedPayload, WorkspaceChanges } from '../../api/types'

/* ─── The server, the chat and the 3D canvas are replaced. The page and its controls are real. ─── */

const server = vi.hoisted(() => ({
  patch: (() => {}) as (payload: { changes: object }) => void,
  surface: (() => {}) as (payload: object) => void,
  result: (() => {}) as (payload: object) => void,
  chat: { workspaceId: undefined as string | undefined, sendUiAction: vi.fn() },
  calculate: vi.fn(),
  calculateTile: vi.fn(),
  convert: vi.fn(),
  viewer: {} as { cameraMode?: string; cameraResetKey?: string; layers?: object[] },
}))

vi.mock('../../api/fakeChat', () => ({
  downloadSample: vi.fn(),
  createFakeChat: () => Object.assign(server.chat, {
    onChatEvent: () => () => {},
    onExportReady: () => () => {},
    onWorkspacePatch: (handler: typeof server.patch) => { server.patch = handler; return () => {} },
    onSurfaceLoaded: (handler: typeof server.surface) => { server.surface = handler; return () => {} },
  }),
}))
vi.mock('../../api/socketClient', () => {
  const off = () => () => {}
  const socket = {
    calculate: server.calculate, calculateTile: server.calculateTile,
    onResult: (handler: typeof server.result) => { server.result = handler; return () => {} },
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
  server.chat.workspaceId = undefined
  server.convert.mockResolvedValue({ objB64: btoa('v 0 0 0') })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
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

it('moves only the controls that the patch names, and reports nothing back', async () => {
  await patch({ nt1: 3, g2: 1.5, camera_mode: 'orthographic' })
  expect([tiles('X'), tiles('Y'), tiles('Z')]).toEqual(['3', '1', '10'])
  expect([slider('Grading Start'), slider('Grading End')]).toEqual([1, 1.5])
  expect(server.viewer.cameraMode).toBe('orthographic')
  expect(server.calculateTile).not.toHaveBeenCalled()
  expect(server.chat.sendUiAction).not.toHaveBeenCalled()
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
  expect(server.chat.sendUiAction).not.toHaveBeenCalled()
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

it('uses `silent` to tell a preview from a build', async () => {
  await load(surface('A'))  // one preview is now pending
  await result({ silent: false })
  expect(canExport()).toBe(true)
  expect(server.viewer.cameraResetKey).toMatch(/^calc-/)
})

it('ignores the preview of a surface that was replaced', async () => {
  const shape = { silent: true, obj_gz_b64: meshTextToGzB64('v 0 0 0') }
  await load(surface('A'))
  await patch({ surfaces: ['B'] })
  await result(shape)
  await load(surface('B'))
  expect(server.viewer.layers).toEqual([])
  await result(shape)
  expect(server.viewer.layers).toHaveLength(2)
  expect(canExport()).toBe(false)
})

it('falls back to counting its previews when `silent` is missing', async () => {
  await load(surface('A'))
  await result({})
  expect(canExport()).toBe(false)
  await result({})
  expect(canExport()).toBe(true)
})

it('reports an upload that the server gave an ID', async () => {
  const upload = () => act(async () => {
    const input = page.querySelector<HTMLInputElement>('input[type="file"]')!
    Object.defineProperty(input, 'files', { value: [new File(['igs'], 'mine.igs')], configurable: true })
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 20))
  })
  await upload()
  expect(server.chat.sendUiAction).not.toHaveBeenCalled()

  server.chat.workspaceId = 'w1'
  server.convert.mockResolvedValue({ objB64: btoa('v 0 0 0'), surfaceId: 's1' })
  await upload()
  expect(server.convert).toHaveBeenLastCalledWith(expect.any(File), 0.5, 'w1')
  expect(server.chat.sendUiAction.mock.calls).toEqual([[{ type: 'set_surfaces', changes: { calc_mode: 'extrusion', surfaces: ['s1'] } }]])
})
