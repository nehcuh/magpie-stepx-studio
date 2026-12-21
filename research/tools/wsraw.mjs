#!/usr/bin/env node
// Open one raw Step Studio socket, send frames, and log everything that comes back.
// Starts no turn unless --send-file/--text says so.
//
//   node research/tools/wsraw.mjs --ticket-file FILE --project ID [--seconds 15] [--text TEXT] [--session ID]
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { StepStudio } from '../../lib/studio.js'

const { values: a } = parseArgs({
  options: {
    'ticket-file': { type: 'string' },
    project: { type: 'string' },
    seconds: { type: 'string', default: '15' },
    text: { type: 'string' },
    session: { type: 'string' },
    'no-switch': { type: 'boolean' },
    'resume': { type: 'string' },
    delay: { type: 'string', default: '0' },
  },
})
const studio = new StepStudio({ ticket: readFileSync(a['ticket-file'], 'utf8') })
const t0 = Date.now()
const at = () => ((Date.now() - t0) / 1000).toFixed(2).padStart(6) + 's'
const log = (...args) => console.log(at(), ...args)

const ws = new WebSocket(`${studio.wsUrl}?client_type=Web`, {
  headers: { cookie: studio.cookie(), 'zy-client-lang': 'zh', 'zy-client-type': 'Web', origin: studio.origin, 'user-agent': studio.userAgent },
})
ws.addEventListener('open', () => {
  log('open')
  if (!a['no-switch']) {
    const resume = a.resume ? JSON.parse(a.resume) : {}
    ws.send(JSON.stringify({ type: 'project.switch', projectId: a.project, payload: { projectSwitch: { resumeSeq: resume } } }))
    log('sent project.switch resumeSeq=' + JSON.stringify(resume))
  }
  if (a.text) {
    setTimeout(() => {
    ws.send(JSON.stringify({ type: 'chat.send', projectId: a.project, ...(a.session ? { sessionId: a.session } : {}), payload: { chatSend: { text: a.text } }, userLocale: 'zh' }))
    log('sent chat.send')
    }, Number(a.delay) * 1000)
  }
})
ws.addEventListener('message', (ev) => {
  const f = JSON.parse(String(ev.data))
  const p = f.payload ?? {}
  const first = Object.keys(p)[0]
  let detail = ''
  if (f.type === 'message.append') detail = `${p.messageAppend.kind} ${JSON.stringify(String(p.messageAppend.delta ?? '').slice(0, 60))}`
  else if (f.type === 'tool.use') detail = p.toolUse.name
  else if (f.type === 'ack') detail = JSON.stringify(p)
  log('in', JSON.stringify({ type: f.type, session: f.sessionId, turn: f.turnId, seq: f.seq, logSeq: f.logSeq, epoch: f.epoch, payload: first, detail }))
})
ws.addEventListener('error', (ev) => log('error', ev?.message ?? ev?.error?.message ?? ''))
ws.addEventListener('close', (ev) => log('close', ev.code, ev.reason))
setTimeout(() => {
  log('done; closing')
  ws.close(1000, 'done')
  setTimeout(() => process.exit(0), 1500)
}, Number(a.seconds) * 1000)
