import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { chatReducer, EMPTY_CHAT, isRunning, type ChatState } from '../chat'
import { createFakeChat } from '../../api/fakeChat'
import type { ChatEventBody, WorkspaceOpenedPayload } from '../../api/types'

const send = (state: ChatState, id: string) => chatReducer(state, { type: 'send', id, text: 'hello' })
const refuse = (state: ChatState, id: string) => chatReducer(state, { type: 'refused', id, message: 'No answer' })
const receive = (state: ChatState, id: string, ...bodies: ChatEventBody[]) =>
  bodies.reduce((s, body) => chatReducer(s, { type: 'event', event: { conversation_id: 'c1', message_id: id, ...body } }), state)

describe('chatReducer', () => {
  it('builds one turn from the events of a message', () => {
    const state = receive(send(EMPTY_CHAT, 'm1'), 'm1',
      { type: 'status', state: 'building' },
      { type: 'action', action_id: 'a1', changes: [{ field: 'nt1', from: 1, to: 3 }] },
      { type: 'delta', text: 'Do' }, { type: 'delta', text: 'ne.' },
      { type: 'done', text: 'Done.' })
    expect(state.conversationId).toBe('c1')
    expect(state.turns).toEqual([{
      id: 'm1', ask: 'hello', reply: 'Done.', status: 'done', changes: [{ field: 'nt1', from: 1, to: 3 }], files: [],
    }])
  })

  it('shows the reply of a server that sends no deltas', () => {
    expect(receive(send(EMPTY_CHAT, 'm1'), 'm1', { type: 'done', text: 'Hi' }).turns[0].reply).toBe('Hi')
  })

  it('keeps the partial reply of a stopped message', () => {
    let state = receive(send(EMPTY_CHAT, 'm1'), 'm1', { type: 'delta', text: 'Partly' })
    state = chatReducer(state, { type: 'stop' })
    state = receive(state, 'm1', { type: 'status', state: 'building' })
    expect(state.turns[0].status).toBe('stopping')
    state = receive(state, 'm1', { type: 'done', text: '', cancelled: true })
    expect(state.turns[0]).toMatchObject({ status: 'stopped', reply: 'Partly' })
  })

  it('ignores late events and events of other messages', () => {
    const failed = receive(send(EMPTY_CHAT, 'm1'), 'm1', { type: 'error', message: 'No answer' })
    expect(failed.turns[0]).toMatchObject({ status: 'failed', error: 'No answer' })
    expect(receive(failed, 'm1', { type: 'status', state: 'thinking' })).toBe(failed)

    const second = send(failed, 'm2')
    expect(receive(second, 'm1', { type: 'delta', text: 'late' })).toBe(second)
  })

  it('goes on with a message that the server answers late, also after a newer one', () => {
    const failed = refuse(send(EMPTY_CHAT, 'm1'), 'm1')
    expect(failed.turns[0]).toMatchObject({ status: 'failed', error: 'No answer' })
    const state = receive(refuse(send(failed, 'm2'), 'm2'), 'm1', { type: 'status', state: 'thinking' })
    expect(isRunning(state.turns[0])).toBe(true)
    expect(send(state, 'm3')).toBe(state)
    expect(chatReducer(state, { type: 'stop' }).turns).toMatchObject([{ status: 'stopping' }, { status: 'failed' }])
    const done = receive(state, 'm1', { type: 'done', text: 'Hi' })
    expect(done.turns).toMatchObject([{ status: 'done', reply: 'Hi', error: undefined }, { status: 'failed' }])
  })

  it('does not give up a message that the server already works on', () => {
    const state = receive(send(EMPTY_CHAT, 'm1'), 'm1', { type: 'status', state: 'thinking' })
    expect(refuse(state, 'm1')).toBe(state)
  })

  it('shows the stored conversation after a reload, or none when the chat is off', () => {
    const turns = send(EMPTY_CHAT, 'm1').turns
    const answer: WorkspaceOpenedPayload = { chat_on: true, workspace_id: 'w', settings: {}, conversation_id: 'c1', turns }
    expect(chatReducer(EMPTY_CHAT, { type: 'open', answer })).toEqual({ isOn: true, conversationId: 'c1', turns })
    expect(chatReducer(EMPTY_CHAT, { type: 'open', answer: { chat_on: false } }).isOn).toBe(false)
  })

  it('keeps a message that never reached the server when the connection returns', () => {
    const answer: WorkspaceOpenedPayload = { chat_on: true, workspace_id: 'w', settings: {}, conversation_id: null, turns: [] }
    const failed = receive(send(EMPTY_CHAT, 'm1'), 'm1', { type: 'error', message: 'No answer' })
    expect(chatReducer(failed, { type: 'open', answer }).turns).toEqual(failed.turns)
    const done = receive(send(EMPTY_CHAT, 'm1'), 'm1', { type: 'done', text: 'Hi' })
    expect(chatReducer(done, { type: 'open', answer }).turns).toEqual([])
  })

  it('does not bring the old messages back after New chat, until the server has the new one', () => {
    const old = receive(send(EMPTY_CHAT, 'm1'), 'm1', { type: 'done', text: 'Hi' })
    const open = (state: ChatState, turns: ChatState['turns']) => chatReducer(state, { type: 'open', answer:
      { chat_on: true, workspace_id: 'w', settings: {}, conversation_id: 'c1', turns } })
    const fresh = open(chatReducer(old, { type: 'new' }), old.turns)
    expect(fresh).toMatchObject({ isOn: false, turns: [] })
    expect(fresh.conversationId).toBeUndefined()

    const unsent = refuse(send(fresh, 'm2'), 'm2')
    expect(open(unsent, old.turns).turns).toEqual(unsent.turns)
    const [stored] = receive(send(fresh, 'm2'), 'm2', { type: 'done', text: 'New' }).turns
    expect(open(unsent, [stored])).toMatchObject({ conversationId: 'c1', turns: [{ id: 'm2', reply: 'New' }] })
  })

  it('refuses a second message while one is running', () => {
    const state = send(EMPTY_CHAT, 'm1')
    expect(send(state, 'm2')).toBe(state)
  })

  it('adds a file to the last message, also after it is done', () => {
    const file = { download_token: 't', file_type: 'igs', is_current: false } as const
    const state = receive(send(EMPTY_CHAT, 'm1'), 'm1', { type: 'done', text: 'Hi' })
    expect(chatReducer(state, { type: 'file', file }).turns[0].files).toEqual([file])
  })
})

describe('createFakeChat', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  function play(text: string, stopAfterMs?: number) {
    let state = send(EMPTY_CHAT, 'm1')
    const chat = createFakeChat(10)
    chat.onChatEvent(event => { state = chatReducer(state, { type: 'event', event }) })
    chat.onExportReady(file => { state = chatReducer(state, { type: 'file', file }) })
    chat.sendChatMessage({ message_id: 'm1', text })
    if (stopAfterMs) { vi.advanceTimersByTime(stopAfterMs); chat.cancelChat('fake') }
    vi.runAllTimers()
    expect(isRunning(state.turns[0])).toBe(false)
    return state.turns[0]
  }

  it('plays each kind of answer to its end', () => {
    expect(play('thin cross tiles').changes).toHaveLength(3)
    expect(play('יותר תאים').reply).toMatch(/[א-ת]/)
    expect(play('export it').files).toHaveLength(1)
    expect(play('error')).toMatchObject({ status: 'failed' })
  })

  it('sends the new values of an answer to the page', () => {
    const chat = createFakeChat(10)
    const onPatch = vi.fn()
    const onSurface = vi.fn()
    chat.onWorkspacePatch(onPatch)
    chat.onSurfaceLoaded(onSurface)
    chat.sendChatMessage({ message_id: 'm1', text: 'use the disk surface' })
    vi.runAllTimers()
    expect(onPatch.mock.calls[0][0]).toEqual({ changes: { calc_mode: 'extrusion', surfaces: ['DiskSimpleSrf'] } })
    expect(onSurface).toHaveBeenCalledOnce()
  })

  it('stops when cancelled', () => {
    expect(play('slow', 100)).toMatchObject({ status: 'stopped' })
  })
})
