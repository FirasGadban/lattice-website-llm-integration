import * as React from 'react'
import type { ChatBackend } from '../api/socketClient'
import type { ChatChange, ChatEvent, ExportReadyPayload } from '../api/types'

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
}

export interface ChatState {
  conversationId?: string
  turns: ChatTurn[]
}

export type ChatAction =
  | { type: 'send'; id: string; text: string }
  | { type: 'stop' }
  | { type: 'event'; event: ChatEvent }
  | { type: 'file'; file: ExportReadyPayload }

export const EMPTY_CHAT: ChatState = { turns: [] }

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

/** One message runs at a time, so only the last turn can change. */
export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  const last = state.turns.at(-1)
  const replaceLast = (turn: ChatTurn): ChatState => ({ ...state, turns: [...state.turns.slice(0, -1), turn] })

  if (action.type === 'send') {
    if (isRunning(last)) return state
    const turn: ChatTurn = { id: action.id, ask: action.text, reply: '', status: 'thinking', changes: [], files: [] }
    return { ...state, turns: [...state.turns, turn] }
  }
  if (!last) return state
  if (action.type === 'file') return replaceLast({ ...last, files: [...last.files, action.file] })
  if (!isRunning(last)) return state
  if (action.type === 'stop') return replaceLast({ ...last, status: 'stopping' })
  if (action.event.message_id !== last.id) return state
  return { ...replaceLast(applyEvent(last, action.event)), conversationId: action.event.conversation_id }
}

export function useChat(backend: ChatBackend) {
  const [chat, dispatch] = React.useReducer(chatReducer, EMPTY_CHAT)
  const { conversationId, turns } = chat
  const last = turns.at(-1)

  React.useEffect(() => {
    const offEvent = backend.onChatEvent(event => dispatch({ type: 'event', event }))
    const offFile = backend.onExportReady(file => dispatch({ type: 'file', file }))
    return () => { offEvent(); offFile() }
  }, [backend])

  // An effect, not part of stop(): a new chat has no conversation_id to cancel until its first event arrives.
  const stopping = last?.status === 'stopping'
  React.useEffect(() => {
    if (stopping && conversationId) backend.cancelChat(conversationId)
  }, [backend, stopping, conversationId])

  const send = (text: string) => {
    if (isRunning(last)) return
    // Not crypto.randomUUID(): it does not exist when the site is opened over plain http.
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
    dispatch({ type: 'send', id, text })
    backend.sendChatMessage({ conversation_id: conversationId, message_id: id, text })
  }

  return { turns, send, stop: () => dispatch({ type: 'stop' }) }
}
