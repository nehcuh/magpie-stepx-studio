// magpie provider plugin: Step Studio (https://studio.stepx.com), called the way its own page
// calls it. No browser, no extension, no bridge: lib/studio.js speaks the page's REST and
// WebSocket protocol itself, lib/openai.js puts the Chat Completions API in front of it.
//
//   magpie plugin add <this directory>
//   → sign in to "Step Studio 直连" with the `_uticket` cookie of a signed-in browser
//
// The credential is the signed-in user's own session cookie: what the page could not do with
// that login, this cannot do either. Each request is one turn of the account's own Studio
// project (named "Magpie·…"), and the turn's answer is the reply. research/PROTOCOL.md holds
// the evidence for every shape of the protocol; nothing here has a dependency.
import { DEFAULTS, StepStudio, parseTicket } from './lib/studio.js'
import { KNOWN_MODELS, StudioChat } from './lib/openai.js'

const id = 'stepx-studio'
/** Where the OpenAI-compatible API of this provider is said to be; it is never requested: the loader's `fetch` is. */
const BASE = 'https://studio.stepx.com/v1'
const ORIGIN = process.env.STEPX_STUDIO_ORIGIN || DEFAULTS.origin
const WS_URL = process.env.STEPX_STUDIO_WS || DEFAULTS.wsUrl

/** The switches magpie shows for the provider, read back with `magpie.option(provider, key)`. */
const OPTIONS = [
  {
    key: 'localAux',
    label: 'Answer helper calls here',
    labels: { zh: '客户端的辅助调用在本机应答' },
    description: 'Connection checks, conversation titles and dispatch checks that agents send are answered without a turn.',
    descriptions: { zh: '客户端发来的连通性检查、对话标题生成、调度判断等辅助请求由插件直接回答，不占用 Step Studio 的轮数。' },
    default: true,
  },
  {
    key: 'cleanSessions',
    label: 'Clean up idle conversations',
    labels: { zh: '清理闲置的插件会话' },
    description: 'Deletes the conversations this plugin opened (titled "Magpie·…") once they have sat idle for a day. Nothing else is ever deleted.',
    descriptions: { zh: '删除本插件自己建立、闲置超过一天的会话（标题以“Magpie·”开头）。不会删除其他任何会话。' },
    default: true,
  },
  {
    key: 'ephemeral',
    label: 'A conversation per request',
    labels: { zh: '每次请求单独开会话' },
    description: 'Each request is a new conversation in Studio, deleted after it. Slower: a new conversation starts cold, a kept one answers in seconds.',
    descriptions: { zh: '每次请求都在 Studio 里新开一个会话，用完即删。更慢：新会话是冷启动，沿用会话只需几秒。' },
    default: false,
  },
]

const modelInfo = (name) => ({
  name,
  tool_call: true,
  reasoning: false,
  attachment: false,
  modalities: { input: ['text'], output: ['text'] },
  // What a conversation may hold, as tokens. A message is at most BYTE_LIMIT bytes of UTF-8 (lib/tools.js); measured
  // on 2026-12-21, four bytes of a long message read as about a token, so one at that limit reads as under 170000.
  limit: { context: 160000, output: 8192 },
  cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
})

const say = (line) => console.error(`[stepx-studio] ${line}`)

/**
 * @param {{magpie?: {option?: (provider: string, key: string) => boolean}}} input
 */
export const StepStudioDirect = async (input) => {
  const magpie = input?.magpie ?? {}
  /** A switch as it stands: the user's value, else the plugin's default. */
  const option = (key) => magpie.option?.(id, key) === true
  /** The model ids taken, by their names; what the composer offers once it can be read. */
  const catalog = new Map(Object.entries(KNOWN_MODELS))
  const studioOf = (ticket) => new StepStudio({ ticket, origin: ORIGIN, wsUrl: WS_URL })
  const signed = (auth) => auth?.type === 'api' && typeof auth.key === 'string' && auth.key

  return {
    async config(cfg) {
      cfg.provider ??= {}
      const p = (cfg.provider[id] ??= {})
      p.name ??= 'Step Studio 直连'
      p.npm ??= '@ai-sdk/openai-compatible'
      p.api ??= BASE
      p.models ??= {}
      // What the user set for a model stays.
      for (const [model, name] of catalog) p.models[model] = { ...modelInfo(name), ...p.models[model] }
    },

    provider: {
      id,
      /**
       * The models the composer offers now, under their own names; the known ones if the list
       * cannot be read. (magpie hands the provider's own record, its models under `models`, and
       * takes a models map back: handing it the record would make a "model" of every field.)
       */
      async models(given, { auth, signal } = {}) {
        const known = given?.models && typeof given.models === 'object' ? given.models : (given ?? {})
        if (!signed(auth)) return known
        let items
        try {
          ;({ items } = await studioOf(auth.key).chatModels({ signal }))
        } catch (e) {
          if (signal?.aborted || e?.signIn) throw e // a cookie no longer taken is said to be that
          say(`模型列表读取失败，沿用已知的：${e?.message ?? e}`)
          return known
        }
        const fresh = (Array.isArray(items) ? items : []).filter((m) => typeof m?.id === 'string' && m.id && m.id.length <= 200)
        if (!fresh.length) return known
        // The list as it stands: a model the service no longer offers is no longer taken.
        for (const id of [...catalog.keys()]) if (!fresh.some((m) => m.id === id)) catalog.delete(id)
        const out = {}
        for (const m of fresh) {
          catalog.set(m.id, typeof m.name === 'string' && m.name ? m.name : m.id)
          out[m.id] = { ...modelInfo(catalog.get(m.id)), ...(known?.[m.id] ?? {}) }
        }
        return out
      },
    },

    auth: {
      provider: id,
      maxConcurrency: 2,
      options: OPTIONS,
      methods: [
        {
          type: 'api',
          label: 'Step Studio session cookie',
          labels: { zh: 'Step Studio 登录 Cookie' },
          placeholder: '_uticket=…',
          prompts: [
            {
              type: 'password',
              key: 'ticket',
              message:
                'The `_uticket` cookie of a page signed in to studio.stepx.com: DevTools → Application → Cookies (or the Cookie header of any request there). The whole Cookie header is taken too.',
              messages: {
                zh: '已登录 studio.stepx.com 的浏览器里的 `_uticket` Cookie：开发者工具 → 应用 → Cookie（或任一请求的 Cookie 请求头）。粘贴整条 Cookie 也可以。',
              },
              placeholder: '_uticket=…',
              validate: (value) => {
                try {
                  parseTicket(value)
                  return null
                } catch (e) {
                  return e?.message ?? '请填写 _uticket Cookie'
                }
              },
            },
          ],
          /** Checks the cookie with the service and keeps it as the account's key. */
          async authorize(inputs, { signal } = {}) {
            let ticket
            try {
              ticket = parseTicket(inputs?.ticket)
            } catch (e) {
              return { type: 'failed', error: e?.message ?? String(e) }
            }
            let me
            try {
              me = await studioOf(ticket).me({ signal })
            } catch (e) {
              return { type: 'failed', error: e?.message ?? String(e) }
            }
            const user = [me?.nickname, me?.userId].filter((v) => typeof v === 'string' && v).join(' · ')
            return {
              type: 'success',
              key: ticket,
              // Who the account is: signing in again with a renewed cookie replaces this account, it does not add one.
              metadata: { email: user || id, plan: 'Step Studio' },
            }
          },
        },
      ],

      /** The account's transport: every request of it is one turn in its own Studio project. */
      async loader(getAuth) {
        const auth = await getAuth()
        if (!signed(auth)) throw new Error('请先登录 Step Studio：在 magpie 的 stepx-studio 提供方里填写浏览器中的 _uticket Cookie。')
        const chat = new StudioChat({ studio: studioOf(auth.key), models: catalog, option, log: say })
        return {
          baseURL: BASE,
          apiKey: id, // a placeholder: the cookie is the credential, and it stays here
          async fetch(input, init) {
            const res = await chat.handle(input, init)
            // A cookie the service no longer takes: said to be that, that magpie marks the account.
            if (res.status === 401) {
              const body = await res.json().catch(() => null)
              throw Object.assign(new Error(body?.error?.message || 'Step Studio 登录已失效，请重新登录后更新 Cookie'), { signIn: 'expired' })
            }
            return res
          },
        }
      },

      /** The account as the service knows it: `{ identity: me }` read with the cookie. */
      async usage(getAuth) {
        const auth = await getAuth()
        if (!signed(auth)) return { error: '未登录：请填写浏览器中的 _uticket Cookie。' }
        let me
        try {
          me = await studioOf(auth.key).me()
        } catch (e) {
          return { error: e?.message ?? String(e), ...(e?.signIn ? { signIn: e.signIn } : {}) }
        }
        const pending = me?.deletionPendingUntil ? `，将于 ${me.deletionPendingUntil} 删除` : ''
        return {
          plan: 'Step Studio 登录',
          user: [me?.nickname, me?.userId].filter((v) => typeof v === 'string' && v).join(' · '),
          ...(me?.accountState && me.accountState !== 'active' ? { error: `账号状态：${me.accountState}${pending}` } : {}),
          // The service took this sign-in just now: it takes off a lapse magpie marked before.
          signIn: 'renewed',
        }
      },
    },
  }
}
