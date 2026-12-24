/** A small picture of what a canvas shows, cropped around the drawn shape. Null when it is empty. */
export function pictureOf(canvas: HTMLCanvasElement, width = 736, height = 336): string | null {
  const probe = document.createElement('canvas')
  probe.width = 200
  probe.height = Math.max(1, Math.round((200 * canvas.height) / canvas.width))
  const look = probe.getContext('2d', { willReadFrequently: true })
  const out = document.createElement('canvas')
  const draw = out.getContext('2d')
  if (!look || !draw) return null
  look.drawImage(canvas, 0, 0, probe.width, probe.height)
  const { data } = look.getImageData(0, 0, probe.width, probe.height)
  let x0 = probe.width, y0 = probe.height, x1 = -1, y1 = -1
  for (let y = 0; y < probe.height; y++) for (let x = 0; x < probe.width; x++) {
    const i = (y * probe.width + x) * 4
    const isBackground = [0, 1, 2, 3].every(c => Math.abs(data[i + c] - data[c]) < 12)
    if (isBackground) continue
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y)
  }
  if (x1 < 0) return null
  const k = canvas.width / probe.width
  const [sx, sy, sw, sh] = [x0 * k, y0 * k, (x1 - x0 + 1) * k, (y1 - y0 + 1) * k]
  const scale = Math.min((width * 0.9) / sw, (height * 0.88) / sh)
  out.width = width
  out.height = height
  draw.imageSmoothingQuality = 'high'
  draw.drawImage(canvas, sx, sy, sw, sh, (width - sw * scale) / 2, (height - sh * scale) / 2, sw * scale, sh * scale)
  return out.toDataURL('image/png')
}
