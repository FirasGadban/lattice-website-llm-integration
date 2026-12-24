/* Prototype only. Stands in for the native engine: reads an IGES surface and
   sketches the lattice by mapping a simple tile through the same volume. */
import type { CalculateArgs } from './types'

type V3 = [number, number, number]
type Surface = (u: number, v: number) => V3
type Volume = (u: number, v: number, w: number) => V3

/* ── IGES: one B-spline / Bezier surface (entity 128) ── */
export function readIges(text: string): Surface {
  const rows = text.split(/\r?\n/).filter(l => l[72] === 'P').map(l => l.slice(0, 64))
  const entity = rows.join('').split(';').map(s => s.trim()).filter(Boolean)
  const surfaces = entity.filter(e => /^128\s*,/.test(e))
  if (surfaces.length === 0) throw new Error('No surface was found in this file. It should contain one B-spline or Bezier surface.')
  if (surfaces.length > 1) throw new Error('This file contains more than one surface. Use a file with a single surface.')
  const n = surfaces[0].split(',').map(s => Number(s.trim().replace(/D/i, 'e')))
  const [, K1, K2, M1, M2] = n
  let at = 10
  const take = (count: number) => { const part = n.slice(at, at + count); at += count; return part }
  const S = take(K1 + M1 + 2), T = take(K2 + M2 + 2), nu = K1 + 1, nv = K2 + 1
  const W = take(nu * nv), P = take(nu * nv * 3), [u0, u1, v0, v1] = take(4)
  if ([K1, K2, M1, M2, ...S, ...T, ...W, ...P].some(x => !Number.isFinite(x)) || P.length !== nu * nv * 3) throw new Error('This IGES file could not be read.')
  const lo = [Number.isFinite(u0) ? u0 : S[M1], Number.isFinite(v0) ? v0 : T[M2]], hi = [Number.isFinite(u1) ? u1 : S[nu], Number.isFinite(v1) ? v1 : T[nv]]
  const basis = (t: number, p: number, knots: number[], count: number) => {
    let span = p
    while (span < count - 1 && t >= knots[span + 1]) span++
    const N = [1]
    for (let j = 1; j <= p; j++) {
      let saved = 0
      for (let r = 0; r < j; r++) {
        const right = knots[span + r + 1], left = knots[span + 1 - j + r], x = right === left ? 0 : N[r] / (right - left)
        N[r] = saved + (right - t) * x
        saved = (t - left) * x
      }
      N[j] = saved
    }
    return { first: span - p, N }
  }
  return (u, v) => {
    const a = basis(lo[0] + (hi[0] - lo[0]) * u, M1, S, nu), b = basis(lo[1] + (hi[1] - lo[1]) * v, M2, T, nv)
    let x = 0, y = 0, z = 0, w = 0
    b.N.forEach((bv, j) => a.N.forEach((bu, i) => {
      const k = (b.first + j) * nu + a.first + i, f = bu * bv * W[k]
      x += f * P[3 * k]; y += f * P[3 * k + 1]; z += f * P[3 * k + 2]; w += f
    }))
    return [x / w, y / w, z / w]
  }
}

function volume(args: CalculateArgs, a: Surface, b?: Surface): Volume {
  if (args.calcMode === 'extrusion') return (u, v, w) => { const p = a(u, v); return [p[0], p[1], p[2] + w * (args.extrudeLength ?? 10)] }
  if (args.calcMode === 'revolution') return (u, v, w) => { const [x, y, z] = a(u, v), t = w * 2 * Math.PI, c = Math.cos(t), s = Math.sin(t); return [x * c - y * s, x * s + y * c, z] }
  return (u, v, w) => { const p = a(u, v), q = b!(u, v); return [0, 1, 2].map(i => p[i] + (q[i] - p[i]) * w) as V3 }
}

/* ── Meshes: patches of a grid, so normals stay smooth inside a patch and sharp between patches ── */
interface Patch { rows: number; cols: number; at: V3[] }

/** One tile in the unit cube. `thick(z)` scales its arms, for grading. */
function tile(type: string, p: number[], detail: number, thick: (z: number) => number): Patch[] {
  const out: Patch[] = [], ring = detail > 1 ? 16 : 10, clip = (x: number) => Math.min(1, Math.max(0, x))
  const tube = (from: V3, to: V3, radius: number, hole = 0, steps = detail > 1 ? 8 : 5) => {
    const d = to.map((x, i) => x - from[i]), len = Math.hypot(...d), t = d.map(x => x / len) as V3
    const ref: V3 = Math.abs(t[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1], cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
    let n = cross(ref, t); const nl = Math.hypot(...n); n = n.map(x => x / nl) as V3; const b = cross(t, n)
    const circle = (s: number, r: number, turn = 1) => Array.from({ length: ring + 1 }, (_, j): V3 => {
      const q = turn * j / ring * 2 * Math.PI, c = Math.cos(q), e = Math.sin(q), z = from[2] + d[2] * s, R = r * thick(z)
      return [0, 1, 2].map(i => clip(from[i] + d[i] * s + (n[i] * c + b[i] * e) * R)) as V3
    })
    const side = (r: number, turn: number) => out.push({ rows: steps + 1, cols: ring + 1, at: Array.from({ length: steps + 1 }, (_, i) => circle(i / steps, r, turn)).flat() })
    side(radius, 1)
    if (hole > 0.004) side(hole, -1)
    for (const s of [0, 1]) out.push({ rows: 2, cols: ring + 1, at: [...circle(s, s ? radius : Math.max(hole, 1e-4)), ...circle(s, s ? Math.max(hole, 1e-4) : radius)] })
  }
  const corners: [V3, V3][] = [[[0, 0, 0], [1, 1, 1]], [[1, 0, 0], [0, 1, 1]], [[0, 1, 0], [1, 0, 1]], [[1, 1, 0], [0, 0, 1]]]
  if (type !== 'diagonal') {
    const hole = type === 'cross' ? p[1] : 0
    tube([0, 0.5, 0.5], [1, 0.5, 0.5], p[0], hole); tube([0.5, 0, 0.5], [0.5, 1, 0.5], p[0], hole); tube([0.5, 0.5, 0], [0.5, 0.5, 1], p[0], hole)
  }
  if (type === 'cross_diagonal') for (const [a, b] of corners) tube(a, b, p[0] * p[1])
  if (type === 'diagonal') {
    const [center, end, smooth] = p, steps = detail > 1 ? 20 : 12, arm = Math.min(center, end) * 0.42
    for (const [a, b] of corners) {
      const half = (s: number) => { const e = Math.min(s, 1 - s), c = Math.abs(s - 0.5), soft = 0.04 + smooth * 0.22
        const near = (x: number, size: number) => { const f = Math.min(1, Math.max(0, (x - size) / soft)); return size + (arm - size) * f * f * (3 - 2 * f) }
        return Math.max(near(e, end), near(c, center * 0.5)) }
      const square = (s: number) => { const z = a[2] + (b[2] - a[2]) * s, h = half(s) * Math.min(1.6, thick(z)), x = a[0] + (b[0] - a[0]) * s, y = a[1] + (b[1] - a[1]) * s; return [[-h, -h], [h, -h], [h, h], [-h, h]].map(([i, j]): V3 => [clip(x + i), clip(y + j), z]) }
      const rows = Array.from({ length: steps + 1 }, (_, i) => square(i / steps))
      for (let k = 0; k < 4; k++) out.push({ rows: steps + 1, cols: 2, at: rows.flatMap(r => [r[k], r[(k + 1) % 4]]) })
      for (const r of [rows[0], rows[steps]]) out.push({ rows: 2, cols: 2, at: [r[0], r[1], r[3], r[2]] })
    }
  }
  return out
}

class Obj {
  private v: string[] = []; private vn: string[] = []; private f: string[] = []; private count = 0
  add({ rows, cols, at }: Patch) {
    const N = at.map((): V3 => [0, 0, 0]), faces: number[][] = []
    for (let i = 0; i + 1 < rows; i++) for (let j = 0; j + 1 < cols; j++) {
      const a = i * cols + j, quad = [a, a + 1, a + cols + 1, a + cols]
      const [p, q, r, s] = quad.map(k => at[k]), d1 = [0, 1, 2].map(k => r[k] - p[k]), d2 = [0, 1, 2].map(k => s[k] - q[k])
      const n = [d1[1] * d2[2] - d1[2] * d2[1], d1[2] * d2[0] - d1[0] * d2[2], d1[0] * d2[1] - d1[1] * d2[0]]
      if (Math.hypot(...n) < 1e-14) continue
      quad.forEach(k => { for (let m = 0; m < 3; m++) N[k][m] += n[m] }); faces.push(quad)
    }
    // a closed ring shares its first and last column
    for (let i = 0; i < rows; i++) { const a = i * cols, b = a + cols - 1; if (cols > 2 && at[a].every((x, k) => Math.abs(x - at[b][k]) < 1e-9)) for (let m = 0; m < 3; m++) N[a][m] = N[b][m] = N[a][m] + N[b][m] }
    at.forEach((p, i) => { const l = Math.hypot(...N[i]) || 1; this.v.push(`v ${p.map(x => x.toFixed(4)).join(' ')}`); this.vn.push(`vn ${N[i].map(x => (x / l).toFixed(3)).join(' ')}`) })
    faces.forEach(q => this.f.push(`f ${q.map(k => `${k + 1 + this.count}//${k + 1 + this.count}`).join(' ')}`))
    this.count += at.length
  }
  text() { return ['o sketch', ...this.v, ...this.vn, ...this.f, ''].join('\n') }
}

const grid = (rows: number, cols: number, at: (r: number, c: number) => V3): Patch => ({ rows, cols, at: Array.from({ length: rows * cols }, (_, i) => at(Math.floor(i / cols) / (rows - 1), (i % cols) / (cols - 1))) })

export const surfaceObj = (s: Surface) => { const o = new Obj(); o.add(grid(25, 25, s)); return o.text() }
export const tileObj = (type: string, values: number[]) => { const o = new Obj(); tile(type, values, 2, () => 1).forEach(p => o.add(p)); return o.text() }

export function latticeObj(args: CalculateArgs, a: Surface, b?: Surface): string {
  const P = volume(args, a, b), o = new Obj(), { nt1, nt2, nt3, g1, g2 } = args
  if (nt1 * nt2 * nt3 === 0) { // the outer shape only
    const m = args.calcMode === 'revolution' ? 49 : 17
    for (const e of [0, 1]) { o.add(grid(m, 17, (r, c) => P(e, c, r))); o.add(grid(m, 17, (r, c) => P(c, e, r))); if (args.calcMode !== 'revolution') o.add(grid(17, 17, (r, c) => P(r, c, e))) }
    return o.text()
  }
  const detail = nt1 * nt2 * nt3 > 40 ? 1 : 2
  for (let k = 0; k < nt3; k++) {
    const patches = tile(args.tileType, args.tileParams, detail, z => g1 + (g2 - g1) * (k + z) / nt3)
    for (let i = 0; i < nt1; i++) for (let j = 0; j < nt2; j++) for (const p of patches) o.add({ ...p, at: p.at.map(([x, y, z]) => P((i + x) / nt1, (j + y) / nt2, (k + z) / nt3)) })
  }
  return o.text()
}
