import type { CalcMode } from '../calculation_params'
import ring from '../assets/starters/ring.png'
import block from '../assets/starters/block.png'
import tower from '../assets/starters/tower.png'

/** Examples on the first screen. Each uses a sample surface, so one click shows a finished lattice. */
export interface StarterDef { title: string; say: string; image: string; set: Record<string, unknown> & { calcMode: CalcMode } }

export const STARTERS: StarterDef[] = [
  { title: 'A light ring of cross tiles', image: ring, say: 'Here’s a ring, turned from one small surface and filled with thin cross tiles. Want it stronger, or lighter still?',
    set: { calcMode: 'revolution', tileType: 'cross', tileParams: { 'Outer Radius': 0.12, 'Inner Radius': 0.05 }, nt1: 3, nt2: 3, nt3: 10, g1: 1, g2: 1 } },
  { title: 'A curved block with diagonal arms', image: block, say: 'Here’s a curved block, pushed up from one surface. Its arms run from corner to corner of every tile.',
    set: { calcMode: 'extrusion', tileType: 'diagonal', tileParams: { 'Center Size': 0.25, 'End-Arm Size': 0.25, 'Smoothing of Arms': 0.3 }, nt1: 3, nt2: 2, nt3: 2, g1: 1, g2: 1, extrudeLength: 3.5 } },
  { title: 'A shape that goes from thin to thick', image: tower, say: 'Here’s a shape built between two surfaces. The arms are thin at the first one and get thicker toward the second.',
    set: { calcMode: 'ruling', tileType: 'cross', tileParams: { 'Outer Radius': 0.16, 'Inner Radius': 0.05 }, nt1: 4, nt2: 3, nt3: 4, g1: 0.5, g2: 1.6 } },
]
