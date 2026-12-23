#!/usr/bin/env node
// lenprobe.mjs against the stand-in service first (test/fake-studio.mjs): nothing reaches Step Studio.
// A probe must send exactly one message, whole, to the conversation it made for itself, and say a failed
// turn as failed.   node research/tools/lenprobe-preflight.mjs
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FAKE_TICKET, startFake } from '../../test/fake-studio.mjs'
import { StepStudio } from '../../lib/studio.js'
import { kept as keptOf, message, probe } from './lenprobe.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fake = await startFake()
const studio = new StepStudio({ ticket: FAKE_TICKET, origin: fake.origin, wsUrl: fake.wsUrl })
const lines = []
const say = (...a) => lines.push(a.join(' '))
const { project } = await studio.createProject({ name: 'probe' })
const sends = () => fake.state.received.filter((f) => f.type === 'chat.send')
const conversations = () => [...fake.state.projects.get(project.id).sessions.values()]
let bad = 0
const check = (ok, what) => (console.log(ok ? '  ok  ' : '  BAD ', what), ok || bad++)

try {
  // 1. the message: as long as asked, the mark random and at the end
  const [a, b, en] = [message(2000, 'zh'), message(2000, 'zh'), message(2000, 'en')]
  check(a.text.length === 2000 && b.text.length === 2000 && en.text.length === 2000, 'messages are exactly as long as asked')
  check(a.mark !== b.mark, 'two messages carry different marks')
  check(a.text.trimEnd().endsWith(a.mark) && a.text.indexOf(a.mark) === a.text.lastIndexOf(a.mark), 'the mark sits once, at the end')

  // 2. two completed probes: one whole message each, in a conversation of their own, deleted after
  const defaultId = conversations().find((s) => /^默认/.test(s.title))?.id
  const done = []
  for (const lang of ['zh', 'en']) done.push(await probe(studio, { projectId: project.id, title: `probe ${lang}`, chars: 200000, lang, say, idleMs: 20000, ackMs: 20000, maxMs: 30000 }))
  const sent = sends()
  check(done.every((r) => r.ok && r.frames > 3), `both turns completed (${done.map((r) => r.frames).join(' and ')} frames)`)
  check(sent.length === 2, `exactly 2 chat.send frames reached the stand-in (got ${sent.length})`)
  check(sent.every((f, i) => f.sessionId === done[i].sessionId), 'each message went to the conversation its probe made')
  check(Boolean(defaultId) && new Set(sent.map((f) => f.sessionId)).size === 2 && sent.every((f) => f.sessionId !== defaultId), 'neither is the default conversation')
  check(sent.every((f) => f.payload?.chatSend?.text?.length === 200000), 'each message arrived whole: 200000 units')
  check(done[0].bytes > 500000 && done[1].bytes === 200000, `zh is more than 500 KB in UTF-8 (${done[0].bytes}), en is 200000 bytes`)
  check(done.every((r) => r.recalled), 'the answer carried the mark')
  check(done.every((r) => r.deleted === true) && conversations().length === 1, 'both conversations were deleted after')
  check(done.every((r) => !JSON.stringify(r).includes(r.sessionId)), 'a record has no whole id in it')

  // 3. a turn the service fails: said as failed, with its frame; not sent again; the conversation deleted
  fake.state.outcome = { failed: '消息过长', code: 'CORE_REQUEST_TOO_LARGE' }
  const failed = await probe(studio, { projectId: project.id, title: 'probe failed', chars: 2000, lang: 'zh', say, idleMs: 20000, ackMs: 20000, maxMs: 30000 })
  check(!failed.ok && /消息过长/.test(failed.error ?? '') && /CORE_REQUEST_TOO_LARGE/.test(failed.frame ?? ''), `a failed turn is reported with its code (${JSON.stringify(failed.error)})`)
  check(sends().length === 3, 'a failed turn is not sent again: one more chat.send only')
  check(sends()[2].sessionId === failed.sessionId && failed.sessionId !== defaultId, 'it went to a conversation of its own')
  check(failed.deleted === true && conversations().length === 1, 'its conversation was deleted too')
  fake.state.outcome = null

  // 4. kept when asked
  const kept = await probe(studio, { projectId: project.id, title: 'probe kept', chars: 2000, lang: 'en', say, idleMs: 20000, ackMs: 20000, maxMs: 30000, keep: true })
  check(kept.ok && kept.deleted === undefined && conversations().some((s) => s.id === kept.sessionId && s.title === 'probe kept'), 'with keep the conversation stays')
  // The stand-in does not log the user's message, the service does: put one in its log and read the replay.
  const log = conversations().find((s) => s.id === kept.sessionId).log
  log.push({ type: 'message.append', sessionId: kept.sessionId, seq: '1', payload: { messageAppend: { messageId: 'ut_x', kind: 'user', delta: 'x'.repeat(50), doc: { blocks: [{ text: 'x'.repeat(2000000) }] } } } })
  log.push({ type: 'message.append', sessionId: kept.sessionId, seq: '2', payload: { messageAppend: { messageId: `${kept.sessionId}-m2`, kind: 'text', delta: 'y'.repeat(30) } } })
  const read = await keptOf(studio, project.id, kept.sessionId)
  check(read.keptUnits === 2000000 && read.keptCopies === 1 && !read.keptError, `the replay's user message is read back whole (${JSON.stringify(read)})`)
  const none = await keptOf(studio, project.id, 's_nosuch')
  check(none.keptUnits === 0 && none.keptCopies === 0, 'a conversation with nothing of the message reads as nothing')

  // 5. the command line, as a child process, against the same stand-in (async: the stand-in runs in this process)
  const dir = mkdtempSync(join(tmpdir(), 'lenprobe-'))
  const file = join(dir, 'ticket.txt')
  const out = join(dir, 'out.jsonl')
  writeFileSync(file, FAKE_TICKET)
  const env = { ...process.env, STEPX_STUDIO_ORIGIN: fake.origin, STEPX_STUDIO_WS: fake.wsUrl }
  const run = (...args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [join(here, 'lenprobe.mjs'), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      const timer = setTimeout(() => child.kill(), 60000)
      child.stdout.on('data', (d) => (out += d))
      child.stderr.on('data', (d) => (err += d))
      child.on('close', (status) => (clearTimeout(timer), resolve({ status, stdout: out, stderr: err })))
    })
  const dry = await run('--dry', '--chars', '330000', '--lang', 'zh')
  check(dry.status === 0 && /330000 units, 893932 bytes/.test(dry.stdout) && sends().length === 4, 'the command line builds a message with --dry and sends nothing')
  const live = await run('--ticket-file', file, '--project', 'probe', '--chars', '50000', '--lang', 'en', '--out', out)
  check(live.status === 0 && sends().length === 5, `a completed probe on the command line exits 0 and sent one more message (status ${live.status})`)
  const written = readFileSync(out, 'utf8')
  const printed = live.stdout + live.stderr
  check(!printed.includes(FAKE_TICKET), 'the ticket is never printed')
  const ids = [project.id, ...sends().map((f) => f.sessionId)]
  const leaks = ids.filter((x) => printed.includes(x) || written.includes(x)).map((x) => `${x} at ${printed.indexOf(x) >= 0 ? JSON.stringify(printed.slice(Math.max(0, printed.indexOf(x) - 60), printed.indexOf(x) + 30)) : JSON.stringify(written.slice(Math.max(0, written.indexOf(x) - 60), written.indexOf(x) + 30))}`)
  check(leaks.length === 0, `no whole project or conversation id is printed or written${leaks.length ? ": " + leaks.join(" ; ") : ""}`)
  const record = JSON.parse(written.trim().split('\n').at(-1))
  check(record.ok === true && record.units === 50000 && record.bytes === 50000 && record.lang === 'en' && record.deleted === true && record.recalled === true && !('text' in record) && !('sessionId' in record), 'the record written to --out says what happened')
  const again = await run('--ticket-file', file, '--project', 'probe', '--chars', '50000')
  check(again.status === 0 && sends().length === 6 && sends()[5].payload.chatSend.text.length === 50000, 'the defaults (zh) work too')
  const missing = await run('--chars', '50000')
  check(missing.status === 2 && /--ticket-file/.test(missing.stderr) && sends().length === 6, 'without --ticket-file it says so and exits 2, sending nothing')
  const silly = await run('--chars', 'abc')
  check(silly.status === 2 && /integer/.test(silly.stderr) && sends().length === 6, 'a size that is no number is said so, and nothing is sent')
  rmSync(dir, { recursive: true, force: true })

  const from = (re) => lines.findIndex((l) => re.test(l))
  console.log('--- what a probe prints for one completed turn (en, 12 lines):')
  console.log(lines.slice(from(/^→ conversation .*\(en\)/), from(/^→ conversation .*\(en\)/) + 12).join('\n'))
  console.log('--- and for the failed one:')
  console.log(lines.slice(from(/ERROR 消息过长/), from(/ERROR 消息过长/) + 3).join('\n'))
} finally {
  await fake.close()
}
console.log(bad ? `PREFLIGHT FAILED: ${bad}` : 'preflight clean')
process.exit(bad ? 1 : 0)
