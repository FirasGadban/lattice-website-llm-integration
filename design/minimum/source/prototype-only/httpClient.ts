import { readIges, surfaceObj } from './sketchEngine'

export async function convertIgsToObj(file: File, _tolerance = 0): Promise<string> {
  return btoa(surfaceObj(readIges(await file.text())))
}
export async function downloadResults(_token: string, _type: 'obj' | 'igs'): Promise<void> {
  window.dispatchEvent(new CustomEvent('proto-toast', { detail: 'Export isn’t in this prototype. It works as before in the real tool.' }))
}
export async function logCalculation(..._args: unknown[]): Promise<void> {}
