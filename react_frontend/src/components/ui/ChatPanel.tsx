import * as React from 'react'
import { IoAdd, IoArrowUp, IoClose, IoStop } from 'react-icons/io5'
import type { ExportReadyPayload } from '../../api/types'
import { CALC_MODE_DEFS, TILE_DEFS } from '../../calculation_params'
import { isRunning, type ChatTurn } from '../../lib/chat'
import { ACCEPTED_FILE_EXT } from '../../lib/parameters'
import ringImg from '../../assets/starters/ring.png'
import blockImg from '../../assets/starters/block.png'
import towerImg from '../../assets/starters/tower.png'
import { Button } from './Button'
import './ChatPanel.css'

const MAX_MESSAGE_LENGTH = 2000

const STARTERS = [
  { text: 'A light ring of cross tiles', image: ringImg },
  { text: 'A curved block with diagonal arms', image: blockImg },
  { text: 'A shape that goes from thin to thick', image: towerImg },
]

const SUGGESTIONS = ['Make it stronger', 'Thinner arms', 'Go from thin to thick']

interface ComposerProps {
  isRunning: boolean
  /** Names of the loaded surfaces. */
  surfaces: string[]
  /** How many surface files the current construction needs. */
  requiredFiles: number
  /** True during a build, when the loaded surfaces must not change. */
  filesLocked: boolean
  onSend: (text: string) => void
  onStop: () => void
  onFilesAdd: (files: File[]) => void
  onFileRemove: (name: string) => void
}

/* ─── First screen: one question ─── */

export interface ChatStartProps extends ComposerProps {
  error: string | null
  onManual: () => void
}

export function ChatStart({ error, onManual, ...composer }: ChatStartProps) {
  const [isDragOver, setIsDragOver] = React.useState(false)
  return (
    <main
      className={isDragOver ? 'chat-start is-over' : 'chat-start'}
      onDragOver={e => { e.preventDefault(); setIsDragOver(true) }}
      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setIsDragOver(false) }}
      onDrop={e => {
        e.preventDefault()
        setIsDragOver(false)
        const files = Array.from(e.dataTransfer.files)
        if (files.length) composer.onFilesAdd(files)
      }}
    >
      <h1>What do you want to make?</h1>
      <Composer {...composer} big placeholder={composer.surfaces.length ? 'How should I fill it?' : 'A light ring filled with thin cross tiles'} />
      <CloudNotice />
      {error && <p className="chat-error" role="alert">{error}</p>}
      <div className="chat-starters" role="group" aria-label="Examples">
        {STARTERS.map(({ text, image }) => (
          <button key={text} type="button" onClick={() => composer.onSend(text)}><img src={image} alt="" /><span>{text}</span></button>
        ))}
      </div>
      <button type="button" className="chat-link" onClick={onManual}>Set it up by hand</button>
    </main>
  )
}

/* ─── Afterwards: the conversation, beside the shape ─── */

export interface ChatPanelProps extends ComposerProps {
  turns: ChatTurn[]
  onNewChat: () => void
  onDownload: (file: ExportReadyPayload) => Promise<void>
}

export function ChatPanel({ turns, onNewChat, onDownload, ...composer }: ChatPanelProps) {
  // Follow new text only while its end is in view, so reading back is not interrupted.
  // The end marker works for both layouts: wide screens scroll the log, narrow ones the page.
  const endRef = React.useRef<HTMLDivElement>(null)
  const isEndInView = React.useRef(true)
  const panelRef = React.useRef<HTMLElement>(null)
  const last = turns.at(-1)

  React.useEffect(() => {
    // The margin leaves out the message box, which covers the bottom of a narrow screen.
    const observer = new IntersectionObserver(([entry]) => { isEndInView.current = entry.isIntersecting }, { rootMargin: '0px 0px -110px 0px' })
    observer.observe(endRef.current!)
    return () => observer.disconnect()
  }, [])
  React.useEffect(() => { isEndInView.current = true }, [turns.length])
  React.useEffect(() => {
    if (last && isEndInView.current) endRef.current?.scrollIntoView({ block: 'end' })
  }, [last])

  return (
    // During a build, stay above the overlay: on phones it would cover the message box and its Stop button.
    <section ref={panelRef} className="chat-panel" aria-label="Chat" style={composer.filesLocked ? { zIndex: 2001 } : undefined}>
      <header>
        <h2>Chat</h2>
        <button
          type="button" className="chat-link" disabled={composer.isRunning || turns.length === 0}
          onClick={() => { onNewChat(); panelRef.current?.querySelector('textarea')?.focus() }}
        >New chat</button>
      </header>
      <div className="chat-log" tabIndex={0} role="group" aria-label="Messages">
        {turns.length === 0 && <p className="chat-muted">Change anything in Settings, or just tell me what you want.</p>}
        {turns.map(turn => <Turn key={turn.id} turn={turn} onDownload={onDownload} />)}
        {last?.status === 'done' && (
          <div className="chat-suggestions">
            {SUGGESTIONS.map(text => <button key={text} type="button" onClick={() => composer.onSend(text)}>{text}</button>)}
          </div>
        )}
        <div className="chat-end" ref={endRef} />
      </div>
      {/* Read out once per answer. The visible text grows word by word, which a screen reader would repeat. */}
      <p className="chat-sr-only" role="status">{last && (isRunning(last) ? workingText(last) : last.error ?? last.reply)}</p>
      <Composer {...composer} placeholder="Ask for a change" />
      <CloudNotice />
    </section>
  )
}

const workingText = (turn: ChatTurn) =>
  turn.status === 'stopping' ? 'Stopping' : turn.status === 'building' ? 'Building the lattice' : 'Thinking'

function Turn({ turn, onDownload }: { turn: ChatTurn; onDownload: ChatPanelProps['onDownload'] }) {
  const { ask, reply, status, changes, files, error } = turn
  return (
    <>
      <p className="chat-ask" dir="auto">{ask}</p>
      <div className="chat-answer">
        {reply && <p dir="auto">{reply}</p>}
        {isRunning(turn) && <p className="chat-working"><i /><i /><i /><span>{workingText(turn)}</span></p>}
        {status === 'stopped' && <p className="chat-muted">Stopped.</p>}
        {error && <p className="chat-error" dir="auto">{error}</p>}
        {files.map((file, i) => <Download key={i} file={file} onDownload={onDownload} />)}
        {changes.length > 0 && (
          <details>
            <summary>{changes.length === 1 ? '1 setting changed' : `${changes.length} settings changed`}</summary>
            <dl>
              {changes.map(({ field, from, to }, i) => (
                <div key={i}><dt>{fieldLabel(field)}</dt><dd><span>{valueLabel(from)}</span> → {valueLabel(to)}</dd></div>
              ))}
            </dl>
          </details>
        )}
      </div>
    </>
  )
}

function Download({ file, onDownload }: { file: ExportReadyPayload; onDownload: ChatPanelProps['onDownload'] }) {
  const [hasFailed, setHasFailed] = React.useState(false)
  return (
    <>
      <Button variant="primary" onClick={() => { setHasFailed(false); onDownload(file).catch(() => setHasFailed(true)) }}>
        Download {file.file_type.toUpperCase()}
      </Button>
      {!file.is_current && <p className="chat-muted">The settings changed after this lattice was built.</p>}
      {hasFailed && <p className="chat-error" role="alert">The download failed. A file expires at the next build, so you may need to build again.</p>}
    </>
  )
}

/* ─── Names for the server's fields and values ─── */

const FIELD_LABELS: Record<string, string> = {
  calc_mode: 'Construction', nt1: 'Tiles in X', nt2: 'Tiles in Y', nt3: 'Tiles in Z', g1: 'Grading start', g2: 'Grading end',
}

function fieldLabel(field: string): string {
  const words = field.replaceAll('_', ' ')
  return FIELD_LABELS[field] ?? words.charAt(0).toUpperCase() + words.slice(1)
}

function valueLabel(value: unknown): string {
  if (Array.isArray(value)) return value.join(', ') || 'none'
  const text = String(value ?? 'none')
  return (TILE_DEFS[text] ?? CALC_MODE_DEFS[text])?.label ?? text
}

/* ─── Message box, with the surfaces attached to it ─── */

function CloudNotice() {
  return <p className="chat-notice">A cloud AI model reads this chat and may store it. Don’t share anything private.</p>
}

function Composer({ big = false, placeholder, isRunning, surfaces, requiredFiles, filesLocked, onSend, onStop, onFilesAdd, onFileRemove }:
  ComposerProps & { big?: boolean; placeholder: string }) {
  const [draft, setDraft] = React.useState('')
  const inputRef = React.useRef<HTMLTextAreaElement>(null)
  const fileRef = React.useRef<HTMLInputElement>(null)

  // Not on phones, where focus opens the keyboard over the page.
  React.useEffect(() => { if (window.innerWidth > 900) inputRef.current?.focus({ preventScroll: true }) }, [])

  const submit = () => {
    const text = draft.trim()
    if (!text || isRunning) return
    setDraft('')
    onSend(text)
  }

  return (
    <form className={big ? 'chat-box is-big' : 'chat-box'} onSubmit={e => { e.preventDefault(); submit() }}>
      <textarea
        ref={inputRef} dir="auto" value={draft} placeholder={placeholder} aria-label="Message" maxLength={MAX_MESSAGE_LENGTH}
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => {
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
          e.preventDefault()
          submit()
        }}
      />
      <div className="chat-tools">
        {surfaces.length < requiredFiles && (
          <button type="button" className="chat-attach" disabled={filesLocked} onClick={() => fileRef.current?.click()}>
            <IoAdd size={18} aria-hidden="true" />{requiredFiles === 1 ? 'Add surface' : surfaces.length ? 'Choose both again' : 'Add two surfaces'}
          </button>
        )}
        {surfaces.map((name, i) => (
          <span key={i} className="chat-file">
            {/* The page keeps the converted .obj, but the user picked an .igs. */}
            <span>{name.replace(/\.obj$/i, ACCEPTED_FILE_EXT)}</span>
            <button type="button" disabled={filesLocked} aria-label={`Remove ${name.replace(/\.obj$/i, ACCEPTED_FILE_EXT)}`} onClick={() => onFileRemove(name)}>
              <IoClose size={14} aria-hidden="true" />
            </button>
          </span>
        ))}
        {isRunning
          ? <button type="button" className="chat-send" aria-label="Stop" onClick={onStop}><IoStop size={16} aria-hidden="true" /></button>
          : <button type="submit" className="chat-send" aria-label="Send" disabled={!draft.trim()}><IoArrowUp size={20} aria-hidden="true" /></button>}
      </div>
      <input
        ref={fileRef} type="file" accept={ACCEPTED_FILE_EXT} multiple={requiredFiles > 1} hidden
        onChange={e => {
          const files = Array.from(e.target.files ?? [])
          if (files.length) onFilesAdd(files)
          e.target.value = ''
        }}
      />
    </form>
  )
}
