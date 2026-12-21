// The transport against the stand-in service: `node --test test/`
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { startFake, FAKE_TICKET } from './fake-studio.mjs'
import { StepStudio, StudioError, parseTicket } from '../lib/studio.js'

let fake
beforeEach(async () => {
  await fake?.close()
  fake = await startFake()
})
after(async () => void (await fake?.close()))

const client = (opts = {}) => new StepStudio({ ticket: FAKE_TICKET, origin: fake.origin, wsUrl: fake.wsUrl, ...opts })
/** A turn with the waits cut short: the paths that follow a silence are what the tests are after. */
const fast = { ackMs: 300, resyncMs: 120, pollMs: 40, settleMs: 10 }
const run = async (opts) => {
  const frames = []
  for await (const f of client().turn({ ...fast, ...opts })) frames.push(f)
  return frames
}
const answer = (frames) =>
  frames
    .filter((f) => f.type === 'message.append' && f.payload.messageAppend.kind === 'text')
    .map((f) => f.payload.messageAppend.delta)
    .join('')
const until = async (ok, ms = 3000) => {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error('gave up waiting')
    await delay(10)
  }
}

test('the credential: a bare ticket, its pair, or a whole Cookie header', () => {
  assert.equal(parseTicket(' abc '), 'abc')
  assert.equal(parseTicket('_uticket=abc'), 'abc')
  assert.equal(parseTicket('a=1; _uticket=abc; b=2'), 'abc')
  assert.throws(() => parseTicket('a=1; b=2'), StudioError)
  assert.throws(() => parseTicket('  '), StudioError)
})

test('REST: the account with the right ticket, "signed out" with another', async () => {
  assert.equal((await client().me()).nickname, 'Tester')
  await assert.rejects(client({ ticket: 'wrong' }).me(), (e) => e instanceof StudioError && e.status === 401 && e.signIn === 'expired')
})

test('REST: a project and its conversations', async () => {
  const s = client()
  const { project } = await s.createProject({ name: 'Magpie Step 5' })
  assert.equal(project.model, 'step-5')
  assert.equal(project.builderType, 'plugin')
  assert.equal((await s.listSessions(project.id)).sessions.length, 1)
  const { session } = await s.createSession(project.id, 'Magpie·test')
  assert.equal(session.title, 'Magpie·test')
  assert.equal((await s.listSessions(project.id)).sessions.length, 2)
  await s.deleteSession(project.id, session.id)
  assert.equal((await s.listSessions(project.id)).sessions.length, 1)
  await assert.rejects(s.deleteSession(project.id, 's_none'), (e) => e.status === 404)
})

test('a turn: its frames in order, each once', async () => {
  const p = fake.addProject()
  const frames = await run({ projectId: p.id, text: '你好' })
  assert.deepEqual(
    frames.map((f) => [f.type, f.payload.messageAppend?.kind ?? '']),
    [
      ['ack', ''], // the service's receipt, once the echo has named the turn
      ['chat.queued', ''],
      ['turn.progress', ''],
      ['message.append', 'thinking'],
      ['message.append', 'text'],
      ['context.update', ''],
      ['turn.completed', ''],
    ],
  )
  assert.equal(answer(frames), '回声：你好')
  const { received, interrupts, opened } = fake.state
  assert.equal(received[0].type, 'project.switch')
  assert.deepEqual(
    received.filter((f) => f.type === 'chat.send'),
    [{ type: 'chat.send', projectId: p.id, payload: { chatSend: { text: '你好' } }, userLocale: 'zh' }],
  )
  assert.deepEqual(interrupts, [])
  assert.equal(opened, 1)
})

test('a turn in a named conversation addresses it alone', async () => {
  const p = fake.addProject()
  const { session } = await client().createSession(p.id, 'Magpie·one')
  const frames = await run({ projectId: p.id, sessionId: session.id, text: '那边' })
  assert.equal(answer(frames), '回声：那边')
  assert.equal(fake.state.received.find((f) => f.type === 'chat.send').sessionId, session.id)
  assert.ok(frames.every((f) => f.sessionId === session.id))
})

test('a live feed that goes silent: the log is read again, nothing arrives twice', async () => {
  const p = fake.addProject()
  fake.state.live = 2
  const frames = await run({ projectId: p.id, text: '慢' })
  assert.equal(answer(frames), '回声：慢')
  assert.equal(frames.at(-1).type, 'turn.completed')
  assert.equal(new Set(frames.map((f) => f.seq ?? `log:${f.logSeq}`)).size, frames.length)
  assert.ok(fake.state.opened >= 2, 'a new socket was opened')
  assert.deepEqual(fake.state.interrupts, [])
})

test('a feed that never starts: everything by replay', async () => {
  const p = fake.addProject()
  fake.state.live = 'none'
  const frames = await run({ projectId: p.id, text: '哑' })
  assert.equal(answer(frames), '回声：哑')
  assert.equal(frames.at(-1).type, 'turn.completed')
})

test('the socket dropping mid-turn: a new one finishes the turn', async () => {
  const p = fake.addProject()
  fake.state.drop = 2
  const frames = await run({ projectId: p.id, text: '断' })
  assert.equal(answer(frames), '回声：断')
  assert.equal(frames.at(-1).type, 'turn.completed')
  assert.ok(fake.state.opened >= 2)
  assert.deepEqual(fake.state.interrupts, [])
})

test('no receipt in time: the service owning up late is still the turn', async () => {
  const p = fake.addProject()
  fake.state.script = async (t) => {
    await t.delay(450)
    t.publish('message.append', { messageAppend: { messageId: `ut_${t.turnId}`, kind: 'user', delta: t.text } })
    t.publish('chat.queued', { chatQueued: {} })
    t.publish('message.append', { messageAppend: { messageId: `${t.turnId}-m2`, kind: 'text', delta: '迟到的回执' } })
    t.publish('turn.completed', { turnCompleted: { turnNo: 1, hasCodeChanges: false } })
  }
  const frames = await run({ projectId: p.id, text: '迟到' })
  assert.equal(answer(frames), '迟到的回执')
  assert.equal(fake.state.turns.length, 1, 'the message was sent once')
})

test('aborting: the turn is stopped in its conversation', async () => {
  const p = fake.addProject()
  fake.state.pause = 80
  const ctl = new AbortController()
  const turn = client().turn({ ...fast, projectId: p.id, text: '停', signal: ctl.signal })
  const drain = async () => {
    for (;;) if ((await turn.next()).done) return
  }
  const stopped = drain()
  await until(() => fake.state.turns.length === 1)
  await delay(150)
  ctl.abort()
  await assert.rejects(stopped, (e) => e.name === 'AbortError')
  await until(() => fake.state.interrupts.length > 0)
  assert.deepEqual(
    fake.state.interrupts.map((f) => [f.type, f.projectId, f.sessionId]),
    [['chat.interrupt', p.id, undefined]],
  )
})

test('a question from the agent is answered once, with the skip the page sends', async () => {
  const p = fake.addProject()
  fake.state.ask = true
  const frames = await run({ projectId: p.id, text: '问' })
  const asked = frames.find((f) => f.type === 'tool.use').payload.toolUse.toolCallId
  assert.deepEqual(fake.state.questions, [{ toolCallId: asked, answer: '跳过' }])
  assert.equal(frames.at(-1).type, 'turn.completed')
})

test('a failed turn: the service\'s reason, and nothing to stop afterwards', async () => {
  fake.state.outcome = { failed: '额度不足' }
  await assert.rejects(run({ projectId: fake.addProject().id, text: 'x' }), (e) => e instanceof StudioError && e.message.includes('额度不足'))
  assert.deepEqual(fake.state.interrupts, [])
})

test('a refused handshake: said whether it is the login or the service', async () => {
  const p = fake.addProject()
  const attempt = (c) => c.turn({ ...fast, ackMs: 200, projectId: p.id, text: 'x' }).next()
  await assert.rejects(attempt(client({ ticket: 'wrong' })), (e) => e.signIn === 'expired')
  fake.state.wsDown = true
  await assert.rejects(attempt(client()), (e) => e.handshake === true && !e.signIn)
})

test('a turn the service already started is listened to, not sent again', async () => {
  const p = fake.addProject()
  let turnId
  fake.state.script = async (t) => {
    turnId = t.turnId
    t.publish('message.append', { messageAppend: { messageId: `ut_${t.turnId}`, kind: 'user', delta: t.text } })
    t.publish('message.append', { messageAppend: { messageId: `${t.turnId}-m2`, kind: 'text', delta: '首轮' } })
    t.publish('turn.completed', { turnCompleted: { turnNo: 1, hasCodeChanges: false } })
  }
  // The first turn starts by a message, the second only listens: the log it replays is that first turn's.
  await run({ projectId: p.id, text: '起' })
  const frames = await run({ projectId: p.id, turnId })
  assert.equal(answer(frames), '首轮')
  assert.equal(fake.state.received.filter((f) => f.type === 'chat.send').length, 1)
})

test('a project the account no longer has: said at the switch, as 404, before any message is sent', async () => {
  await assert.rejects(run({ projectId: 'p_gone', text: 'x' }), (e) => e instanceof StudioError && e.status === 404 && e.message === '项目已删除')
  assert.equal(fake.state.received.filter((f) => f.type === 'chat.send').length, 0)
  assert.deepEqual(fake.state.interrupts, [])
})

test('a conversation the account no longer has: the message is refused at once, and nothing is left to stop', async () => {
  const p = fake.addProject()
  // The service's own waits: were the refusal not read, this would sit out its half-minute for a receipt.
  await assert.rejects(
    client().turn({ projectId: p.id, sessionId: 's_gone', text: 'x' }).next(),
    (e) => e instanceof StudioError && e.message === '会话不存在' && e.frame?.type === 'turn.failed' && e.refused === true,
  )
  assert.equal(fake.state.turns.length, 0)
  assert.deepEqual(fake.state.interrupts, [])
})

test('a closed socket ends its reader cleanly', async () => {
  const socket = await client().openSocket()
  socket.close()
  const frames = []
  for await (const f of socket.frames()) frames.push(f)
  assert.deepEqual(frames, [])
})
