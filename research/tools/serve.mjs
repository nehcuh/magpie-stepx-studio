// The plugin's Chat Completions front end on its own, for trying Step Studio without magpie:
//
//   STEPX_UTICKET='_uticket=…' node research/tools/serve.mjs [--port 18836] [--key <bearer key>] [--cookie-file <path>]
//
// serves http://127.0.0.1:<port>/v1/models and /v1/chat/completions to a client that sends
// `Authorization: Bearer <key>`. Without --key a random one is made and printed.
// The plugin's switches stand as they do in magpie; STEPX_OPTION_<key>=1|0 turns one.
// Every request is a real turn on the account the cookie belongs to.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { StepStudio } from '../../lib/studio.js'
import { StudioChat } from '../../lib/openai.js'

const args = process.argv.slice(2)
const flag = (name) => {
  const at = args.indexOf('--' + name)
  return at < 0 ? undefined : args[at + 1]
}
const port = Number(flag('port') ?? 18836)
const key = flag('key') ?? [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')
const ticket = process.env.STEPX_UTICKET ?? (flag('cookie-file') ? readFileSync(flag('cookie-file'), 'utf8') : '')
if (!ticket.trim()) {
  console.error('Give the cookie: STEPX_UTICKET="_uticket=…" (or --cookie-file <path>)')
  process.exit(2)
}

const chat = new StudioChat({
  studio: new StepStudio({ ticket, ...(process.env.STEPX_STUDIO_ORIGIN ? { origin: process.env.STEPX_STUDIO_ORIGIN, wsUrl: process.env.STEPX_STUDIO_WS } : {}) }),
  // A switch as the environment sets it (STEPX_OPTION_<key>=1|0), else as the plugin has it by default.
  option: (k) => {
    const set = process.env['STEPX_OPTION_' + k]
    return set !== undefined ? set === '1' : k === 'localAux' || k === 'cleanSessions'
  },
  log: (line) => console.error(new Date().toISOString().slice(11, 19), line),
})

const server = createServer(async (req, res) => {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const body = req.method === 'POST' || req.method === 'PUT' ? Buffer.concat(chunks).toString('utf8') : undefined
  if (req.headers.authorization !== 'Bearer ' + key) {
    res.writeHead(401, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ error: { message: 'Bearer key needed', type: 'authentication_error' } }))
  }
  const began = Date.now()
  const reply = await chat.handle('http://127.0.0.1' + req.url, { method: req.method, headers: req.headers, body, signal: AbortSignal.timeout(10 * 60e3) })
  res.writeHead(reply.status, Object.fromEntries(reply.headers))
  console.error(new Date().toISOString().slice(11, 19), req.method, req.url, reply.status, Date.now() - began + 'ms')
  if (reply.body) for await (const part of reply.body) res.write(part)
  res.end()
})

server.listen(port, '127.0.0.1', () => {
  console.error(`Step Studio on http://127.0.0.1:${port}/v1  (Authorization: Bearer ${key})`)
})
