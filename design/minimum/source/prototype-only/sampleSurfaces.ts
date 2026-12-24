import type { CalcMode } from '../calculation_params'
import extrude from '../../samples/ExtrudeBsp1.igs?raw'
import revolve from '../../samples/RevolveOvel1.igs?raw'
import ruled1 from '../../samples/RuledFat1.igs?raw'
import ruled2 from '../../samples/RuledFat2.igs?raw'

const SAMPLES: Record<string, [string, string][]> = {
  extrusion: [['ExtrudeBsp1.igs', extrude]],
  revolution: [['RevolveOvel1.igs', revolve]],
  ruling: [['RuledFat1.igs', ruled1], ['RuledFat2.igs', ruled2]],
}
export async function loadSampleSurfaces(mode: CalcMode): Promise<File[]> {
  return SAMPLES[mode].map(([name, text]) => new File([text], name))
}
