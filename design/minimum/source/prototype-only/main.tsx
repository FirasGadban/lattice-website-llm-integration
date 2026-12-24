import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import './index.css'
import { ToolPage } from './pages/ToolPage'

/* The page loads meshes from blob: and data: addresses. Some hosts block fetching those, so answer them from memory. */
const blobs = new Map<string, Blob>(), create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL), realFetch = window.fetch.bind(window)
URL.createObjectURL = (b: Blob | MediaSource) => { const u = create(b); if (b instanceof Blob) blobs.set(u, b); return u }
URL.revokeObjectURL = (u: string) => { setTimeout(() => { blobs.delete(u); revoke(u) }, 20000) }
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (blobs.has(url)) return new Response(blobs.get(url))
  if (url.startsWith('data:')) { const [head, body] = [url.slice(0, url.indexOf(',')), url.slice(url.indexOf(',') + 1)]; return new Response(head.endsWith(';base64') ? Uint8Array.from(atob(body), c => c.charCodeAt(0)) : decodeURIComponent(body)) }
  return realFetch(input, init)
}
const toast = document.createElement('div'); toast.id = 'proto-toast'; toast.setAttribute('role', 'status'); let timer = 0
const say = (text: string) => { toast.textContent = text; toast.classList.add('on'); clearTimeout(timer); timer = window.setTimeout(() => toast.classList.remove('on'), 3500) }
window.addEventListener('proto-toast', e => say((e as CustomEvent<string>).detail))
window.open = () => { say('The help page isn’t in this prototype.'); return null }

createRoot(document.getElementById('root')!).render(<MemoryRouter><ToolPage /></MemoryRouter>)
document.body.append(toast)
