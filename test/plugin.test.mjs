// The plugin as magpie loads it: `node --test test/`
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startFake, FAKE_TICKET } from './fake-studio.mjs'
import { BYTE_LIMIT } from '../lib/tools.js'

let fake
let plugin
let cfg
const lines = []
const chosen = {} // what the user set a switch to
const error = console.error
const body = (messages) => JSON.stringify({ model: 'step-5', messages })
const call = (fetch, init) => fetch('https://studio.stepx.com/v1/chat/completions', { method: 'POST', headers: new Headers({ 'content-type': 'application/json' }), ...init })
const key = async (ticket) => (await plugin.auth.loader(async () => ({ type: 'api', key: ticket }))).fetch
const sessions = () => [...fake.state.projects.values()].flatMap((p) => [...p.sessions.values()].map((s) => s.title))

before(async () => {
  fake = await startFake()
  // Where the plugin talks to: the stand-in service instead of Step Studio.
  process.env.STEPX_STUDIO_ORIGIN = fake.origin
  process.env.STEPX_STUDIO_WS = fake.wsUrl
  const { StepStudioDirect } = await import('../index.mjs')
  console.error = (line) => lines.push(String(line))
  plugin = await StepStudioDirect({
    magpie: {
      // As magpie does: the user's value, else the plugin's default, for each key the plugin declares.
      option: (provider, k) => provider === 'stepx-studio' && (chosen[k] ?? plugin.auth.options.find((o) => o.key === k)?.default) === true,
    },
  })
  cfg = { provider: {} }
  await plugin.config(cfg)
  await plugin.config(cfg) // as a host that asks twice
})

after(async () => {
  console.error = error
  await fake?.close()
})

test('what magpie is told of the provider and its models', async () => {
  assert.equal(plugin.provider.id, 'stepx-studio')
  assert.equal(plugin.auth.provider, 'stepx-studio')
  const p = cfg.provider['stepx-studio']
  assert.deepEqual(
    [p.name, p.npm, p.api],
    ['Step Studio 直连', '@ai-sdk/openai-compatible', 'https://studio.stepx.com/v1'],
  )
  assert.deepEqual(Object.keys(p.models), ['step-5', 'deepseek-flash[1m]', 'auto'])
  assert.equal(p.models['step-5'].name, 'Step 5')
  assert.deepEqual(p.models.auto, {
    name: 'Auto',
    tool_call: true,
    reasoning: false,
    attachment: false,
    modalities: { input: ['text'], output: ['text'] },
    limit: { context: 160000, output: 8192 },
    cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  })
  // What is said of a model's size is no more than one message may hold: BYTE_LIMIT bytes read as about four bytes a token
  assert.ok(p.models.auto.limit.context * 4 <= BYTE_LIMIT, 'a model says it takes more than one message may hold')
  // What the user set for a model stays.
  cfg.provider['stepx-studio'].models['step-5'].name = '我改的名字'
  await plugin.config(cfg)
  assert.equal(cfg.provider['stepx-studio'].models['step-5'].name, '我改的名字')
  assert.equal(cfg.provider['stepx-studio'].models['step-5'].tool_call, true)
  // The switches: on by default, off by default, and off
  assert.deepEqual(
    plugin.auth.options.map((o) => [o.key, o.default]),
    [['localAux', true], ['cleanSessions', true], ['ephemeral', false]],
  )
  for (const o of plugin.auth.options) {
    assert.ok(o.label.length <= 60 && o.description.length <= 300 && /^[A-Za-z0-9_-]{1,40}$/.test(o.key), o.key)
    assert.ok(o.labels.zh && o.descriptions.zh, 'said in Chinese too')
  }
})

test('the models the service offers now, by their own names; the known ones without a login', async () => {
  const given = JSON.parse(JSON.stringify(cfg.provider['stepx-studio'])) // as magpie hands it: the record
  const fresh = await plugin.provider.models(given, { auth: { type: 'api', key: FAKE_TICKET } })
  assert.deepEqual(Object.keys(fresh), ['auto', 'step-5', 'deepseek-flash[1m]'])
  assert.equal(fresh['deepseek-flash[1m]'].name, 'DeepSeek V4.1 Flash')
  assert.equal(fresh.auto.tool_call, true)
  // Without a login the list it was given is handed back whole: the models, not the record's fields
  assert.equal(await plugin.provider.models(given, {}), given.models)
  assert.deepEqual(Object.keys(await plugin.provider.models(given, {})), ['step-5', 'deepseek-flash[1m]', 'auto'])
  // A list that cannot be read is not an empty one; a cookie no longer taken says so
  await assert.rejects(plugin.provider.models(given, { auth: { type: 'api', key: 'stale' } }), (e) => e.signIn === 'expired')
})

test('the record as magpie hands it back after a restart: the size set for a model there stays', async () => {
  // magpie's own shape (seen in its log, 2026-12-21): models by id, each said with `limit` and `cost`, not in the plugin's words.
  const record = {
    id: 'stepx-studio',
    models: {
      'step-5': { id: 'step-5', providerID: 'stepx-studio', name: 'Step 5', cost: { input: 0, output: 0, cache: 0 }, limit: { context: 100000, output: 4096 } },
      auto: { id: 'auto', providerID: 'stepx-studio', name: 'Auto', limit: { context: 160000, output: 8192 } },
    },
  }
  const out = await plugin.provider.models(record, { auth: { type: 'api', key: FAKE_TICKET } })
  assert.deepEqual(Object.keys(out), ['auto', 'step-5', 'deepseek-flash[1m]'])
  assert.deepEqual(out['step-5'].limit, { context: 100000, output: 4096 })
  assert.equal(out['step-5'].tool_call, true, 'what the record did not carry is still said')
  assert.deepEqual(out['deepseek-flash[1m]'].limit, { context: 160000, output: 8192 }, 'a model the record did not have gets this release’s size')
})

test('signing in: the cookie is checked with the service, then kept with who the account is', async () => {
  const [method] = plugin.auth.methods
  assert.equal(method.type, 'api')
  assert.equal(method.prompts.length, 1)
  assert.equal(method.prompts[0].type, 'password', 'the key is asked here, so magpie asks none of its own')
  assert.equal(method.prompts[0].validate('_uticket=abc'), null)
  assert.match(method.prompts[0].validate('a=1; b=2'), /_uticket/)
  assert.match(method.prompts[0].validate(''), /_uticket/)
  const whole = await method.authorize({ ticket: 'a=1; _uticket=' + FAKE_TICKET + '; b=2' }, {})
  assert.deepEqual(whole, { type: 'success', key: FAKE_TICKET, metadata: { email: 'Tester · 10000001', plan: 'Step Studio' } })
  const stale = await method.authorize({ ticket: '_uticket=stale' }, {})
  assert.equal(stale.type, 'failed')
  assert.match(stale.error, /登录已失效/)
  const none = await method.authorize({}, {})
  assert.equal(none.type, 'failed')
})

test('the transport: a request as a turn, the helper calls answered here, the account read, a stale cookie said', async () => {
  const fetch = await key(FAKE_TICKET)
  const res = await call(fetch, { body: body([{ role: 'user', content: '插件' }]) })
  assert.equal(res.status, 200)
  assert.deepEqual((await res.json()).choices, [{ index: 0, message: { role: 'assistant', content: '回声：插件' }, finish_reason: 'stop' }])
  assert.ok(sessions().includes('Magpie·插件'), 'a conversation of the plugin’s own')
  // A helper call of the client's is answered without a turn (the switch is on by default).
  const asked = fake.state.received.filter((f) => f.type === 'chat.send').length
  const helper = await call(fetch, { body: JSON.stringify({ model: 'step-5', max_tokens: 5, messages: [{ role: 'user', content: 'Reply OK' }] }) })
  assert.equal((await helper.json()).choices[0].message.content, '插件在线，未调用 Step Studio。')
  // The same as a stream, which is how magpie's gateway asks every request of a plugin.
  const live = await call(fetch, { body: JSON.stringify({ model: 'step-5', max_tokens: 5, stream: true, messages: [{ role: 'user', content: 'Reply OK' }] }) })
  assert.match(live.headers.get('content-type'), /^text\/event-stream/)
  assert.match(await live.text(), /"delta":\{"content":"插件在线，未调用 Step Studio。"\}/)
  assert.equal(fake.state.received.filter((f) => f.type === 'chat.send').length, asked)
  assert.ok(lines.some((l) => l.includes('新会话') && l.includes('step-5')), 'each turn is one line in the log')

  assert.deepEqual(await plugin.auth.usage(async () => ({ type: 'api', key: FAKE_TICKET })), {
    plan: 'Step Studio 登录',
    user: 'Tester · 10000001',
    signIn: 'renewed',
  })
  // A cookie the service no longer takes is a sign-in gone, both ways magpie reads it.
  await assert.rejects(call(await key('stale'), { body: body([{ role: 'user', content: 'x' }]) }), (e) => e.signIn === 'expired' && /登录已失效/.test(e.message))
  assert.deepEqual(await plugin.auth.usage(async () => ({ type: 'api', key: 'stale' })), { error: 'Step Studio 登录已失效，请重新登录后更新凭据', signIn: 'expired' })
  assert.deepEqual(await plugin.auth.usage(async () => undefined), { error: '未登录：请填写浏览器中的 _uticket Cookie。' })
})

test('the switches as the user set them reach the transport', async () => {
  chosen.ephemeral = true
  const each = await key(FAKE_TICKET)
  const on = [{ role: 'user', content: '一次' }]
  const again = [...on, { role: 'assistant', content: '回声：一次' }, { role: 'user', content: '两次' }]
  await (await call(each, { body: body(on) })).json()
  await (await call(each, { body: body(again) })).json()
  const sends = () => fake.state.received.filter((f) => f.type === 'chat.send')
  assert.equal(sends().length, 3, 'another conversation for the second request')
  assert.equal(new Set(sends().slice(1).map((f) => f.sessionId)).size, 2)
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(sessions().filter((t) => t === 'Magpie·一次').length, 0, 'both deleted after')

  chosen.ephemeral = false
  const kept = await key(FAKE_TICKET)
  await (await call(kept, { body: body(on) })).json()
  await (await call(kept, { body: body(again) })).json()
  assert.equal(new Set(sends().slice(3).map((f) => f.sessionId)).size, 1, 'kept: both requests in one conversation')
  assert.equal(sessions().filter((t) => t === 'Magpie·一次').length, 1)
})
