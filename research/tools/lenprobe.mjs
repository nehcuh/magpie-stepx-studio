#!/usr/bin/env node
// How long may one message be? One probe: a new conversation of a project, one message of exactly
// `chars` UTF-16 code units carrying a random mark at its end, the turn's frames logged as they come,
// then the conversation deleted again (unless --keep).
//
//   node research/tools/lenprobe.mjs --dry --chars 330000 --lang zh            # builds the message only; no network
//   node research/tools/lenprobe.mjs --ticket-file FILE --project NAME --chars 330000 --lang zh [--keep] [--out FILE]
//
// Against the real service a completed turn is a real turn of the account's, a long one, and a turn that
// fails may be charged too. Try a change out against test/fake-studio.mjs first: lenprobe-preflight.mjs.
// What came of the probes made on 2026-12-21 is written up in research/PROTOCOL.md, section 5.
import { randomBytes } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { DEFAULTS, StepStudio } from '../../lib/studio.js'

const LINES = {
  zh: (n) => `第${n}行 敏捷的棕色狐狸跳过了懒狗，旁边零一二三四五六七八九十只鸡安静地看着，风把树叶吹得沙沙作响。\n`,
  en: (n) => `Line ${n}: the quick brown fox jumps over the lazy dog while ten quiet chickens watch the leaves rustle in the wind.\n`,
}

/** A message of exactly `chars` UTF-16 code units whose end carries a mark nothing else in it has. */
export function message(chars, lang = 'zh') {
  if (!LINES[lang]) throw new Error('lang must be zh or en')
  if (!Number.isInteger(chars) || chars < 200 || chars > 4000000) throw new Error('chars must be an integer from 200 to 4000000')
  const mark = `K-${lang.toUpperCase()}-${chars}-${randomBytes(2).toString('hex')}`
  const zh = lang === 'zh'
  const head =
    '这是一条长度测试消息，下面的填充文本没有实际含义。不要使用任何工具，不要创建或修改文件、技能或应用；读完后只回复一行，格式为：收到 <尾部标记>，尾部标记写在填充文本的最后一行。\n\n===== 填充开始 =====\n'
  const headEn =
    'This is a length test; the filler below means nothing. Use no tools, create or change no files, skills or apps; when you have read it, reply with one line only: received <end mark>, where the end mark is on the last line of the filler.\n\n===== FILLER START =====\n'
  const tail = `\n===== ${zh ? '填充结束' : 'FILLER END'} =====\n${zh ? '尾部标记' : 'end mark'}: ${mark}\n`
  const budget = chars - (zh ? head : headEn).length - tail.length
  if (budget < 64) throw new Error('chars too small')
  const line = LINES[lang]
  const parts = []
  let size = 0
  for (let i = 1; ; i++) {
    const s = line(String(i).padStart(6, '0'))
    if (size + s.length >= budget) {
      parts.push(s.slice(0, budget - size))
      break
    }
    parts.push(s)
    size += s.length
  }
  const text = (zh ? head : headEn) + parts.join('') + tail
  if (text.length !== chars) throw new Error(`built ${text.length}, wanted ${chars}`)
  if (text.split(mark).length !== 2) throw new Error('the mark is not in the message exactly once')
  return { text, mark }
}

/** An id as a log line shows it: its kind and two characters, enough to tell two apart. */
const mask = (s) => String(s).replace(/\b(p_|s_|t_)([0-9a-zA-Z]{2})?[0-9a-zA-Z]{2,}/g, (_, kind, two) => kind + (two ?? '') + '…')

/**
 * What the service kept of the message: the replay a page gets on switching to the project (no turn in it).
 * The user's message is among the frames the service logs, so the replay carries it. `[probe]`
 */
export async function kept(studio, projectId, sessionId) {
  const out = { keptUnits: 0, keptCopies: 0 }
  let ws
  try {
    ws = await studio.openSocket()
    ws.send({ type: 'project.switch', projectId, payload: { projectSwitch: { resumeSeq: {} } } })
    for await (const f of ws.frames()) {
      if (f.type === 'history.boundary') break
      const m = f.sessionId === sessionId && f.type === 'message.append' ? f.payload?.messageAppend : null
      if (m?.kind !== 'user') continue
      const doc = Array.isArray(m.doc?.blocks) ? m.doc.blocks.reduce((n, b) => n + (typeof b.text === 'string' ? b.text.length : 0), 0) : 0
      out.keptUnits = Math.max(out.keptUnits, doc, typeof m.delta === 'string' ? m.delta.length : 0)
      out.keptCopies++
    }
  } catch (e) {
    out.keptError = e?.message ?? String(e)
  } finally {
    ws?.close()
  }
  return out
}

/**
 * One probe, in a conversation of its own.
 * @returns {Promise<object>} what happened; `ok` says whether the turn completed, `recalled` whether the answer carried the mark
 */
export async function probe(studio, { projectId, title, chars, lang = 'zh', say = console.log, idleMs = 300000, ackMs = 120000, maxMs = 600000, keep = false }) {
  const { text, mark } = message(chars, lang)
  const bytes = Buffer.byteLength(text, 'utf8')
  const r = { lang, units: text.length, bytes, mark, frames: 0, types: {}, total: null, text: '', tools: [], ok: false }
  // A conversation of its own: the turn must not land in the project's default one.
  const { session } = await studio.createSession(projectId, title)
  if (typeof session?.id !== 'string' || !session.id) throw new Error('the service gave no conversation for the probe: ' + mask(JSON.stringify(session ?? null).slice(0, 200)))
  // Its id is there for a script to check where the message went, and left out of the record a run writes.
  Object.defineProperty(r, 'sessionId', { value: session.id, enumerable: false })
  const t0 = Date.now()
  const at = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6) + 's'
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), maxMs)
  say(`→ conversation ${mask(session.id)} | message ${text.length} units, ${bytes} bytes (${lang}) | mark ${mark}`)
  let ackAt = null
  try {
    for await (const f of studio.turn({ projectId, sessionId: session.id, text, signal: ac.signal, idleMs, ackMs })) {
      r.frames++
      r.types[f.type] = (r.types[f.type] ?? 0) + 1
      const p = f.payload ?? {}
      let note = ''
      if (f.type === 'message.append') {
        const m = p.messageAppend ?? {}
        const d = typeof m.delta === 'string' ? m.delta : ''
        if (m.kind === 'text') r.text += d
        note = `${m.kind} ${d.length}ch`
      } else if (f.type === 'context.update') {
        r.total = p.contextUpdate?.totalTokens ?? r.total
        note = `total=${p.contextUpdate?.totalTokens}`
      } else if (f.type === 'tool.use') {
        r.tools.push(p.toolUse?.name)
        note = `${p.toolUse?.name}`
      } else if (f.type === 'ack') {
        ackAt = Date.now() - t0
        note = `turn ${mask(f.turnId ?? '')}`
      } else note = mask(JSON.stringify(p).slice(0, 220))
      say(at(), f.type, note)
    }
    r.ok = true
  } catch (e) {
    r.error = e?.message ?? String(e)
    r.refused = Boolean(e?.refused)
    r.timedOut = Boolean(e?.timedOut)
    r.status = e?.status ?? null
    if (e?.frame) r.frame = mask(JSON.stringify(e.frame).slice(0, 900))
    say(at(), 'ERROR', mask(r.error), JSON.stringify({ refused: r.refused, timedOut: r.timedOut, status: r.status }))
    if (r.frame) say('   frame:', r.frame)
  } finally {
    clearTimeout(timer)
  }
  r.ackSeconds = ackAt == null ? null : +(ackAt / 1000).toFixed(1)
  r.seconds = +((Date.now() - t0) / 1000).toFixed(1)
  r.recalled = r.text.includes(mark)
  Object.assign(r, await kept(studio, projectId, session.id))
  say(
    `← ${r.ok ? 'completed' : 'FAILED'} in ${r.seconds}s (ack ${r.ackSeconds}s) | frames ${r.frames} | tally ${r.total} | tools ${JSON.stringify(r.tools)}` +
      ` | kept ${r.keptUnits ?? r.keptError} units in ${r.keptCopies} copies` +
      ` | answer ${JSON.stringify(r.text.slice(0, 200))} | end mark recalled: ${r.recalled}`,
  )
  if (!keep) {
    r.deleted = await studio.deleteSession(projectId, session.id).then(
      () => true,
      (e) => (say(`the conversation could not be deleted: ${mask(e?.message ?? e)}`), false),
    )
  }
  return r
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let code = 0
  try {
    code = await main(parseArgs({ options: {
      'ticket-file': { type: 'string' },
      project: { type: 'string' },
      chars: { type: 'string' },
      lang: { type: 'string', default: 'zh' },
      'idle-ms': { type: 'string', default: '300000' },
      'ack-ms': { type: 'string', default: '120000' },
      'max-ms': { type: 'string', default: '600000' },
      keep: { type: 'boolean' },
      out: { type: 'string' },
      dry: { type: 'boolean' },
    } }).values)
  } catch (e) {
    console.error(e?.message ?? String(e))
    code = 2
  }
  process.exit(code)
}

/** The command line: 0 when the turn completed, 1 when it did not, 2 when nothing was sent. */
async function main(a) {
  const chars = Number(a.chars)
  const built = message(chars, a.lang)
  if (a.dry) {
    console.log(
      `dry: ${built.text.length} units, ${Buffer.byteLength(built.text, 'utf8')} bytes (${a.lang}); opens ${JSON.stringify(built.text.slice(0, 60))}; ends ${JSON.stringify(built.text.slice(-70))}`,
    )
    return 0
  }
  if (!a['ticket-file'] || !a.project) throw new Error('need --ticket-file FILE and --project NAME (the conversation is made in that project)')
  const studio = new StepStudio({
    ticket: readFileSync(a['ticket-file'], 'utf8'),
    origin: process.env.STEPX_STUDIO_ORIGIN || DEFAULTS.origin,
    wsUrl: process.env.STEPX_STUDIO_WS || DEFAULTS.wsUrl,
  })
  const { projects } = await studio.listProjects()
  const project = projects.find((p) => p.name === a.project || p.id === a.project)
  if (!project) throw new Error('project not found: ' + a.project)
  const title = `长度实测 ${a.lang} ${chars}`
  console.log(`project ${project.name} | model ${project.model} | ${title}`)
  const r = await probe(studio, {
    projectId: project.id,
    title,
    chars,
    lang: a.lang,
    idleMs: Number(a['idle-ms']),
    ackMs: Number(a['ack-ms']),
    maxMs: Number(a['max-ms']),
    keep: a.keep,
  })
  const { text, ...record } = r // the answer's text stays out of what is kept; `recalled` says what of it matters
  const line = JSON.stringify({ at: new Date().toISOString(), project: project.name, title, ...record })
  if (a.out) appendFileSync(a.out, line + '\n')
  console.log(line)
  return r.ok ? 0 : 1
}
