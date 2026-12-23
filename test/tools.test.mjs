// The request → message → reply conversions: `node --test test/`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BAD, BYTE_LIMIT, Invalid, Plan, Unusable, UNFIT, bytes, catalogFor, history, interpret, isMultiline, json, plan, roughly, signature, validate } from '../lib/tools.js'

const fn = (name, parameters = { type: 'object', properties: {}, additionalProperties: false }, description = 'does ' + name) => ({ type: 'function', function: { name, description, parameters } })
const question = (content) => [{ role: 'user', content }]
const markerOf = (ctx) => ctx.marker

test('history: messages as turns', () => {
  const turns = history([
    { role: 'system', content: '规则' },
    { role: 'user', content: [{ type: 'text', text: 'a' }, 'b'] },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_time', arguments: '{"tz":"UTC"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '12:00' },
  ])
  assert.deepEqual(turns, [
    { role: 'system', content: '规则' },
    { role: 'user', content: 'ab' },
    { role: 'assistant', tool_calls: [{ id: 'c1', name: 'get_time', arguments: { tz: 'UTC' } }] },
    { role: 'tool', tool_call_id: 'c1', name: 'get_time', content: '12:00' },
  ])
  // The same turns as the client sends them back read the same, whoever spaced the JSON
  const again = history([
    { role: 'system', content: '规则' },
    { role: 'user', content: 'ab' },
    { role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'get_time', arguments: { tz: 'UTC' } } }] },
    { role: 'tool', tool_call_id: 'c1', content: '12:00' },
  ])
  assert.equal(json(again), json(turns))
})

test('history: what cannot be asked', () => {
  const bad = (messages, why) => assert.throws(() => history(messages), (e) => e instanceof Invalid && e.message.includes(why))
  bad([], '结束本轮')
  bad([{ role: 'user', content: '' }], '必须包含文字')
  bad([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'done' }], '结束本轮')
  bad([{ role: 'tool', tool_call_id: 'c9', content: 'x' }], 'tool_call_id')
  bad([{ role: 'user', content: 'a' }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{}' } }] }, { role: 'user', content: 'go on' }], '全部工具结果')
  bad([{ role: 'user', content: 'a', tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{}' } }] }], '只有 assistant')
  bad([{ role: 'user', content: 'a' }, { role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{bad' } }] }, { role: 'tool', tool_call_id: 'c1', content: 'x' }], '参数错误')
  bad([{ role: 'user', content: 'a' }, { role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'bad name', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'c1', content: 'x' }], '参数错误')
  bad([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }], '图片')
  bad([{ role: 'user', content: 'a', function_call: { name: 'f' } }], 'tool_calls')
  bad([{ role: 'someone', content: 'a' }], '角色')
})

test('catalog: tool_choice as the client sends it', () => {
  const tools = [fn('a'), fn('b'), { type: 'function', function: { name: 'c' } }]
  assert.deepEqual([...catalogFor({ tools }).catalog.keys()], ['a', 'b', 'c'])
  assert.equal(catalogFor({ tools }).choice, 'auto')
  assert.deepEqual([...catalogFor({ tools, tool_choice: 'none' }).catalog.keys()], [])
  assert.deepEqual([...catalogFor({ tools, tool_choice: { type: 'function', function: { name: 'b' } } }).catalog.keys()], ['b'])
  assert.equal(catalogFor({ tools, tool_choice: { type: 'function', function: { name: 'b' } } }).choice, 'required')
  assert.throws(() => catalogFor({ tools, tool_choice: 'sometimes' }), Invalid)
  assert.throws(() => catalogFor({ tool_choice: 'required' }), Invalid)
  assert.throws(() => catalogFor({ tools: [fn('a'), fn('a')] }), /重复/)
  assert.throws(() => catalogFor({ tools: [{ type: 'web_search' }] }), Invalid)
  assert.throws(() => catalogFor({ tools: 'a' }), Invalid)
})

test('a plain question needs no plan', () => {
  assert.deepEqual(plan({ messages: [] }, history(question('hi'))), [null, null])
  assert.deepEqual(plan({ tools: [], tool_choice: 'none' }, history(question('hi'))), [null, null])
})

test('plan: the message asks for one line of JSON naming its marker', () => {
  const tools = [fn('get_time', { type: 'object', properties: { tz: { type: 'string', description: 'zone' } }, required: ['tz'], additionalProperties: false }, 'Tells the time')]
  const turns = history([...question('what time is it?')])
  const [prompt, ctx] = plan({ tools }, turns)
  assert.ok(ctx instanceof Plan)
  assert.ok(prompt.includes('"request":"' + markerOf(ctx) + '","tool":"函数名"'))
  assert.ok(prompt.includes('可用函数 [{"name":"get_time"'))
  assert.ok(prompt.endsWith('request 严格等于 ' + markerOf(ctx) + '。'))
  assert.ok(prompt.includes('"answer":"最终文字答案"'))
  assert.equal(ctx.choice, 'auto')
  assert.equal(ctx.parallel, false)
  assert.equal(ctx.stable(prompt).includes(markerOf(ctx)), false)
  // parallel calls only where the client allows them
  const both = plan({ tools, parallel_tool_calls: true }, turns)[1]
  assert.equal(both.parallel, true)
  assert.ok(plan({ tools, parallel_tool_calls: true }, turns)[0].includes('"calls":['))
  assert.ok(plan({ tools, tool_choice: 'required' }, turns)[0].includes('本轮必须提出一个函数调用'))
  // structured output
  const schema = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }
  const [out, octx] = plan({ response_format: { type: 'json_schema', json_schema: { name: 'n', schema } } }, turns)
  assert.ok(out.includes('"answer":{}}。answer 的值须符合此 JSON Schema ' + json(schema)))
  assert.equal(octx.output, schema)
  assert.equal(plan({ response_format: { type: 'json_object' } }, turns)[1].output.type, 'object')
  assert.throws(() => plan({ response_format: { type: 'json_schema', json_schema: {} } }, turns), /JSON Schema/)
  assert.throws(() => plan({ response_format: { type: 'audio' } }, turns), Invalid)
  assert.throws(() => plan({ response_format: { type: 'json_schema', json_schema: { schema: { type: 'object', properties: { a: { $ref: 'https://evil.example/x.json' } } } } } }, turns), /\$ref/)
})

test('fit: a long library of tools is shortened, a conversation never is', () => {
  const big = (n) => Array.from({ length: n }, (_, i) => fn('tool_' + i, { type: 'object', properties: { arg: { type: 'string', description: 'd'.repeat(400), title: 'T', examples: ['x'] } } }, 'D'.repeat(500)))
  const turns = history([{ role: 'user', content: '长'.repeat(3000) }])
  const [full] = plan({ tools: big(3) }, turns)
  assert.ok(bytes(full) < 26000)
  assert.ok(full.includes('"title"'), 'a catalog that fits goes whole')
  assert.ok(full.includes('长'.repeat(3000)))
  // 700 tools are 750 KB as declared: fitted under the limit by shortening their documentation
  const [short] = plan({ tools: big(700) }, turns)
  assert.ok(bytes(short) <= BYTE_LIMIT, 'fitted under the message limit: ' + bytes(short))
  assert.ok(short.includes('长'.repeat(3000)), 'every turn stays')
  assert.ok(short.includes('tool_699'))
  assert.ok(!short.includes('"title"'))
  // What no shortening fits
  assert.throws(() => plan({ tools: big(20000) }, turns), (e) => e instanceof Invalid && e.message.startsWith(UNFIT) && e.message.includes('20000 个工具'))
})

test('a message is measured in bytes of UTF-8, and read as about four bytes to a token', () => {
  assert.equal(BYTE_LIMIT, 720000)
  assert.equal(bytes('abc'), 3)
  assert.equal(bytes('字'.repeat(10)), 30, 'a Chinese character is three bytes and one character')
  assert.equal(bytes('😀'), 4, 'an emoji is four bytes and two UTF-16 code units')
  assert.equal(roughly('a'.repeat(4000)), 1000)
  assert.equal(roughly('字'.repeat(400)), 300)
  // As the service tallies of the long messages it took: 193000 tokens for 850000 bytes of English, 210000 for 893932 of Chinese
  assert.ok(roughly('a'.repeat(850000)) / 193000 < 1.11 && roughly('字'.repeat(297977)) / 210000 < 1.07)
})

test('signature: a schema as a type notation', () => {
  assert.equal(signature({ type: 'string' }), 'string')
  assert.deepEqual(signature({ type: 'array', items: { type: 'string', enum: ['x', 'y'] } }), { items: { type: 'string', enum: ['x', 'y'] } })
  assert.deepEqual(
    signature({
      type: 'object',
      properties: { a: { type: 'integer', minimum: 1 }, b: { type: 'array', items: { type: 'string', enum: ['x', 'y'] } }, c: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
      required: ['a'],
    }),
    { fields: { a: { type: 'integer', minimum: 1 }, b: { items: { type: 'string', enum: ['x', 'y'] } }, c: { type: 'any', anyOf: ['string', 'null'] } }, required: ['a'] },
  )
  assert.throws(() => signature({ properties: {}, required: 'a' }), Invalid)
})

test('validate: a subset of JSON Schema, refs kept inside the schema', () => {
  const schema = {
    $defs: { Name: { type: 'string', minLength: 2 } },
    type: 'object',
    properties: {
      name: { $ref: '#/$defs/Name' },
      kind: { enum: ['a', 'b'] },
      when: { type: ['string', 'null'], format: 'date-time' },
      many: { type: 'array', items: { type: 'number' }, minItems: 1, uniqueItems: true },
      nested: { type: 'object', properties: { deep: { const: 7 } }, additionalProperties: false },
    },
    required: ['name'],
    additionalProperties: false,
    if: { properties: { kind: { const: 'a' } }, required: ['kind'] },
    then: { required: ['when'] },
  }
  assert.equal(validate({ name: 'bo', many: [1, 2] }, schema), '{"name":"bo","many":[1,2]}')
  assert.equal(validate({ name: 'bo', kind: 'a', when: null, nested: { deep: 7 } }, schema), '{"name":"bo","kind":"a","when":null,"nested":{"deep":7}}')
  const off = (value) => assert.throws(() => validate(value, schema))
  off({}) // no name
  off({ name: 'b' }) // too short
  off({ name: 'bo', extra: 1 }) // additionalProperties
  off({ name: 'bo', kind: 'a' }) // then: when required
  off({ name: 'bo', kind: 'c' }) // enum
  off({ name: 'bo', when: 3 }) // type
  off({ name: 'bo', many: [] }) // minItems
  off({ name: 'bo', many: [1, '2'] }) // items
  off({ name: 'bo', many: [1, 1] }) // uniqueItems
  off({ name: 'bo', nested: { deep: 7, x: 1 } }) // nested additionalProperties
  off({ name: 'bo', nested: { deep: 8 } }) // const
  assert.equal(validate({ a: 1, b: 'x' }, { type: 'object', patternProperties: { '^a': { type: 'integer' } }, additionalProperties: { type: 'string' } }), '{"a":1,"b":"x"}')
  assert.throws(() => validate({ a: 's' }, { type: 'object', patternProperties: { '^a': { type: 'integer' } } }))
  assert.throws(() => validate('x', { type: 'string', pattern: '^y' }))
  assert.throws(() => validate(4, { type: 'integer', multipleOf: 3 }))
  assert.throws(() => validate(4, { type: 'number', exclusiveMinimum: 4 }))
  assert.throws(() => validate(3.5, { type: 'integer' }))
  assert.throws(() => validate({ x: 1 }, { oneOf: [{ type: 'object' }, { required: ['x'] }] }), /oneOf/)
  assert.throws(() => validate('ab', { not: { type: 'string' } }))
  assert.throws(() => validate('abc', { type: 'string', maxLength: 2 }))
  assert.throws(() => validate(['a'], { prefixItems: [{ type: 'number' }] }))
  assert.throws(() => validate({ a: 1 }, { dependentRequired: { a: ['b'] } }))
  assert.throws(() => validate({ x: 1 }, { type: 'object', propertyNames: { maxLength: 0 } }))
  assert.throws(() => validate(1, false))
  assert.equal(validate(1, true), '1')
  assert.throws(() => validate({}, { $ref: '#/$defs/Missing' }), /\$ref/)
  assert.throws(() => validate({}, { $ref: 'other.json#/$defs/A' }), /\$ref/)
})

test('interpret: a tool request comes back as tool_calls', () => {
  const tools = [fn('get_time', { type: 'object', properties: { tz: { type: 'string' } }, required: ['tz'], additionalProperties: false }), fn('ping')]
  const ctx = plan({ tools }, history(question('time?')))[1]
  const ask = (obj) => interpret(JSON.stringify({ request: markerOf(ctx), ...obj }), ctx)
  const r = ask({ tool: 'get_time', arguments: { tz: 'Asia/Shanghai' } })
  assert.equal(r.finish, 'tool_calls')
  assert.equal(r.message.content, null)
  const [call] = r.message.tool_calls
  assert.match(call.id, /^call_[0-9a-f]{24}$/)
  assert.equal(call.type, 'function')
  assert.deepEqual(call.function, { name: 'get_time', arguments: '{"tz":"Asia/Shanghai"}' })
  // an answer instead of a call, where one was allowed
  assert.deepEqual(ask({ answer: 'It is noon.' }), { message: { role: 'assistant', content: 'It is noon.' }, finish: 'stop' })
  // with no plan the answer is the reply as it is
  assert.deepEqual(interpret(' plain ', null), { message: { role: 'assistant', content: ' plain ' }, finish: 'stop' })
  // a plain answer where nothing was asked for but a tool it chose not to call
  assert.equal(interpret('No need for a tool: noon.', ctx).finish, 'stop')
  // the same in a fence
  assert.equal(interpret('```json\n' + JSON.stringify({ request: markerOf(ctx), answer: 'fenced' }) + '\n```', ctx).message.content, 'fenced')
  // several calls at once, where the client allows them
  const both = plan({ tools, parallel_tool_calls: true }, history(question('time?')))[1]
  const two = JSON.stringify({ request: markerOf(both), calls: [{ tool: 'get_time', arguments: { tz: 'UTC' } }, { tool: 'ping', arguments: {} }] })
  assert.equal(interpret(two, both).message.tool_calls.length, 2)
  assert.equal(ask({ tool: 'ping', arguments: {} }).finish, 'tool_calls')

  const bad = (answer, c = ctx) => assert.throws(() => interpret(answer, c), (e) => e instanceof Unusable && e.message === BAD)
  bad('{"request":"' + markerOf(ctx) + '","tool":"get_time","arguments":') // JSON cut short
  bad('{"request":"MP_other","tool":"ping","arguments":{}}') // another request's marker
  bad('{"request":"' + markerOf(ctx) + '","tool":"nope","arguments":{}}') // not a declared function
  bad('{"request":"' + markerOf(ctx) + '","tool":"get_time","arguments":{}}') // without what it requires
  bad('{"request":"' + markerOf(ctx) + '","tool":"get_time","arguments":{"tz":1}}') // of the wrong type
  bad('{"request":"' + markerOf(ctx) + '","tool":"get_time","arguments":[]}') // not an object
  bad('{"request":"' + markerOf(ctx) + '","tool":"ping","arguments":{},"extra":1}') // more than a call
  bad('{"tool":"ping","arguments":{}}') // no marker
  bad(two) // calls where only one was asked for
  bad(JSON.stringify({ request: markerOf(ctx), answer: '' }))
  // calls where the client asked for one function only
  const one = plan({ tools, tool_choice: { type: 'function', function: { name: 'get_time' } } }, history(question('time?')))[1]
  bad('{"request":"' + markerOf(one) + '","answer":"no"}', one)
  assert.equal(interpret('{"request":"' + markerOf(one) + '","tool":"get_time","arguments":{"tz":"UTC"}}', one).finish, 'tool_calls')
  // The line of JSON wherever the model set it: under its own words, in a fence with a note
  const line = JSON.stringify({ request: markerOf(ctx), tool: 'get_time', arguments: { tz: 'UTC' } })
  for (const text of ['好的，我来查：\n' + line + '\n以上。', '```\n' + line + '\n```\n（已调用）', '结果如下： ```json\n' + line + '\n```']) {
    assert.deepEqual(interpret(text, ctx).message.tool_calls.map((c) => c.function), [{ name: 'get_time', arguments: '{"tz":"UTC"}' }])
  }
  // A broken line is not mended, and an answer of another request is not taken from inside one
  bad('好的：' + line.slice(0, -1))
  bad('无法按 ' + markerOf(ctx) + ' 的格式回答。')
  bad('{"note":"' + markerOf(ctx) + '"}')
})

test('interpret: an answer checked against the output schema', () => {
  const schema = { type: 'object', properties: { name: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['name'] }
  const ctx = plan({ response_format: { type: 'json_schema', json_schema: { name: 'out', schema } } }, history(question('name?')))[1]
  const answer = (value) => interpret(JSON.stringify({ request: markerOf(ctx), answer: value }), ctx)
  assert.deepEqual(answer({ name: 'Bo', tags: ['x'] }), { message: { role: 'assistant', content: '{"name":"Bo","tags":["x"]}' }, finish: 'stop' })
  assert.throws(() => answer({ tags: [] }), Unusable)
  assert.throws(() => answer('just words'), Unusable)
  // with only "an object" asked for, the answer is that object as JSON text
  const loose = plan({ response_format: { type: 'json_object' } }, history(question('json?')))[1]
  assert.equal(interpret(JSON.stringify({ request: markerOf(loose), answer: { a: 1 } }), loose).message.content, '{"a":1}')
  assert.throws(() => interpret(JSON.stringify({ request: markerOf(loose), answer: 'text' }), loose), Unusable)
})

test('json: compact, with the two characters a script would read as a line end written out', () => {
  const line = String.fromCharCode(0x2028)
  assert.equal(json({ a: '中', b: [1, { c: null }] }), '{"a":"中","b":[1,{"c":null}]}')
  assert.equal(json({ a: 'x' + line + 'y' }), '{"a":"x\\u2028y"}')
  assert.equal(isMultiline('a' + line + 'b'), true)
  assert.equal(isMultiline('a b'), false)
})
