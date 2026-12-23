# Step Studio 调用协议（逆向记录）

记录日期：2026-12-21。对象：`https://studio.stepx.com/`（StepX 的 Step Studio）网页端调用模型的方式。

这份文件是 `lib/studio.js` 里每一个协议形状的出处。结论先放在前面：

1. **网页并不直接调用某个 LLM 的 API。** 它用两条通道驱动服务端的一个"构建智能体"（页面里叫 AI Builder）：
   `https://studio.stepx.com/api/...` 的 REST 管账号、模型、项目、会话；`wss://studio-api.stepx.com/ws` 的
   WebSocket 发消息、收一轮对话（turn）的过程帧。
2. **模型是项目上的一个字段**（`step-5`、`deepseek-flash[1m]`、`auto`）。发消息的帧 `chat.send` 里没有模型参数。
3. **一轮对话是一个带工具的智能体回合。** 服务端在项目的沙箱里跑 agent：加载技能、调用工具、（对"做应用"的请求）写文件并
   git 提交，最后一条文字消息才是回答。它自带约 3 万 token 的提示词，所以哪怕只问一句话，这一轮的上下文计数也要加上约 3 万。
4. **鉴权只有一枚 Cookie：`_uticket`**（登录票据，域 `.stepx.com`，有效期约 30 天）。REST 和 WebSocket 都只认它。
   页面能做的，拿同一枚票据在页面外也能做；页面做不了的（额度、风控、内容审查）同样做不了。

下文每条结论后面标了出处：`[bundle]` 页面脚本里读到的，`[capture]` 页面实际收发的帧，`[probe]` 在页面外直接向服务端探测得到的，
`[measure]` 实测数字。原始证据都是账号数据，留在当时那台机器的 `/tmp/stepx-dl`、`/tmp/stepx-work` 下，不随插件分发（见第 9 节）。

---

## 1. 页面是怎么构成的

- Next.js（App Router）单页应用；脚本由 webpack 打成 112 个 chunk。构建器有四种：`app | agent | plugin | video`，
  页面按账号的 `defaultBuilder` 进入其中一种。`[bundle]` `[probe]`（`GET /api/identity/me`）
- 聊天面板不是"对话框 + 模型下拉"，而是一个 agent 的工作台：它会给项目建沙箱、起预览、提交 git，
  每一轮结束带 `commitSha`。`[capture]`
- 从多处迹象看，这个 agent 跑的是 "Claude Code" 一类的编码智能体框架：失败原因里的 "Claude Code" 会被页面替换成
  "Coding Agent" 再显示（`(e.error ?? "").replace(/Claude Code/g, "Coding Agent")`）；完成帧里有
  `checkpoint.sdk.{sessionId, entryUuid, archiveKey, digest, sdkVersion}`。`[bundle]` `[capture]`
- 它自称 "AI Builder"，被问到"你是哪个模型"时回答"当前会话未提供底层模型的准确名称与版本"。`[capture]`
- 页面脚本里的模型枚举：`auto | step_5_preview | deepseek_4_1`；对外显示的 id 见第 3 节。`[bundle]`

## 2. 鉴权与请求头

| 事实 | 出处 |
|---|---|
| 凭据是 httpOnly Cookie `_uticket`，35 个字符，`wg_` 开头，域 `.stepx.com`，约 30 天过期 | `[probe]` 浏览器里的 Cookie 属性 |
| REST 只带这一枚 Cookie 就返回 200 | `[probe]` `GET /api/identity/me` |
| 不带 Cookie：`401`，应答体为空，`Trpc-Ret: 41`，`Trpc-Error-Msg: execute_proxy_err\|\|type:business, code:41, msg:unauthorized: no ticket` | `[probe]` 2026-12-21 |
| 票据无效：同样是 `401`，`…msg:unauthorized` | `[probe]` 2026-12-21 |
| WebSocket 握手带这一枚 Cookie 即 `HTTP/1.1 101 Switching Protocols`，不需要 `Origin`，没有 CSRF 头 | `[probe]` |
| WebSocket 握手不带 Cookie：`401`，同上的 `Trpc-Error-Msg`，`X-Router-Id: core_ws` | `[probe]` |
| 页面给请求加的头：`content-type: application/json`（有请求体时）、`zy-client-lang: zh`、`zy-client-type: Web`；环境变量 `NEXT_PUBLIC_IDE_STEP_SET` 有值时再加 `X-Step-Set` | `[bundle]` |
| 网关是火山引擎的负载均衡（`Server: volcalb`），应答带 `Trpc-Ret`、`Trpc-Error-Msg` 和 `trpc-*` 头（tRPC 风格的后端；`X-Router-Id: proxy_ide_identity` / `core_ws`） | `[probe]` |

`_uticket` 之外浏览器还带着十来枚 Cookie（`i18n_lang`、`DSESSIONID`、`_uid`、`builderType` 等），服务端都不需要。

## 3. REST

基址 `https://studio.stepx.com/api`。应答都是 JSON；出错时看 HTTP 状态（`401` 的应答体是空的，原因在 `Trpc-Error-Msg` 头里）。

| 方法与路径 | 请求体 | 应答 | 页面用途 | 插件 |
|---|---|---|---|---|
| `GET /identity/me` | — | 见下 | 当前账号 | 登录校验、账号页 |
| `GET /chat-models` | — | `{items:[{id, name, isDefault}]}` | 输入框的模型选择 | 模型列表 |
| `GET /projects` | — | `{projects:[project…]}`，一次给全部，未见分页 | 项目列表 | 找插件自己的项目 |
| `GET /projects/{id}` | — | `{project, connectorSetup:[], firstTurnId:""}` | 项目页 | 排障 |
| `POST /projects` | `{name, projectType:"web", model, builderType, description, source, clientRequestId, firstTurn?}` | `{project, connectorSetup, firstTurnId?, replayed?}` | 新建项目，可带上第一轮 | 每个模型建一个项目 |
| `PATCH /projects/{id}` | 自由字段：`{model}` 换模型，`{name}`，`{artifactName, description, …}` | `{project…}` | 改名、换模型 | 未用 |
| `DELETE /projects/{id}` | — | — | 删除项目 | 未用 |
| `POST /projects/generate-name` | `{description}` | `{name, description}` | 给项目起名（自己传了 `name` 可以不调） | 未用 |
| `GET /projects/{id}/sessions` | — | `{sessions:[{id, title, branch, status, createdAt, lastActiveAt}]}` | 会话列表 | 找会话、清理会话 |
| `POST /projects/{id}/sessions` | `{title}` | `{session:{id, title, branch}}` | 新建会话 | 每个对话一个会话 |
| `DELETE /projects/{id}/sessions/{sid}` | — | —（会话不存在时 404） | 删除会话 | 清理 |
| `GET /projects/{id}/history?beforeSeq=N&sessionId=` | — | `{frames, hasMore, siteArtifacts}` | 翻更早的历史 | 未用（改用 WebSocket 重放） |
| `PATCH /projects/{id}/mode` | `{orchestration}` | — | 多智能体编排开关 | 未用 |

出处：路径、请求体、应答字段来自 `[bundle]` 里的接口封装；`identity/me`、`chat-models`、`projects`、`sessions` 的应答字段
以及"不带 `firstTurn` 也能建项目"由 `[probe]` 逐个核对过（2026-12-21）。

**模型列表**（`[probe]` 2026-12-21）：

```json
{"items":[
  {"id":"auto","name":"Auto","isDefault":true},
  {"id":"step-5","name":"Step 5","isDefault":false},
  {"id":"deepseek-flash[1m]","name":"DeepSeek V4.1 Flash","isDefault":false}]}
```

**账号**（`GET /identity/me`）的字段：`userId, nickname, avatarUrl, defaultBuilder, locale, isDeveloper, isRegister,
developerAccountStatus, accountState, allowModelTraining, pushEnabled, sendShortcut, accountGeneration,
deletionPendingUntil, deletionRemainingDays, deletionRequestId`。`[probe]`

**`project` 记录**里与本插件有关的字段（`[probe]`）：

```text
id          "p_" + 16 位十六进制
userId      8 位数字字符串
name        项目名
model       "step-5" | "deepseek-flash[1m]" | …（模型在这里）
builderType "plugin"        projectType "web"      productType "app"
status      "active"        pluginSource "custom"  backendProvider "local"
lifecycleState  "lifecycle_unspecified" | "lifecycle_scaffolded" | "lifecycle_developing"
description, artifactName, avatar, coverUrl, createdAt, updatedAt, …
```

- **项目名长度**：`builderType:"plugin"` 要求 2–10 个字符（"名称需为 2–10 字"），另一种构建器是 2–15。所以插件的项目叫
  `Magpie·S5`、`Magpie·DS`、`Magpie·自动`。`[bundle]`
- `POST /projects` 的 `source` 是自由字符串（页面发 `"home"`）；应答里没有这个字段，取而代之的是 `pluginSource`。`[bundle]` `[probe]`
- `clientRequestId` 是一个 UUID，用来让重复提交幂等。`[bundle]`
- `firstTurn` 的完整形状（页面新建项目时带的）：
  `{doc:{blocks:[{text}]}, attachments:[], orchestration:false, model:"auto", isAuto:false, modelId:"",
  connectorCredentialsEnabled:false, creditNoticeEnabled:false, memoryPrompt:""}`。带上它，服务端自己开第一轮并在应答里
  给 `firstTurnId`。**不带它项目照样建得出来**（插件走的是这条路），之后用 `chat.send` 开第一轮。`[bundle]` `[probe]`

**会话**（`[probe]`）：

```text
id           "s_" + 8 位字母数字
title        会话标题；项目的默认会话标题是 "默认会话"
branch       ""（默认会话）| "session/<会话 id>"（之后的会话）
status       "active" | "reclaimed"（闲置一段时间后的休眠状态）
createdAt, lastActiveAt   RFC3339 时间
```

默认会话不能删除；别的会话各有自己的分支和沙箱，可以并行跑。

## 4. WebSocket

地址 `wss://studio-api.stepx.com/ws?client_type=Web`（页面脚本里是 `new URL("/ws", apiOrigin)`，`client_type` 缺省为 `Web`）。
帧都是 JSON 文本。`[bundle]` `[probe]`

### 4.1 客户端 → 服务端

```json
{"type":"project.switch","projectId":"p_…","payload":{"projectSwitch":{"resumeSeq":{}}}}
{"type":"chat.send","projectId":"p_…","sessionId":"s_…","payload":{"chatSend":{"doc":{"blocks":[{"text":"…"}]}}},"userLocale":"zh"}
{"type":"chat.interrupt","projectId":"p_…","sessionId":"s_…"}
{"type":"question.answer","projectId":"p_…","payload":{"questionAnswer":{"toolCallId":"…","answer":"跳过"}}}
{"type":"ping"}
```

| 帧 | 说明 | 出处 |
|---|---|---|
| `project.switch` | **必须先发**，连接才收得到这个项目的帧。`resumeSeq` 是 `{会话 id: 已读到的 seq}`，重放时只给 seq 比它大的帧；`{}` 表示从头 | `[capture]` `[probe]` |
| `chat.send` | 发一条消息，开一轮。`sessionId` 省略即项目的默认会话。`chatSend` 页面发的是 `doc.blocks[].text`；发 `{"text":"…"}` 服务端同样接受（插件用后者）。可选 `agentId`、`turnId`。`userLocale` 跟界面语言。**没有模型字段** | `[capture]` `[bundle]` `[probe]` |
| `chat.interrupt` | 停掉某个会话里正在跑的一轮 | `[bundle]` |
| `question.answer` | 回答 agent 中途用 `AskUserQuestion` 工具提的问题；页面上"跳过"按钮发的是 `"跳过"` | `[bundle]` `[capture]` |
| `ping` | 心跳：连接 30 秒没有流量就发一次，10 秒内收不到任何帧就断开重连（重连间隔从 1 秒翻倍到 30 秒上限）；重连后重新 `project.switch`，并补发排队中的帧 | `[bundle]` `[capture]` |

### 4.2 服务端 → 客户端

信封：

```text
{type, projectId, sessionId, agentId:"main", turnId, seq, logSeq, ts, epoch, payload:{<驼峰名>:{…}}, userLocale}
```

- `seq`：十进制数字字符串，**按会话**递增，只有会落盘的帧才有（`message.append`、`chat.queued`、`tool.use`、`tool.result`、`turn.completed`）。
- `logSeq`：类似毫秒时间戳的计数（如 `"1797816354238"`），大多数实时帧都带；没有 `seq` 的帧（`turn.progress`、`context.update`）靠它去重。
  `ack` 两者都没有，只来一次。
- `ts`：Unix 秒；`epoch`：项目生命周期的纪元（如 `"1797816337000000000"`）。
- `payload` 里只有一个键，名字是 `type` 去掉点后的驼峰形式（`message.append` → `messageAppend`）。

帧的类型：

| 类型 | `payload` 内容 | 出处 |
|---|---|---|
| `message.append` | `{messageId, kind:"user"\|"thinking"\|"text", delta, doc?, bookmarked?, startedAt?, model?, isAuto?}` | `[capture]` |
| `ack` | `{ack:{turnId}}`：服务端收下消息的回执，**这一帧给出本轮的 `turnId`**；没有 `seq`，只来一次 | `[capture]` `[probe]` |
| `chat.queued` | `{chatQueued:{}}`：本轮排上队 | `[capture]` |
| `turn.progress` | `{turnProgress:{note:"已开始执行"\|"等待模型响应或工具执行（本轮已进行 20s）", silentMs?}}`；不落盘，重放里没有 | `[capture]` |
| `tool.use` | `{toolUse:{toolCallId, name, inputJson}}`，如 `Skill` `{"skill":"plugin-creator-skill"}`、`AskUserQuestion` | `[capture]` |
| `tool.result` | `{toolResult:{toolCallId, content}}` | `[capture]` |
| `context.update` | `{contextUpdate:{totalTokens:"59747", maxTokens:"855000", percentage:7}}`；不落盘 | `[capture]` |
| `turn.completed` | `{turnCompleted:{turnNo, hasCodeChanges, commitSha, startedAt, checkpoint:{sdk:{state,sessionId,entryUuid,archiveKey,digest,sdkVersion}, database, gitBranch}, gitCommit:{sha,parents,message,committedAt,branch,changedPaths}}}` | `[capture]` |
| `turn.failed` | `{turnFailed:{error, errorCode?, startedAt?, recovery?, model?, isAuto?}}` | `[probe]` `[bundle]` |
| `history.boundary` | `{}`：每次重放的结尾，哪怕没有东西可重放也发 | `[capture]` `[probe]` |
| `project.profile.changed`、`project.lifecycle.changed` | 项目资料、生命周期状态的变化（`lifecycle_scaffolded` → `lifecycle_developing`） | `[capture]` |
| `pong` | 心跳应答 | `[capture]` |
| `user.banned`、`account.deletion` | 账号被封、账号在注销：页面收到即当作登录失效 | `[bundle]` |
| `context.reset`、`sandbox.provisioning`、`site.artifact.updated`、`task.update`、`compact.status`、`action.fold`、`preview.ready`、`preview.updated`、`project.list.updated` | 页面脚本认识的其它类型，本次没有用到 | `[bundle]` |

**回答长什么样。** 一轮里 agent 可以写好几条文字消息，前面的是过程叙述，**最后一条非空的 `kind:"text"` 消息才是回答**。
文字不是逐 token 流下来的：抓到的每一帧都带着整段文字（`{"kind":"text","delta":"连接成功","startedAt":"1797816336"}`）；
`thinking` 帧的 `delta` 是空的。`[capture]`

### 4.3 一轮对话的帧序

`chat.send` 之后（`[capture]`；标了 `seq` 的是会落盘的帧，重放里还会有）：

```text
→ chat.send
← message.append  kind:"user"  seq                （用户消息的回显；这一帧常会连着来两次）
← ack               {ack:{turnId}}                 ← 从这里起知道本轮的 turnId
← chat.queued                    seq
← turn.progress   {note:"已开始执行"}
← tool.use / tool.result …                         （agent 自己的工具，如先加载一个技能）
← message.append  kind:"thinking" seq               （可能有好几帧，delta 为空）
← message.append  kind:"text"    seq                （回答）
← context.update  {totalTokens, maxTokens, percentage}
← turn.completed                 seq
```

新建项目并带 `firstTurn` 的第一轮没有 `ack`（`turnId` 在建项目的应答里），中间多两帧 `project.profile.changed`、
`project.lifecycle.changed`。`[capture]`

**`context.update.totalTokens` 是会话的累计计数，不是这一轮的用量。** 同一个会话：第一轮后 `"29805"`，第二轮后 `"59747"`；
另两个会话的第一轮后是 `"29850"`、`"29879"`。也就是每轮大约加上 3 万（agent 的提示词加全部历史）再加这一条消息。
上限 `maxTokens` 是 `"855000"`。`[capture]`

### 4.4 重放、重复与"装聋"

这三条是实现在页面之外可靠收帧的关键，都来自 `[probe]`（用 `research/tools/wsraw.mjs` 裸收）：

1. **重放。** 发 `project.switch` 后，服务端先把项目里**所有会话**已落盘的帧按会话、按 `seq` 重放一遍，最后发 `history.boundary`。
   `resumeSeq` 给了 `{会话: seq}` 就只重放比它大的；都读过了就只有一帧 `history.boundary`。重放里没有不落盘的帧
   （`turn.progress`、`context.update`、部分 `thinking`），所以想知道一轮的 token 计数只能听实时帧。
   重放很快：0.1 秒内到齐。
2. **每帧来两遍。** 页面之外的一条连接，实时帧几乎都会收到两次（同样的 `seq`/`logSeq`）；页面自己只收一次，原因没有查清。
   所以必须按（会话，`seq`）和 `logSeq` 去重。
3. **连接会"装聋"。** 只发 `chat.send` 不发 `project.switch`，除了 `ack` 什么都收不到；`project.switch` 之后紧接着发
   `chat.send`，有一次收到了 `ack` 和 `chat.queued` 之后就再没有帧，而同一轮在浏览器里照常走完。连着却不再推送时，
   断开重连、重新 `project.switch` 重放，丢了的帧都能拿回来。

`lib/studio.js` 的 `turn()` 因此这样工作：切换项目 → 等到 `history.boundary` → 停 0.5 秒再发消息 → 用 `ack`（或用户回显）
认出本轮的 `turnId` → 按 `seq`/`logSeq` 去重 → 15 秒没有新帧（或发现实时流不可靠后每 3 秒）就重连重放 →
90 秒没有新输出算超时 → 提前离开时发 `chat.interrupt`。这套规则与页面自己的实现一致（见第 9 节的 `turn-method.txt`）。

### 4.5 拒绝帧

服务端不收一条消息时，直接回 `turn.failed`，这一轮不会开始（`[probe]` 2026-12-21）：

```json
{"type":"turn.failed","projectId":"p_…","agentId":"main","turnId":"t_…",
 "payload":{"turnFailed":{"error":"项目已删除","errorCode":"CORE_PROJECT_DELETED"}}}
```

- 项目已被删除：在 `project.switch` 时就回上面这帧（没有 `seq`，没有 `sessionId`）。
- 会话不存在：回 `{"error":"会话不存在","errorCode":"CORE_SITE_SESSION_NOT_FOUND"}`，同样没有 `sessionId`，会来两次。
- 一条消息超过审核的大小上限：回 `{"error":"内容超过审核大小限制","errorCode":"CORE_CONTENT_REVIEW_TOO_LARGE"}`，同样在开轮之前（1.9 秒）。`[probe]` 2026-12-21，见第 5 节。

**错误码。** 页面脚本里一共列了 793 个 `CORE_*` 错误码，和调用有关的几个：

```text
CORE_CREDIT_QUOTA_EXCEEDED        额度用完            CORE_SANDBOX_QUOTA_EXCEEDED      沙箱额度
CORE_PROJECT_CAPACITY_EXCEEDED    项目数到顶          CORE_PROJECT_DAILY_CREATE_LIMIT_EXCEEDED  当天建项目数到顶
CORE_MCP_RELAY_RATE_LIMITED       中继限流            CORE_MODEL_TOO_LONG               输入太长
CORE_CONTENT_EMPTY                内容为空            CORE_CONTENT_REVIEW_INPUT_BLOCKED / OUTPUT_BLOCKED  内容审查
CORE_CONTENT_REVIEW_TOO_LARGE     内容超过审核大小    CORE_TURN_SDK_FAILED              一轮执行失败（"服务暂时不可用"）
CORE_MODEL_SERVICE_ERROR / TIMEOUT / UNREACHABLE / BAD_RESPONSE    模型服务出错
CORE_UNAUTHORIZED  CORE_USER_BANNED  CORE_UNAVAILABLE  CORE_UNREACHABLE
CORE_WORKSPACE_TURN_RUNNING  CORE_TURN_STOP_PENDING  CORE_PROJECT_DELETED  CORE_SITE_SESSION_NOT_FOUND
```

额度类、限流类的码本次没有在线上触发过（不去故意耗用户的额度），插件按码和文字里的关键词归类（`lib/openai.js` 的 `verdict()`）。
`CORE_CONTENT_REVIEW_TOO_LARGE` 和 `CORE_TURN_SDK_FAILED` 是测长度时在线上见到的（第 5 节）。

## 5. 长度上限

输入框是一个 `maxLength: W = 1e5` 的 textarea，页面自己把一条消息限制在 100000 个 UTF-16 码元。`[bundle]`
这是页面的限制，不是服务端的：合并后的文本（前缀 + 可用函数 + 对话记录）远超过这个数时，服务端照收。`[probe]`

**实测**（2026-12-21，`step-5`，同一个测试项目，每条消息各开一个新会话；消息 = 一句"不要用工具，只回复结尾标记"的指示 +
编号的填充文本 + 一个随机的结尾标记；脚本 `research/tools/lenprobe.mjs`）：

| 内容 | UTF-16 码元 | UTF-8 字节 | 结果 | 耗时（`ack` 在） | 会话累计计数 |
|---|---|---|---|---|---|
| 中文 20 万字 | 200000 | 541756 | 完成，回答"收到 K-ZH-200000-…" | 28.3 秒（3.2 秒） | 157262 |
| 英文 85 万字符 | 850000 | 850000 | 完成，回答"received K-EN-850000-…" | 46.4 秒（7.5 秒） | 222832 |
| 中文 33 万字 | 330000 | 893932 | 完成，回答"收到 K-ZH-330000-…" | 24.6 秒（4.1 秒） | 239897 |
| 英文 1048500 字符 | 1048500 | 1048500 | `ack`、`chat.queued`、`turn.progress` 之后 `turn.failed` | 13.7 秒（6.6 秒） | — |
| 中文 40 万字 | 400000 | 1083578 | 开轮之前就被拒 | 1.9 秒 | — |

- **审核卡的是字节数，不是字符数。** 1048500 个英文字符开到了一轮，400000 个汉字（1083578 字节）却连轮都没开：
  门槛在 1048500 到 1083578 字节之间，也就是 1 MiB 上下。被拒的帧（`[probe]`）：

  ```json
  {"type":"turn.failed","projectId":"p_…","sessionId":"s_…","turnId":"t_…",
   "payload":{"turnFailed":{"error":"内容超过审核大小限制","errorCode":"CORE_CONTENT_REVIEW_TOO_LARGE"}}}
  ```

- **过了审核不等于跑得完。** 1048500 字节的那一轮在 13.7 秒时失败：

  ```json
  {"error":"本轮执行失败（服务暂时不可用）。文件改动已保存，请稍后重新发送。","errorCode":"CORE_TURN_SDK_FAILED"}
  ```

- **确定能完成的最大消息**是 893932 字节的中文和 850000 字节的英文，结尾标记都原样记得。会话累计计数减去 agent 自带的约 3 万，
  一条消息读作 193000（英文，4.4 字节一个 token）到 210000（中文，4.26 字节一个 token）token。耗时随长度涨：这三次是 25–46 秒，
  小消息是 10–26 秒（第 6 节）。
- **服务端把整条消息存下来了。** 重放 850000 字节那个会话，`message.append`（`kind:"user"`）的 `delta` 和 `doc.blocks[0].text`
  都是完整的 850000 个字符。`[probe]`
- 插件据此把单条消息的上限定在 **720000 字节**（UTF-8，`lib/tools.js` 的 `BYTE_LIMIT`），给读起来更密的文本留余量；
  给客户端声明的上下文是 160000 token（`index.mjs` 的 `limit`）。
- 850000 到 1048500 字节之间没有再试，另外两个模型没有测长度；被拒和失败的轮是否计入额度没有查到（第 8 节）。

## 6. 实测数字（2026-12-21，同一个账号）

| 场景 | 耗时 | 出处 |
|---|---|---|
| 重放（`project.switch` → `history.boundary`） | 0.1 秒内到齐 | `[measure]` wsraw 日志 |
| 带技能加载的首轮（新建项目带 `firstTurn`） | 约 27 秒，其中排队就占 20 秒 | `[measure]` 页面抓取的时间戳 |
| 新会话的第一轮（冷启动） | 多数 10–26 秒，慢的时候到 40 秒：排队 + 加载技能 + 约 3 万 token 的提示词首次读入 | `[measure]` |
| 同一项目里两个请求同时冷启动 | 各约 13 秒 | `[measure]` |
| 几分钟内用过的会话再发一轮（续聊） | 2–4 秒 | `[measure]` |
| 新会话的第一轮，消息长 110102 字节（插件经 magpie 网关发的） | 16.9 秒，这一轮计数 48524 | `[measure]` magpie 的 app.log |
| 新会话的第一轮，消息长 541756、893932 字节的中文 | 28.3、24.6 秒 | `[measure]` 第 5 节 |
| 新会话的第一轮，消息长 850000 字节的英文 | 46.4 秒 | `[measure]` 第 5 节 |

会话闲置几分钟后进入 `reclaimed`，之后的下一轮又是冷启动。一轮完成时 `totalTokens` 的增量：冷启动一轮 29876，紧接着的续聊一轮 30728（累计 60859）。

由此得出插件的两条设计：**续聊复用刚才的会话**（省掉冷启动），但**每次都把完整的提示词重发一遍**（不依赖服务端记得什么）。

## 7. 插件对协议的使用

| 协议 | 插件里的用法 |
|---|---|
| `GET /identity/me` | 登录时校验票据；账号页；WebSocket 握手失败时判断是不是登录失效 |
| `GET /chat-models` | 模型列表，列表变了跟着变 |
| `GET /projects` + `POST /projects` | 每个模型找或建一个项目（`Magpie·S5` / `Magpie·DS` / `Magpie·自动`），不带 `firstTurn` |
| `POST /projects/{id}/sessions` | 每个对话开一个会话，标题 `Magpie·` 加问题的第一行 |
| `project.switch` + `chat.send` | 一个请求就是一轮 |
| `ack`、`message.append`、`context.update`、`turn.completed`、`turn.failed` | 回执计时、取回答、算用量、判断结束与失败 |
| `question.answer`（`"跳过"`）、`chat.interrupt` | agent 提问没人答时跳过；客户端取消时停掉这一轮 |
| `DELETE /projects/{id}/sessions/{sid}` | 只删插件自己建的、闲置超过一天的会话（选项 `cleanSessions`） |

Chat Completions 的 `tools` / `tool_choice` / `response_format` 在服务端没有对应物（Studio 是"带自己工具的智能体"，不是带函数调用接口的聊天模型），
所以是在消息里让 agent 用一行带本轮标记的 JSON 回答，收到后再按客户端声明的结构校验（`lib/tools.js`）。

## 8. 没有查清或没有验证的

- `_uticket` 的确切有效期（只看到约 30 天）以及"续期"行为：登录失效后只能重新登录、重新填票据。
- 页面之外的连接为什么每帧收两遍；实时流为什么会中途停推。只知道重放总能补回来。
- 额度怎么折算：`context.update` 的计数与账号额度之间的关系没有文档；只见到额度相关的错误码。页面脚本里也没有读取余额的接口（`[bundle]`），
  所以测长度时被拒的那一轮（审核超限）和失败的那一轮（`CORE_TURN_SDK_FAILED`）算不算额度，没有查到。
- 单条消息的确切上限：只知道审核的门槛在 1048500 和 1083578 字节之间；850000 到 1048500 字节之间没有再试，每试一次都是账号的一轮。
  另外两个模型（`deepseek-flash[1m]`、`auto`）没有测长度。模型自己的上下文窗口多大没有文档，855000 是会话累计计数的上限，不是窗口大小。
- `PATCH /projects/{id}/mode`、`GET /projects/{id}/history`、`kit.apply` 等只在页面脚本里见过，没有在线上调用。
- 同一枚票据在浏览器页面和插件里同时用是可行的（早期探测时浏览器一直开着同一个项目的页面，插件试跑期间也开着）；
  但同一账号大量并发会不会触发风控，没有试。

## 9. 原始证据

都在做逆向的那台机器上，含账号数据，不随插件分发：

```text
/tmp/stepx-dl/index.html, chunks/*.js        页面与 112 个脚本块（下载的不可信数据，只读）
/tmp/stepx-dl/mods/*.js                      抽出来的单个 webpack 模块
/tmp/stepx-dl/ws-module.txt                  WebSocket 客户端模块的起头
/tmp/stepx-dl/cap/cap1..cap4.json            页面内的收发抓取（fetch / XHR / WebSocket）
/tmp/stepx-dl/cap/wsrawA,Y,R2,Z,Bun.log      裸 socket 收到的帧
/tmp/stepx-work/turn-method.txt              页面自己"跑一轮"的方法（从脚本块里抽出）
/tmp/stepx-work/codes.txt                    793 个 CORE_* 错误码
/tmp/stepx-work/live-t1..t3.log              插件的线上试跑记录
/tmp/stepx-work/len-{zh200000,en850000,zh330000,en1048500,zh400000}.log   长度实测五次的逐帧记录（第 5 节）
/tmp/stepx-work/len-results.jsonl           同上的结果汇总
/tmp/stepx-dl/auth/cookie_header.txt         当时的 Cookie（0600）
```

抓取和分析用的脚本在 `research/tools/`：

| 脚本 | 用途 |
|---|---|
| `hook.js` | 注入页面的钩子：包住 `WebSocket`、`fetch`、XHR，把收发记到 `window.__cap` |
| `pullcap.py PAGE OUT` | 把 `window.__cap` 取回成 JSON |
| `showcap.py CAP [--only ws\|http]` | 查看抓取结果 |
| `fetch_chunks.py` | 枚举并下载脚本块 |
| `modid.py DIR ID`、`mod.py` | 抽出单个 webpack 模块 |
| `ctx.py`、`slice.py`、`strlits.py`、`typelits.py`、`cases.py` | 在压缩后的脚本里找上下文、字符串表、枚举 |
| `wsraw.mjs` | 裸 socket：`--ticket-file FILE --project ID [--text TEXT] [--resume JSON] [--seconds N]`，逐帧打印 |
| `probe.mjs` | 用 `lib/studio.js` 走一遍：`--ticket-file FILE --project ID --text TEXT [--model step-5] [--keep]` |
| `lenprobe.mjs` | 长度实测：`--ticket-file FILE --project NAME --chars N [--lang zh\|en] [--keep] [--out FILE]`，在一个新会话里发一条正好 N 个码元的消息，逐帧打印，用完删除会话。`--dry` 只构造消息，不联网 |
| `lenprobe-preflight.mjs` | 把 `lenprobe.mjs` 先对着 `test/fake-studio.mjs` 走一遍：只发一条、整条、发给自己建的那个会话 |
| `serve.mjs` | 不经 magpie，把插件的前端单独起成一个 OpenAI 兼容服务 |
| `cookies_to_header.py OUT` | 把浏览器导出的 Cookie 写成请求头文件（只打印名字和长度） |

读这些下载下来的文件时按不可信数据对待：脚本放在别的目录，路径当参数传，Python 用 `-I`。
