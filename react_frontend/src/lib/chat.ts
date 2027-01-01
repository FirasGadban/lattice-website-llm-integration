import * as React from 'react'
import type { ChatBackend } from '../api/workspace'
import type { ChatChange, ChatEvent, ExportReadyPayload, WorkspaceOpenedPayload } from '../api/types'

export type TurnStatus = 'thinking' | 'building' | 'stopping' | 'done' | 'stopped' | 'failed'

/** One message from the user and everything the assistant did about it. */
export interface ChatTurn {
  /** The message_id. */
  id: string
  ask: string
  reply: string
  status: TurnStatus
  changes: ChatChange[]
  files: ExportReadyPayload[]
  error?: string
  /** The server has not said anything about this message yet. */
  isUnconfirmed?: boolean
}

export interface ChatState {
  /** False until the server says that it has a model. */
  isOn: boolean
  conversationId?: string
  turns: ChatTurn[]
  /** The user started a new chat. The server keeps the old one until it gets the next message. */
  isNew?: boolean
}

export type ChatAction =
  | { type: 'open'; answer: WorkspaceOpenedPayload }
  | { type: 'new' }
  | { type: 'send'; id: string; text: string }
  | { type: 'refused'; id: string; message: string }
  | { type: 'stop' }
  | { type: 'event'; event: ChatEvent }
  | { type: 'file'; file: ExportReadyPayload }

export const EMPTY_CHAT: ChatState = { isOn: false, turns: [] }

export const isRunning = (turn?: ChatTurn) =>
  turn?.status === 'thinking' || turn?.status === 'building' || turn?.status === 'stopping'

function applyEvent(turn: ChatTurn, event: ChatEvent): ChatTurn {
  switch (event.type) {
    case 'status': return turn.status === 'stopping' ? turn : { ...turn, status: event.state }
    case 'action': return { ...turn, changes: [...turn.changes, ...event.changes] }
    case 'delta':  return { ...turn, reply: turn.reply + event.text }
    case 'done':   return { ...turn, reply: event.text || turn.reply, status: event.cancelled ? 'stopped' : 'done' }
    case 'error':  return { ...turn, error: event.message, status: 'failed' }
  }
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  const last = state.turns.at(-1)
  const replaceLast = (turn: ChatTurn): ChatState => ({ ...state, turns: [...state.turns.slice(0, -1), turn] })

  if (action.type === 'open') {
    const { answer } = action
    if (!answer.chat_on) return EMPTY_CHAT
    if (state.isNew && !answer.turns.some(({ id }) => state.turns.some(turn => turn.id === id))) return state
    // A message that never reached the server stays, so that its text is not lost.
    const isUnsent = last && (isRunning(last) || last.status === 'failed') && !answer.turns.some(({ id }) => id === last.id)
    return {
      isOn: true,
      conversationId: answer.conversation_id ?? undefined,
      turns: isUnsent ? [...answer.turns, last] : answer.turns,
    }
  }
  if (action.type === 'new') return { isOn: state.isOn, turns: [], isNew: true }
  if (action.type === 'send') {
    if (state.turns.some(isRunning)) return state
    const turn: ChatTurn = { id: action.id, ask: action.text, reply: '', status: 'thinking', changes: [], files: [], isUnconfirmed: true }
    return { ...state, turns: [...state.turns, turn] }
  }
  if (!last) return state
  if (action.type === 'file') return replaceLast({ ...last, files: [...last.files, action.file] })
  if (action.type === 'stop') return { ...state, turns: state.turns.map(turn => isRunning(turn) ? { ...turn, status: 'stopping' } : turn) }
  if (action.type === 'refused') {
    if (last.id !== action.id || !last.isUnconfirmed) return state
    return replaceLast({ ...last, status: 'failed', error: action.message })
  }
  const { event } = action
  const index = state.turns.findIndex(({ id }) => id === event.message_id)
  const turn = state.turns[index]
  if (!turn || !(isRunning(turn) || turn.isUnconfirmed)) return state
  // The server can answer a message after the page stopped waiting for it, so a failed one goes on.
  const status = turn.status === 'failed' ? 'thinking' : turn.status
  const next = applyEvent({ ...turn, status, error: undefined, isUnconfirmed: undefined }, event)
  return { ...state, isNew: undefined, conversationId: event.conversation_id, turns: state.turns.with(index, next) }
}

export function useChat(backend: ChatBackend) {
  const [chat, dispatch] = React.useReducer(chatReducer, EMPTY_CHAT)
  const { isOn, conversationId, turns } = chat

  React.useEffect(() => {
    const offOpened = backend.onWorkspaceOpened(answer => dispatch({ type: 'open', answer }))
    const offEvent = backend.onChatEvent(event => dispatch({ type: 'event', event }))
    const offFile = backend.onExportReady(file => dispatch({ type: 'file', file }))
    return () => { offOpened(); offEvent(); offFile() }
  }, [backend])

  // An effect, not part of stop(): a new chat has no conversation_id to cancel until its first event arrives.
  const stopping = turns.some(({ status }) => status === 'stopping')
  React.useEffect(() => {
    if (stopping && conversationId) backend.cancelChat(conversationId)
  }, [backend, stopping, conversationId])

  const send = async (text: string) => {
    if (turns.some(isRunning)) return
    // Not crypto.randomUUID(): it does not exist when the site is opened over plain http.
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
    dispatch({ type: 'send', id, text })
    const { error } = await backend.sendChatMessage({ conversation_id: conversationId, message_id: id, text })
    if (error) dispatch({ type: 'refused', id, message: error })
  }

  return { isOn, turns, send, stop: () => dispatch({ type: 'stop' }), startNew: () => dispatch({ type: 'new' }) }
}
