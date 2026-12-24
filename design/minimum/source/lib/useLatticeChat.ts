import * as React from 'react'
import { applyReply, describeChanges, type AskAssistant, type LatticeSettings, type SettingChange } from './assistant'

/** A built lattice the chat can return to without calculating it again. */
export interface LatticeVersion {
  settings: LatticeSettings
  surfaceKey: string
  resultGzB64: string | null
  downloadToken: string | null
  /** Small image of the lattice, once the viewer has drawn it. */
  picture?: string
}

export type ChatStatus = 'thinking' | 'needs-surface' | 'building' | 'done' | 'failed' | 'info'

export interface ChatEntry {
  id: number
  ask: string
  say: string
  status: ChatStatus
  changes: SettingChange[]
  before?: LatticeVersion
  after?: LatticeVersion
}

export interface LatticeChatOptions {
  ask: AskAssistant
  settings: LatticeSettings
  /** Names of the loaded surfaces. */
  surfaces: string[]
  /** True once everything Make Lattice needs is loaded. */
  ready: boolean
  isCalculating: boolean
  resultGzB64: string | null
  downloadToken: string | null
  /** The page's own error or "server is busy" text, if one is showing. */
  problem: string | null
  applySettings: (next: LatticeSettings) => void
  build: () => void
  restore: (version: LatticeVersion) => void
}

/** Conversation state, and the path from an answer to a built lattice. */
export function useLatticeChat(options: LatticeChatOptions) {
  const { isCalculating, problem, ready } = options
  const [entries, setEntries] = React.useState<ChatEntry[]>([])
  const nextId = React.useRef(1)
  const abort = React.useRef<AbortController | null>(null)
  // Answers arrive later than the render that asked, so read the latest page state then.
  const latest = React.useRef(options)
  React.useEffect(() => { latest.current = options })

  const patch = React.useCallback((id: number, part: Partial<ChatEntry>) => {
    setEntries(list => list.map(e => (e.id === id ? { ...e, ...part } : e)))
  }, [])

  const version = (o: LatticeChatOptions): LatticeVersion => ({
    settings: o.settings, surfaceKey: o.surfaces.join('|'),
    resultGzB64: o.downloadToken ? o.resultGzB64 : null, downloadToken: o.downloadToken,
  })

  /** Applies new settings for an entry and builds them, or waits for a surface. True when it could build. */
  const carryOut = React.useCallback((id: number, say: string, next: LatticeSettings): boolean => {
    const now = latest.current
    const canBuild = now.ready && next.calcMode === now.settings.calcMode
    patch(id, { say, changes: describeChanges(now.settings, next), before: version(now), status: canBuild ? 'building' : 'needs-surface' })
    now.applySettings(next)
    if (canBuild) now.build()
    return canBuild
  }, [patch])

  /** Starts from a prepared example instead of a question to the assistant. */
  const begin = React.useCallback((ask: string, say: string, next: LatticeSettings) => {
    const id = nextId.current++
    setEntries(list => [...list, { id, ask, say, status: 'thinking', changes: [] }])
    return carryOut(id, say, next)
  }, [carryOut])

  const clear = React.useCallback(() => { abort.current?.abort(); setEntries([]) }, [])

  const addPicture = React.useCallback((picture: string) => {
    setEntries(list => {
      const last = list.at(-1)
      if (!last?.after || last.after.picture || last.after.resultGzB64 !== latest.current.resultGzB64) return list
      return [...list.slice(0, -1), { ...last, after: { ...last.after, picture } }]
    })
  }, [])

  const send = React.useCallback(async (text: string) => {
    abort.current?.abort()
    const ctl = (abort.current = new AbortController())
    const id = nextId.current++
    const history = entries.flatMap(e => [{ role: 'user' as const, text: e.ask }, ...(e.say ? [{ role: 'assistant' as const, text: e.say }] : [])]).slice(-12)
    setEntries(list => [...list, { id, ask: text, say: '', status: 'thinking', changes: [] }])
    try {
      const { settings, surfaces } = latest.current
      const reply = await options.ask(text, { settings, surfaces, history, signal: ctl.signal })
      if (ctl.signal.aborted) return
      const now = latest.current
      if (reply.undo) {
        const previous = [...entries].reverse().find(e => e.before && e.after && e.after.resultGzB64 === now.resultGzB64)?.before
        if (previous?.resultGzB64) now.restore(previous)
        patch(id, { status: 'info', say: previous?.resultGzB64 ? reply.say || 'That’s the previous lattice.' : 'There is no earlier lattice to go back to.' })
        return
      }
      const next = applyReply(now.settings, reply.set)
      if (describeChanges(now.settings, next).length === 0) { patch(id, { status: 'info', say: reply.say || 'Nothing needed to change.' }); return }
      carryOut(id, reply.say || 'Done.', next)
    } catch (err) {
      const stopped = ctl.signal.aborted
      patch(id, { status: 'info', say: stopped ? 'Stopped.' : err instanceof Error ? err.message : 'I couldn’t get an answer. Please send it again.' })
    } finally {
      if (abort.current === ctl) abort.current = null
    }
  }, [entries, options.ask, patch, carryOut])

  const stop = React.useCallback(() => {
    abort.current?.abort()
    setEntries(list => list.map(e => (e.status === 'thinking' ? { ...e, status: 'info', say: 'Stopped.' } : e)))
  }, [])

  // A change was waiting for its surface: build as soon as it is loaded.
  const waiting = entries.at(-1)?.status === 'needs-surface' ? entries.at(-1)!.id : null
  React.useEffect(() => {
    if (waiting === null || !ready || isCalculating) return
    patch(waiting, { status: 'building' })
    latest.current.build()
  }, [waiting, ready, isCalculating, patch])

  // Close the entry when the calculation it started ends.
  const building = entries.find(e => e.status === 'building')?.id ?? null
  const wasCalculating = React.useRef(false)
  React.useEffect(() => {
    const ended = wasCalculating.current && !isCalculating
    wasCalculating.current = isCalculating
    if (building === null) return
    if (problem && !isCalculating) patch(building, { status: 'failed' })
    else if (ended) patch(building, { status: 'done', after: version(latest.current) })
  }, [building, isCalculating, problem, patch])

  React.useEffect(() => () => abort.current?.abort(), [])

  return { entries, send, stop, begin, clear, addPicture, isThinking: entries.some(e => e.status === 'thinking') }
}
