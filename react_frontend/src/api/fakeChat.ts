import type { ChatBackend } from './socketClient'
import type { ChatEvent, ChatEventBody, ExportReadyPayload } from './types'
import sampleObjUrl from '../assets/default_cross_tile.obj?url'

type Step = ChatEventBody | { type: 'file'; file: ExportReadyPayload }

const reply = (text: string): Step[] => [
  ...text.split(/(?<= )/).map((word): Step => ({ type: 'delta', text: word })),
  { type: 'done', text },
]

/** The first pattern that fits the message picks the answer. The last one fits everything. */
const SCRIPTS: [RegExp, Step[]][] = [
  [/[֐-׿]/, [
    { type: 'action', action_id: 'he', changes: [{ field: 'nt2', from: 1, to: 3 }] },
    ...reply('הגדלתי את מספר התאים בציר Y ל-3.'),
  ]],
  [/error|fail/i, [{ type: 'error', message: 'The model did not answer within 60 seconds.' }]],
  [/slow/i, reply('This answer is long on purpose, so that there is time to press Stop. '.repeat(8).trim())],
  [/export|download/i, [
    { type: 'file', file: { download_token: 'sample', file_type: 'obj', is_current: true } },
    ...reply('Your OBJ file is ready.'),
  ]],
  [/./s, [
    { type: 'action', action_id: 'tile', changes: [
      { field: 'tile_type', from: 'diagonal', to: 'cross' },
      { field: 'outer_radius', from: null, to: 0.12 },
      { field: 'nt1', from: 1, to: 3 },
    ] },
    { type: 'status', state: 'building' },
    ...reply('I switched to thin cross tiles, three across. Want it stronger, or lighter still?'),
  ]],
]

/** Replays sample answers with the events of the real server (issue #15 replaces it). */
export function createFakeChat(stepMs = 120): ChatBackend {
  const onEvent = new Set<(event: ChatEvent) => void>()
  const onFile = new Set<(file: ExportReadyPayload) => void>()
  let running: { timer: number; finish: () => void } | undefined

  return {
    sendChatMessage({ conversation_id = 'fake', message_id, text }) {
      const emit = (step: ChatEventBody) =>
        onEvent.forEach(handler => handler({ ...step, conversation_id, message_id }))
      const steps: Step[] = [{ type: 'status', state: 'thinking' }, ...SCRIPTS.find(([pattern]) => pattern.test(text))![1]]
      let next = 0
      const timer = window.setInterval(() => {
        const step = steps[next++]
        if (next === steps.length) window.clearInterval(timer)
        if (step.type === 'file') onFile.forEach(handler => handler(step.file))
        else emit(step)
      }, stepMs)
      running = { timer, finish: () => emit({ type: 'done', text: '', cancelled: true }) }
    },
    cancelChat() {
      window.clearInterval(running?.timer)
      running?.finish()
      running = undefined
    },
    onChatEvent(handler) {
      onEvent.add(handler)
      return () => onEvent.delete(handler)
    },
    onExportReady(handler) {
      onFile.add(handler)
      return () => onFile.delete(handler)
    },
  }
}

/** Stands in for downloadResults(), because the sample token means nothing to the server. */
export async function downloadSample(): Promise<void> {
  const a = document.createElement('a')
  a.href = sampleObjUrl
  a.download = 'sample.obj'
  a.click()
}
