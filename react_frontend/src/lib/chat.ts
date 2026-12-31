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
}

export interface ChatState {
  /** False until the server says that it has a model. */
  isOn: boolean
  conversationId?: string
  turns: ChatTurn[]
}

export type ChatAction =
  | { type: 'open'; answer: WorkspaceOpenedPayload }
  | { type: 'send'; id: string; text: string }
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

/** One message runs at a time, so only the last turn can change. */
export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  const last = state.turns.at(-1)
  const replaceLast = (turn: ChatTurn): ChatState => ({ ...state, turns: [...state.turns.slice(0, -1), turn] })

  if (action.type === 'open') {
    const { answer } = action
    if (!answer.chat_on) return EMPTY_CHAT
    // A message that never reached the server stays, so that its text is not lost.
    const isUnsent = last && (isRunning(last) || last.status === 'failed') && !answer.turns.some(({ id }) => id === last.id)
    return {
      isOn: true,
      conversationId: answer.conversation_id ?? undefined,
      turns: isUnsent ? [...answer.turns, last] : answer.turns,
    }
  }
  if (action.type === 'send') {
    if (isRunning(last)) return state
    const turn: ChatTurn = { id: action.id, ask: action.text, reply: '', status: 'thinking', changes: [], files: [] }
    return { ...state, turns: [...state.turns, turn] }
  }
  if (!last) return state
  if (action.type === 'file') return replaceLast({ ...last, files: [...last.files, action.file] })
  if (action.type === 'stop') return isRunning(last) ? replaceLast({ ...last, status: 'stopping' }) : state
  const { event } = action
  // The server may still answer a message after the page stopped waiting for it.
  const isLate = last.status === 'failed' && event.type !== 'error'
  if (event.message_id !== last.id || !(isRunning(last) || isLate)) return state
  const turn: ChatTurn = isLate ? { ...last, status: 'thinking', error: undefined } : last
  return { ...replaceLast(applyEvent(turn, event)), conversationId: event.conversation_id }
}

export function useChat(backend: ChatBackend) {
  const [chat, dispatch] = React.useReducer(chatReducer, EMPTY_CHAT)
  const { isOn, conversationId, turns } = chat
  const last = turns.at(-1)

  React.useEffect(() => {
    const offOpened = backend.onWorkspaceOpened(answer => dispatch({ type: 'open', answer }))
    const offEvent = backend.onChatEvent(event => dispatch({ type: 'event', event }))
    const offFile = backend.onExportReady(file => dispatch({ type: 'file', file }))
    return () => { offOpened(); offEvent(); offFile() }
  }, [backend])

  // An effect, not part of stop(): a new chat has no conversation_id to cancel until its first event arrives.
  const stopping = last?.status === 'stopping'
  React.useEffect(() => {
    if (stopping && conversationId) backend.cancelChat(conversationId)
  }, [backend, stopping, conversationId])

  const send = async (text: string) => {
    if (isRunning(last)) return
    // Not crypto.randomUUID(): it does not exist when the site is opened over plain http.
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
    dispatch({ type: 'send', id, text })
    const { error } = await backend.sendChatMessage({ conversation_id: conversationId, message_id: id, text })
    if (error) {
      const event: ChatEvent = { type: 'error', message: error, conversation_id: conversationId ?? '', message_id: id }
      dispatch({ type: 'event', event })
    }
  }

  return { isOn, turns, send, stop: () => dispatch({ type: 'stop' }) }
}
