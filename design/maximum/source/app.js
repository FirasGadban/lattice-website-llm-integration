import { viewer, still } from './engine.js'
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)]

if (!(() => { try { return document.createElement('canvas').getContext('webgl2') } catch { return null } })()) { document.body.className = 'nogl'; throw new Error('WebGL is not available') }

const TILE = { cross: 'Cross', diagonal: 'Diagonal', cross_diagonal: 'Cross Diagonal' }, SHAPE = { extrusion: 'Extrusion', revolution: 'Revolution', ruling: 'Ruling' }
const VERB = { extrusion: 'Extrude', revolution: 'Revolve', ruling: 'Rule between' }, FILE = { extrusion: 'wave.igs', revolution: 'vase.igs', ruling: 'wall-1.igs and wall-2.igs' }
const HOW = { extrusion: 'Push one surface straight up', revolution: 'Spin one surface around the Z axis', ruling: 'Fill the space between two surfaces' }
const PIC = { cross: 'img/cross.png', diagonal: 'img/diagonal.png', cross_diagonal: 'img/cross-diagonal.png' }
const LIM = { nx: [1, 10, 1], ny: [1, 10, 1], nz: [1, 10, 1], outer: [.01, .5, .01], inner: [0, .5, .01], rel: [.01, 2, .01], center: [.01, .49, .01], end: [.01, .5, .01], smooth: [0, 1, .01], g1: [.1, 2.5, .01], g2: [.1, 2.5, .01], len: [20, 100, 1] }
const FIELDS = { cross: ['outer', 'inner'], diagonal: ['center', 'end', 'smooth'], cross_diagonal: ['outer', 'rel'] }
const NAME = { shape: 'Shape', type: 'Tile', inner: 'Inner radius', rel: 'Diagonal relative radius', center: 'Center size', end: 'End-arm size', smooth: 'Smoothing of arms', g1: 'Grading start', g2: 'Grading end', len: 'Extrusion length' }
const words = s => s.shape === 'revolution' ? { nx: 'deep', ny: 'high', nz: 'around' } : { nx: 'deep', ny: 'long', nz: 'high' }
const name = (k, s) => k === 'outer' ? (s.type === 'cross' ? 'Outer radius' : 'Cross radius') : k[0] === 'n' ? 'Tiles ' + words(s)[k] : NAME[k]
const fmt = (k, v) => k === 'type' ? TILE[v] : k === 'shape' ? SHAPE[v] : k === 'len' || k[0] === 'n' ? String(Math.round(v)) : v.toFixed(2)
const same = (a, b) => Object.keys(a).every(k => a[k] === b[k])
const limit = d => { for (const k in LIM) d[k] = +Math.min(LIM[k][1], Math.max(LIM[k][0], d[k])).toFixed(2); if (d.type === 'cross_diagonal') d.outer = Math.min(.4, d.outer); d.inner = Math.min(d.inner, +(d.outer - .01).toFixed(2)); return d }

/* ---------- state: what is shown (s) and what is built (made) ---------- */
let s = { shape: 'revolution', type: 'cross', nx: 1, ny: 6, nz: 10, outer: .15, inner: .05, rel: .5, center: .25, end: .25, smooth: .3, g1: 1, g2: 1, len: 100 }, made = s, busy = null
const log = [{ s }], wide = () => innerWidth > 860
const v = viewer($('#v'), { inset: () => wide() ? [500, 130, 40, 125] : [0, 0, 50, 0] }), th = viewer($('#th'), { thumb: true, ty: 50 })
const pics = new Map(), pic = x => { const k = JSON.stringify(x); if (!pics.has(k)) pics.set(k, th.shot(x)); return pics.get(k) }

function edit(d) { // by hand: preview at once
  const n = limit({ ...s, ...d }); if (same(n, s)) return
  if (busy) stop('edit'); const ch = Object.keys(n).filter(k => n[k] !== s[k]); s = n
  v.show(s, same(s, made) ? 'built' : 'preview'); paint(ch)
}
async function build(entry) { // the slow part: 13 to 28 s in the real engine
  const me = busy = { entry, prev: made }; entry.state = 'building'; s = entry.s; paint(entry.ch.map(c => c.k)); drawLog()
  const ok = await v.print(s, 3600, x => { if (busy === me) progress(x) }); if (busy !== me) return
  if (ok) { made = s; busy = null; entry.state = 'done'; paint(); drawLog() }
}
function stop(why) { const b = busy; if (!b) return; busy = null; v.halt(); b.entry.state = 'stopped'; if (why !== 'edit') { s = made; v.show(s, 'built') } paint(); drawLog() }
const diff = (a, b) => Object.keys(b).filter(k => a[k] !== b[k]).map(k => ({ k, from: a[k], to: b[k] }))
function makeNow() { const ch = diff(made, s); if (!ch.length || busy) return; const e = { ask: 'Changed by hand', say: ch.map(c => `${name(c.k, s)}: ${fmt(c.k, c.from)} to ${fmt(c.k, c.to)}`).join(', ') + '.', ch, s }; log.push(e); build(e) }
function back(i) { if (busy) stop(); s = made = log[i].s; v.show(s, 'built'); paint(Object.keys(s)); drawLog() }
function undo() { if (busy) return stop(); if (!same(s, made)) { s = made; v.show(s, 'built'); return paint() } const i = log.findLastIndex(e => e.s === made); for (let j = i - 1; j >= 0; j--) if (log[j].s && log[j].state !== 'stopped' && log[j].s !== made) return back(j) }

/* ---------- the assistant: Claude where this page may use it, a few built-in phrases elsewhere ---------- */
let claudeAsk = null, asking = null
const RULES = `You are the assistant inside Lattice Maker, a tool that fills a volume with a repeating tile to make a printable lattice. You change its settings for the person and answer questions about them.
Reply with only one JSON object: {"say": string, "set": object, "undo": boolean}.
"say": one or two short plain sentences in the language the person wrote in. Say what you changed, with the numbers. No markdown.
"set": only the settings to change, or {} for a question or when nothing should change. "undo": true only if they ask to go back to the previous version.
Settings (keep within the limits):
- shape: "extrusion" (one surface pushed straight up), "revolution" (one surface spun around the Z axis) or "ruling" (the space between two surfaces). In this prototype each shape has its own sample surface: a wave, a vase, two walls. People cannot load their own file yet.
- type: "cross" (arms along the three axes), "diagonal" (arms to the corners) or "cross_diagonal" (both, so more material and more connections).
- nx, ny, nz: whole numbers of tiles, 1 to 10. For revolution nx is deep (through the wall), ny is high, nz is around. For extrusion and ruling nx is deep, ny is long, nz is high.
- For cross: outer (arm radius, 0.01 to 0.5) and inner (opening through the arms, 0 to 0.5, always smaller than outer).
- For cross_diagonal: outer (cross radius, 0.01 to 0.4) and rel (diagonal radius relative to the cross, 0.01 to 2).
- For diagonal: center (0.01 to 0.49), end (0.01 to 0.5) and smooth (0 to 1).
- g1, g2: grading at the start and the end, 0.1 to 2.5. They multiply arm thickness along Z, and 1 and 1 is even.
- len: extrusion length, 20 to 100, only for extrusion.
If a request is vague, make a sensible moderate change and say what you did. If it goes past a limit, use the limit and say so. Never state strength, weight or print time as numbers, because nothing here calculates them. If they ask for something the tool cannot do, say so in one sentence.`
async function askClaude(q, signal) {
  const past = log.slice(0, -1).filter(m => m.ask && m.say).slice(-6).flatMap(m => [{ role: 'user', content: m.ask }, { role: 'assistant', content: JSON.stringify({ say: m.say }) }])
  const r = await claudeAsk.json([{ role: 'user', content: RULES }, { role: 'assistant', content: '{"say":"Ready.","set":{}}' }, ...past, { role: 'user', content: `Current settings: ${JSON.stringify(s)}\n\nThe person says: ${q.slice(0, 2000)}` }], { signal, cache: false, effort: 'low' })
  const d = {}, set = r && typeof r.set === 'object' && r.set || {}
  for (const k in LIM) if (set[k] != null && Number.isFinite(+set[k])) d[k] = k[0] === 'n' ? Math.round(+set[k]) : +set[k]
  if (Object.hasOwn(TILE, set.type)) d.type = set.type; if (Object.hasOwn(SHAPE, set.shape)) d.shape = set.shape
  const n = limit({ ...s, ...d }); return { n, ch: diff(s, n), say: typeof r?.say === 'string' ? r.say.slice(0, 600) : '', undo: r?.undo === true }
}
function read(q) {
  const t = q.toLowerCase(), d = {}, bits = []
  if (/extru/.test(t)) d.shape = 'extrusion'; else if (/revol|vase/.test(t)) d.shape = 'revolution'; else if (/\brul(e|ing)|wall/.test(t)) d.shape = 'ruling'
  if (/cross.?diag|brac|stiff|strong/.test(t)) d.type = 'cross_diagonal'; else if (/diag/.test(t)) d.type = 'diagonal'; else if (/cross|simpl/.test(t)) d.type = 'cross'
  const step = /thin|light|slim/.test(t) ? .8 : /thick|heav/.test(t) ? 1.25 : 0
  if (step) for (const k of (d.type ?? s.type) === 'diagonal' ? ['center', 'end'] : ['outer']) d[k] = +(s[k] * step).toFixed(2)
  for (const [k, w] of Object.entries(words({ ...s, ...d }))) { const m = t.match(new RegExp('(\\d+) (?:tiles )?' + w)); if (m) d[k] = +m[1] }
  const tall = words({ ...s, ...d }).ny === 'high' ? 'ny' : 'nz'; if (/more tiles|smaller tiles|denser|finer/.test(t)) d[tall] = s[tall] + 2; if (/fewer|bigger tiles|larger tiles|coarser/.test(t)) d[tall] = s[tall] - 2
  if (/even|no grad/.test(t)) d.g1 = d.g2 = 1; else if (/grad|taper/.test(t)) { d.g1 = .6; d.g2 = 1.5 }
  const n = limit({ ...s, ...d }), ch = diff(s, n)
  for (const c of ch) bits.push(c.k === 'shape' ? `I switched to ${SHAPE[n.shape].toLowerCase()}.` : c.k === 'type' ? { cross: 'I switched to plain Cross tiles.', diagonal: 'I switched to Diagonal tiles.', cross_diagonal: 'I switched to Cross Diagonal, so every tile now has diagonal arms too.' }[n.type] : c.k === 'g1' ? (n.g1 === n.g2 ? 'The arms are the same thickness everywhere again.' : `The arms now go from thin to thick ${n.shape === 'revolution' ? 'around the part' : 'from bottom to top'}.`) : c.k === 'g2' || c.k === 'end' || c.k === 'inner' ? '' : c.k[0] === 'n' ? `It’s ${n[c.k]} tiles ${words(n)[c.k]} now.` : `The arms went from ${fmt(c.k, c.from)} to ${fmt(c.k, c.to)}.`)
  return { n, ch, say: bits.filter(Boolean).join(' ') }
}
function send(q) {
  if (busy) stop(); asking?.abort(); if (/^(undo|go back|revert)/i.test(q)) { undo(); log.push({ ask: q, say: 'That’s the previous version.' }); return drawLog() }
  const e = { ask: q, state: 'thinking' }; log.push(e); drawLog()
  const finish = r => { e.state = null; if (r.undo) { undo(); e.say = r.say || 'That’s the previous version.'; return drawLog() } e.say = r.say || 'Done.'; if (!r.ch.length) return drawLog(); e.ch = r.ch; e.s = r.n; build(e) }
  if (claudeAsk) { const c = asking = new AbortController(); paint()
    askClaude(q, c.signal).then(r => { if (asking !== c) return; asking = null; paint(); finish(r) }, err => { const mine = asking === c; if (mine) asking = null; paint()
      if (err?.code === 'cancelled') { e.state = null; e.say = 'Stopped.'; return drawLog() }
      if (err?.code === 'not_granted') { claudeAsk = null; note() }
      const r = read(q); finish(r.ch.length ? r : { ch: [], say: err?.code === 'rate_limited' ? 'Claude is busy or your usage limit is reached. Try again in a little while, or use Manual.' : err?.code === 'not_granted' ? 'Without Claude I only know simple requests, such as “thinner”, “brace it” or “6 high”.' : 'I couldn’t get an answer this time. Please send it again.' }) }); return }
  setTimeout(() => { const r = read(q); e.state = null; if (!r.ch.length) { e.say = 'Here I only know simple requests. Try “thinner”, “brace it”, “6 high”, “taper it” or “extrude”.'; return drawLog() } e.say = r.say; e.ch = r.ch; e.s = r.n; build(e) }, still ? 0 : 650)
}

/* ---------- painting ---------- */
const subs = []; const on = f => { subs.push(f); f([]) }
function paint(ch = []) { subs.forEach(f => f(ch)); const dirty = !same(s, made)
  const bar = $('#bar'); bar.hidden = !busy && !dirty && !asking; bar.classList.toggle('busy', !!busy); if (!busy) { $('#msg').textContent = asking ? 'Thinking' : 'This is a preview'; $('#bar i').style.transform = 'scaleX(0)' } $('#no').textContent = busy || asking ? 'Stop' : 'Reset'; $('#go').hidden = !!(busy || asking)
  $('#export').disabled = !!busy || dirty; $('#export').title = busy || dirty ? 'Make the lattice first' : '' }
function progress(x) { $('#msg').textContent = `Building the lattice, ${Math.round(x * 100)}%`; $('#bar i').style.transform = `scaleX(${x})` }
let seen = 0
function drawLog() {
  const L = $('#log'), rows = log.map((m, i) => { if (!m.ask) return null; const li = document.createElement('li'); li.innerHTML = '<div><p class="q" dir="auto"></p><p class="a" dir="auto"></p></div>'; const a = li.querySelector('.a'); li.querySelector('.q').textContent = m.ask
    if (m.state === 'thinking') { a.className = 'a dots'; a.innerHTML = '<span class="sr">Thinking</span><i></i><i></i><i></i>' } else a.textContent = m.say + (m.state === 'stopped' ? ' Stopped before it was built.' : '')
    if (m.s && m.state === 'done') { const b = document.createElement('button'), cur = m.s === made; b.className = 'pic'; b.innerHTML = `<img src="${pic(m.s)}" alt=""><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 4L3.5 7.5 7 11M4 7.5h7.5a4.5 4.5 0 010 9H8"/></svg>`; b.title = cur ? 'Showing this version' : 'Go back to this version'; b.setAttribute('aria-label', b.title); b.setAttribute('aria-current', cur); b.onclick = () => m.s !== made && back(i); li.append(b) }
    if (i >= seen) li.className = 'new'; return li }).filter(Boolean)
  L.replaceChildren(...rows); seen = log.length; L.scrollTop = 1e6
}

/* ---------- numbers: drag, arrow keys, or type ---------- */
function hint(el, k) { if (k[0] !== 'n') return; let over = 0, foc = 0; const go = () => v.count(over || foc ? k : null); el.addEventListener('pointerenter', () => { over = 1; go() }); el.addEventListener('pointerleave', () => { over = 0; go() }); el.addEventListener('focusin', () => { foc = 1; go() }); el.addEventListener('focusout', () => { foc = 0; go() }); on(c => { if (c.includes(k) && (over || foc)) setTimeout(go, still ? 0 : 400) }) }
$$('h1 [data-k]').forEach(el => { const k = el.dataset.k, [lo, hi, step] = LIM[k]; let x0 = null, v0 = 0, drag = 0
  Object.entries({ role: 'spinbutton', tabindex: 0, 'aria-valuemin': lo, 'aria-valuemax': hi }).forEach(a => el.setAttribute(...a))
  on(ch => { if (!el.querySelector('input')) el.textContent = fmt(k, s[k]); el.setAttribute('aria-valuenow', s[k]); el.setAttribute('aria-label', name(k, s)); if (ch.includes(k) && x0 == null) { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash') } })
  const type = () => { const i = document.createElement('input'); i.value = fmt(k, s[k]); i.inputMode = 'decimal'; i.setAttribute('aria-label', name(k, s)); el.replaceChildren(i); i.select(); let end = 0; const done = ok => { if (end) return; end = 1; const n = parseFloat(i.value.replace(',', '.')); el.textContent = fmt(k, s[k]); if (ok && !isNaN(n)) edit({ [k]: k[0] === 'n' ? Math.round(n) : n }); }; i.onblur = () => done(true); i.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter') { done(true); el.focus() } if (e.key === 'Escape') { done(false); el.focus() } }; i.onpointerdown = e => e.stopPropagation() }
  el.onpointerdown = e => { x0 = e.clientX; v0 = s[k]; drag = 0; el.setPointerCapture(e.pointerId) }
  el.onpointermove = e => { if (x0 == null) return; if (Math.abs(e.clientX - x0) > 3) { drag = 1; el.classList.add('on') } if (drag) edit({ [k]: v0 + Math.round((e.clientX - x0) / (k[0] === 'n' ? 18 : 5)) * step }) }
  el.onpointerup = () => { x0 = null; el.classList.remove('on'); if (!drag) type() }; el.onpointercancel = () => { x0 = null; el.classList.remove('on') }
  el.onkeydown = e => { const d = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key]; if (d) { edit({ [k]: s[k] + d * step }); e.preventDefault() } else if (e.key === 'Enter') { type(); e.preventDefault() } }; hint(el, k) })
on(() => { $('#verb').textContent = VERB[s.shape]; $('#file').textContent = FILE[s.shape]; $('#tile').textContent = TILE[s.type]; $$('h1 [data-w]').forEach(e => e.textContent = words(s)[e.dataset.w]); const dg = s.type === 'diagonal'; $('#armA').hidden = dg; $('#armB').hidden = !dg })
on(ch => { for (const [k, id] of [['type', '#tile'], ['shape', '#verb']]) if (ch.includes(k)) { const e = $(id); e.classList.remove('flash'); void e.offsetWidth; e.classList.add('flash') } })

/* ---------- menus ---------- */
let shut = null
function menu(btn, items, right) { btn.setAttribute('aria-haspopup', 'menu'); btn.setAttribute('aria-expanded', 'false')
  btn.addEventListener('click', () => { if (shut) { const mine = shut.btn === btn; shut(); if (mine) return } const m = document.createElement('div'); m.className = 'menu'; m.setAttribute('role', 'menu')
    items().forEach(it => { const b = document.createElement('button'); b.setAttribute('role', it.on == null ? 'menuitem' : 'menuitemradio'); if (it.on != null) b.setAttribute('aria-checked', it.on); b.innerHTML = (it.img ? `<img src="${it.img}" alt="">` : '') + `<span><b>${it.t}</b>${it.d ? `<small>${it.d}</small>` : ''}</span>`; b.onclick = () => { shut(); btn.focus(); it.go() }; m.append(b) })
    document.body.append(m); const r = btn.getBoundingClientRect(), top = r.bottom + 10; m.style.top = Math.min(top, innerHeight - m.offsetHeight - 12) + 'px'; m.style.left = (right ? r.right - m.offsetWidth : Math.max(12, Math.min(r.left - 8, innerWidth - m.offsetWidth - 12))) + 'px'; btn.setAttribute('aria-expanded', 'true')
    const bs = [...m.children]; (bs.find(b => b.getAttribute('aria-checked') === 'true') ?? bs[0]).focus(); m.onkeydown = e => { const i = bs.indexOf(document.activeElement); if (e.key === 'ArrowDown') bs[(i + 1) % bs.length].focus(); else if (e.key === 'ArrowUp') bs[(i - 1 + bs.length) % bs.length].focus(); else if (e.key === 'Escape') { shut(); btn.focus() } else if (e.key === 'Tab') shut(); else return; if (e.key !== 'Tab') e.preventDefault(); e.stopPropagation() }
    const out = e => { if (!m.contains(e.target) && !btn.contains(e.target)) shut() }; document.addEventListener('pointerdown', out)
    shut = () => { m.remove(); document.removeEventListener('pointerdown', out); btn.setAttribute('aria-expanded', 'false'); shut = null }; shut.btn = btn }) }
menu($('#tile'), () => Object.entries(TILE).map(([k, t]) => ({ t, img: PIC[k], on: s.type === k, go: () => edit({ type: k }) })))
menu($('#verb'), () => Object.entries(SHAPE).map(([k, t]) => ({ t, d: HOW[k], on: s.shape === k, go: () => edit({ shape: k }) })))
const say = t => { const e = $('#toast'); e.textContent = t; e.hidden = false; clearTimeout(say.t); say.t = setTimeout(() => e.hidden = true, 3200) }
menu($('#export'), () => [{ t: 'OBJ', d: 'Mesh, for printing and viewing', go: () => say('Export isn’t in the prototype yet.') }, { t: 'IGS', d: 'Surfaces, for CAD', go: () => say('Export isn’t in the prototype yet.') }], true)
$('#help').onclick = () => tab(2)

/* ---------- guide ---------- */
const did = new Set(); try { JSON.parse(localStorage.getItem('lm-did') || '[]').forEach(x => did.add(x)) } catch {}
const STEPS = [
  ['ask', 'Ask for a change', 'Sends “Make it thinner and 6 tiles high”.', () => { tab(0); send('Make it thinner and 6 tiles high') }],
  ['hand', 'Change it by hand', 'Opens Manual. Blue is a preview, white is built.', () => tab(1)],
  ['count', 'See what a number means', 'Point at any number to see what it counts.', () => { tab(0); v.count(words(s).ny === 'high' ? 'ny' : 'nz'); setTimeout(() => v.count(null), 2600) }],
  ['cut', 'Look inside', 'Drag the handle on the right to move the cut.', () => { const t0 = performance.now(), f = () => { const x = Math.min(1, (performance.now() - t0) / (still ? 1 : 900)); setCut(Math.round(100 - 52 * (1 - (1 - x) ** 3))); if (x < 1) requestAnimationFrame(f) }; f() }],
  ['back', 'Go back to an earlier version', 'Every picture in the chat is a version.', () => { tab(0); const i = log.findIndex(m => m.state === 'done'); if (i > 0) back(i) }],
  ['open', 'Open another surface', 'Try the wave or the two walls.', () => openDrop()]]
$('#steps').append(...STEPS.map(([id, t, d, go]) => { const li = document.createElement('li'), b = document.createElement('button'); b.type = 'button'; b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M7.8 12.4l2.8 2.8 5.6-6"/></svg><span><b></b><small></small></span>'; b.querySelector('b').textContent = t; b.querySelector('small').textContent = d; b.classList.toggle('did', did.has(id)); b.onclick = () => { did.add(id); b.classList.add('did'); try { localStorage.setItem('lm-did', JSON.stringify([...did])) } catch {} go() }; li.append(b); return li }))
function note() { $('#ainote').textContent = claudeAsk ? 'The chat is answered by Claude on your own account. It asks for your permission the first time.' : 'The chat here only understands simple requests, such as “thinner”, “brace it”, “6 high” or “extrude”.' }
note(); (async () => { try { claudeAsk = await window.claude?.use?.('sample') ?? null } catch { claudeAsk = null } note() })()

/* ---------- manual panel ---------- */
const row = (k, short) => `<label class="sl" data-r="${k}"><span data-l="${short ? '' : k}">${short ?? ''}</span><input class="num" inputmode="decimal" data-n="${k}"><input type="range" data-s="${k}" min="${LIM[k][0]}" max="${LIM[k][1]}" step="${LIM[k][2]}"></label>`
const COLORS = { Nylon: '#f4f3ee', Sky: '#3aa7cc', Clay: '#d9764a', Graphite: '#56636a' }
$('#man').innerHTML = `<section><h2>Shape</h2><div class="seg">${Object.entries(SHAPE).map(([k, t]) => `<button data-set="shape" data-v="${k}">${t}</button>`).join('')}</div><p class="file"><span id="mf"></span><button id="rep">Replace file</button></p>${row('len')}</section>
<section><h2>Tile</h2><div class="tl">${Object.entries(TILE).map(([k, t]) => `<button data-set="type" data-v="${k}"><img src="${PIC[k]}" alt="">${t}</button>`).join('')}</div>${['outer', 'inner', 'rel', 'center', 'end', 'smooth'].map(k => row(k)).join('')}</section>
<section><h2>Number of tiles</h2><div class="cnt">${['nx', 'ny', 'nz'].map(k => `<div class="stp" data-h="${k}"><span data-w="${k}"></span><div><button data-d="-1" data-k="${k}">&minus;</button><input class="num" inputmode="numeric" data-n="${k}"><button data-d="1" data-k="${k}">+</button></div></div>`).join('')}</div></section>
<section><h2>Grading</h2><div class="two">${row('g1', 'Start')}${row('g2', 'End')}</div></section>
<section><h2>Display</h2><div class="disp"><div class="sw" role="group" aria-label="Color">${Object.entries(COLORS).map(([n, c], i) => `<button data-c="${c}" title="${n}" aria-label="${n}" aria-pressed="${!i}" style="--c:${c}"></button>`).join('')}</div><div class="seg sm" role="group" aria-label="Shading"><button data-m="phong" aria-pressed="true">Phong</button><button data-m="gouraud" aria-pressed="false">Gouraud</button><button data-m="normal" aria-pressed="false">Normal</button></div></div></section>`
const M = q => [...$('#man').querySelectorAll(q)], press = (q, b) => M(q).forEach(x => x.setAttribute('aria-pressed', x === b))
M('button').forEach(b => b.type = 'button')
M('[data-set]').forEach(b => b.onclick = () => edit({ [b.dataset.set]: b.dataset.v })); M('[data-d]').forEach(b => b.onclick = () => edit({ [b.dataset.k]: s[b.dataset.k] + +b.dataset.d })); M('[data-s]').forEach(r => r.oninput = () => edit({ [r.dataset.s]: +r.value })); M('[data-h]').forEach(e => hint(e, e.dataset.h))
M('[data-c]').forEach(b => b.onclick = () => { press('[data-c]', b); v.color(b.dataset.c) }); M('[data-m]').forEach(b => b.onclick = () => { press('[data-m]', b); v.shade(b.dataset.m) })
M('[data-n]').forEach(i => { const k = i.dataset.n, go = () => { const n = parseFloat(i.value.replace(',', '.')); if (!isNaN(n)) edit({ [k]: k[0] === 'n' ? Math.round(n) : n }); i.value = fmt(k, s[k]) }; i.onfocus = () => i.select(); i.onchange = go; i.onkeydown = e => { if (e.key === 'Enter') { go(); i.select() } } })
on(() => { M('[data-set]').forEach(b => b.setAttribute('aria-pressed', s[b.dataset.set] === b.dataset.v)); const show = FIELDS[s.type]
  M('[data-s]').forEach(r => { const k = r.dataset.s, hi = k === 'outer' && s.type === 'cross_diagonal' ? .4 : LIM[k][1]; r.max = hi; r.value = s[k]; r.setAttribute('aria-label', name(k, s)); r.style.setProperty('--f', (s[k] - LIM[k][0]) / (hi - LIM[k][0]) * 100 + '%') })
  M('[data-n]').forEach(i => { if (i !== document.activeElement || i.dataset.n[0] === 'n') i.value = fmt(i.dataset.n, s[i.dataset.n]); i.setAttribute('aria-label', name(i.dataset.n, s) + ', exact value') }); M('[data-l]').forEach(x => { if (x.dataset.l) x.textContent = name(x.dataset.l, s) })
  M('[data-r]').forEach(x => { const k = x.dataset.r; x.hidden = k === 'len' ? s.shape !== 'extrusion' : k[0] !== 'g' && !show.includes(k) }); M('[data-w]').forEach(x => { const t = words(s)[x.dataset.w]; x.textContent = t[0].toUpperCase() + t.slice(1) }); $('#mf').textContent = FILE[s.shape]
  M('[data-d]').forEach(b => { const k = b.dataset.k, up = b.dataset.d > 0; b.disabled = up ? s[k] >= 10 : s[k] <= 1; b.setAttribute('aria-label', (up ? 'More tiles ' : 'Fewer tiles ') + words(s)[k]) }) })

/* ---------- tabs, build bar, composer ---------- */
const tabs = $$('[role=tab]'), tab = i => { document.body.classList.toggle('hand', i === 1); document.body.classList.toggle('guide', i === 2); tabs.forEach((x, j) => { x.setAttribute('aria-selected', i === j); x.tabIndex = i === j ? 0 : -1 }); const u = $('#under'); u.style.transform = `translateX(${tabs[i].offsetLeft}px) scaleX(${tabs[i].offsetWidth / 100})`; if (!i) $('#log').scrollTop = 1e6 }
tabs.forEach((x, i) => { x.onclick = () => tab(i); x.onkeydown = e => { if (/Arrow(Left|Right)/.test(e.key)) { const j = (i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length; tab(j); tabs[j].focus() } } })
$('#go').onclick = makeNow; $('#no').onclick = () => asking ? asking.abort() : busy ? stop() : (s = made, v.show(s, 'built'), paint(Object.keys(s)))
const inp = $('#ask'); $('form').onsubmit = e => { e.preventDefault(); const q = inp.value.trim(); if (!q) return; inp.value = ''; tab(0); send(q); ideas() }
function ideas() { const l = [s.type !== 'cross_diagonal' ? 'Brace it' : 'Use plain cross tiles', 'Thinner arms', s.g1 === s.g2 ? 'Taper the thickness' : 'Make the thickness even'], e = $('#ideas'); e.replaceChildren(...l.map(t => { const b = document.createElement('button'); b.type = 'button'; b.textContent = t; b.onpointerdown = x => x.preventDefault(); b.onclick = () => { inp.value = ''; tab(0); send(t); inp.blur() }; return b })) }
on(ideas); inp.oninput = () => $('#ideas').classList.toggle('off', !!inp.value)
addEventListener('keydown', e => { const typing = /INPUT/.test(e.target.tagName) && e.target.type !== 'range'; if (e.key === '/' && !typing) { inp.focus(); e.preventDefault() } if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !typing) { undo(); e.preventDefault() } if (e.key === 'Escape') { if (document.body.classList.contains('open')) closeDrop(); else if (asking) asking.abort(); else if (busy) stop() } })

/* ---------- opening a surface ---------- */
let first = false
function openDrop() { if (busy) stop(); if (document.body.classList.contains('open')) return; document.body.classList.add('open'); $('#cancel').hidden = first; v.clear(); $('#choose').focus({ preventScroll: true }) }
function closeDrop() { if (first) return; document.body.classList.remove('open'); v.show(s, same(s, made) ? 'built' : 'preview') }
function openSample(shape) { document.body.classList.remove('open', 'first'); first = false; const e = { ask: 'Opened ' + FILE[shape], say: `${SHAPE[shape]}, filled with ${TILE[s.type]} tiles.`, ch: [{ k: 'shape' }], s: limit({ ...s, shape }) }; log.push(e); tab(0); build(e) }
$('#file').onclick = $('#rep').onclick = openDrop; $('#cancel').onclick = closeDrop; $$('[data-open]').forEach(b => b.onclick = () => openSample(b.dataset.open)); $('#choose').onclick = () => $('#pick').click()
const real = f => f && say(/\.igs$|\.iges$/i.test(f.name) ? 'The prototype can only open the samples for now.' : `${f.name} isn’t an IGES surface. Use an .igs file.`); $('#pick').onchange = e => { real(e.target.files[0]); e.target.value = '' }
addEventListener('dragover', e => { e.preventDefault(); openDrop(); $('#drop').classList.add('over') }); addEventListener('dragleave', e => { if (!e.relatedTarget) $('#drop').classList.remove('over') }); addEventListener('drop', e => { e.preventDefault(); $('#drop').classList.remove('over'); real(e.dataTransfer.files[0]) })

/* ---------- camera and cut ---------- */
const views = $$('[data-view]'); views.forEach(b => b.onclick = () => { const f = v.view(b.dataset.view); if (b.dataset.view === 'flat') b.setAttribute('aria-pressed', f); else views.forEach(x => x.dataset.view !== 'flat' && x.setAttribute('aria-pressed', x === b)) }); v.onMove(() => views.forEach(x => x.dataset.view !== 'flat' && x.setAttribute('aria-pressed', false)))
const cut = $('#cut'), tag = $('#tag'), setCut = y => { cut.value = y; tag.style.transform = `translateY(${(100 - y) / 100 * cut.offsetHeight}px)`; tag.textContent = y >= 100 ? 'Look inside' : `Cut at ${y}`; tag.classList.toggle('on', y < 100); v.clip(+y); $('#whole').hidden = y >= 100 }
for (let i = 0; i <= 20; i++) { const t = document.createElement('i'); t.style.top = i * 5 + '%'; if (i % 5 === 0) t.className = 'm'; $('#lay').prepend(t) }
cut.oninput = () => setCut(+cut.value); $('#whole').onclick = () => { setCut(100); cut.focus() }; new ResizeObserver(() => setCut(+cut.value)).observe(cut)

/* ---------- a conversation already under way ---------- */
const seed = [['Make it 8 tiles high.', { ny: 8 }, 'It’s 8 tiles high now.'], ['It looks weak. Can you brace it?', { type: 'cross_diagonal' }, 'I switched to Cross Diagonal, so every tile now has diagonal arms too.'], ['Good, but thinner.', { outer: .11 }, 'The arms went from 0.15 to 0.11.']]
if (location.hash === '#new') { first = true; document.body.classList.add('first'); s = made = limit({ ...s }) } else for (const [ask, d, say2] of seed) { s = made = limit({ ...s, ...d }); log.push({ ask, say: say2, s, state: 'done' }) }
let seen0 = false; try { seen0 = !!localStorage.getItem('lm-seen'); localStorage.setItem('lm-seen', '1') } catch {}
paint(); drawLog(); tab(location.hash === '#manual' ? 1 : location.hash === '#guide' || !seen0 && !first ? 2 : 0); document.fonts?.ready.then(() => tab(tabs.findIndex(x => x.getAttribute('aria-selected') === 'true')))
if (first) { v.show(s, 'built'); openDrop() } else v.show(s, 'built')
$$('.flash').forEach(e => e.classList.remove('flash')); window.__t = { get: () => ({ s, made, busy: !!busy, n: log.length }), v }
