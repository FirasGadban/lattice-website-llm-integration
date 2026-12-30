import { CALC_MODE_DEFS, MAX_EXTRUSION_LENGTH, TILE_DEFS, type CalcMode, type TileType } from '../calculation_params'

/**
 * What the chat may read and change: exactly the values a person can set in
 * LatticeMenu and TileMenu, nothing more.
 */
export interface LatticeSettings {
  calcMode: CalcMode
  nt1: number
  nt2: number
  nt3: number
  tileType: TileType
  /** One value per slider of the current tile type. */
  tileParams: number[]
  g1: number
  g2: number
  extrudeLength: number
}

export interface SettingChange {
  label: string
  from: string
  to: string
}

/** What an assistant answers. `set` is untrusted until it went through applyReply. */
export interface AssistantReply {
  say: string
  set?: Record<string, unknown>
  undo?: boolean
}

export interface ChatTurn {
  role: 'user' | 'assistant'
  text: string
}

/** The one thing to swap: a language model behind the backend, or a stand-in. */
export type AskAssistant = (
  message: string,
  context: { settings: LatticeSettings; surfaces: string[]; history: ChatTurn[]; signal: AbortSignal },
) => Promise<AssistantReply>

const COUNT = { min: 1, max: 10 }
const GRADING = { min: 0.1, max: 2.5 }
const LENGTH = { min: 0.1, max: MAX_EXTRUSION_LENGTH }

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))
const round2 = (v: number) => Math.round(v * 100) / 100

/** Reads a finite number, or undefined for anything else a model may send. */
function num(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) ? n : undefined
}

/**
 * Turns a reply into valid settings: unknown keys are dropped and every value
 * is clamped to the limit its slider has, so a model can never put the page
 * into a state a person could not reach by hand.
 */
export function applyReply(current: LatticeSettings, set: Record<string, unknown> = {}): LatticeSettings {
  const next: LatticeSettings = { ...current, tileParams: [...current.tileParams] }

  if (typeof set.calcMode === 'string' && Object.hasOwn(CALC_MODE_DEFS, set.calcMode)) next.calcMode = set.calcMode
  if (typeof set.tileType === 'string' && Object.hasOwn(TILE_DEFS, set.tileType) && set.tileType !== current.tileType) {
    next.tileType = set.tileType
    next.tileParams = TILE_DEFS[set.tileType].sliders.map(s => s.defaultValue)
  }
  for (const key of ['nt1', 'nt2', 'nt3'] as const) {
    const v = num(set[key])
    if (v !== undefined) next[key] = clamp(Math.round(v), COUNT.min, COUNT.max)
  }
  for (const key of ['g1', 'g2'] as const) {
    const v = num(set[key])
    if (v !== undefined) next[key] = round2(clamp(v, GRADING.min, GRADING.max))
  }
  const length = num(set.extrudeLength)
  if (length !== undefined) next.extrudeLength = round2(clamp(length, LENGTH.min, LENGTH.max))

  const sliders = TILE_DEFS[next.tileType].sliders
  const params = set.tileParams
  if (params && typeof params === 'object') {
    sliders.forEach((slider, i) => {
      const v = num(Array.isArray(params) ? params[i] : (params as Record<string, unknown>)[slider.label])
      if (v !== undefined) next.tileParams[i] = round2(clamp(v, slider.min, slider.max))
    })
  }
  // Same rule TileMenu validates: the opening must be smaller than the arm.
  const outer = sliders.findIndex(s => s.label === 'Outer Radius')
  const inner = sliders.findIndex(s => s.label === 'Inner Radius')
  if (outer >= 0 && inner >= 0 && next.tileParams[inner] >= next.tileParams[outer]) {
    next.tileParams[inner] = round2(Math.max(0, next.tileParams[outer] - 0.01))
  }
  return next
}

/** The differences between two settings, worded like the labels on the page. */
export function describeChanges(a: LatticeSettings, b: LatticeSettings): SettingChange[] {
  const out: SettingChange[] = []
  const add = (label: string, from: string, to: string) => { if (from !== to) out.push({ label, from, to }) }
  const counts = (s: LatticeSettings) => `${s.nt1} × ${s.nt2} × ${s.nt3}`

  add('Construction', CALC_MODE_DEFS[a.calcMode].label, CALC_MODE_DEFS[b.calcMode].label)
  add('Tile type', TILE_DEFS[a.tileType].label, TILE_DEFS[b.tileType].label)
  add('Tiles counts', counts(a), counts(b))
  TILE_DEFS[b.tileType].sliders.forEach((slider, i) => {
    const before = a.tileType === b.tileType ? a.tileParams[i] : slider.defaultValue
    add(slider.label, before.toFixed(2), b.tileParams[i].toFixed(2))
  })
  if (b.calcMode === 'extrusion') add('Extrusion length', a.extrudeLength.toFixed(2), b.extrudeLength.toFixed(2))
  add('Grading Start', a.g1.toFixed(2), b.g1.toFixed(2))
  add('Grading End', a.g2.toFixed(2), b.g2.toFixed(2))
  return out
}

/**
 * Instructions for a language model. Limits come from the same definitions the
 * sliders use, so a new tile type is understood without touching this file.
 */
export function assistantInstructions(): string {
  const tiles = Object.entries(TILE_DEFS).map(([id, def]) =>
    `  - "${id}": ${def.sliders.map(s => `"${s.label}" ${s.min} to ${s.max}, default ${s.defaultValue}`).join('; ')}`).join('\n')
  return `You are the assistant inside Lattice Maker, a web tool that fills a volume with a repeating tile to make a printable lattice. You change its settings for the person and answer questions about them.
Reply with only one JSON object: {"say": string, "set": object, "undo": boolean}.
"say": one or two short plain sentences, in the language the person wrote in. No markdown. The page lists every changed value below your answer, so do not repeat them all.
"set": only the settings to change, or {} when nothing should change. "undo": true only if they ask to go back to the previous lattice.
Settings:
- "calcMode": "extrusion" (one surface pushed along +Z), "revolution" (one surface turned around the Z axis) or "ruling" (the space between two surfaces). Changing it removes the loaded surfaces, so do it only when asked to.
- "nt1", "nt2", "nt3": number of tiles in X, Y and Z, whole numbers from 1 to 10. X and Y run across the surface. Z runs along the extrusion, around the revolution, or from the first surface to the second.
- "tileType" and "tileParams" (an object keyed by the exact names below; they depend on the tile type):
${tiles}
  "cross" has arms along the three axes, "diagonal" has arms to the corners, "cross_diagonal" has both. "Inner Radius" is the opening through the arms and must be smaller than "Outer Radius".
- "g1", "g2": Grading Start and End, 0.1 to 2.5. They multiply arm thickness along Z. Both 1 means even.
- "extrudeLength": 0.1 to ${MAX_EXTRUSION_LENGTH}, only for extrusion.
If a request is vague, make one sensible moderate change and say what you did. If it goes past a limit, use the limit and say so. Never state strength, weight or print time as numbers, because the tool does not calculate them. You cannot load files or export; tell the person which button does it.`
}
