// Step Studio (https://studio.stepx.com) as its own page talks to it.
//
// Worked out on 2026-12-21 from the page's bundle and from its live traffic;
// research/PROTOCOL.md holds the evidence for every shape used here.
//
//   REST  https://studio.stepx.com/api/...                 one cookie: `_uticket`
//   WS    wss://studio-api.stepx.com/ws?client_type=Web    JSON text frames
//
// The credential is the signed-in user's own session cookie. Nothing here gets
// around a check of the service: what the page could not do with this login,
// this cannot do either.

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'

export const DEFAULTS = Object.freeze({
  origin: 'https://studio.stepx.com',
  wsUrl: 'wss://studio-api.stepx.com/ws',
  lang: 'zh',
  clientType: 'Web',
  userAgent: BROWSER_UA,
})

/** Frame types after which a turn is over. */
export const TURN_END = new Set(['turn.completed', 'turn.failed'])

/** What the page answers when it skips a question the agent asks mid-turn. */
const SKIP_ANSWER = '跳过'

const TIMEOUT = Symbol('timeout')

export class StudioError extends Error {
  /**
   * `status` is the HTTP status the service answered, `signIn: 'expired'` says the
   * login is no longer taken, `timedOut` that the service went quiet, `refused` that
   * it refused a message outright, so that no turn started.
   *
   * @param {string} message
   * @param {{status?: number, body?: unknown, signIn?: 'expired', handshake?: boolean, timedOut?: boolean, refused?: boolean}} [extra]
   */
  constructor(message, extra = {}) {
    super(message)
    this.name = 'StudioError'
    Object.assign(this, extra)
  }
}

/** Accepts a bare ticket, a `_uticket=...` pair or a whole Cookie header. */
export function parseTicket(input) {
  const s = String(input ?? '').trim()
  if (!s) throw new StudioError('凭据为空：请粘贴浏览器里的 _uticket Cookie 值')
  if (!s.includes('=')) return s
  const pair = s
    .split(';')
    .map((p) => p.trim())
    .find((p) => p.startsWith('_uticket='))
  if (pair) return pair.slice('_uticket='.length)
  throw new StudioError('Cookie 里没有 _uticket：请在 studio.stepx.com 已登录的页面复制完整 Cookie')
}

const isAbort = (e) => e?.name === 'AbortError' || e?.name === 'TimeoutError'
const abortReason = (signal) => signal?.reason ?? new DOMException('请求已取消', 'AbortError')

function anySignal(...signals) {
  const list = signals.filter(Boolean)
  if (list.length === 0) return undefined
  if (list.length === 1) return list[0]
  const ctl = new AbortController()
  const cleanups = []
  for (const s of list) {
    const why = () => {
      ctl.abort(s.reason ?? new DOMException('请求已取消', 'AbortError'))
      for (const cleanup of cleanups) cleanup()
    }
    if (s.aborted) why()
    else {
      s.addEventListener('abort', why, { once: true })
      cleanups.push(() => s.removeEventListener('abort', why))
    }
  }
  return ctl.signal
}

/** Resolves after `ms`, rejects as soon as `signal` aborts. */
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortReason(signal))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
  })

/** `promise`'s value, or TIMEOUT when `ms` passes first; `signal` aborting rejects it. */
function within(promise, ms, signal) {
  let timer
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), ms)
  })
  if (!signal) return Promise.race([promise, late]).finally(() => clearTimeout(timer))
  let stop
  const stopped = new Promise((_, reject) => {
    stop = () => reject(abortReason(signal))
  })
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  return Promise.race([promise, late, stopped]).finally(() => {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  })
}

async function readBody(res) {
  const text = await res.text()
  const ct = res.headers.get('content-type') ?? ''
  if (!text) return undefined
  if (/json/i.test(ct)) {
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  return text
}

/** A message someone at the service wrote: `error_code` + `message` is the shape the API answers errors in. */
function serverMessage(body) {
  if (typeof body === 'string') return body.slice(0, 500)
  if (body && typeof body === 'object') {
    const m = body.message ?? body.error_message ?? body.msg ?? body.error
    const code = body.error_code ?? body.code
    const text = typeof m === 'string' ? m : typeof body.error === 'object' && body.error ? body.error.message : ''
    return [code != null && code !== 0 && code !== '0' ? `[${code}] ` : '', text].join('').slice(0, 500)
  }
  return ''
}

/** What a queue's waiting reader gets once the queue has ended cleanly. */
const ENDED = Symbol('ended')

/** Push-back queue of WS frames, readable with `for await`. */
class FrameQueue {
  #items = []
  #waiters = []
  #done = false
  #error = undefined

  push(item) {
    if (this.#done) return
    const w = this.#waiters.shift()
    if (w) w.resolve(item)
    else this.#items.push(item)
  }

  end(error) {
    if (this.#done) return
    this.#done = true
    this.#error = error
    for (const w of this.#waiters.splice(0)) {
      if (error) w.reject(error)
      else w.resolve(ENDED)
    }
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      let item
      if (this.#items.length) item = this.#items.shift()
      else if (this.#done) {
        if (this.#error) throw this.#error
        return
      } else item = await new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }))
      if (item === ENDED) return
      yield item
    }
  }
}

/** One WebSocket connection to `/ws`. Send frames with `send`, read them with `frames()`. */
export class StudioSocket {
  #ws
  #queue = new FrameQueue()
  #pingTimer = undefined
  #pongTimer = undefined
  #lastTraffic = Date.now()
  #closed = false

  constructor(ws, { pingMs = 30000, pongMs = 10000 } = {}) {
    this.#ws = ws
    ws.addEventListener('message', (ev) => {
      this.#lastTraffic = Date.now()
      if (this.#closed) return
      let frame
      try {
        frame = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data))
      } catch {
        return
      }
      if (this.#pongTimer) clearTimeout(this.#pongTimer), (this.#pongTimer = undefined)
      this.#queue.push(frame)
    })
    ws.addEventListener('close', (ev) =>
      this.#end(new StudioError(`Step Studio 连接已关闭（code ${ev?.code ?? '?'}${ev?.reason ? '：' + ev.reason : ''}）`)),
    )
    ws.addEventListener('error', () => this.#end(new StudioError('Step Studio 连接出错')))
    // The page's own heartbeat: a ping after 30 s idle, and a socket closed when no pong follows in 10 s.
    this.#pingTimer = setInterval(() => {
      if (this.#closed || ws.readyState !== 1 || Date.now() - this.#lastTraffic < pingMs) return
      this.send({ type: 'ping' })
      if (this.#pongTimer) clearTimeout(this.#pongTimer)
      this.#pongTimer = setTimeout(() => this.#end(new StudioError('Step Studio 连接心跳超时')), pongMs)
    }, 5000)
  }

  #end(err) {
    if (this.#closed) return
    this.close()
    this.#queue.end(err)
  }

  send(frame) {
    if (this.#ws.readyState !== 1) throw new StudioError('Step Studio 连接未就绪，无法发送')
    this.#ws.send(JSON.stringify(frame))
  }

  frames() {
    return this.#queue[Symbol.asyncIterator]()
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    clearInterval(this.#pingTimer)
    if (this.#pongTimer) clearTimeout(this.#pongTimer)
    this.#queue.end()
    try {
      if (this.#ws.readyState === 0 || this.#ws.readyState === 1) this.#ws.close(1000, 'done')
    } catch {}
  }
}

export class StepStudio {
  /**
   * @param {{ticket: string, origin?: string, wsUrl?: string, lang?: string, clientType?: string,
   *          userAgent?: string, fetch?: typeof fetch, WebSocket?: typeof WebSocket}} opts
   */
  constructor(opts) {
    if (!opts?.ticket) throw new StudioError('Step Studio缺少凭据（_uticket）')
    this.ticket = parseTicket(opts.ticket)
    this.origin = (opts.origin ?? DEFAULTS.origin).replace(/\/+$/, '')
    this.wsUrl = opts.wsUrl ?? DEFAULTS.wsUrl
    this.lang = opts.lang ?? DEFAULTS.lang
    this.clientType = opts.clientType ?? DEFAULTS.clientType
    this.userAgent = opts.userAgent ?? DEFAULTS.userAgent
    this.fetch = opts.fetch ?? globalThis.fetch
    this.WebSocket = opts.WebSocket ?? globalThis.WebSocket
    if (typeof this.WebSocket !== 'function') throw new StudioError('当前运行环境没有 WebSocket，无法连接 Step Studio')
  }

  cookie() {
    return `_uticket=${this.ticket}`
  }

  #headers(extra) {
    return {
      cookie: this.cookie(),
      'zy-client-lang': this.lang,
      'zy-client-type': this.clientType,
      'user-agent': this.userAgent,
      origin: this.origin,
      ...extra,
    }
  }

  async request(method, path, body, { signal, timeoutMs = 30000 } = {}) {
    const res = await this.fetch(this.origin + path, {
      method,
      headers: this.#headers(body === undefined ? undefined : { 'content-type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: anySignal(signal, timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined),
      redirect: 'manual',
    }).catch((e) => {
      if (isAbort(e)) throw e
      throw new StudioError(`连接 Step Studio 失败：${e?.message ?? e}`, { cause: e })
    })
    const parsed = await readBody(res).catch(() => undefined)
    if (res.status === 401 || res.status === 403) {
      throw new StudioError('Step Studio 登录已失效，请重新登录后更新凭据', { status: res.status, body: parsed, signIn: 'expired' })
    }
    if (!res.ok) {
      throw new StudioError(serverMessage(parsed) || `Step Studio 接口返回 HTTP ${res.status}`, {
        status: res.status,
        body: parsed,
      })
    }
    return parsed
  }

  /** The signed-in account, as the page's `GET /api/identity/me`. Also the cheapest credential check. */
  me({ signal } = {}) {
    return this.request('GET', '/api/identity/me', undefined, { signal })
  }

  /** The chat models the composer offers: `{ items: [{ id, name, isDefault }] }`. */
  chatModels({ signal } = {}) {
    return this.request('GET', '/api/chat-models', undefined, { signal })
  }

  listProjects(query, { signal } = {}) {
    const qs = query ? '?' + new URLSearchParams(query).toString() : ''
    return this.request('GET', '/api/projects' + qs, undefined, { signal })
  }

  getProject(id, { signal } = {}) {
    return this.request('GET', `/api/projects/${encodeURIComponent(id)}`, undefined, { signal })
  }

  /**
   * `POST /api/projects`, the body the home composer sends. With `firstTurn` the
   * service starts the first turn itself and the answer carries its `firstTurnId`.
   */
  createProject(
    { name, description = '', model = 'step-5', builderType = 'plugin', projectType = 'web', source = 'magpie', firstTurn, signal },
    extra = {},
  ) {
    const body = {
      name,
      projectType,
      model,
      builderType,
      description,
      source,
      ...extra,
      clientRequestId: crypto.randomUUID(),
    }
    if (firstTurn) body.firstTurn = firstTurn
    return this.request('POST', '/api/projects', body, { signal, timeoutMs: 60000 })
  }

  patchProject(id, body, { signal } = {}) {
    return this.request('PATCH', `/api/projects/${encodeURIComponent(id)}`, body, { signal })
  }

  deleteProject(id, { signal } = {}) {
    return this.request('DELETE', `/api/projects/${encodeURIComponent(id)}`, undefined, { signal })
  }

  /** `{ sessions: [{ id, title, branch, status, createdAt, lastActiveAt }] }`, the project's default conversation first. */
  listSessions(projectId, { signal } = {}) {
    return this.request('GET', `/api/projects/${encodeURIComponent(projectId)}/sessions`, undefined, { signal })
  }

  createSession(projectId, title, { signal } = {}) {
    return this.request('POST', `/api/projects/${encodeURIComponent(projectId)}/sessions`, { title }, { signal })
  }

  deleteSession(projectId, sessionId, { signal } = {}) {
    return this.request(
      'DELETE',
      `/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`,
      undefined,
      { signal },
    )
  }

  openSocket({ signal, openMs = 20000 } = {}) {
    return new Promise((resolve, reject) => {
      const url = `${this.wsUrl}?client_type=${encodeURIComponent(this.clientType)}`
      if (signal?.aborted) return reject(abortReason(signal))
      let ws
      try {
        ws = new this.WebSocket(url, { headers: { ...this.#headers() } })
      } catch (e) {
        return reject(new StudioError(`无法连接 Step Studio：${e?.message ?? e}`))
      }
      let settled = false
      const fail = (err) => {
        if (settled) return
        settled = true
        try {
          ws.onopen = ws.onclose = ws.onerror = null
          ws.close()
        } catch {}
        reject(err)
      }
      const timer = setTimeout(() => fail(new StudioError('Step Studio 连接超时')), openMs)
      ws.addEventListener('open', () => {
        if (settled) return ws.close()
        settled = true
        clearTimeout(timer)
        resolve(new StudioSocket(ws))
      })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        // The handshake's status isn't exposed by WebSocket; ask REST what it is.
        fail(new StudioError('Step Studio WebSocket 握手失败', { handshake: true }))
      })
      ws.addEventListener('close', () => {
        clearTimeout(timer)
        fail(new StudioError('Step Studio WebSocket 握手被关闭', { handshake: true }))
      })
      signal?.addEventListener('abort', () => fail(abortReason(signal)), { once: true })
    })
  }

  /** A socket, or the precise reason there is none: one the service no longer takes says so itself. */
  async #open(signal) {
    try {
      return await this.openSocket({ signal })
    } catch (e) {
      if (e?.handshake) throw await this.#explainHandshake(e, signal)
      throw e
    }
  }

  /** Turns a `handshake: true` failure into its precise cause (signed out, or the service is down). */
  async #explainHandshake(err, signal) {
    try {
      await this.me({ signal })
    } catch (e) {
      throw e
    }
    throw err
  }

  /**
   * Runs one turn and yields its frames in order, until `turn.completed` / `turn.failed`.
   *
   * Either `text` (sent with `chat.send`) or `turnId` (a turn already started, as a project
   * created with `firstTurn` has) is given. A connection only hears a project's frames once
   * it has switched to the project, and the service sometimes stops pushing mid-turn while
   * staying connected, so a silent connection is reopened and the log read again: every
   * frame is taken once, by its seq. A turn left unfinished by the caller is interrupted.
   *
   * @param {{projectId: string, sessionId?: string, text?: string, turnId?: string, questionAnswer?: string,
   *          cursor?: Map<string, number>, signal?: AbortSignal, ackMs?: number, resyncMs?: number,
   *          pollMs?: number, idleMs?: number, settleMs?: number, onAck?: () => void}} opts
   *
   * `onAck` is called once the service has taken the message as this turn.
   */
  async *turn(opts) {
    const {
      projectId,
      sessionId,
      text,
      turnId,
      questionAnswer = SKIP_ANSWER,
      cursor = new Map(),
      signal,
      ackMs = 30000,
      resyncMs = 15000,
      pollMs = 3000,
      idleMs = 90000,
      settleMs = 500,
      onAck,
    } = opts ?? {}
    if (!projectId) throw new StudioError('turn() 缺少 projectId')
    if (!text && !turnId) throw new StudioError('turn() 需要 text 或 turnId')
    const target = sessionId ? { sessionId } : {}
    const mine = (f) => sessionId === undefined || f.sessionId === sessionId

    let socket
    let reader
    let pending
    let current = turnId // the service's id for this turn, known once it has taken the message
    let sent = false
    let done = false
    let stale = false // the live feed missed frames: the log is read again shortly instead of waiting
    let lastNew = Date.now()
    let failure // a turn that ended in `turn.failed`, as the error it is to the caller
    let named = false // whether the service was heard owning this turn
    let refused = false // whether the service refused the message outright
    let early = [] // frames of other turns that came before this one was named
    const outbox = []
    const seen = new Set()
    const answered = new Map() // questions the agent asked in this turn, with the answer given

    const onAbort = () => socket?.close()
    signal?.addEventListener('abort', onAbort, { once: true })

    // One frame of the open socket, or nothing when `ms` passes first.
    const read = async (ms) => {
      if (!pending) {
        pending = reader.next()
        pending.catch(() => {})
      }
      const got = await within(pending, ms, signal)
      if (got === TIMEOUT) return undefined
      pending = undefined
      if (got.done) throw new StudioError('Step Studio 在本轮结束前断开了连接')
      return got.value
    }

    // Answers every question asked so far on the open socket; each new socket repeats them.
    const answer = () => {
      for (const [toolCallId, a] of answered) {
        try {
          socket.send({ type: 'question.answer', projectId, payload: { questionAnswer: { toolCallId, answer: a } } })
        } catch {}
      }
    }

    // Takes a frame of this turn once; what is new is queued for the caller.
    const deliver = (f, replayed) => {
      // The page's own rule: a frame with a seq is new only above the last seq read for its session.
      if (f.seq != null && f.seq !== '') {
        const n = Number(f.seq)
        const s = f.sessionId ?? 'main'
        if (!(n > (cursor.get(s) ?? 0))) return
        cursor.set(s, n)
      } else if (f.logSeq != null) {
        // A frame the service does not log (no seq) still reaches this connection twice.
        const key = `log:${f.logSeq}`
        if (seen.has(key)) return
        seen.add(key)
      }
      if (f.turnId !== current) return
      if (f.type === 'message.append' && f.payload?.messageAppend?.kind === 'user') return
      if (f.type === 'tool.use' && f.payload?.toolUse?.name === 'AskUserQuestion') {
        // The turn waits for an answer until one comes; nobody is at the keyboard here.
        answered.set(f.payload.toolUse.toolCallId, questionAnswer)
        answer()
      }
      outbox.push(f)
      lastNew = Date.now()
      stale = replayed
      if (TURN_END.has(f.type)) done = true
      if (f.type === 'turn.failed') failure = new StudioError(failureMessage(f), { frame: f })
    }

    // Says the service has taken the message as this turn, once.
    const heard = () => {
      if (named) return
      named = true
      onAck?.()
    }

    // Sorts one frame of a socket switched to the project.
    const take = (f, replayed) => {
      if (f?.type == null) return
      if (f.type === 'user.banned' || f.type === 'account.deletion') {
        throw new StudioError('Step Studio 账号不可用（' + f.type + '）', { status: 403, signIn: 'expired' })
      }
      if (current) return deliver(f, replayed)
      const rejection = f.type === 'error' || f.type === 'chat.rejected' || (f.type === 'turn.failed' && !replayed)
      // A refusal of no conversation in particular is the service's answer to the message just sent
      // (`会话不存在` comes without a sessionId, twice, and no turn starts).
      if ((mine(f) || f.sessionId == null) && rejection && (!replayed || f.turnId == null)) {
        refused = true
        throw new StudioError(failureMessage(f) || serverMessage(f.payload) || 'Step Studio 拒绝了本次消息', { frame: f, refused: true })
      }
      if (mine(f) && f.turnId && (f.type === 'ack' || isEcho(f, text))) {
        // The service's receipt of the message; what came before was the project's replayed log.
        current = f.turnId
        heard()
        for (const g of early) deliver(g, replayed)
        early = []
        return
      }
      early.push(f)
      if (early.length > 200) early.shift()
    }

    // Opens a socket, switches it to the project and reads the replayed log up to its boundary.
    const attach = async () => {
      socket?.close()
      socket = await this.#open(signal)
      reader = socket.frames()
      pending = undefined
      stale = false
      socket.send({
        type: 'project.switch',
        projectId,
        payload: { projectSwitch: { resumeSeq: Object.fromEntries(cursor) } },
      })
      // The replay comes first and ends at history.boundary (which comes even for nothing to replay).
      const until = Date.now() + 5000
      let fresh = 0
      while (!done) {
        const f = await read(Math.max(1, until - Date.now()))
        if (!f) break
        if (f.type === 'history.boundary') break
        if (f.type === 'turn.failed' && f.seq == null && f.sessionId == null) {
          // Not a turn's end read back from the log but the service's answer to the switch itself:
          // `项目已删除` (CORE_PROJECT_DELETED) for a project the account no longer has.
          const code = String(f.payload?.turnFailed?.errorCode ?? '')
          throw new StudioError(failureMessage(f) || 'Step Studio 拒绝了切换到该项目', {
            status: /DELETED|NOT_FOUND/.test(code) ? 404 : 502,
            frame: f,
          })
        }
        const before = outbox.length + early.length
        take(f, true)
        fresh += outbox.length + early.length - before
      }
      // What the live feed should have brought and did not: from here on the log is read again shortly.
      if (!fresh) stale = false
      answer()
    }
    const resync = async () => {
      try {
        await attach()
      } catch (e) {
        // Said once and for all: a login no longer taken, or a project the service will not switch to.
        if (e.signIn || e.status || signal?.aborted) throw e
        await sleep(1000, signal)
      }
    }

    try {
      if (current) heard()
      await attach()
      for (;;) {
        while (outbox.length) yield outbox.shift()
        // A failed turn is an error once what came before it has been handed over.
        if (done) {
          if (failure) throw failure
          return
        }
        if (signal?.aborted) throw abortReason(signal)
        if (!sent && text && !turnId) {
          // Right after the replay the service can miss what a turn publishes; a moment's pause keeps it listening.
          await sleep(settleMs, signal)
          socket.send({
            type: 'chat.send',
            projectId,
            ...target,
            payload: { chatSend: { text } },
            userLocale: this.lang,
          })
          sent = true
        }
        let f
        try {
          f = await read(current ? (stale ? pollMs : resyncMs) : ackMs)
        } catch (e) {
          if (signal?.aborted) throw abortReason(signal)
          // Dropped before the service owned up to the message: whether the turn started is unknown, so it is stopped.
          if (!current) throw e
          // The socket dropped while the turn went on: the log is read again from a new one.
          await resync()
          continue
        }
        if (!f) {
          if (Date.now() - lastNew > idleMs) {
            throw new StudioError(`Step Studio 已 ${Math.round(idleMs / 1000)} 秒没有新的输出`, { timedOut: true })
          }
          await resync()
          continue
        }
        take(f, false)
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      socket?.close()
      // Stopped early (the caller broke out, failed or was aborted): don't leave the turn running.
      // A message the service refused started nothing.
      if (sent && !done && !refused) {
        const stop = this.interrupt(projectId, sessionId).catch(() => {})
        if (!signal?.aborted) await stop
      }
    }
  }

  /** Asks the service to stop the turn running in a conversation. */
  async interrupt(projectId, sessionId) {
    let socket
    try {
      socket = await this.openSocket({ openMs: 10000 })
      socket.send({ type: 'chat.interrupt', projectId, ...(sessionId ? { sessionId } : {}) })
      await sleep(500)
    } finally {
      socket?.close()
    }
  }
}

/** The reason a turn failed, as the page shows it: `payload.turnFailed.error`, "Claude Code" left unsaid. */
function failureMessage(f) {
  const p = f?.payload ?? {}
  const e = p.turnFailed ?? p.error ?? {}
  const err = typeof e === 'string' ? e : (e.error ?? e.message)
  const text = typeof err === 'string' ? err : (err?.message ?? p.message ?? '')
  return String(text ?? '')
    .replace(/Claude Code/g, 'Coding Agent')
    .trim()
    .slice(0, 500)
}

/** The service echoes a sent message back first, before its `ack` names the turn. */
function isEcho(f, text) {
  const m = f?.payload?.messageAppend
  return f?.type === 'message.append' && m?.kind === 'user' && (m.delta ?? m.doc?.blocks?.[0]?.text) === text
}
