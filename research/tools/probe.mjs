#!/usr/bin/env node
// Probe the Step Studio protocol outside the browser with research/../lib/studio.js.
//
//   node research/tools/probe.mjs --ticket-file FILE [--project ID] [--new-project] [--text TEXT]
//                                  [--model step-5] [--keep] [--trace FILE]
//
// Each run that sends text starts a real turn on the signed-in account.
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { StepStudio, StudioError } from '../../lib/studio.js'

const { values: a } = parseArgs({
  options: {
    'ticket-file': { type: 'string' },
    project: { type: 'string' },
    'new-project': { type: 'boolean' },
    text: { type: 'string' },
    model: { type: 'string', default: 'step-5' },
    keep: { type: 'boolean' },
    trace: { type: 'string' },
    reuse: { type: 'string' },
  },
})
if (!a['ticket-file']) {
  console.error('need --ticket-file')
  process.exit(2)
}
const ticket = readFileSync(a['ticket-file'], 'utf8')
const studio = new StepStudio({ ticket })
const trace = []
const t0 = Date.now()
const at = () => ((Date.now() - t0) / 1000).toFixed(2).padStart(6) + 's'
const short = (f) => {
  const p = f.payload ?? {}
  const k = Object.keys(p)[0]
  let detail = ''
  if (f.type === 'message.append') detail = `${p.messageAppend.kind} messageId=${p.messageAppend.messageId} delta=${JSON.stringify(p.messageAppend.delta ?? '')}`
  else if (f.type === 'tool.use') detail = `${p.toolUse.name} ${String(p.toolUse.inputJson).slice(0, 120)}`
  else if (f.type === 'tool.result') detail = `${JSON.stringify(String(p.toolResult.content ?? '').slice(0, 100))}`
  else if (f.type === 'turn.completed') detail = `turnNo=${p.turnCompleted.turnNo} changes=${p.turnCompleted.hasCodeChanges}`
  else if (f.type === 'context.update') detail = JSON.stringify(p.contextUpdate)
  else detail = JSON.stringify(p).slice(0, 200)
  return `${f.type} seq=${f.seq ?? '-'} session=${f.sessionId ?? '-'} turn=${f.turnId ?? '-'} ${detail}`
}

let projectId = a.project
let sessionId = a.reuse
let firstTurnId
const created = { project: false, session: false }
try {
  const me = await studio.me()
  console.log(at(), 'me:', me.userId, me.nickname, 'defaultBuilder=' + me.defaultBuilder)
  const models = await studio.chatModels()
  console.log(at(), 'chat-models:', models.items.map((m) => m.id).join(', '))

  if (!projectId || a['new-project']) {
    const r = await studio.createProject({
      name: 'Magpie 协议测试',
      description: a.text,
      model: a.model,
      firstTurn: { doc: { blocks: [{ text: a.text }] }, attachments: [], orchestration: false, model: 'auto', isAuto: false, modelId: '', connectorCredentialsEnabled: false, creditNoticeEnabled: false, memoryPrompt: '' },
    })
    projectId = r.project.id
    firstTurnId = r.firstTurnId
    created.project = true
    console.log(at(), 'created project', projectId, 'model=' + r.project.model, 'firstTurnId=' + firstTurnId, 'connectorSetup=' + JSON.stringify(r.connectorSetup))
  }
  if (!sessionId && !a['new-project']) {
    const s = await studio.createSession(projectId, 'magpie probe')
    sessionId = s.session.id
    created.session = true
    console.log(at(), 'created session', sessionId)
  }
  if (a.text) {
    const frames = studio.turn({ projectId, sessionId, text: a.text, ...(firstTurnId ? { turnId: firstTurnId } : {}) })
    let text = '', thinking = ''
    for await (const f of frames) {
      trace.push(f)
      console.log(at(), short(f))
      if (f.type === 'message.append') {
        if (f.payload.messageAppend.kind === 'text') text += f.payload.messageAppend.delta ?? ''
        if (f.payload.messageAppend.kind === 'thinking') thinking += f.payload.messageAppend.delta ?? ''
      }
    }
    console.log(at(), 'ANSWER:', JSON.stringify(text))
    if (thinking) console.log(at(), 'THINKING:', JSON.stringify(thinking.slice(0, 300)))
  }
  const sessions = await studio.listSessions(projectId)
  console.log(at(), 'sessions:', sessions.sessions.map((s) => `${s.id}(${s.title},${s.status})`).join(' '))
} catch (e) {
  console.error(at(), 'ERROR:', e instanceof StudioError ? `${e.message} status=${e.status} signIn=${e.signIn}` : e)
  process.exitCode = 1
} finally {
  if (a.trace) writeFileSync(a.trace, JSON.stringify(trace, null, 1))
  if (!a.keep) {
    if (created.session && sessionId) await studio.deleteSession(projectId, sessionId).then(() => console.log(at(), 'deleted session'), (e) => console.log(at(), 'delete session failed:', e.message))
    if (created.project && projectId) await studio.deleteProject(projectId).then(() => console.log(at(), 'deleted project'), (e) => console.log(at(), 'delete project failed:', e.message))
  }
}
