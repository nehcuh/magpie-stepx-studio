// The Chat Completions front end over the stand-in service: `node --test test/`
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { startFake, FAKE_TICKET } from './fake-studio.mjs'
import { StepStudio, StudioError } from '../lib/studio.js'
import { NOT_AGAIN, ONLINE_TEXT, PREFIX, RETRY_STOP, StudioChat, TAG, TIMEOUT_TEXT, TOO_LONG } from '../lib/openai.js'
import { BAD, BYTE_LIMIT, UNFIT, bytes, history, json } from '../lib/tools.js'

let fake
beforeEach(async () => {
  await fake?.close()
  fake = await startFake()
})
after(async () => void (await fake?.close()))

const setup = (opts = {}) => {
  const lines = []
  const chat = new StudioChat({ studio: new StepStudio({ ticket: FAKE_TICKET, origin: fake.origin, wsUrl: fake.wsUrl }), log: (l) => lines.push(l), ...opts })
  return { chat, lines }
}
const post = (chat, body, init = {}) =>
  chat.handle(fake.origin + '/v1/chat/completions', {
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json', authorization: 'Bearer placeholder' }),
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init,
  })
const ask = (content) => ({ model: 'step-5', messages: [{ role: 'user', content }] })
const done = async (chat, body) => (await post(chat, body)).json()
const sent = () => fake.state.received.filter((f) => f.type === 'chat.send')
const sessionsOf = (p) => [...p.sessions.values()]
const project = () => [...fake.state.projects.values()][0]
const eventsOf = (text) =>
  text
    .split('\n\n')
    .filter((e) => e.startsWith('data: '))
    .map((e) => e.slice(6))
const until = async (ok, ms = 3000) => {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error('gave up waiting')
    await delay(10)
  }
}
const TOOLS = [
  {
    type: 'function',
    function: { name: 'get_time', description: 'Tells the time', parameters: { type: 'object', properties: { tz: { type: 'string' } }, required: ['tz'], additionalProperties: false } },
  },
]
/** A turn whose answer is the JSON the tool-mode prompt asks for. */
const answers = (reply) => async (t) => {
  t.accept()
  const marker = /MP_[0-9a-f]{32}/.exec(t.text)[0]
  t.publish('message.append', { messageAppend: { messageId: `${t.turnId}-m2`, kind: 'text', delta: '我先查一下。' } })
  t.publish('message.append', { messageAppend: { messageId: `${t.turnId}-m3`, kind: 'text', delta: JSON.stringify({ request: marker, ...reply }) } })
  t.publish('turn.completed', { turnCompleted: { turnNo: 1, hasCodeChanges: false } })
}

test('GET /v1/models: the models', async () => {
  const res = await setup().chat.handle(fake.origin + '/v1/models', { method: 'GET' })
  assert.equal(res.status, 200)
  assert.deepEqual(
    (await res.json()).data.map((m) => [m.id, m.object]),
    [['step-5', 'model'], ['deepseek-flash[1m]', 'model'], ['auto', 'model']],
  )
})

test('a plain one-line question: a project and a conversation of the plugin’s own, then the message', async () => {
  const { chat, lines } = setup()
  const body = await done(chat, ask('现在几点'))
  assert.equal(body.object, 'chat.completion')
  assert.match(body.id, /^chatcmpl-[0-9a-f]{32}$/)
  assert.equal(body.model, 'step-5')
  assert.deepEqual(body.choices, [{ index: 0, message: { role: 'assistant', content: '回声：现在几点' }, finish_reason: 'stop' }])
  // What the service's tally says this turn read (the agent's prompt with the message), less the answer.
  assert.deepEqual(body.usage, { prompt_tokens: 29799, completion_tokens: 7, total_tokens: 29806 })
  const [made] = fake.state.bodies.filter((b) => b.method === 'POST' && b.path === '/api/projects')
  assert.equal(made.body.name, 'Magpie·S5')
  assert.equal(made.body.model, 'step-5')
  assert.equal(made.body.builderType, 'plugin')
  assert.equal(made.body.firstTurn, undefined, 'no turn is started by the project itself')
  assert.deepEqual(sessionsOf(project()).map((s) => s.title), ['默认会话', 'Magpie·现在几点'])
  const [message] = sent()
  assert.equal(message.payload.chatSend.text, PREFIX + '现在几点')
  assert.equal(message.userLocale, 'zh')
  assert.equal(message.sessionId, sessionsOf(project())[1].id)
  assert.equal(fake.state.interrupts.length, 0)
  assert.ok(lines.some((l) => l.includes('新会话')), 'a line said what happened')
})

test('a model named without its tail in brackets, as a gateway asks it, is the model with it', async () => {
  const { chat } = setup()
  const res = await post(chat, { model: 'deepseek-flash', messages: [{ role: 'user', content: '好' }] })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).model, 'deepseek-flash', 'the reply names it as it was asked')
  const [made] = fake.state.bodies.filter((b) => b.method === 'POST' && b.path === '/api/projects')
  assert.deepEqual([made.body.name, made.body.model], ['Magpie·DS', 'deepseek-flash[1m]'], 'the project is the service’s own model')
  // A tail on a model that has none is as good as gone; two models a tail apart tell none apart
  assert.equal((await done(chat, { ...ask('好'), model: 'step-5[1m]' })).model, 'step-5[1m]')
  chat.modelNames.set('x[200k]', 'X')
  chat.modelNames.set('x[1m]', 'X')
  const both = await post(chat, { ...ask('好'), model: 'x' })
  assert.equal(both.status, 400)
  assert.match((await both.json()).error.message, /没有这个模型：x。可用：.*x\[200k\]、x\[1m\]/)
})

test('a conversation goes as the transcript it is', async () => {
  const { chat } = setup()
  const messages = [{ role: 'system', content: '用中文回答' }, { role: 'user', content: '第一行\n第二行' }]
  assert.equal((await done(chat, { model: 'step-5', messages })).choices[0].finish_reason, 'stop')
  assert.equal(sent()[0].payload.chatSend.text, PREFIX + '根据以下对话回答最后一条用户消息。 ' + json(history(messages)))
})

test('tools: the answer read back as tool calls, the client’s results as the next question', async () => {
  const { chat } = setup()
  const messages = [{ role: 'user', content: '上海几点了？' }]
  fake.state.script = answers({ tool: 'get_time', arguments: { tz: 'Asia/Shanghai' } })
  const first = await done(chat, { model: 'step-5', messages, tools: TOOLS })
  assert.equal(first.choices[0].finish_reason, 'tool_calls')
  const [call] = first.choices[0].message.tool_calls
  assert.equal(first.choices[0].message.content, null)
  assert.match(call.id, /^call_[0-9a-f]{24}$/)
  assert.deepEqual(call.function, { name: 'get_time', arguments: '{"tz":"Asia/Shanghai"}' })
  // The client ran it and sends the result back: the same conversation, now with the answer.
  const round2 = [...messages, { role: 'assistant', content: null, tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: '15:30' }]
  fake.state.script = answers({ answer: '上海现在 15:30。' })
  const second = await done(chat, { model: 'step-5', messages: round2, tools: TOOLS })
  assert.deepEqual(second.choices[0], { index: 0, message: { role: 'assistant', content: '上海现在 15:30。' }, finish_reason: 'stop' })
  assert.equal(new Set(sent().map((f) => f.sessionId)).size, 1, 'both rounds in one conversation')
  assert.ok(sent()[1].payload.chatSend.text.includes(json(history(round2))), 'the second round carries the whole transcript')
})

test('an answer that is not what was asked for is refused, not forwarded', async () => {
  const res = await post(setup().chat, { ...ask('x'), tools: TOOLS }) // the stand-in answers in words
  assert.equal(res.status, 422)
  assert.equal((await res.json()).error.message, BAD)
  assert.equal(fake.state.interrupts.length, 0)
})

test('the marked answer is found under the agent’s own words, before or after it', async () => {
  const { chat } = setup()
  const marked = async (t) => {
    t.accept()
    const marker = /MP_[0-9a-f]{32}/.exec(t.text)[0]
    const line = JSON.stringify({ request: marker, tool: 'get_time', arguments: { tz: 'UTC' } })
    t.publish('message.append', { messageAppend: { messageId: `${t.turnId}-m2`, kind: 'text', delta: '我来查一下。' } })
    t.publish('message.append', { messageAppend: { messageId: `${t.turnId}-m3`, kind: 'text', delta: '结果是：\n```json\n' + line + '\n```\n以上。' } })
    t.publish('turn.completed', { turnCompleted: { turnNo: 1, hasCodeChanges: false } })
  }
  // The answer with a word of the agent's after it, in one message
  fake.state.script = marked
  const fenced = await done(chat, { ...ask('几点'), tools: TOOLS })
  assert.deepEqual(fenced.choices[0].message.tool_calls.map((c) => c.function), [{ name: 'get_time', arguments: '{"tz":"UTC"}' }])
  // The answer in one message, a word of the agent's in the next
  fake.state.script = async (t) => {
    t.accept()
    const marker = /MP_[0-9a-f]{32}/.exec(t.text)[0]
    t.publish('message.append', { messageAppend: { messageId: `${t.turnId}-m2`, kind: 'text', delta: JSON.stringify({ request: marker, answer: '正午。' }) } })
    t.publish('message.append', { messageAppend: { messageId: `${t.turnId}-m3`, kind: 'text', delta: '还有什么可以帮你？' } })
    t.publish('turn.completed', { turnCompleted: { turnNo: 1, hasCodeChanges: false } })
  }
  const after = await done(chat, { ...ask('再说'), tools: TOOLS })
  assert.equal(after.choices[0].message.content, '正午。')
})

test('streaming: a head at once, the answer whole at the end', async () => {
  const { chat } = setup()
  const res = await post(chat, { ...ask('流式'), stream: true })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /^text\/event-stream/)
  const events = eventsOf(await res.text())
  assert.equal(events.at(-1), '[DONE]')
  const chunks = events.slice(0, -1).map((e) => JSON.parse(e))
  assert.deepEqual(
    chunks.map((c) => c.choices[0].delta),
    [{ role: 'assistant', content: '' }, { content: '回声：流式' }, {}],
  )
  assert.deepEqual(
    chunks.map((c) => c.choices[0].finish_reason),
    [null, null, 'stop'],
  )
  assert.ok(chunks.every((c) => c.object === 'chat.completion.chunk' && c.id === chunks[0].id && c.model === 'step-5'))
  assert.equal(chunks.some((c) => c.usage), false, 'usage only to a client that asks for it')
  // Asked for, it comes as the last chunk, the way the API sends it
  const asked = eventsOf(await (await post(chat, { ...ask('流式'), stream: true, stream_options: { include_usage: true } })).text())
  assert.equal(asked.at(-1), '[DONE]')
  assert.deepEqual(JSON.parse(asked.at(-2)).usage, { prompt_tokens: 29801, completion_tokens: 5, total_tokens: 29806 })
  assert.equal(JSON.parse(asked.at(-2)).choices.length, 0)
  assert.equal(JSON.parse(asked.at(-3)).choices[0].finish_reason, 'stop')
})

test('streaming: tool calls as deltas, a slow turn keeps the line open with what is not an answer', async () => {
  const { chat } = setup()
  chat.keepaliveMs = 30
  fake.state.pause = 120
  const quick = answers({ tool: 'get_time', arguments: { tz: 'UTC' } })
  fake.state.script = async (t) => {
    t.accept()
    await t.delay(250)
    await quick(t)
  }
  const text = await (await post(chat, { ...ask('慢'), tools: TOOLS, stream: true })).text()
  assert.ok(text.includes(': waiting for Step Studio\n\ndata: '), 'said while waiting')
  const chunks = eventsOf(text)
    .filter((e) => e !== '[DONE]' && !e.includes('"delta":{}'))
    .map((e) => JSON.parse(e).choices[0].delta)
  // The agent's own narration before its answer is not sent: the answer is the last thing it says.
  assert.deepEqual(
    chunks.map((c) => c.tool_calls?.[0]?.function ?? c.content),
    ['', { name: 'get_time', arguments: '{"tz":"UTC"}' }],
  )
})

test('what the service refuses before the head is a status; after it, said in the stream', async () => {
  fake.state.createError = 400 // no project can be had
  const refused = await post(setup().chat, { ...ask('x'), stream: true })
  assert.equal(refused.status, 502)
  assert.equal((await refused.json()).error.type, 'api_error')

  fake.state.createError = 0
  fake.state.outcome = { failed: '服务开小差了' }
  const failed = await post(setup().chat, { ...ask('y'), stream: true })
  assert.equal(failed.status, 200)
  const events = eventsOf(await failed.text())
  assert.ok(events.some((e) => e.includes('"message":"Step Studio 本轮失败：服务开小差了"')), events.join(' | '))
  assert.equal(events.at(-1), '[DONE]')
  // The same failure without streaming is the status
  const plain = await post(setup().chat, ask('z'))
  assert.equal(plain.status, 502)
  assert.equal((await plain.json()).error.message, 'Step Studio 本轮失败：服务开小差了')
})

test('what the service says of a failure, as a status', async () => {
  const { chat } = setup()
  const of = (error, payload, extra = {}) => {
    const r = chat.translate(new StudioError(error, { frame: { type: 'turn.failed', payload }, ...extra }))
    return [r.status, r.type, r.signIn ?? null, r.message]
  }
  const failed = (error, errorCode) => ({ turnFailed: { error, errorCode } })
  // A limit of the account's: 429, which a gateway rests on
  assert.deepEqual(of('积分不足', failed('积分不足', 'CORE_CREDIT_QUOTA_EXCEEDED')), [429, 'rate_limit_error', null, 'Step Studio 本轮失败：积分不足'])
  assert.deepEqual(of('额度不足', failed('额度不足')), [429, 'rate_limit_error', null, 'Step Studio 本轮失败：额度不足'])
  // The request itself at fault: 422, which no gateway asks again
  assert.deepEqual(of('内容过长', failed('内容过长', 'CORE_MODEL_TOO_LONG')), [422, 'api_error', null, 'Step Studio 本轮失败：内容过长'])
  assert.deepEqual(of('输入内容未通过审核', failed('输入内容未通过审核', 'CORE_CONTENT_REVIEW_INPUT_BLOCKED')), [422, 'api_error', null, 'Step Studio 本轮失败：输入内容未通过审核'])
  // A message too big for the service's review, refused before the turn began (seen on one of 1083578 bytes)
  assert.deepEqual(of('内容超过审核大小限制', failed('内容超过审核大小限制', 'CORE_CONTENT_REVIEW_TOO_LARGE')), [422, 'api_error', null, 'Step Studio 本轮失败：内容超过审核大小限制'])
  assert.deepEqual(chat.translate(new StudioError('内容超过审核大小限制', { frame: { type: 'turn.failed', payload: failed('内容超过审核大小限制', 'CORE_CONTENT_REVIEW_TOO_LARGE') }, refused: true })).status, 422)
  // The login
  assert.deepEqual(of('未登录', failed('未登录', 'CORE_UNAUTHORIZED')), [401, 'authentication_error', 'expired', 'Step Studio 本轮失败：未登录'])
  // A passing fault, or a conversation gone stale (made anew on the next try): 502, worth another try
  assert.deepEqual(of('模型服务超时', failed('模型服务超时', 'CORE_MODEL_SERVICE_TIMEOUT')), [502, 'api_error', null, 'Step Studio 本轮失败：模型服务超时'])
  assert.deepEqual(of('会话不存在', failed('会话不存在', 'CORE_SITE_SESSION_NOT_FOUND')), [502, 'api_error', null, 'Step Studio 本轮失败：会话不存在'])
  assert.deepEqual(of('服务开小差了', undefined), [502, 'api_error', null, 'Step Studio 本轮失败：服务开小差了'])
  // A turn that began and failed in the agent (seen on a message of 1048500 bytes): worth another try, elsewhere
  assert.deepEqual(of('本轮执行失败（服务暂时不可用）。文件改动已保存，请稍后重新发送。', failed('本轮执行失败（服务暂时不可用）。文件改动已保存，请稍后重新发送。', 'CORE_TURN_SDK_FAILED')), [502, 'api_error', null, 'Step Studio 本轮失败：本轮执行失败（服务暂时不可用）。文件改动已保存，请稍后重新发送。'])
  // A message the service would not take at all
  assert.deepEqual(chat.translate(new StudioError('请求过于频繁', { frame: { type: 'error', payload: { error: '请求过于频繁' } }, refused: true })).status, 429)
})

test('a limit is the service’s answer for a while: the same message is not carried there again at once', async () => {
  let clock = Date.now()
  const { chat } = setup({ now: () => clock })
  fake.state.outcome = { failed: '额度不足', code: 'CORE_CREDIT_QUOTA_EXCEEDED' }
  const first = await post(chat, ask('一'))
  assert.equal(first.status, 429)
  assert.equal(sent().length, 1)
  // A gateway's asking again (seven or eight times over) reaches the service as none
  const again = await post(chat, ask('一'))
  assert.equal(again.status, 429)
  assert.equal((await again.json()).error.message, 'Step Studio 本轮失败：额度不足' + NOT_AGAIN)
  const streamed = await post(chat, { ...ask('一'), stream: true })
  assert.equal(streamed.status, 429, 'a status still, said before the head')
  assert.equal(sent().length, 1)
  // Another message is asked: the limit may be its own
  assert.equal((await post(chat, ask('二'))).status, 429)
  assert.equal(sent().length, 2)
  // Once the minute has passed, asked again
  clock += 61e3
  assert.equal((await post(chat, ask('一'))).status, 429)
  assert.equal(sent().length, 3)
  assert.equal((await post(chat, ask('一'))).status, 429)
  assert.equal(sent().length, 3, 'and held again from that failure')
})

test('a fault gets one more try, in a conversation newly made; then the message is left alone', async () => {
  let clock = Date.now()
  const { chat } = setup({ now: () => clock })
  fake.state.outcome = { failed: '模型服务超时', code: 'CORE_MODEL_SERVICE_TIMEOUT' }
  assert.equal((await post(chat, ask('慢'))).status, 502)
  assert.equal(sent().length, 1)
  // What the gateway asks again is tried once more, elsewhere: the fault may have been the conversation's
  assert.equal((await post(chat, ask('慢'))).status, 502)
  assert.equal(sent().length, 2)
  assert.equal(new Set(sent().map((f) => f.sessionId)).size, 2)
  const third = await post(chat, ask('慢'))
  assert.equal(third.status, 502)
  assert.match((await third.json()).error.message, /模型服务超时.*没有再发送/)
  assert.equal(sent().length, 2, 'not a third turn')
  // Another message is not tarred with it
  assert.equal((await post(chat, ask('别的'))).status, 502)
  assert.equal(sent().length, 3)
  // The service came round: asked again after the minute, and answered
  fake.state.outcome = null
  clock += 61e3
  assert.equal((await done(chat, ask('慢'))).choices[0].finish_reason, 'stop')
  assert.equal(sent().length, 4)
  // A request at fault is the service's to refuse each time, at no turn of its own
  clock += 61e3
  fake.state.outcome = { failed: '内容过长', code: 'CORE_MODEL_TOO_LONG' }
  for (let i = 0; i < 3; i++) assert.equal((await post(chat, ask('长'))).status, 422)
  assert.equal(sent().length, 7)
})

test('a message the service will not start a turn with leaves no empty conversation behind, and stops nothing', async () => {
  const { chat } = setup()
  const refusal = { type: 'turn.failed', agentId: 'main', payload: { turnFailed: { error: '请求过于频繁', errorCode: 'CORE_MCP_RELAY_RATE_LIMITED' } } }
  fake.state.script = async (t) => {
    // As the service refuses: no conversation named, twice, and no turn starts
    t.send({ ...refusal, projectId: t.projectId, turnId: t.turnId })
    t.send({ ...refusal, projectId: t.projectId, turnId: t.turnId })
  }
  const res = await post(chat, ask('快'))
  assert.equal(res.status, 429)
  assert.equal((await res.json()).error.message, 'Step Studio 本轮失败：请求过于频繁')
  assert.deepEqual(fake.state.interrupts, [], 'nothing had started')
  await until(() => fake.state.bodies.filter((b) => b.method === 'DELETE').length === 1)
  assert.deepEqual(sessionsOf(project()).map((s) => s.title), ['默认会话'], 'the conversation opened for it is gone')
  assert.equal((await post(chat, ask('快'))).status, 429)
  assert.equal(sent().length, 1, 'not carried there again')
})

test('a login the service no longer takes is 401', async () => {
  const chat = new StudioChat({ studio: new StepStudio({ ticket: 'stale', origin: fake.origin, wsUrl: fake.wsUrl }) })
  const res = await post(chat, ask('x'))
  assert.equal(res.status, 401)
  assert.equal((await res.json()).error.type, 'authentication_error')
})

test('a request that continues a conversation goes to that conversation, the whole prompt with it', async () => {
  const { chat } = setup()
  await done(chat, ask('你好'))
  const next = [{ role: 'user', content: '你好' }, { role: 'assistant', content: '回声：你好' }, { role: 'user', content: '再见' }]
  assert.equal((await done(chat, { model: 'step-5', messages: next })).choices[0].message.content, '回声：再见')
  assert.deepEqual(sessionsOf(project()).map((s) => s.title), ['默认会话', 'Magpie·你好'])
  assert.equal(sent().length, 2)
  assert.equal(sent()[0].sessionId, sent()[1].sessionId)
  assert.equal(sent()[1].payload.chatSend.text, PREFIX + '根据以下对话回答最后一条用户消息。 ' + json(history(next)))
  // The tally counts each turn's reading of the whole conversation again: the second turn's usage is its own, not the sum.
  const third = await done(chat, { model: 'step-5', messages: [...next, { role: 'assistant', content: '回声：再见' }, { role: 'user', content: '还好吗' }] })
  assert.deepEqual(third.usage, { prompt_tokens: 29800, completion_tokens: 6, total_tokens: 29806 })
  assert.equal(sent().length, 3)
  assert.equal(new Set(sent().map((f) => f.sessionId)).size, 1, 'all three in one conversation')
  // Another conversation is another conversation
  await done(chat, ask('别的事'))
  assert.deepEqual(sessionsOf(project()).map((s) => s.title), ['默认会话', 'Magpie·你好', 'Magpie·别的事'])
})

test('a kept conversation is let go after a while', async () => {
  let clock = Date.now()
  const { chat } = setup({ now: () => clock })
  chat.limits.TURNS = 1
  await done(chat, ask('一'))
  const on = [{ role: 'user', content: '一' }, { role: 'assistant', content: '回声：一' }, { role: 'user', content: '二' }]
  await done(chat, { model: 'step-5', messages: on })
  assert.equal(new Set(sent().map((f) => f.sessionId)).size, 2, 'after its turn limit')
  chat.limits.TURNS = 8
  clock += 7 * 3600e3
  await done(chat, { model: 'step-5', messages: [...on, { role: 'assistant', content: '回声：二' }, { role: 'user', content: '三' }] })
  assert.equal(new Set(sent().map((f) => f.sessionId)).size, 3, 'once it has sat unused')
})

test('a conversation is let go of before a turn might pass what the service lets it read in all', async () => {
  const { chat } = setup()
  // The service's budget for a conversation being small: two turns of the agent's 29.8K prompt leave no room for a third.
  chat.limits.BUDGET = 70000
  const next = [{ role: 'user', content: '一' }, { role: 'assistant', content: '回声：一' }, { role: 'user', content: '二' }]
  await done(chat, ask('一'))
  const second = await done(chat, { model: 'step-5', messages: next })
  assert.equal(second.usage.total_tokens, 29806, 'the second turn reports its own reading, not the conversation’s tally')
  assert.equal([...chat.talks.values()].find((t) => t.count === 2).context, 59612, 'which the conversation keeps')
  const again = [...next, { role: 'assistant', content: '回声：二' }, { role: 'user', content: '三' }]
  const third = await done(chat, { model: 'step-5', messages: again })
  assert.equal(third.usage.total_tokens, 29806, 'a new conversation, its tally from nothing')
  assert.equal(new Set(sent().map((f) => f.sessionId)).size, 2)
})

test('a conversation per request when asked, each deleted after', async () => {
  const { chat } = setup({ option: (key) => key === 'ephemeral' })
  await done(chat, ask('一'))
  await done(chat, { model: 'step-5', messages: [{ role: 'user', content: '一' }, { role: 'assistant', content: '回声：一' }, { role: 'user', content: '二' }] })
  assert.equal(new Set(sent().map((f) => f.sessionId)).size, 2)
  await until(() => fake.state.bodies.filter((b) => b.method === 'DELETE').length === 2)
  const [first] = sessionsOf(project())
  assert.equal(first.title, '默认会话', 'left as it was')
})

test('only the plugin’s own idle conversations are swept, at most a quarter-hourly', async () => {
  let clock = Date.now()
  const project_ = fake.addProject({ name: 'Magpie·S5' })
  const add = (id, title) => project_.sessions.set(id, { id, title, branch: '', log: [], seq: 0, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString() })
  add('s_old', TAG + '旧问题')
  add('s_new', TAG + '新问题')
  add('s_theirs', '手写的会话')
  fake.idle(25 * 60)
  project_.sessions.get('s_new').lastActiveAt = new Date().toISOString()
  const { chat } = setup({ option: (key) => key === 'cleanSessions', now: () => clock })
  const swept = () => fake.state.bodies.filter((b) => b.method === 'DELETE').map((b) => b.path)
  await done(chat, ask('扫一'))
  assert.deepEqual(swept(), ['/api/projects/' + project_.id + '/sessions/s_old'])
  assert.equal(project_.sessions.has('s_old'), false)
  assert.equal(project_.sessions.has('s_new'), true)
  assert.equal(project_.sessions.has('s_theirs'), true)

  add('s_old2', TAG + '更旧的问题')
  fake.idle(25 * 60)
  project_.sessions.get('s_new').lastActiveAt = new Date().toISOString()
  await done(chat, ask('扫二'))
  assert.equal(swept().length, 1, 'not again within a quarter-hour')
  clock += 16 * 60e3
  await done(chat, ask('扫三'))
  assert.equal(swept().length, 2)
  for (const id of ['s_new', 's_theirs']) assert.ok(project_.sessions.has(id), id)
  assert.equal(project_.sessions.size, 6, 'itself, the two kept, and the three the requests opened')
  assert.equal(fake.state.projects.size, 1, 'the project found by name is the one used')
})

test('the client’s helper calls are answered here, without a turn', async () => {
  const { chat } = setup({ option: (key) => key === 'localAux' })
  const online = await done(chat, { model: 'step-5', max_tokens: 5, messages: [{ role: 'user', content: 'Reply OK' }] })
  assert.equal(online.choices[0].message.content, ONLINE_TEXT)
  // Asked as a stream (as a gateway asks every request): answered as one
  const live = await post(chat, { model: 'step-5', max_tokens: 5, stream: true, messages: [{ role: 'user', content: 'Reply OK' }] })
  assert.match(live.headers.get('content-type'), /^text\/event-stream/)
  const kept = eventsOf(await live.text())
  assert.equal(kept.at(-1), '[DONE]')
  assert.deepEqual(
    kept.slice(0, -1).map((e) => JSON.parse(e).choices[0].delta),
    [{ role: 'assistant', content: '' }, { content: ONLINE_TEXT }, {}],
  )
  const title = await done(chat, {
    model: 'step-5',
    max_tokens: 20,
    messages: [
      { role: 'system', content: '根据以下对话内容，生成一个极其简短的标题（不超过10个字），直接输出标题文本，不要加任何解释、引号或前缀。' },
      { role: 'user', content: '用户: 帮我看看这个报错\nAI: 好的' },
    ],
  })
  assert.equal(title.choices[0].message.content, '帮我看看这个报错')
  const fleet = await done(chat, {
    model: 'step-5',
    messages: [
      { role: 'system', content: 'FLEET DISPATCH CRITERIA (advisory)\nReturn JSON only: {"suggest":false}\nYou only assess; never execute or approve anything.' },
      { role: 'user', content: '<untrusted-fleetassessmenttask source="tool">\n打开某个页面\n</untrusted-fleetassessmenttask>' },
    ],
  })
  assert.equal(fleet.choices[0].message.content, '{"suggest":false}')
  assert.equal(sent().length, 0)
  assert.equal(fake.state.projects.size, 0)
  // The same words with the switch off are a question like any other.
  await done(setup().chat, { model: 'step-5', max_tokens: 5, messages: [{ role: 'user', content: 'Reply OK' }] })
  assert.equal(sent().length, 1)
})

test('what cannot be asked is 400, before anything is sent', async () => {
  const { chat } = setup()
  const bad = async (body, why) => {
    const res = await post(chat, body)
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80))
    assert.ok((await res.json()).error.message.includes(why))
  }
  await bad({ model: 'nope', messages: [{ role: 'user', content: 'x' }] }, '没有这个模型')
  await bad({ ...ask('x'), n: 2 }, 'n = 1')
  await bad({ model: 'step-5', messages: 'x' }, 'Chat Completions')
  await bad({ ...ask('x'), functions: [{ name: 'f' }] }, 'tools')
  await bad({ ...ask('x'), modalities: ['text', 'image'] }, '文字')
  await bad('not json', '无法读取消息')
  // A client's retry of this plugin's own error is not a question
  await bad(
    {
      model: 'step-5',
      messages: [{ role: 'user', content: '原问题' }, { role: 'assistant', content: '回答' }, { role: 'user', content: `Error occurred: ${TIMEOUT_TEXT}. Please try a different approach.` }],
    },
    '自动重试已停止',
  )
  assert.equal(RETRY_STOP.includes('自动重试已停止'), true)
  // As is a retry of what is said of a catalog that could not be fitted, in this release's words and in the previous one's
  for (const said of [UNFIT + '918936/720000 字节，含 20000 个工具）。请缩短历史或减少工具。', '精简后仍超过网页长度上限（120000/100000，含 5000 个工具）。请缩短历史或减少工具。']) {
    await bad(
      {
        model: 'step-5',
        messages: [{ role: 'user', content: '原问题' }, { role: 'assistant', content: '回答' }, { role: 'user', content: `Error occurred: ${said}. Please try a different approach.` }],
      },
      '自动重试已停止',
    )
  }
  assert.equal(sent().length, 0)
})

test('a message longer than the service takes in one is refused before anything is made for it', async () => {
  const { chat } = setup()
  const over = await post(chat, ask('字'.repeat(300000)))
  assert.equal(over.status, 400)
  assert.equal((await over.json()).error.message, TOO_LONG)
  assert.equal(fake.state.projects.size, 0, 'no project made')
  assert.equal(sent().length, 0)
  // Measured in bytes of UTF-8: fewer characters than what goes below, more bytes
  assert.ok(300000 < BYTE_LIMIT - bytes(PREFIX))
  assert.equal((await post(chat, ask('a'.repeat(BYTE_LIMIT - bytes(PREFIX) + 1)))).status, 400)
  // At the limit itself (the plugin's own prefix counted) it goes, in either language
  const room = BYTE_LIMIT - bytes(PREFIX)
  for (const [unit, text] of [
    ['a', 'a'.repeat(room)],
    ['字', '字'.repeat(Math.floor(room / 3)) + 'a'.repeat(room % 3)],
  ]) {
    assert.equal(bytes(PREFIX + text), BYTE_LIMIT, unit)
    const edge = await done(chat, ask(text))
    assert.equal(edge.choices[0].message.content, '回声：' + text)
    assert.equal(bytes(sent().at(-1).payload.chatSend.text), BYTE_LIMIT)
  }
  assert.equal(fake.state.projects.size, 1, 'both went to the one project the plugin keeps')
})

test('one request too many is 429, not a queue', async () => {
  fake.state.pause = 60
  const { chat } = setup({ limit: 1 })
  const first = post(chat, ask('先'))
  const second = await post(chat, ask('后'))
  assert.equal(second.status, 429)
  assert.equal((await first).status, 200)
})

test('a stream the client stops reading is a turn stopped in Studio', async () => {
  fake.state.pause = 80
  const res = await post(setup().chat, { ...ask('停'), stream: true })
  const reader = res.body.getReader()
  await reader.read()
  await reader.cancel()
  await until(() => fake.state.interrupts.length > 0)
  assert.equal(fake.state.interrupts[0].type, 'chat.interrupt')
})

test('a Request as the input, and a path that is not one', async () => {
  const { chat } = setup()
  const res = await chat.handle(new Request(fake.origin + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ask('直接')) }))
  assert.equal((await res.json()).choices[0].message.content, '回声：直接')
  assert.equal((await chat.handle(fake.origin + '/v1/embeddings', { method: 'POST', body: '{}' })).status, 404)
})

test('a project the account no longer has is made again', async () => {
  const { chat } = setup()
  await done(chat, ask('一'))
  const made = project()
  fake.state.projects.delete(made.id) // deleted in Studio's own page meanwhile
  const res = await post(chat, ask('二'))
  assert.equal(res.status, 502, 'said, once: the conversation it went to is gone')
  assert.match((await res.json()).error.message, /重新创建/)
  assert.equal(sent().length, 1, 'no message was sent to it')
  assert.equal((await done(chat, ask('三'))).choices[0].finish_reason, 'stop')
  assert.notEqual(project().id, made.id)
  assert.deepEqual(sessionsOf(project()).map((s) => s.title), ['默认会话', 'Magpie·三'])
})

test('a conversation deleted in Studio meanwhile: refused at once, let go of, another opened', async () => {
  const { chat } = setup()
  await done(chat, ask('一'))
  const mine = sessionsOf(project()).find((s) => s.title === TAG + '一')
  project().sessions.delete(mine.id)
  const next = [{ role: 'user', content: '一' }, { role: 'assistant', content: '回声：一' }, { role: 'user', content: '二' }]
  const res = await post(chat, { model: 'step-5', messages: next })
  assert.equal(res.status, 502)
  assert.equal((await res.json()).error.message, 'Step Studio 本轮失败：会话不存在')
  // Nothing had started, so nothing was stopped; the next request knows nothing of the old conversation.
  assert.deepEqual(fake.state.interrupts, [])
  const again = await done(chat, { model: 'step-5', messages: next })
  assert.equal(again.choices[0].message.content, '回声：二')
  assert.notEqual(sent().at(-1).sessionId, mine.id)
  // The new conversation takes its title from the conversation as the client sends it.
  assert.deepEqual(sessionsOf(project()).map((s) => s.title), ['默认会话', 'Magpie·一'])
})
