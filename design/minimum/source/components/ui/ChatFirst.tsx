import * as React from 'react'
import { ACCEPTED_FILE_EXT } from '../../lib/parameters'
import type { ChatEntry, LatticeVersion } from '../../lib/useLatticeChat'
import { Button } from './Button'
import './ChatFirst.css'

export interface Starter { title: string; image: string; onPick: () => void }

interface SharedProps {
  isThinking: boolean
  /** Names of the loaded surfaces. */
  surfaces: string[]
  /** How many surface files the current construction needs. */
  requiredFiles: number
  onSend: (text: string) => void
  onStop: () => void
  onFilesAdd: (files: File[]) => void
  onFileRemove: (name: string) => void
}

/* ─── First screen: one question ─── */

export interface ChatStartProps extends SharedProps {
  starters: Starter[]
  error: string | null
  note?: string
  onManual: () => void
}

export function ChatStart({ starters, error, note, onManual, ...shared }: ChatStartProps) {
  const [over, setOver] = React.useState(false)
  return (
    <main
      className={over ? 'cf-start is-over' : 'cf-start'}
      onDragOver={e => { e.preventDefault(); setOver(true) }}
      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false) }}
      onDrop={e => { e.preventDefault(); setOver(false); const files = Array.from(e.dataTransfer.files); if (files.length) shared.onFilesAdd(files) }}
    >
      <h1>What do you want to make?</h1>
      <Composer {...shared} big placeholder={shared.surfaces.length ? 'How should I fill it?' : 'A light ring filled with thin cross tiles'} />
      {error && <p className="cf-error" role="alert">{error}</p>}
      <div className="cf-starters" role="group" aria-label="Examples">
        {starters.map(s => (
          <button key={s.title} type="button" onClick={s.onPick}><img src={s.image} alt="" /><span>{s.title}</span></button>
        ))}
      </div>
      <p className="cf-foot"><button type="button" onClick={onManual}>Set it up by hand</button>{note && <span>{note}</span>}</p>
    </main>
  )
}

/* ─── Afterwards: the conversation, beside the shape ─── */

export interface ChatColumnProps extends SharedProps {
  entries: ChatEntry[]
  currentResult: string | null
  surfaceKey: string
  suggestions: string[]
  onUseSample: () => void
  onRestore: (version: LatticeVersion) => void
  onNew: () => void
}

export function ChatColumn({ entries, currentResult, surfaceKey, suggestions, onUseSample, onRestore, onNew, ...shared }: ChatColumnProps) {
  const logRef = React.useRef<HTMLDivElement>(null)
  const last = entries.at(-1)
  React.useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [entries.length, last?.status, last?.say, last?.after?.picture])

  return (
    <section className="cf-chat" aria-label="Chat">
      <header><h2>Chat</h2><button type="button" onClick={onNew}>Start over</button></header>
      <div className="cf-log" ref={logRef} aria-live="polite" tabIndex={0} aria-label="Messages">
        {entries.length === 0 && <p className="cf-hint">Change anything in Settings, or just tell me what you want.</p>}
        {entries.map(entry => (
          <Exchange key={entry.id} entry={entry} isLast={entry === last} {...{ currentResult, surfaceKey, onUseSample, onRestore }} requiredFiles={shared.requiredFiles} onFilesAdd={shared.onFilesAdd} />
        ))}
        {!shared.isThinking && last?.status !== 'needs-surface' && suggestions.length > 0 && (
          <div className="cf-next">{suggestions.map(s => <button key={s} type="button" onClick={() => shared.onSend(s)}>{s}</button>)}</div>
        )}
      </div>
      <Composer {...shared} placeholder="Ask for a change" />
    </section>
  )
}

function Exchange({ entry, isLast, currentResult, surfaceKey, requiredFiles, onUseSample, onRestore, onFilesAdd }: {
  entry: ChatEntry; isLast: boolean; currentResult: string | null; surfaceKey: string; requiredFiles: number
  onUseSample: () => void; onRestore: (v: LatticeVersion) => void; onFilesAdd: (files: File[]) => void
}) {
  const usable = (v?: LatticeVersion) => !!v?.resultGzB64 && v.surfaceKey === surfaceKey
  const showing = !!entry.after?.resultGzB64 && entry.after.resultGzB64 === currentResult
  const picker = useFilePicker(requiredFiles, onFilesAdd)
  return (
    <>
      <p className="cf-ask" dir="auto">{entry.ask}</p>
      <div className="cf-answer">
        {entry.status === 'thinking' ? <p className="cf-dots"><span>Thinking</span><i /><i /><i /></p> : <p dir="auto">{entry.say}</p>}
        {entry.status === 'needs-surface' && isLast && (
          <>
            <p>{requiredFiles > 1 ? 'I need two surfaces to build it between.' : 'I just need a surface to build it from.'}</p>
            <div className="cf-actions">
              <Button variant="primary" onClick={picker.open}>{requiredFiles > 1 ? 'Load two surfaces' : 'Load surface'}</Button>
              <Button onClick={onUseSample}>{requiredFiles > 1 ? 'Use samples' : 'Use a sample'}</Button>
              {picker.input}
            </div>
          </>
        )}
        {entry.status === 'failed' && <p className="cf-error">I couldn’t build this one. The reason is above the shape.</p>}
        {entry.after?.picture && (
          <button type="button" className="cf-picture" aria-current={showing} disabled={showing || !usable(entry.after)} onClick={() => onRestore(entry.after!)}
            aria-label={showing ? 'This lattice is showing' : 'Show this lattice again'}>
            <img src={entry.after.picture} alt="" />
            <span>{showing ? 'Showing now' : 'Show again'}</span>
          </button>
        )}
        {entry.changes.length > 0 && (
          <details>
            <summary>{entry.changes.length === 1 ? '1 setting changed' : `${entry.changes.length} settings changed`}</summary>
            <dl>{entry.changes.map(c => <div key={c.label}><dt>{c.label}</dt><dd><span>{c.from}</span> → {c.to}</dd></div>)}</dl>
          </details>
        )}
        {entry.status === 'done' && showing && usable(entry.before) && <button type="button" className="cf-undo" onClick={() => onRestore(entry.before!)}>Undo this</button>}
      </div>
    </>
  )
}

/* ─── Message box, with the surface attached to it ─── */

function useFilePicker(count: number, onFilesAdd: (files: File[]) => void) {
  const ref = React.useRef<HTMLInputElement>(null)
  return {
    open: () => ref.current?.click(),
    input: (
      <input ref={ref} type="file" accept={ACCEPTED_FILE_EXT} multiple={count > 1} hidden aria-hidden="true" tabIndex={-1}
        onChange={e => { const files = Array.from(e.target.files ?? []); if (files.length) onFilesAdd(files); e.target.value = '' }} />
    ),
  }
}

function Composer({ big = false, placeholder, isThinking, surfaces, requiredFiles, onSend, onStop, onFilesAdd, onFileRemove }: SharedProps & { big?: boolean; placeholder: string }) {
  const [draft, setDraft] = React.useState('')
  const inputRef = React.useRef<HTMLTextAreaElement>(null)
  const picker = useFilePicker(requiredFiles, onFilesAdd)

  React.useEffect(() => { if (window.innerWidth > 900) inputRef.current?.focus({ preventScroll: true }) }, [])
  // "/" jumps to the message box from anywhere on the page.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable="true"]')
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || typing) return
      e.preventDefault()
      inputRef.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  React.useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [draft])

  const submit = () => {
    const value = draft.trim()
    if (!value || isThinking) return
    setDraft('')
    onSend(value)
  }

  return (
    <form className={big ? 'cf-box is-big' : 'cf-box'} onSubmit={e => { e.preventDefault(); submit() }}
      onClick={e => { if (e.target === e.currentTarget) inputRef.current?.focus() }}>
      <textarea ref={inputRef} id="chat-input" rows={big ? 2 : 1} dir="auto" value={draft} placeholder={placeholder} aria-label="Message" aria-keyshortcuts="/"
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit() } }} />
      <div className="cf-tools">
        {surfaces.length === 0
          ? <button type="button" className="cf-attach" onClick={picker.open}><PlusIcon />{requiredFiles > 1 ? 'Add two surfaces' : 'Add surface'}</button>
          : surfaces.map(name => (
            <span key={name} className="cf-file"><span>{name.replace(/\.obj$/i, '.igs')}</span><button type="button" aria-label={`Remove ${name}`} onClick={() => onFileRemove(name)}><CloseIcon /></button></span>
          ))}
        {isThinking
          ? <button type="button" className="cf-send is-stop" onClick={onStop} aria-label="Stop"><StopIcon /></button>
          : <button type="submit" className="cf-send" disabled={!draft.trim()} aria-label="Send"><SendIcon /></button>}
      </div>
      {picker.input}
    </form>
  )
}

/* ─── Icons ─── */

const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const
const PlusIcon = () => <svg width="16" height="16" viewBox="0 0 16 16" {...stroke}><path d="M8 3v10M3 8h10" /></svg>
const SendIcon = () => <svg width="18" height="18" viewBox="0 0 16 16" {...stroke}><path d="M8 13V3M4 7l4-4 4 4" /></svg>
const StopIcon = () => <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor" /></svg>
const CloseIcon = () => <svg width="12" height="12" viewBox="0 0 14 14" {...stroke}><path d="M2 2l10 10M12 2L2 12" /></svg>
export const SettingsIcon = () => <svg width="18" height="18" viewBox="0 0 18 18" {...stroke} strokeWidth={1.5}><path d="M2 5h7M13 5h3M2 13h3M9 13h7" /><circle cx="11" cy="5" r="2" /><circle cx="7" cy="13" r="2" /></svg>
