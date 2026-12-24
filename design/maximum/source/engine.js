import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'

export const still = matchMedia('(prefers-reduced-motion: reduce)').matches
const H = 100, T = 15, ease = x => 1 - (1 - x) ** 4, inout = x => x < .5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2
const prof = new THREE.SplineCurve([[25, 0], [36, .18], [40, .36], [33, .58], [22, .78], [22, .88], [29, 1]].map(p => new THREE.Vector2(...p)))
const RT = Array.from({ length: 201 }, (_, i) => { const v = i / 200; let a = 0, b = 1; for (let k = 0; k < 24; k++) { const m = (a + b) / 2; prof.getPoint(m).y < v ? a = m : b = m } return prof.getPoint(a).x })
const R = v => { const x = Math.min(199.999, Math.max(0, v * 200)), i = x | 0; return RT[i] + (RT[i + 1] - RT[i]) * (x - i) }
export const top = p => p.shape === 'extrusion' ? p.len : H
const at = (u, v, w, p) => {
  if (p.shape === 'extrusion') return [(v - .5) * 104, w * p.len, 15 * Math.sin(v * Math.PI * 2) + (u - .5) * T]
  if (p.shape === 'ruling') return [(v - .5) * (104 - 30 * w), w * H, w * 30 * Math.sin(v * Math.PI * 2) + (u - .5) * T]
  const r = R(v) + (u - .5) * T, a = w * Math.PI * 2; return [Math.cos(a) * r, v * H, Math.sin(a) * r]
}

/* Struts are swept through the same (u,v,w) volume the app fills with tiles. */
function lattice(p, k = 1, RAD = 18) {
  const pos = [], nor = [], col = [], idx = [], rev = p.shape === 'revolution'
  const t = new THREE.Vector3(), n = new THREE.Vector3(), b = new THREE.Vector3(), up = new THREE.Vector3()
  const { nx, ny, nz } = p, cell = (rev ? 13.2 : 12) * Math.cbrt(160 / (nx * ny * nz))
  const grade = w => p.g1 + (p.g2 - p.g1) * (rev ? ((w % 1) + 1) % 1 : Math.min(1, w))
  const cs = Array.from({ length: RAD }, (_, j) => [Math.cos(j / RAD * Math.PI * 2), Math.sin(j / RAD * Math.PI * 2)])
  const put = (x, y, z, a, bb, c, shade) => { pos.push(x, y, z); nor.push(a, bb, c); let s = shade; if (s == null) { s = 1; if (rev) { const h = Math.hypot(x, z) || 1; s = .74 + .26 * Math.min(1, Math.max(0, (a * x + c * z) / h + .55)) } } col.push(s, s, s) }
  const strut = (f, seg, rad, closed, hole = 0) => {
    const base = pos.length / 3, pts = []
    for (let i = 0; i <= seg; i++) pts.push(new THREE.Vector3(...at(...f(i / seg), p)))
    for (let i = 0; i <= seg; i++) {
      t.subVectors(pts[closed && i === seg ? 1 : Math.min(seg, i + 1)], pts[closed && i === 0 ? seg - 1 : Math.max(0, i - 1)]).normalize()
      if (!i) { up.set(0, 1, 0); if (Math.abs(t.y) > .9) up.set(1, 0, 0); n.crossVectors(t, up) } else n.addScaledVector(t, -n.dot(t))
      n.normalize(); b.crossVectors(t, n)
      const r = rad(i / seg) * grade(f(i / seg)[2]), q = pts[i]
      for (const [c, s] of cs) { const x = n.x * c + b.x * s, y = n.y * c + b.y * s, z = n.z * c + b.z * s; put(q.x + x * r, q.y + y * r, q.z + z * r, x, y, z) }
    }
    for (let i = 0; i < seg; i++) for (let j = 0; j < RAD; j++) { const A = base + i * RAD + j, B = base + i * RAD + (j + 1) % RAD; idx.push(A, B, A + RAD, B, B + RAD, A + RAD) }
    if (!closed) for (const [i, s] of [[0, -1], [seg, 1]]) {
      t.subVectors(pts[Math.min(seg, i + 1)], pts[Math.max(0, i - 1)]).normalize().multiplyScalar(s)
      const q = pts[i], rim = base + i * RAD, tri = (a, bb, c) => s > 0 ? idx.push(a, bb, c) : idx.push(a, c, bb)
      const ring = (f2, shade, lift) => { const o = pos.length / 3; for (let j = 0; j < RAD; j++) { const v = (rim + j) * 3; put(q.x + (pos[v] - q.x) * f2 + t.x * lift, q.y + (pos[v + 1] - q.y) * f2 + t.y * lift, q.z + (pos[v + 2] - q.z) * f2 + t.z * lift, t.x, t.y, t.z, shade) } return o }
      const disc = (f2, shade, lift) => { const o = ring(f2, shade, lift), c = pos.length / 3; put(q.x + t.x * lift, q.y + t.y * lift, q.z + t.z * lift, t.x, t.y, t.z, shade); for (let j = 0; j < RAD; j++) tri(c, o + j, o + (j + 1) % RAD) }
      disc(1, undefined, 0); if (hole > .02) disc(hole, .16, .12)
    }
  }
  const X = i => (i + .5) / nx, Y = i => (i + .5) / ny, Z = i => (i + .5) / nz
  if (p.type !== 'diagonal') {
    const q = p.outer * cell * (p.type === 'cross' ? k : 1), r = () => q, h = p.type === 'cross' ? Math.min(.9, p.inner / p.outer) : 0
    for (let j = 0; j < ny; j++) for (let l = 0; l < nz; l++) strut(s => [s, Y(j), Z(l)], 2, r, false, h)
    for (let i = 0; i < nx; i++) for (let l = 0; l < nz; l++) strut(s => [X(i), s, Z(l)], ny * 5, r, false, h)
    for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) strut(s => [X(i), Y(j), s], nz * (rev ? 8 : 4), r, rev, h)
  }
  if (p.type !== 'cross') {
    const pw = 1 + p.smooth * 2.5, r = p.type === 'diagonal' ? s => (p.end + (p.center - p.end) * (1 - Math.abs(2 * s - 1)) ** pw) * cell * .5 * k : () => p.outer * cell * p.rel * k
    for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) for (let l = 0; l < nz; l++) for (const [d, e] of [[1, 1], [1, -1], [-1, 1], [-1, -1]])
      strut(s => [X(i) + d * (s - .5) / nx, Y(j) + e * (s - .5) / ny, (l + s) / nz], p.type === 'diagonal' ? 8 : 5, r)
  }
  const ball = (u, v, w, r) => { // rounds the joints where arms of neighbouring tiles meet
    const [x, y, z] = at(u, v, w, p), o = pos.length / 3, A = RAD, B = A >> 1; r *= grade(w)
    for (let i = 0; i <= B; i++) for (let j = 0; j <= A; j++) { const a = i / B * Math.PI, c = j / A * Math.PI * 2, X1 = Math.sin(a) * Math.cos(c), Y1 = Math.cos(a), Z1 = Math.sin(a) * Math.sin(c); put(x + X1 * r, y + Y1 * r, z + Z1 * r, X1, Y1, Z1) }
    for (let i = 0; i < B; i++) for (let j = 0; j < A; j++) { const a = o + i * (A + 1) + j, b2 = a + A + 1; idx.push(a, a + 1, b2, b2, a + 1, b2 + 1) }
  }
  if (p.type !== 'cross') { const r = (p.type === 'diagonal' ? p.end * .5 : p.outer * p.rel) * cell * k; for (let i = 0; i <= nx; i++) for (let j = 0; j <= ny; j++) for (let l = 0; l < nz + (rev ? 0 : 1); l++) ball(i / nx, j / ny, l / nz, r) }
  const g = new THREE.BufferGeometry(), F = (n2, a) => g.setAttribute(n2, new THREE.Float32BufferAttribute(a, 3))
  F('position', pos); F('normal', nor); F('color', col); g.setIndex(idx); return g
}

function plate() {
  const N = 2048, c = document.createElement('canvas'), g = c.getContext('2d'), m = N / 200; c.width = c.height = N
  g.fillStyle = '#062c3e'; g.fillRect(0, 0, N, N)
  for (let k = 0; k <= 110; k += 10) { const i = 14 + k / .64, M = k % 50 === 0; g.strokeStyle = M ? '#5fb4cc' : '#2b6885'; g.lineWidth = M ? 3.2 : 1.6; g.beginPath(); g.moveTo(i * m, 14 * m); g.lineTo(i * m, 186 * m); g.moveTo(14 * m, (200 - i) * m); g.lineTo(186 * m, (200 - i) * m); g.stroke() }
  g.fillStyle = '#a5dbe9'; g.font = '600 44px "Hanken Grotesk",Segoe UI,sans-serif'; g.textAlign = 'center'
  for (let k = 0; k <= 100; k += 50) g.fillText(k, (14 + k / .64) * m, 195.5 * m)
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 16
  const s = new THREE.Shape(), h = 100, r = 8; s.moveTo(-h + r, -h); s.lineTo(-30, -h); s.lineTo(-26, -h - 9); s.lineTo(26, -h - 9); s.lineTo(30, -h); s.lineTo(h - r, -h); s.quadraticCurveTo(h, -h, h, -h + r); s.lineTo(h, h - r); s.quadraticCurveTo(h, h, h - r, h); s.lineTo(-h + r, h); s.quadraticCurveTo(-h, h, -h, h - r); s.lineTo(-h, -h + r); s.quadraticCurveTo(-h, -h, -h + r, -h)
  const e = new THREE.ExtrudeGeometry(s, { depth: 3, bevelEnabled: true, bevelSize: .6, bevelThickness: .6, bevelSegments: 3, curveSegments: 14 }), uv = e.attributes.uv, p = e.attributes.position
  for (let i = 0; i < uv.count; i++) uv.setXY(i, (p.getX(i) + 100) / 200, (p.getY(i) + 100) / 200)
  const pl = new THREE.Mesh(e, [new THREE.MeshStandardMaterial({ map: t, roughness: .62, metalness: .15 }), new THREE.MeshStandardMaterial({ color: '#5d8ea3', roughness: .35, metalness: .7 })])
  pl.rotation.x = -Math.PI / 2; pl.position.y = -3.7; pl.scale.set(.64, .64, 1); pl.receiveShadow = true; return pl
}

const GHOST = '#7fd3e8'
export function viewer(el, o = {}) {
  const ren = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true })
  ren.setPixelRatio(Math.min(2, devicePixelRatio)); ren.shadowMap.enabled = true; ren.shadowMap.type = THREE.PCFSoftShadowMap; ren.toneMapping = THREE.ACESFilmicToneMapping; ren.localClippingEnabled = true
  el.prepend(ren.domElement); ren.domElement.style.cssText = 'display:block;outline:0;touch-action:none'
  const sc = new THREE.Scene(), pm = new THREE.PMREMGenerator(ren); sc.environment = pm.fromScene(new RoomEnvironment(), .04).texture; sc.environmentIntensity = .36
  sc.fog = new THREE.Fog('#1c5f7d', 1, 2)
  const target = new THREE.Vector3(0, o.ty ?? 44, 0), home = { az: .274, pol: 1.31, fov: 26 }, D = 364
  const cam = new THREE.PerspectiveCamera(26, 1, 1, 9000)
  const sun = new THREE.DirectionalLight('#fff4e2', 3); sun.position.set(-130, 230, 120); sun.castShadow = true; sun.shadow.mapSize.set(o.thumb ? 512 : 2048, o.thumb ? 512 : 2048); sun.shadow.radius = 6; sun.shadow.bias = -.0004; sun.shadow.normalBias = 1.1
  Object.assign(sun.shadow.camera, { left: -110, right: 110, top: 120, bottom: -110, near: 10, far: 600 }); sc.add(sun)
  const rim = new THREE.DirectionalLight('#7fd6ee', 1.8); rim.position.set(160, 80, -180); sc.add(rim)

  const U = { uPy: { value: 1e4 }, uHot: { value: 0 }, uN: { value: 0 }, uCut: { value: new THREE.Color('#4cc4e0') } }
  const cut = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1e4), below = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1e4), above = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)
  const make = (color, planes) => { const m = new THREE.MeshPhysicalMaterial({ color, roughness: .58, side: THREE.DoubleSide, vertexColors: true, clippingPlanes: planes, clipShadows: true })
    m.onBeforeCompile = s => { Object.assign(s.uniforms, U)
      s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nvarying float vWY;').replace('#include <fog_vertex>', '#include <fog_vertex>\nvWY=(modelMatrix*vec4(transformed,1.)).y;')
      s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nvarying float vWY;uniform float uPy,uHot,uN;uniform vec3 uCut;').replace('#include <opaque_fragment>', '#include <opaque_fragment>\nif(uN>.5)gl_FragColor.rgb=normalize(normal)*.5+.5;\nif(!gl_FrontFacing)gl_FragColor.rgb=uCut;\ngl_FragColor.rgb+=vec3(.25,.85,1.)*uHot*pow(1.-clamp((uPy-vWY)/9.,0.,1.),2.);') }
    return m }
  const solid = make('#f4f3ee', [cut, below]), gm = make(GHOST, [cut, above])
  const part = new THREE.Mesh(new THREE.BoxGeometry(0, 0, 0), solid), ghost = new THREE.Mesh(part.geometry, gm); ghost.visible = false
  for (const m of [part, ghost]) { m.castShadow = m.receiveShadow = true; sc.add(m) }
  if (!o.thumb) sc.add(plate())

  const beads = new THREE.Group(), bm = new THREE.MeshBasicMaterial({ color: '#8ff0ff', transparent: true, opacity: 0, depthTest: false, fog: false, toneMapped: false }); beads.renderOrder = 9; sc.add(beads)
  const ctl = o.thumb ? null : new OrbitControls(cam, ren.domElement)
  let run = 0, dirty = true, w = 0, h = 0, geo = null, job = 0, cj = 0, bj = 0, flat = false, moved = null, goal = null
  const scale = () => Math.tan(13 * Math.PI / 180) / Math.tan(cam.fov / 2 * Math.PI / 180)
  const place = (az, pol, d) => { cam.position.setFromSphericalCoords(d, pol, az).add(target); cam.lookAt(target) }
  if (ctl) { ctl.target.copy(target); ctl.enableDamping = !still; ctl.dampingFactor = .08; ctl.enablePan = false; ctl.maxPolarAngle = Math.PI * .495; ctl.addEventListener('change', () => dirty = true); ctl.addEventListener('start', () => { cj++; goal = null; moved?.() }) }
  const range = () => { if (ctl) { ctl.minDistance = 170 * scale(); ctl.maxDistance = 620 * scale() } }
  place(home.az, home.pol, o.thumb ? D * .92 : D); range()
  const size = () => { w = el.clientWidth; h = el.clientHeight; if (!w || !h) return; ren.setSize(w, h); const [l = 0, r = 0, t = 0, b = 0] = o.inset?.() ?? [], W = w - l - r, HH = h - t - b
    cam.aspect = w / h; cam.setViewOffset(w, h, (r - l) / 2, (b - t) / 2, w, h); cam.zoom = Math.min(1, W / HH / .8) * (HH / h) ** .35; cam.updateProjectionMatrix(); dirty = true }
  const draw = () => { const d = cam.position.distanceTo(target); sc.fog.near = d - 25; sc.fog.far = d + 120; cam.near = Math.max(5, d - 190); cam.far = d + 400; cam.updateProjectionMatrix(); ren.render(sc, cam) }
  new ResizeObserver(size).observe(el); size()
  if (!o.thumb) { const loop = () => { ctl.update(); if (dirty && w) { dirty = false; draw() } requestAnimationFrame(loop) }; loop() }

  const tween = (ms, f, id, cur) => new Promise(done => { if (still) ms = Math.min(ms, 1); const t0 = performance.now(), step = () => { if (cur() !== id) return done(false); const x = Math.min(1, (performance.now() - t0) / ms); f(x); dirty = true; x < 1 ? requestAnimationFrame(step) : done(true) }; step() })
  const put = (p, k = 1, rad = 18) => { part.geometry.dispose(); part.geometry = ghost.geometry = lattice(p, k, rad); dirty = true }
  const look = mode => { // built: solid. preview: cyan. printing: solid grows through a cyan outline.
    part.visible = mode !== 'preview'; ghost.visible = mode !== 'built'; const see = mode === 'printing'
    if (gm.transparent !== see) { gm.transparent = see; gm.depthWrite = !see; gm.opacity = see ? .3 : 1; gm.side = see ? THREE.FrontSide : THREE.DoubleSide; gm.needsUpdate = true } ghost.castShadow = !see
    if (mode !== 'printing') { below.constant = U.uPy.value = 1e4; above.constant = 0; U.uHot.value = 0 } dirty = true }
  const line = y => { below.constant = U.uPy.value = y; above.constant = -y }
  const NUM = ['outer', 'inner', 'rel', 'center', 'end', 'smooth', 'g1', 'g2', 'len']
  const morph = async p => { const id = ++job, a = geo; geo = { ...p }; const same = a && ['nx', 'ny', 'nz', 'type', 'shape'].every(k => a[k] === p[k])
    if (a && !still) await tween(same ? 220 : 380, x => { const e = ease(x); same ? put({ ...p, ...Object.fromEntries(NUM.map(k => [k, a[k] + (p[k] - a[k]) * e])) }, 1, 10) : put(p, .15 + .85 * e, 10) }, id, () => job)
    if (id === job) put(p); return id === job }
  return {
    onMove: f => moved = f, color: c => { solid.color.set(c); dirty = true }, shade: m => { U.uN.value = m === 'normal' ? 1 : 0; solid.roughness = m === 'gouraud' ? .95 : .5; dirty = true },
    clip: y => { cut.constant = y >= 100 ? 1e4 : y; dirty = true },
    show(p, mode) { look(mode); return morph(p) },
    async print(p, ms, tick) { look('printing'); line(0); U.uHot.value = .9; if (!await morph(p)) return false; const id = job, y1 = top(p) + 4
      const ok = await tween(ms, x => { line(-2 + (y1 + 2) * x); tick(x) }, id, () => job); if (!ok) return false
      await tween(500, x => U.uHot.value = .9 * (1 - x), id, () => job); if (id === job) look('built'); return true },
    halt() { job++ },
    async clear() { const id = ++job; geo = null; look('built'); U.uHot.value = .9; await tween(420, x => line(104 * (1 - inout(x))), id, () => job); if (id === job) part.visible = false; dirty = true },
    view(name) { const id = ++cj, s = new THREE.Spherical().setFromVector3(cam.position.clone().sub(target)), f0 = cam.fov
      if (name === 'flat') flat = !flat; const [az, pol] = { corner: [home.az, home.pol], front: [0, Math.PI / 2 * .985], top: [0, .02] }[name] ?? goal ?? [s.theta, s.phi]; goal = [az, pol]; const f1 = flat ? 3 : 26, d0 = s.radius / scale(), d1 = name === 'flat' && cj === id && !run ? d0 : D; run = 1
      let da = az - s.theta; da -= Math.round(da / (2 * Math.PI)) * 2 * Math.PI; ctl.enabled = false; ctl.minDistance = 0; ctl.maxDistance = 1e5
      tween(620, x => { const e = inout(x); cam.fov = f0 + (f1 - f0) * e; cam.updateProjectionMatrix(); place(s.theta + da * e, s.phi + (pol - s.phi) * e, (d0 + (d1 - d0) * e) * scale()) }, id, () => cj).then(() => { ctl.enabled = true; range(); if (cj === id) run = 0 }); return flat },
    /* one bead per tile, along the direction a number counts */
    count(k) { const id = ++bj, a0 = bm.opacity
      if (k && geo) { beads.children.slice().forEach(c => { c.geometry.dispose(); beads.remove(c) }); const p = geo, n = p[k], rev = p.shape === 'revolution', az = Math.atan2(cam.position.z, cam.position.x) / (2 * Math.PI)
        const snap = (x, m) => (Math.round(((x % 1) + 1) % 1 * m - .5) + .5) / m, W = rev ? snap(az, p.nz) : snap(.62, p.nz), J = rev ? snap(.36, p.ny) : snap(.5, p.ny), P = i => { const q = (i + .5) / n; return at(...(k === 'nx' ? (rev ? [q, 1, snap(az + .16, p.nz)] : [q, snap(.95, p.ny), 1]) : k === 'ny' ? [1, q, W] : [1, J, q]), p) }
        const ball = new THREE.SphereGeometry(2.1, 20, 14), pts = Array.from({ length: n }, (_, i) => new THREE.Vector3(...P(i))); pts.forEach(q => { const m = new THREE.Mesh(ball, bm); m.position.copy(q); m.renderOrder = 9; beads.add(m) })
        if (n > 1) { const loop = k === 'nz' && rev, fine = Array.from({ length: loop ? 97 : 41 }, (_, i) => { const x = loop ? i / 96 * n - .5 : i / 40 * (n - 1); return new THREE.Vector3(...P(x)) }), m = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(fine), 120, .55, 8), bm); m.renderOrder = 9; beads.add(m) } }
      tween(140, x => { bm.opacity = a0 + ((k ? 1 : 0) - a0) * x; beads.visible = bm.opacity > .01 }, id, () => bj) },
    shot(p, n = 112) { put(p, 1, 10); look('built'); draw(); const c = document.createElement('canvas'), s = Math.min(w, h) * ren.getPixelRatio(); c.width = c.height = n; c.getContext('2d').drawImage(ren.domElement, (ren.domElement.width - s) / 2, (ren.domElement.height - s) / 2, s, s, 0, 0, n, n); return c.toDataURL() }
  }
}
