// A stand-in for Step Studio: its REST routes and its WebSocket protocol, on localhost,
// with the turn behaviour scripted per test. Nothing here costs a real turn.
//
//   import { startFake } from './fake-studio.mjs'
//   const fake = await startFake()
//   const studio = new StepStudio({ ticket: 'any', origin: fake.origin, wsUrl: fake.wsUrl })
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

export const FAKE_TICKET = 'wg_fake_ticket_00000000000000000000'

export async function startFake({ ticket = FAKE_TICKET } = {}) {
  /** What a test sets to direct the service: see the fields' comments. */
  const state = {
    /** project id → project, each with its conversations (`sessions`: id → { id, title, log, seq }). */
    projects: new Map(),
    /** The open sockets, each with the project it is switched to. */
    sockets: new Set(),
    opened: 0,
    /** Every frame a client sent. */
    received: [],
    turns: [],
    interrupts: [],
    questions: [],
    rest: [],
    /** The REST requests with what they carried: `{ method, path, body }`. */
    bodies: [],
    /** What a turn publishes live: 'all', 'none', or the number of frames pushed before the feed goes silent. */
    live: 'all',
    /** The service destroys the socket that sent the message once the turn has published this many frames. */
    drop: 0,
    /** The error answered to `POST /api/projects`, as the service would, or 0. */
    createError: 0,
    /** The WebSocket handshake is refused while set. */
    wsDown: false,
    /** Replaces the default turn when set: `async (t) => …`, t being the turn's context (see `begin`). */
    script: null,
    /** The answer a default turn ends with: `{ text }`, `{ parts: [...] }` or `{ failed: 'reason', code: 'CORE_…' }`. */
    outcome: null,
    /** Whether a default turn asks a question the agent waits to have answered. */
    ask: false,
    /** How long a default turn waits before owning up to a message (`ack`). */
    ackDelay: 0,
    pause: 15,
  }
  let logSeq = 1797818128100
  let nextId = 0
  const id = (prefix) => `${prefix}_fake${++nextId}`
  const cookieOk = (header) => String(header ?? '').split(';').some((c) => c.trim() === `_uticket=${ticket}`)

  const send = (socket, frame) => socket.write(textFrame(JSON.stringify(frame)))
  const drop = (t) => {
    state.sockets.delete(t.conn)
    t.conn.socket.destroy()
  }
  /** Puts a frame in a conversation's log and pushes it to every socket switched to its project. */
  const publish = (t, type, payload, extra = {}) => {
    const frame = {
      type,
      projectId: t.projectId,
      sessionId: t.sessionId,
      agentId: 'main',
      turnId: t.turnId,
      seq: String(++t.session.seq),
      logSeq: String(++logSeq),
      ts: String(Math.floor(Date.now() / 1000)),
      epoch: '1797818337000000000',
      payload,
      ...extra,
    }
    if (extra.seq === null) {
      delete frame.seq
      delete frame.logSeq
    }
    t.session.log.push(frame)
    // The real service hands a turn's frames twice to the connection that started it.
    if (t.live) {
      for (const c of state.sockets) if (c.projectId === t.projectId && c.socket !== t.conn.socket) send(c.socket, frame)
      if (state.sockets.has(t.conn)) {
        send(t.conn.socket, frame)
        send(t.conn.socket, frame)
      }
    }
    t.published++
    if (state.live !== 'all' && typeof state.live === 'number' && t.published >= state.live) t.live = false
    if (state.drop && t.published === state.drop) drop(t)
    return frame
  }
  /** A frame the service does not log, so it carries no seq. */
  const transient = (t, type, payload) => {
    const frame = { type, projectId: t.projectId, sessionId: t.sessionId, agentId: 'main', turnId: t.turnId, logSeq: String(++logSeq), payload, userLocale: 'zh' }
    if (t.live && state.sockets.has(t.conn)) send(t.conn.socket, frame)
    return frame
  }
  const echo = (t) => ({
    type: 'message.append',
    projectId: t.projectId,
    sessionId: t.sessionId,
    agentId: 'main',
    turnId: t.turnId,
    payload: { messageAppend: { messageId: `ut_${t.turnId}`, kind: 'user', delta: t.text, doc: { blocks: [{ text: t.text }] } } },
  })

  /** The service's own turn: what the page sees when it sends a message. */
  const defaultTurn = async (t) => {
    send(t.conn.socket, echo(t))
    if (state.ackDelay) await delay(state.ackDelay)
    if (t.dropped) return
    send(t.conn.socket, { type: 'ack', projectId: t.projectId, sessionId: t.sessionId, turnId: t.turnId, payload: { ack: { turnId: t.turnId } } })
    await delay(state.pause)
    if (t.dropped) return
    publish(t, 'chat.queued', { chatQueued: {} })
    transient(t, 'turn.progress', { turnProgress: { note: '正在思考' } })
    await delay(state.pause)
    if (t.ask) {
      const toolCallId = `${t.turnId}-ask`
      publish(t, 'tool.use', {
        toolUse: {
          toolCallId,
          name: 'AskUserQuestion',
          inputJson: JSON.stringify({ questions: [{ question: 'Which?', header: 'Pick', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }] }),
        },
      })
      const answer = await new Promise((resolve) => {
        t.pending = resolve
        t.timer = setTimeout(() => resolve(undefined), 3000)
      })
      t.pending = undefined
      t.answer = answer
      publish(t, 'tool.result', { toolResult: { toolCallId, content: answer ?? 'none' } })
      await delay(state.pause)
    }
    publish(t, 'message.append', { messageAppend: { messageId: `${t.turnId}-m1`, kind: 'thinking', startedAt: '1797817442' } })
    await delay(state.pause)
    const outcome = t.outcome ?? state.outcome
    if (outcome?.failed) return publish(t, 'turn.failed', { turnFailed: { error: outcome.failed, ...(outcome.code ? { errorCode: outcome.code } : {}), startedAt: '1797817442' } })
    const parts = outcome?.parts ?? [outcome?.text ?? reply(t.text)]
    for (const [i, part] of parts.entries()) {
      publish(t, 'message.append', { messageAppend: { messageId: `${t.turnId}-m${i + 2}`, kind: 'text', delta: part, startedAt: '1797817442' } })
      await delay(state.pause)
    }
    // The service's tally of what the conversation's turns have read: each reads the agent's prompt again.
    t.session.tokens += 29806
    transient(t, 'context.update', { contextUpdate: { totalTokens: String(t.session.tokens), maxTokens: '855000', percentage: Math.ceil((100 * t.session.tokens) / 855000) } })
    publish(t, 'turn.completed', {
      turnCompleted: { commitSha: 'f'.repeat(40), turnNo: t.session.log.filter((f) => f.type === 'turn.completed').length, hasCodeChanges: false },
    })
  }

  /** A turn as the service runs it: its context is what a script plays with. */
  const begin = async (conn, frame) => {
    const project = state.projects.get(frame.projectId)
    const sessionId = frame.sessionId ?? [...project.sessions.keys()][0]
    const t = {
      conn,
      projectId: frame.projectId,
      sessionId,
      session: project.sessions.get(sessionId),
      turnId: id('t'),
      text: frame.payload?.chatSend?.text ?? frame.payload?.chatSend?.doc?.blocks?.map((b) => b.text).join('') ?? '',
      live: state.live !== 'none',
      published: 0,
      dropped: false,
      ask: state.ask,
      answer: undefined,
      outcome: null,
      /** Puts a logged frame out, live too. */
      publish: (type, payload, extra) => publish(t, type, payload, extra),
      echo: () => echo(t),
      /** The page's own start of a turn: the message echoed back, then the service's receipt of it. */
      accept: () => {
        send(conn.socket, echo(t))
        if (!t.dropped) send(conn.socket, { type: 'ack', projectId: t.projectId, sessionId, turnId: t.turnId, payload: { ack: { turnId: t.turnId } } })
      },
      send: (f) => send(conn.socket, f),
      delay,
    }
    state.turns.push(t)
    conn.socket.on('close', () => (t.dropped = true))
    await (state.script ? state.script(t) : defaultTurn(t))
  }

  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const readJson = (req) =>
    new Promise((resolve) => {
      let data = ''
      req.on('data', (c) => (data += c))
      req.on('end', () => {
        try {
          resolve(JSON.parse(data || 'null'))
        } catch {
          resolve(undefined)
        }
      })
    })

  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://local').pathname
    state.rest.push({ method: req.method, path })
    if (!cookieOk(req.headers.cookie)) return json(res, 401, { error_code: 100401, message: 'msg:unauthorized: no ticket' })
    const body = req.method === 'POST' || req.method === 'PATCH' ? await readJson(req) : undefined
    state.bodies.push({ method: req.method, path, body })
    let m
    if (req.method === 'GET' && path === '/api/identity/me') {
      return json(res, 200, { userId: '10000001', nickname: 'Tester', defaultBuilder: 'plugin', locale: 'zh' })
    }
    if (req.method === 'GET' && path === '/api/chat-models') {
      return json(res, 200, { items: [{ id: 'auto', name: 'Auto', isDefault: true }, { id: 'step-5', name: 'Step 5' }, { id: 'deepseek-flash[1m]', name: 'DeepSeek V4.1 Flash' }] })
    }
    if (req.method === 'GET' && path === '/api/projects') {
      return json(res, 200, { projects: [...state.projects.values()].map((p) => ({ id: p.id, name: p.name, model: p.model, builderType: p.builderType, description: p.description })) })
    }
    if (req.method === 'POST' && path === '/api/projects') {
      if (state.createError) return json(res, state.createError, { error_code: state.createError, message: 'project rejected' })
      const project = { id: id('p'), name: body?.name, model: body?.model, builderType: body?.builderType, description: body?.description, sessions: new Map() }
      const first = { id: id('s'), title: '默认会话', branch: '', log: [], seq: 0, tokens: 0, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString() }
      project.sessions.set(first.id, first)
      state.projects.set(project.id, project)
      return json(res, 200, { project: { ...project, sessions: undefined }, connectorSetup: [], ...(body?.firstTurn ? { firstTurnId: id('t') } : {}) })
    }
    if ((m = /^\/api\/projects\/([^/]+)\/sessions$/.exec(path))) {
      const project = state.projects.get(m[1])
      if (!project) return json(res, 404, { error_code: 100404, message: 'project not found' })
      if (req.method === 'GET') {
        return json(res, 200, {
          sessions: [...project.sessions.values()].map((s) => ({ id: s.id, title: s.title, branch: s.branch, status: 'active', createdAt: s.createdAt, lastActiveAt: s.lastActiveAt })),
        })
      }
      if (req.method === 'POST') {
        const session = { id: id('s'), title: body?.title, branch: '', log: [], seq: 0, tokens: 0, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString() }
        project.sessions.set(session.id, session)
        return json(res, 200, { session: { id: session.id, title: session.title, branch: '' } })
      }
    }
    if ((m = /^\/api\/projects\/([^/]+)\/sessions\/([^/]+)$/.exec(path)) && req.method === 'DELETE') {
      const project = state.projects.get(m[1])
      if (!project || !project.sessions.has(m[2])) return json(res, 404, { error_code: 100404, message: 'session not found' })
      project.sessions.delete(m[2])
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end('{}')
    }
    return json(res, 404, { error_code: 100404, message: 'no such route: ' + path })
  })

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://local')
    if (url.pathname !== '/ws' || url.searchParams.get('client_type') !== 'Web' || state.wsDown || !cookieOk(req.headers.cookie)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nTrpc-Error-Msg: msg:unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n'))
    state.opened++
    const conn = { socket, projectId: undefined, buffer: Buffer.alloc(0) }
    state.sockets.add(conn)
    const feed = (chunk) => {
      conn.buffer = Buffer.concat([conn.buffer, chunk])
      for (;;) {
        const b = conn.buffer
        if (b.length < 2) return
        const opcode = b[0] & 0x0f
        const masked = (b[1] & 0x80) !== 0
        let len = b[1] & 0x7f
        let at = 2
        if (len === 126) {
          if (b.length < 4) return
          len = b.readUInt16BE(2)
          at = 4
        } else if (len === 127) {
          if (b.length < 10) return
          len = Number(b.readBigUInt64BE(2))
          at = 10
        }
        const mask = masked ? b.subarray(at, at + 4) : null
        if (masked) at += 4
        if (b.length < at + len) return
        const payload = Buffer.from(b.subarray(at, at + len))
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
        conn.buffer = b.subarray(at + len)
        if (opcode === 8) return socket.end(Buffer.from([0x88, 0x00]))
        if (opcode === 9) {
          socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]))
          continue
        }
        if (opcode !== 1) continue
        let frame
        try {
          frame = JSON.parse(payload.toString('utf8'))
        } catch {
          continue
        }
        onFrame(conn, frame)
      }
    }
    socket.on('data', feed)
    socket.on('close', () => state.sockets.delete(conn))
    socket.on('error', () => state.sockets.delete(conn))
  })

  const onFrame = (conn, frame) => {
    state.received.push(frame)
    if (frame.type === 'ping') return send(conn.socket, { type: 'pong' })
    if (frame.type === 'project.switch') {
      conn.projectId = frame.projectId
      const project = state.projects.get(frame.projectId)
      // As the service answers a project the account no longer has: no turn, no seq, no conversation.
      if (!project) {
        send(conn.socket, { type: 'turn.failed', projectId: frame.projectId, agentId: 'main', turnId: id('t'), payload: { turnFailed: { error: '项目已删除', errorCode: 'CORE_PROJECT_DELETED' } } })
        return send(conn.socket, { type: 'history.boundary', projectId: frame.projectId, payload: {} })
      }
      const resume = frame.payload?.projectSwitch?.resumeSeq ?? {}
      for (const session of project.sessions.values()) {
        for (const f of session.log) if (Number(f.seq) > Number(resume[session.id] ?? 0)) send(conn.socket, f)
      }
      return send(conn.socket, { type: 'history.boundary', projectId: frame.projectId, payload: {} })
    }
    if (frame.type === 'chat.interrupt') {
      state.interrupts.push(frame)
      return
    }
    if (frame.type === 'question.answer') {
      const { toolCallId, answer } = frame.payload?.questionAnswer ?? {}
      const turn = state.turns.find((t) => t.pending && `${t.turnId}-ask` === toolCallId)
      if (turn) {
        clearTimeout(turn.timer)
        const answer_ = turn.pending
        turn.pending = undefined
        answer_(answer)
      }
      return state.questions.push({ toolCallId, answer })
    }
    if (frame.type === 'chat.send') {
      // A message for what the account no longer has is refused at once, in a frame of no conversation.
      const gone = frame.sessionId && state.projects.get(frame.projectId) && !state.projects.get(frame.projectId).sessions.has(frame.sessionId)
      if (gone || !state.projects.get(frame.projectId)) {
        const refused = {
          type: 'turn.failed',
          projectId: frame.projectId,
          agentId: 'main',
          turnId: id('t'),
          payload: { turnFailed: gone ? { error: '会话不存在', errorCode: 'CORE_SITE_SESSION_NOT_FOUND' } : { error: '项目已删除', errorCode: 'CORE_PROJECT_DELETED' } },
        }
        send(conn.socket, refused)
        return send(conn.socket, refused)
      }
      return begin(conn, frame)
    }
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    state,
    origin: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    /** A project with one ordinary conversation, as the plugin's own `ensureProject` leaves it. */
    addProject(fields = {}) {
      const project = { id: id('p'), name: 'Magpie Step 5', model: 'step-5', builderType: 'plugin', description: '', sessions: new Map(), ...fields }
      const first = { id: id('s'), title: '默认会话', branch: '', log: [], seq: 0, tokens: 0, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString() }
      project.sessions.set(first.id, first)
      state.projects.set(project.id, project)
      return project
    },
    /** Adds `minutes` of idleness to every conversation's last activity. */
    idle(minutes) {
      const at = new Date(Date.now() - minutes * 60000).toISOString()
      for (const p of state.projects.values()) for (const s of p.sessions.values()) s.lastActiveAt = at
    },
    close: () =>
      new Promise((resolve) => {
        for (const s of state.sockets) s.socket.destroy()
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

/**
 * What a model would say back: the last thing asked, as the plugin words its prompts
 * (a plain question, or a transcript ending in one), else the message itself.
 */
function reply(text) {
  const head = '这是一次纯文字问答。'
  let body = text.startsWith(head) ? text.slice(text.indexOf('。 ') + 2) : text
  const transcript = /^根据以下对话回答最后一条用户消息。 (\[[\s\S]*\])$/.exec(body)
  if (transcript) {
    try {
      const last = JSON.parse(transcript[1]).findLast((m) => m.role === 'user' || m.role === 'tool')
      if (last) body = typeof last.content === 'string' ? last.content : JSON.stringify(last.content)
    } catch {}
  }
  return `回声：${body}`
}

/** One unmasked text frame. */
function textFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  let head
  if (payload.length < 126) head = Buffer.from([0x81, payload.length])
  else if (payload.length < 65536) head = Buffer.alloc(4)
  else head = Buffer.alloc(10)
  if (payload.length >= 126 && payload.length < 65536) {
    head[0] = 0x81
    head[1] = 126
    head.writeUInt16BE(payload.length, 2)
  } else if (payload.length >= 65536) {
    head[0] = 0x81
    head[1] = 127
    head.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  return Buffer.concat([head, payload])
}
