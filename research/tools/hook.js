// In-page capture hook for Step Studio (run through `orca eval --expression`).
// Records WebSocket traffic (send/receive, including sockets opened before the hook),
// fetch calls (URL, method, headers, body, response status + JSON/text bodies) into
// window.__cap. Read it back with: JSON.stringify(window.__cap)
(() => {
  if (window.__capInstalled) return 'already-installed entries=' + window.__cap.length
  window.__capInstalled = true
  window.__cap = []
  const push = (dir, kind, data) => {
    window.__cap.push({ t: Date.now(), dir, kind, data })
    if (window.__cap.length > 5000) window.__cap.splice(0, 1000)
  }
  const bodyText = (b) => {
    if (b == null) return undefined
    if (typeof b === 'string') return b.length > 60000 ? b.slice(0, 60000) + '…' : b
    if (b instanceof URLSearchParams) return b.toString()
    if (b instanceof FormData) return JSON.stringify([...b.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '<' + v.name + '>']))
    if (b instanceof Blob || b instanceof ArrayBuffer || ArrayBuffer.isView(b)) return '<binary ' + (b.size ?? b.byteLength) + '>'
    return String(b)
  }
  const headersObj = (h) => {
    try {
      return h ? [...new Headers(h).entries()] : []
    } catch {
      return String(h)
    }
  }

  // --- WebSocket: outgoing frames on every socket (prototype patch) ---
  const wsSend = WebSocket.prototype.send
  WebSocket.prototype.send = function (d) {
    push('out', 'ws', typeof d === 'string' ? d : '<binary>')
    return wsSend.apply(this, arguments)
  }

  // --- WebSocket: incoming frames on every socket (MessageEvent#data getter patch) ---
  const dataDesc = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data')
  Object.defineProperty(MessageEvent.prototype, 'data', {
    configurable: true,
    get() {
      const v = dataDesc.get.call(this)
      try {
        if (typeof v === 'string' && this.target instanceof WebSocket) push('in', 'ws', v.length > 200000 ? v.slice(0, 200000) + '…' : v)
      } catch {}
      return v
    },
  })

  // --- WebSocket: new sockets (constructor patch keeps URL + open/close events) ---
  const RealWS = window.WebSocket
  function WS(url, protocols) {
    const s = protocols === undefined ? new RealWS(url) : new RealWS(url, protocols)
    push('meta', 'ws-new', { url: String(url), protocols: protocols ?? null })
    s.addEventListener('open', () => push('meta', 'ws-open', { url: String(url) }))
    s.addEventListener('close', (e) => push('meta', 'ws-close', { url: String(url), code: e.code, reason: e.reason }))
    s.addEventListener('error', () => push('meta', 'ws-error', { url: String(url) }))
    return s
  }
  WS.prototype = RealWS.prototype
  Object.setPrototypeOf(WS, RealWS)
  Object.defineProperty(window, 'WebSocket', { value: WS, writable: true, configurable: true })

  // --- fetch ---
  const realFetch = window.fetch
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : input?.url ?? String(input)
    const method = String(init?.method ?? (typeof input === 'object' && input ? input.method : undefined) ?? 'GET').toUpperCase()
    const entry = { url, method, reqHeaders: headersObj(init?.headers ?? (typeof input === 'object' ? input.headers : undefined)), reqBody: bodyText(init?.body) }
    const id = window.__cap.length
    push('meta', 'fetch', entry)
    try {
      const res = await realFetch.apply(this, arguments)
      const ct = res.headers.get('content-type') || ''
      let body
      try {
        if (/json|text|javascript|x-component/.test(ct) && !/_next\/static/.test(url)) {
          const txt = await res.clone().text()
          body = txt.length > 60000 ? txt.slice(0, 60000) + '…' : txt
        }
      } catch {}
      push('meta', 'fetch-resp', { id, url, status: res.status, ct, body })
      return res
    } catch (e) {
      push('meta', 'fetch-error', { id, url, error: String(e) })
      throw e
    }
  }

  // --- XHR (fallback, in case something uses it) ---
  const xo = XMLHttpRequest.prototype.open
  const xs = XMLHttpRequest.prototype.send
  XMLHttpRequest.prototype.open = function (m, u) {
    this.__capReq = { method: String(m).toUpperCase(), url: String(u) }
    return xo.apply(this, arguments)
  }
  XMLHttpRequest.prototype.send = function (b) {
    const req = this.__capReq || {}
    push('meta', 'fetch', { ...req, reqHeaders: [], reqBody: bodyText(b) })
    const id = window.__cap.length
    this.addEventListener('loadend', () => push('meta', 'fetch-resp', { id, ...req, status: this.status, ct: this.getResponseHeader('content-type'), body: typeof this.responseText === 'string' ? this.responseText.slice(0, 60000) : undefined }))
    return xs.apply(this, arguments)
  }
  return 'installed'
})()
