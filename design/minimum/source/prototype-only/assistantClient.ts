import { CALC_MODE_DEFS, TILE_DEFS } from '../calculation_params'
import { assistantInstructions, type AskAssistant, type AssistantReply, type LatticeSettings } from '../lib/assistant'

type Turn = { role: 'user' | 'assistant'; content: string }
type Sample = { json: (input: Turn[], options: object) => Promise<unknown> }
let claude: Sample | null = null
const ready = (async () => { try { claude = (await (window as unknown as { claude?: { use?: (n: string) => Promise<Sample | null> } }).claude?.use?.('sample')) ?? null } catch { claude = null } })()

export const assistantNote = 'This is a prototype. Shapes are quick sketches, not made by the real engine.'

/** Enough to try the page where no language model is available. */
function simpleReply(message: string, s: LatticeSettings): AssistantReply {
  const t = message.toLowerCase(), set: Record<string, unknown> = {}, params: Record<string, number> = {}
  if (/^\s*(undo|go back|revert)/.test(t)) return { say: '', undo: true }
  const mode = Object.keys(CALC_MODE_DEFS).find(m => t.includes(m.slice(0, m === 'ruling' ? 4 : 5))) ?? (/\bring\b|vase|round/.test(t) ? 'revolution' : /block|straight/.test(t) ? 'extrusion' : /tower|between/.test(t) ? 'ruling' : undefined); if (mode && mode !== s.calcMode) set.calcMode = mode
  const type = /cross.?diag|brac|stiff|strong/.test(t) ? 'cross_diagonal' : /diag/.test(t) ? 'diagonal' : /cross/.test(t) ? 'cross' : undefined
  if (type && type !== s.tileType) set.tileType = type
  const tile = type ?? s.tileType, sliders = TILE_DEFS[tile].sliders, now = tile === s.tileType ? s.tileParams : sliders.map(x => x.defaultValue)
  const size = /even|same thick/.test(t) || /thin.*(to|and).*thick|thick.*thin/.test(t) ? 0 : /thin|light|slim/.test(t) ? 0.7 : /thick|heav/.test(t) ? 1.35 : 0
  if (size) sliders.forEach((x, i) => { if (/Outer|Cross Radius|Center|End/.test(x.label)) params[x.label] = now[i] * size })
  const n = t.match(/(\d+)\s*(?:x|×|by)\s*(\d+)(?:\s*(?:x|×|by|and)\s*(\d+))?/); if (n) { set.nt1 = n[1]; set.nt2 = n[2]; if (n[3]) set.nt3 = n[3] }
  const around = t.match(/(\d+)\s*(?:tiles\s*)?(?:around|in z|layers|high)/); if (around) set.nt3 = around[1]
  if (/thin to thick|grad|taper/.test(t)) { set.g1 = 0.6; set.g2 = 1.5 } else if (/even|same thick/.test(t)) { set.g1 = 1; set.g2 = 1 }
  if (Object.keys(params).length) set.tileParams = params
  const did = [
    set.calcMode && { revolution: 'turned the surface into a ring', extrusion: 'pushed the surface straight up', ruling: 'set it up between two surfaces' }[String(set.calcMode)],
    set.tileType && (/stiff|strong|brac/.test(t) ? 'added diagonal arms to every tile, so it holds together better' : `switched to ${TILE_DEFS[String(set.tileType)].label.toLowerCase()} tiles`),
    size && (size < 1 ? 'made the arms thinner' : 'made the arms thicker'),
    (set.nt1 || set.nt3) && `set the tiles to ${set.nt1 ?? s.nt1} × ${set.nt2 ?? s.nt2} × ${set.nt3 ?? s.nt3}`,
    set.g1 && (set.g1 === set.g2 ? 'made the thickness the same everywhere' : 'made the arms go from thin to thick'),
  ].filter(Boolean) as string[]
  return Object.keys(set).length ? { say: `I ${did.length > 1 ? did.slice(0, -1).join(', ') + ' and ' + did.at(-1) : did[0]}.`, set } : { say: 'Here I only understand simple requests, such as “thin cross tiles, 3 by 3”, “brace it”, “make the arms thicker” or “10 around”.' }
}

export const askAssistant: AskAssistant = async (message, { settings, surfaces, history, signal }) => {
  await ready
  if (claude) {
    const tileParams = Object.fromEntries(TILE_DEFS[settings.tileType].sliders.map((x, i) => [x.label, settings.tileParams[i]]))
    const past: Turn[] = history.map(h => ({ role: h.role, content: h.role === 'user' ? h.text : JSON.stringify({ say: h.text }) }))
    try {
      const r = await claude.json([{ role: 'user', content: assistantInstructions() }, { role: 'assistant', content: '{"say":"Ready.","set":{}}' }, ...past,
        { role: 'user', content: `Current settings: ${JSON.stringify({ ...settings, tileParams })}\nLoaded surfaces: ${surfaces.join(', ') || 'none'}\n\nThe person says: ${message.slice(0, 2000)}` }], { signal, cache: false, effort: 'low' }) as AssistantReply | null
      return { say: typeof r?.say === 'string' ? r.say.slice(0, 600) : '', set: r?.set && typeof r.set === 'object' ? r.set : {}, undo: r?.undo === true }
    } catch (e) {
      const code = (e as { code?: string }).code
      if (signal.aborted) throw e
      if (code === 'not_granted') claude = null
      else if (code === 'rate_limited') throw new Error('Claude is busy, or your usage limit is reached. Try again in a little while.')
      const simple = simpleReply(message, settings); if (simple.set || simple.undo || code === 'not_granted') return simple
      throw new Error('I couldn’t get an answer this time. Please send it again.')
    }
  }
  await new Promise(r => setTimeout(r, 500))
  return simpleReply(message, settings)
}
