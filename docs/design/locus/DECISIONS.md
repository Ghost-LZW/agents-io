# 决策记录：智能在哪、谁拉起、谁路由

日期：2026-10-07。方案比较见同目录 `README.md` 与 A–E 五份设计；本文只记用户的最终决定。

## 总体方向

以方案 C 为骨架：**agents-io 是唯一拉起 harness 的地方（机制）；哪些消息唤醒哪个 agent、哪个 agent 监听哪些消息，是一张确定性的 Binding 表（策略）**。路由里不调用模型；需要语义判断的消息交给宿主，宿主判断后再送回。智能来源是模型与宿主的权威状态；没有宿主时，默认 Binding 表让 agents-io 看起来像一个输入输出范围很广的 agent。

## 决定 1：宿主怎样接收输入

- aio 守护进程常驻（它持有通道连接与 harness 进程）。
- 交给宿主的输入（`on: host`）写进**持久化的宿主入站队列**：按消费者记游标，至少投递一次，以渠道消息引用为幂等键，宿主确认（ack）后才前移。
- 两种消费方式，语义相同：**推送**（宿主保持连接，aio 推送，断线期间留在队列里，重连后补推）与**拉取**（`aio tail --consumer <name>`，从游标处取，处理后 ack）。
- 丢记录的根因是"同步回调 + 超时丢弃 + 无持久队列"，与是否常驻无关；草稿中的同步 admit 回调删除。
- x-work-os 第一版用 `aio tail` 拉取（0008 允许部署长期运行的接收程序）。

## 决定 2：路由规则从哪里来 —— 选 (c)

- 主路径：本地配置 + 宿主推送整表（`bindings.put`，带版本号、可选有效期、`onHostDown: keep | suspend`，宿主推送的表默认 `suspend`）。数据路径上按表在本地匹配。
- 个别规则可以显式开启同步回调（类似 Envoy ext_authz）：`callout: { timeoutMs, onFailure }`，失败模式默认 `host`（进入决定 1 的持久队列），因此回调失败只变慢、不丢消息、不会在宿主不知情时拉起 agent。
- 回调与否、返回值、是否走失败模式，都记入 `aio explain`。

## 决定 3：成员身份放在哪 —— 选 (b) + 身份映射

- agents-io 只提供渠道身份与证据（平台签名、DKIM、内部投递、发送方表明的身份），不维护通用成员目录。
- 宿主推送 **渠道身份 → 宿主身份** 的映射（与 Binding 表同样带版本、可暂停）：`{channel, channelUserId} → { principal: "<宿主成员 id>", labels: [...] }`。盖章后 `Origin.principal` 就是宿主的成员 id，规则可按 labels 匹配。
- 证据要求不变：映射命中但证据不足，仍按外部来源处理。
- 一个渠道身份至多对应一个成员、多人共用账号不得绑定等约束，由宿主在生成映射时保证；agents-io 发现冲突时报错。
- 无宿主时，本地 `owners` 配置是该映射的最简形式。

## 决定 4：被不可信内容唤醒的交互 agent 能否调用宿主写命令 —— 选 (a) 能调

- 功能优先：不按轮次的污染程度拦截写命令。
- 不削减功能的配套：每个写请求附带本轮输入的**来源标记**（是否含监听、群聊、外部内容）；`aio explain` 能从任意写入追溯到触发它的轮次与输入。宿主可据此自行记录、事后核查，或对个别高风险命令加自己的规则。
- 本决定只关于宿主写命令。
- **修订（2026-10-11，决定 13）**：交互 session 里 agent 在工作区直接调宿主命令，不经 agents-io，无从附来源标记。"每个写请求附带来源标记"改为：给模型的发送者说明行带触发输入的渠道引用 `ref=channel:<通道>/<消息 id>`，agent 把它作为参数交给宿主写命令，宿主用 `aio verify` / `input.verify` 自己核验作者与证据。经 agents-io 的输出工具写入仍带 `provenance`。见 HOSTS §4.1。

## 决定 5：上下文被污染时，harness 权限 profile 是否降档 —— 不降档

- 保持现状：`Policy.plan` 按触发本轮的输入决定 profile（默认策略下，主人触发的轮次走放行 profile），不因上下文里混入监听、群聊或外部内容而降档。
- 已知代价：被监听的内容进入上下文后，主人在群里 @ 一句，这一轮就带着其他人写的文字以放行权限运行。用户接受这一代价，功能优先。
- 理由（用户）：相信模型能自己判断哪些内容不可信。因此机制上的责任是**让来源清楚可见**：每条输入都带发送者说明（主体、来源类型、经由的路由、是否经 watch、证据），被监听与外部内容明确标注；不做硬拦截。
- 宿主仍可通过自己的 `Policy.plan`（或 Binding 规则指定的 agent 的 profile）对特定来源收紧。

## 决定 6：对话、话题与记忆

- 一个对话可以有多个**话题**，每个话题对应一个 session；对话有一个"当前话题"指针。有线程的平台（飞书话题、邮件线程）照常按线程分 session（`per-thread`）；平铺的对话用新的 session 范围 `topic`。
- agents-io **只提供机制**：持久化的话题表（标题、摘要、session、harness 原生会话 id、最后活跃时间；旧话题存档不删），输出工具 `session_rotate`（开新话题，把触发本轮的输入连同上一话题的摘要转投过去）、`session_list`、`session_switch`（切回旧话题，用 harness 原生续接恢复完整上下文），以及命令 `/new`、`/topics`、`/switch`。何时切换由 agent 自己判断。
- **长期记忆不在 agents-io**：有宿主时由宿主负责（x-work-os 的经验与 brief）；无宿主时依靠 harness 原生的项目记忆（工作区里的 CLAUDE.md、AGENTS.md、自动记忆）。agents-io 不写任何记忆文件。
- 工作区（工作目录与项目级配置）默认属于 agent 的运行配置；部署方可在 agent 配置里声明允许按会话指定工作区的范围（`sessionParams`），宿主在范围内为会话选定工作区，选定后随会话固定。项目配置仍写在工作区目录里，由 harness 自行读取。
  - 修订记录（2026-10-07，见决定 7）：原文为"工作区（工作目录与项目级配置）属于 agent 的运行配置；一个项目对应一个工作区，项目配置写在该目录里，由 harness 自行读取。"

## 决定 7：交互会话的启动参数（每会话 cwd/env）—— 采纳方案 A

日期：2026-10-07。方案见 `docs/design/session-launch/README.md`。驱动场景：多租户宿主（每个用户一个工作目录与配置目录）。

- **总体形态**：路由回调的答复可带 `launch: { cwd?, env? }`；新增宿主帧 `session.prepare` 为不经渠道路由打开的会话预先登记；允许的范围写在 agent 条目的 `sessionParams`（`cwdRoots`、`envKeys`、`envPathRoots`）上，未配置即拒绝；`CLAUDE_CONFIG_DIR` / `CODEX_HOME` 列入 `envKeys` 时必须配 `envPathRoots`。`host.hello` 以 `features` 声明 `session.launch`。
- **修订决定 6 最后一条**：同意，按提案 §10 第 2 项的拟改文（已更新于决定 6）。
- **launch 整体不可变**：随会话键固定并持久化，先到者为准；同一键收到不同 launch（含无 launch 的老会话收到 launch）一律 `launch_conflict`，要换就换会话键。需要轮换的凭据放在配置目录里由 harness 自己读取，不放进 env 值。
- **加 `callout.skipWhenPinned`**：按规则开启；规则本地可算出目标键且该键已有 launch 记录时跳过回调，`aio explain` 记 `skipped_pinned`。与决定 2 一致：回调只在每个键的首条输入发生，稳态走本地匹配。

## 决定 8：一个守护进程跑多个飞书机器人 —— 采纳第一阶段

日期：2026-10-07。方案见 `docs/design/multi-lark-bot/README.md`。owner 指示"按设计文档实现"，§11 阻塞项均按推荐：

- **凭据写法**：`lark-bot` 条目在 `config` 里显式写 `appId` / `appSecret` / `domain`（值或 `env:NAME`，整份 `config` 做 `env:` 替换，修好 `encryptKey` 等字段的 `env:` 不生效）；`LARK_APP_*` 只作为至多一个条目的兜底。两个兜底条目、重复应用（同 appId + domain）、重复账号、多条目时非法账号名，都让守护进程启动失败（控制台写入前同样报出）。
- **出站退路**：多账号时 `deliver` / `systemReply` / `replyCaps` 不再按通道 id 退回，只有该 id 恰好一个运行中账号时才退回；compositor、输出工具按 `(channel, account)` 选实例；lark-bot 适配器拒绝发往别的账号的路由。单账号时是否取消退路留给 channel-stamping §10 第 5 项。
- **create-lark-bot**：G1，上游加 `--env-prefix`，控制台对非 `default` 账号传 `--env-prefix LARK_<ACCOUNT>_`；开通写入前复查同账号、变量名冲突、appId 重复、启动校验。
- **通道条目上的 `agent`**（§11 第 4 项）：暂不做。
- **第二阶段**（兄弟机器人识别）：不做，等 live 核实飞书是否把机器人的群消息推给同群其他机器人（§11 第 5 项）。

## 决定 9：宿主的 resolve / outbound 回调与代人作答；宿主队列按原 origin 重新派发 —— 采纳

日期：2026-10-07。owner 在对话中同意推进这两项上游事项。方案见 `docs/design/host-callouts/README.md`、`docs/design/inbound-redispatch/README.md`：

- `host.hello.callouts` 接受 `true`（即 `["route"]`）或 hook 列表 `route` / `resolve` / `outbound`；`resolve` 超时或出错时退回本地策略，`outbound` 任何失败都拒绝。宿主连接可用 `resolve { onBehalfOf }` 代被问的人作答，日志记 `by.via: "host:<name>"`。
- `inbound.redispatch { cursor, agent?, session?, launch? }`：把宿主队列里的条目以原 origin、内容与回复路由派发到指定会话，同一 cursor 至多派发一次，`aio explain` 双向可查。用于宿主离线或回调超时期间进队的输入在之后自动送达，不必请人重发。

## 决定 10：宿主 token 文件、/ws 心跳与接管、bridge 首次握手失败重试、通道变更热生效 —— 采纳

日期：2026-10-07。owner 在对话中同意推进。方案见 `docs/design/host-token-file/`、`docs/design/host-liveness/`、`docs/design/bridge-first-connect/`、`docs/design/live-channels/`：

- `aio serve --token-file` / `host.tokenFile`：存在则读，不存在则生成（0600，权限检查同 `.env.live`），使不与守护进程同机的宿主在重启后仍能认证。
- `/ws` 服务端心跳；`host.hello { takeover: true }` 在 token 正确时替换半开的旧宿主连接并告警。
- bridge 通道首次 hello 失败时标为 `failed` 并按退避重试，不再阻止守护进程启动。
- 经 `PUT /api/config` 的通道增删热生效（`applied: "live"`），只启停变化的通道。

## 决定 11：实时语音会话（live）—— harness 出语音，通道出媒体对端

日期：2026-10-08。调研见 `docs/research/codex-realtime-live.md`（真人语音实测）。owner 指示：入会必须是 Codex realtime v3 这类语音原生能力，不是文本 agent 转语音；会中委托出来的 Codex 工作与文字会话**同权限**。

- **分工**：实时语音是 harness 的能力（`HarnessSession.live`，目前只有 Codex：`thread/realtime/start`，v3，WebRTC）；通道只提供"媒体对端"（`ChannelAdapter.openLive(account, target)` → `LiveEndpoint`：一段 WebRTC offer、`answer(sdp)`、`close()`、`ended`）。网关在两者之间转交 SDP，**音频不经过 agents-io**。
- **挂在会话的 thread 上**：live 打开在调用者所在 session 的 harness 会话上，语音端带着这个 session 的历史入会；文字 turn 与语音并行；会后同一个 session 用文字接着聊。一个 session 同时至多一个 live。
- **委托 turn 归 lane 管**：语音端每次委托（Codex `handoff_request`）记成一条输入（`transcript` 块，`origin.principal = null`，`channelContext.live = true`，回复路由 = 发起 live 的那个路由），随后 Codex 自己开的 turn 以 `turn.started{initiator: 'harness'}` 交给 lane，lane 把它当作当前 turn（排队、工具、来源标记照常），turn 本身没有回复路由：答案由语音说出，不自动发到 IM。委托时已有 turn 在跑，则记成该 turn 的输入（Codex 合并进去）。
- **权限**：委托 turn 用 thread 当时的设置，即与文字会话相同（owner 指示）。来源照决定 4/5 只标记（`external`），不降档。
- **日志**：`live.started` / `live.transcript`（双方，每句一条）/ `live.handoff` / `live.ended`，都进 session 日志。
- **工具**（宿主 MCP）：`live_join { target, instructions?, voice? }`（在当前 turn 的通道上打开对端，target 由通道解释，例如会议号）、`live_say { text }`（让语音端说一段话）、`live_leave`。委托 turn 里同样可用，所以会里说"挂了吧"能离会。语音转述不可靠：要紧的结果应另用 `send_message` 落成文字（工具说明里写明）。
- **结束**：任一端结束（对端离会、harness 关闭、`live_leave`、守护进程停止）都关闭另一端并记 `live.ended`。守护进程重启不恢复 live。

### 决定 11 补记：模块 harness 与 frames 传输

- **模块 harness**：`harnesses.<name>` 可写 `{ use: 'module', module, export?, config?, env?, cwd?, run?, profiles?, options? }`（封闭 schema）。`module` 的解析同通道模块（相对配置文件、绝对路径、包目录或裸说明符），`config` 做 `env:NAME` 替换；模块不存在或有未知键是配置错误。模块导出一个 `HarnessFactory`（默认 `createHarness`，否则 `default`，或 `export` 指定的名字），收到 `HarnessFactoryInit = { name, config, log, harness(name), blobs? }`；`harness(name)` 给出另一个已配置实例的 adapter，语音 harness 可以把委派回合交给文本 harness。网关在启动时导入模块、运行工厂；导出不是函数、工厂抛错或返回的不是 adapter 都使启动失败，错误里有实例名。实例仍包在 `InstanceHarness` 里。（2026-11-23，core-slimming G3：模块 harness 的适配器可以声明 `detach` / `dispose` / `adopts`，停止与重启时与内建适配器同样对待；也可以声明 `compact` / `modes` / `ownerProfileSwitch` / `displayName`，`/compact`、`session.compact`、`/plan`、`/bypass` 只读这些声明，不看实例种类；还可以声明 `sessionEnv` 并实现 `ownProcess`（launch 会话与任务运行的 env 怎么到它），open 参数带该 agent 的 `instructions`（过渡期另在 `options.developerInstructions`），工厂的 `blobs` 读网关的 blob 存储。见 `docs/E2E.md` §0"Harness 实例"。）
- **frames 传输**：`LiveEndpoint.offer` 与 `LiveStartArgs.transport` 都是 webrtc 或 frames 的联合；frames 带 `audio: { encoding: 'pcm16', rate }`、可选 `video: { encodings }` 和 `media: LiveMedia`（`frames` 为对端采集的 `LiveFrame`，`send` 播给对端）。`HarnessLive` 增加 `transports?`（缺省 `['webrtc']`）和 `video?`，`start` 返回 `{ answerSdp? }`，只有 webrtc 需要答复。`live_join` 在 `start` 之前拒绝 live 不支持的传输（错误里有传输名），并关闭端点、不留登记；frames 端点的 `media` 直接交给 harness，live 未声明 `video` 时滤掉视频帧，只对 webrtc 调 `endpoint.answer`。其余流程（`live.started` / `live.transcript` / `live.handoff` / `live.ended`，对端结束即结束语音，`live_leave` 与网关停止两头都结束）不变。`MediaKind` 增加 `video`。
- 视频按静态帧传，因为 WebSocket 类实时服务收的是图片输入；以后需要时可以再扩展。

## 决定 12：核心原则；全模态进核心；agent 之间的通信只做 IO

日期：2026-10-10。讨论记录见 `docs/ROADMAP.md`。

- **核心原则**：日志是唯一真相，各端是可升级到全保真的投影；模型只看文本与来源，工具按需开启；承诺写成可检验的不变量；守护进程升级不丢对话与 turn；只做 IO，不做真相。全文见 `docs/ROADMAP.md` §1。
- **全模态进核心**（owner）：输入输出覆盖文本、图片、文件、音频、视频；实时语音是核心能力，不是通道插件。修订 `docs/design/thin-bridge.md` 的"不统一语音、不进核心"。
  - **修订（2026-11-23，决定 16）**：live 部分由决定 16 修订：live 的协议、事件与 LN 不变量留在核心，`live_*` 工具、各通道与 harness 的 live 实现是模块（决定 16 "修订决定 12"）。
- **agent 之间的通信**：对话方（消息）与调用方（任务）两种形态都做，另有发现、观察与控制、因果链与防循环（`docs/ROADMAP.md` §2）。**x-work-os 是协调的真相来源，agents-io 只负责 IO**（owner）：不记任务状态、分工、验收。
- **宿主的两个面**（owner 认可，2026-10-10）：宿主的业务交互走 agent 的工作区（环境面），agents-io 只承载宿主对 IO 的控制（控制面）。现有宿主协议按此复查，能改成 agent 在工作区里直接调宿主命令的，收窄。见 `docs/ROADMAP.md` §1 第 7 条。
- **代为审批**（owner）：agent 可以代另一个 agent 的请求作答，作为新的 Resolver 种类提供；与 `onBehalfOf` 一样须显式开启，日志记 `by.via`。

## 决定 13：按原则自决的一批事项

日期：2026-10-10。owner 指示：能由 `docs/ROADMAP.md` §1 原则推出的细节由维护者（agent）自行决定并在此记录依据；只有改原则、原则冲突、只有 owner 能做的事、仓库外不可逆的动作才上报。依据见 `docs/INVARIANTS.md`、`docs/design/host-surface-review/`、`docs/design/agent-messaging/`。

| 事项 | 决定 | 依据 |
|---|---|---|
| 通道冒充（INVARIANTS ID-3） | 采纳 `docs/design/channel-stamping/` 推荐方案（C 校验拒收、F4 一个 id 一种适配器、E3 证据 = 配置 ∩ caps） | 原则 4：`Origin` "客户端不能设置"的承诺必须成立 |
| 排队输入在停止 / 重启时丢失（IN-1、RS-6） | 停止时把排队与悬挂轮次的输入明确记 `input.rejected` 并通知渠道；重放留给 claude-persistence | 原则 1、§3 第一条不变量 |
| outbox 崩溃后重发 | 发送前落"进行中"记录；重启后遇到即结算为 `unknown`，不自动重发 | 原则 1、4 |
| 多机器人时停掉的账号被改写为另一账号发出 | 拒绝（`unknown_channel`），不退回 | 决定 8 |
| `SendOp.as` 未接线；`live_join` 并发泄漏端点 | 接线；并发 `live_join` 第二个拒绝 | 原则 4（POSITIONING §2 身份表明）；决定 11"同时至多一个 live" |
| `aio explain` 不能从副作用反查（EX-2） | 增加按 operationId / 事件反查到轮次与输入；系统回复、`deliver`、`live_say` 记痕 | 原则 4 |
| `host.hello.lease` | 删除；HOSTS §6 改为 `onHostDown: "keep"` + 定期刷新 `expiresAt` | 原则 4（未实现的承诺不留） |
| `AGENTS_IO_TURN_PROVENANCE` | 删除，保留 `AGENTS_IO_RUN_ID` | 原则 2、7（值恒定，无信息） |
| `resolve` / `outbound` 回调 | 冻结，不再扩展 | 原则 6、7（无使用者） |
| 来源行加 `ref=channel:<通道>/<消息 id>` | 加；决定 4 的"写命令来源标记"改为宿主经 `aio verify` 核验引用 | 原则 2、7 |
| 输出工具默认开启（`config.ts:727`） | 改为默认关闭，按 agent 配置开启；dev-gateway 配置同步 | 原则 2 |
| `onBehalfOf` 与 agent 代批 | 共用一个显式开关，默认关（已实现为 `policy.answerOnBehalf`，未开启答 `on_behalf_not_allowed`） | 决定 12 |
| agent 通信地基（agent-messaging 提案 §待拍板 1–8） | 全部按提案推荐；默认跳数 8、同一对 15 分钟 10 轮，属可调参数。**已实现（2026-10-11）**，与提案不同之处（`daemon` 证据单独成类型、回流要求平台证据、`as` 暂不改格式、不做 `announce`、`aio e2e` 场景改为 core 测试等）见提案 §12 | 原则 1、4、6；决定 4/5/12 |

### 决定 13 补记：B 组（宿主接口收窄）的执行细节

日期：2026-10-11。以下细节由维护者按原则自定：

- **`lease` 删除后旧宿主不被拒**：协议对象允许多余字段，带 `lease` 的 `host.hello` 照常通过、字段被忽略。只拉取的宿主的租约做法是 `onHostDown: "keep"` + 定期重推、刷新 `expiresAt`（同版本只改 `expiresAt` 的重推算一次变更，不是空操作）。
- **`ref` 是 `InputRecord` 的独立字段 `channelRef`，不放进 `channelContext`**：`channelContext` 有适配器与本地客户端可写的部分，`ref` 是供宿主核验的事实，只能由网关按核对过的信封盖章（原则 4）。来源路径：直接派发、只记录、watch；补投与话题转交沿用原输入的引用。说明行里原样输出、不截断（邮件 Message-ID 可能很长），含空白或引号时整体加 JSON 引号；Codex 头里也不加引号，与 Claude Code 一致，方便 agent 原样复制。
- **输出工具开关的层次**：顶层 `outputTools` 保留，含义收窄为各 agent `tools` 的缺省值，缺省 `false`；有任一 agent 开启时网关才起 MCP 服务。e2e 的场景 agent 跟随配置里默认 agent 的 `tools`（或顶层 `outputTools`），示例配置给 `assistant` 开启。
- **代答开关名 `policy.answerOnBehalf`，错误码 `on_behalf_not_allowed`**：与 `launch_not_allowed`（部署方没有授权该能力）同一形式；非宿主连接仍先得到 `not_eligible`；未开启时 `features` 不列 `resolve.onBehalfOf`，宿主可按能力名判断。

### 决定 13 补记：`resolve` 回调有了使用者（2026-10-21）

冻结 `resolve` 的依据是「没有使用者」（原则 6、7）。第一个宿主应用 2026-10-08 起用它把审批交给对话的主人，现在要「总是允许」的规则、无人值守的请求早过期、执行前的模型审查。原则 7 把审批列在控制面，所以按决定 13 的规则由维护者解冻这几项，不改原则：

| 事项 | 决定 | 依据 |
|---|---|---|
| `resolve` 回调带 harness 原始请求（`native`） | 加，feature `resolve.native`；`Policy.resolve` 第三个参数 `{ native }` | 宿主的规则要匹配命令与路径；事件体只有一行标题。`native` 本来就进 full 档的事件，宿主连接本来就读得到 |
| 模型审查 | 接线 `modelReviewer` → 宿主钩子 `review`（feature `callouts.review`，超时 `hostCallouts.review.timeoutMs` 默认 15 s）；`model` resolver 加 `escalate` | `Resolver.model` 与 `ModelReviewer` 已在协议里（决定 9）；放在 `resolve` 里同步做会挡住 lane 的串行队列 |
| `human` resolver 的 `timeoutMs`、`note`、`allowSessionAs` | 加，feature `resolver.human.extras` | 过期时长按回合不同（没人在场时短）；卡片上要说明为什么问、「总是允许」会记下什么；「总是允许」落在宿主（能撤销），不写进 harness 的权限文件 |

`outbound` 仍冻结。

## 决定 14：测试集按不变量组织

日期：2026-10-11。复查见 `docs/design/test-suite-review/`。按决定 13 的规则由维护者依原则决定。

| 事项 | 决定 | 依据 |
|---|---|---|
| 四层（core / local / e2e / live）与测试名里的 `#编号` 标签 | 采用；第一步只做不改行为的三件事：`projects` 配置、给已点名的测试加标签、`check` 脚本 | 原则 4、5：改动能按承诺选测试，维护者（含 agent）知道红了的是哪条承诺 |
| §3.2 新编号（PR、CN、HC、SE、CT、RQ-5、OB、RT、RN、IN-7、TP、MD、LA-3） | 写进 `docs/INVARIANTS.md` | 原则 4：安全边界等真实契约要有承诺统领 |
| c2（无承诺的功能测试） | 移入 `local` 层；坏了就删或重写，不机械改断言；本次不批量删 | 原则 2（呈现是投影）、原则 4 |
| c1（重复、钉实现细节、测已删除的东西） | 删除 | 原则 4 |
| "不成立"条目 | 每条都要有 `it.fails`；`check` 先警告，补齐后改为报错 | 原则 4：修好时测试变红，承诺状态自动可见 |

**实施（2026-10-11）**，按上表做完，`docs/TESTING.md` 写明怎么跑。与复查稿不同的地方，依原则自决：

- **测试不再依赖 `dist/`**：vitest 把 `@agents-io/*` 指向各包 `src/`，起子进程的 fixture 用 `scripts/source-loader.mjs`（node `--experimental-transform-types`）。复查只点了 jsonl-bridge，实际整个套件都要先构建（原则 4：core 必须随时能跑）。
- **多加两个编号**：CF-7（监听的授权：主人任意、agent 只按白名单、只能删改自己建的）、CF-8（飞书平台需求清单与注册的处理器一致）。复查把这两组算成 b 却没给编号；有人依赖、就要有承诺（原则 4）。
- **c1 少删了几条**：`session-launch` "host.hello advertises session.launch"（`host-callouts` 那条并不断言 `session.launch`）和 `daemon/test/topics` "agents without the session_* tools get no topic hint"（唯一断言 agent 的 `tools: false` 压过顶层 `outputTools: true` 的测试）保留；`watch.test.ts` 的授权测试删掉后，删除与覆盖权限那一半另留一条；`admin-topics` 的 run 部分并进 `protocol.test.ts` 的 PR-1 schema 测试。删掉 21 条（复查列 23 条，保留上面两条）。
- **分类按 §3.1 的判据逐条重读**，各文件 a/b/c2/d 的个数与 §2 表有出入（例如飞书的群提及门控、邮件的自动回复过滤没有承诺，进 local）；没有承诺的留在 core 的一条也没有。
- **"不成立"都写成了 `it.fails`**（25 条，含读新编号时发现的 IN-7、SE-1）；LN-4 的 Codex 迟到 `live.ended` 用假 harness 复现不了，写成 `it.todo`。原以为不成立或未测、写测试后发现成立的：DL-3、HQ-1（网关层跨重启）、ID-6、LN-1、LN-5、RS-3（现状如实）、RS-7、RS-8、CF-4、RS-1 的 blob。

- 补记（2026-10-11，决定 13 的 DL-5 修复）：默认 `Policy.outbound` 对触发本轮的输入全部来自主人的一轮（与 `plan` 给 `bypass` 的判据相同：`inputs` 非空且每条的主体带 `owner`）放行任何目的地，包括 `live_join` 的会议。依据决定 4、5：这一轮的 harness 已能联网、执行命令，agents-io 再拦外发只减功能、不减风险。其他轮仍只放行本轮回复路由与预登记路由；宿主声明了 `outbound` 时由宿主决定。
  - 修订（2026-10-11，合并评审）：判据看本轮的输入，不看 `run.profile`。live 委托的一轮沿用 thread 上一轮的设置（决定 11，可能是主人那轮的 `bypass`），但触发它的是会议里的委托（`principal = null`）；只按 profile 放行，会议里任何人都能借主人的档把消息发到任何地方。决定 11 的"同权限"指 harness 权限，不改；外发目的地是 agents-io 自己的检查（原则 4），按"是不是主人在说话"判断。

- 补记（2026-10-11，不成立积压清完）：剩下的 `it.fails`（IN-1 五条、IN-5 两条、EX-2 一条）都修好改成 `it`；LN-4 的 `it.todo` 其实能用假 harness 复现（`stop()` 先返回、`live.ended` 后到），修好后也是 `it`。依原则自决的细节记在 INVARIANTS 各条的"决定"：入站去重键放在守护进程的 session 日志里（input id 由 `(channel, account, 消息 id)` 派生，lane 打开时从日志重建已接纳的 id），不另建表（IN-5）；接纳途中策略钩子抛错是拒绝（`policy_error`），id 不占用（IN-1）；`live_say` 不经 outbox，但留下与投递相同的日志与 `daemon_outbound` 记录（EX-2）。积压清空，按上表 `pnpm invariants:check` 改为有漂移即退出码 1；没有 `it.todo` 留下，所以没有保留"只警告"的一档。

## 决定 11 修订：会中委托按说话人定权限

日期：2026-10-12。owner 选择"按说话人区分"（原文"会中委托出来的 Codex 工作与文字会话同权限"作废）。背景：委托的一轮沿用 thread 上一轮的设置，主人入会后会里任何人都能驱动 `bypass` 轮（执行命令、读写文件），出站检查挡不住 harness 本身。

- 委托的一轮按触发它的输入定档（与文字轮同一个 `Policy.plan`），不再沿用上一轮。
- **能认出说话人是主人**（通道给出说话人，证据经身份映射认定为带 `owner` 标签的成员）：`bypass`。
- **其他情况**（认不出说话人、说话人不是主人、平台不给可信的说话人身份）：`restricted`；需要审批的请求不自动拒绝，而是在发起 live 的那个对话（`controlRoute`）里问主人（`human` resolver，principals 为发起 live 的人），主人批准才执行。
- 说话人身份由通道的媒体对端提供（可选能力）；没有提供时一律按"认不出"处理。飞书会中语音目前不保证可信的说话人身份，所以实际效果是"受限 + 审批找主人"，直到会议通道能提供为止。
- **实施（2026-10-12，细节依原则 4 自决，见 INVARIANTS LN-7）**：说话人是媒体对端的可选能力 `LiveEndpoint.speaker(atMs)`，网关按入站同一条路径盖章（证据按条目封顶、`Policy.identify`）。harness 的沙箱在 live 期间设成"没有输入时的档"（`LiveStartArgs.delegationRun`；Codex 用 `thread/settings/update`，文字轮次结束后再设回），委托轮次从这一档开始；放不放行审批由 lane 按计划的档决定；harness 报告的开始档比计划与底档都宽（例如陌生人的委托被并进主人正在跑的 `bypass` 轮）时 lane 立即打断。审批卡片经 `turn.delivery_added { reason: "approval" }` 出现在 `controlRoute`；发起人记在 `live.started.startedBy`，认不出发起人时自动拒绝。

## 决定 15：外部持有的会话；陌生人的消息由主人选择放行

日期：2026-10-13。方案见 `docs/design/external-holder/README.md`。

- **允许外部持有者**（owner）：总体方向"agents-io 是唯一拉起 harness 的地方"修订为"一个会话同一时刻只有一个持有者：agents-io 的 lane，或挂上来的外部进程（原生 TUI、宿主拉起的 agent）；路由、身份、投递、审批对两者相同"。
- **离开后默认由机器人续接同一段对话**（`whenAway: "lane"`，owner）：lane 用持有者留下的原生会话 id 续接（claude `--resume`、codex `thread/resume`），回来时 TUI 再 resume 同一会话，能看到离开期间的轮次。`queue` 可选。
- **"离开" = `aio tui` 拉起的 TUI 进程退出**（owner）：不按空闲时长判定；TUI 开着、人走开仍算在场。手动 `/away` 以后需要再加。
- **Codex（S1）与 Claude（S2）桌面模式同时做**（owner）。
- **陌生人的消息由主人选择放行**（owner）：`policy.strangers: "drop" | "ask"`，默认 `drop`（现状）。`ask` 时，陌生人私聊机器人或在群里 @ 它，主人的私聊里出现一张卡片：允许这一次 / 以后都允许 / 忽略。允许后原消息按原发送者投到该会话（`restricted`，审批找主人）；"以后都允许"把此人记为带 `guest` 标签的持久身份。谁可信由主人决定，agents-io 只提供"问主人"的机制（POSITIONING §2）。
- **实施（2026-10-13）**：`aio tui`。Codex：终端是同一 app-server thread 的另一个客户端（`HarnessAdapter.nativeClient`），会话仍由 lane 驱动，终端退出不影响会话（LN-8）。Claude Code：终端接管，持有者就是 lane 该实例的适配器（`ClaudeTuiHarness`），输入经终端自己拉起的 bridge 写 inbox，过程与审批经 hooks；终端退出即"离开"，下一轮无头 `--resume` 同一会话（LN-9）。陌生人放行（ID-9）。没有单独的持有者状态机：lane 的"一个 session 一个写者"已经保证 HD-1/HD-2，持有者变化记为 `runtime_restart` 通知与 `session.bound`。

## 决定 16：瘦身；live 的协议留核心、实现做模块；实现语言不换；定位扩展

日期：2026-11-23。owner 全部采纳 `docs/design/core-slimming/README.md` 的推荐（该文 §9）。

- **功能分级**（owner）：按 core-slimming §2 执行。内核不认识任何具体通道、harness、模型；内建适配器与第三方走同一条契约（`use: "module"` / JSONL 桥）。改运行配置的聊天命令（`/model` `/effort` `/agent` `/preset` `/plan` `/bypass` `/compact`）、预设、陌生人放行、模型生成的话题标题归 **host** 级：agents-io 只留钩子，现有实现降为可替换的模块，默认部署的行为不变（原来开着的照旧开着，陌生人放行照旧缺省关）。
- **修订决定 12**（owner）："实时语音是核心能力"改为：live 的协议、事件与 LN 不变量留在核心；`live_*` 工具、各通道与 harness 的 live 实现是模块。全模态内容（文本、图片、文件、音频、视频块）仍是核心。
- **实现语言**（owner）：参考实现继续用 TypeScript（Node 24），不重写。语言中立靠协议、JSON Schema 与一致性 fixture（core-slimming G8）。有宿主要把内核嵌进进程时，再按 core-slimming §8 只移植内核，首选 Rust。
- **定位**（owner）：POSITIONING §9 生效：agents-io 是各 agent 框架共用的会话 IO 运行时；南向接 harness（原生、ACP、AG-UI、JSONL），北向接通道与投影（原生、JSONL、Chat SDK 桥；AG-UI / ACP / MCP / A2A 投影），宿主经 `Policy` 与宿主协议。
- **守卫**：`pnpm boundaries:check`（core-slimming §6），基线只降不升；新违例在代码里修掉。搬家 PR 只搬代码或抽接口、不改行为；INVARIANTS 不因搬家而改。

## 决定 17：codex 协议不要卡死

日期：2026-11-25。owner 原话"codex 协议不要卡死"。背景：Codex 会自己升级（`codex` 链接、Codex 自管的 app-server daemon；本机 2026-11-24 已到 0.172.0），适配器只认已验证的版本线（0.160、0.171），新版本一来就在第一次用到实例时拒绝，部署跟着停摆；协议里不认识的东西（没处理的服务端请求、还没登记的 thread 的请求、形状变了的通知）也可能让一轮卡住，或从回调里抛出去。

- **版本**（owner）：低于最老的已验证版本线（`SUPPORTED_CODEX_LINES[0]`，0.160）照旧明确拒绝（`UnsupportedCodexVersionError`，文字不变）；已验证的线照旧、不告警；更新的、没验证过的版本（0.172、0.180、1.x，以及两条已验证线之间的）照常运行，每个适配器告警一次：守护进程日志一条 warn（第一次连上时，通常是启动时的 probe），第一个会话的事件流里一条 detail 级的 `notice`，文字说出版本、已验证的线，并指向 `harness/codex/scripts/gen-types.sh`。读不出版本（`initialize` 的回答没有可解析的 `userAgent`）也照常运行并告警，`probe` 报 `unknown`。`allowUnknownVersion: true` 仍是"什么版本都跑、不告警"；新增 `strictVersion: true`（要显式打开）恢复以前的做法：没验证过的、读不出的都拒绝。两者都给时 `allowUnknownVersion` 优先。
- **协议不卡死**（owner）：每个服务端请求都在有限时间内得到答复；不认识的通知不让会话结束。具体做法依原则自决，承诺写成 INVARIANTS HC-9：适配器不处理的方法立即答 `-32601`（照旧）；没有 thread 的请求立即答错误，记成这个连接上各会话的 `native`；发给还没登记的 thread 的请求最多等 10 秒（或缓存满 256 条），之后答 `-32603`，别的客户端已经答了的（`serverRequest/resolved`）不再答；审批请求带着不认识的字段或决定种类时照常打开，只给能映射回去的决定（0.171 的 `humanCommand` 只给一次性的决定）；参数完全读不了的答这种请求的拒绝，记 `native` 和一条 `notice`，这一轮接着走；通知映射抛错时记 `native` 和一条 detail 级 `notice`，会话照常；RPC 层的处理函数抛错不再传到传输层。
- **不变**：已验证的线上，事件流、帧、错误码与文字都不变；验证一条新线的做法照旧（`harness/codex/README.md`"Supporting a new codex line"）：告警说的是"没验证过"，不是"支持了"。

## 决定 18：文档不挡合并

日期：2026-12-10。owner 问为什么每个修复都要 15 到 50 分钟。修订决定 14 的"`check` 有漂移即报错"。

- **变更记录就是 git**：改动不再往 `docs/HOSTS.md` §4.5 之类的带日期条目、`docs/INVARIANTS.md` 开头的带日期说明里追加；已有的留着，不再加新的。对宿主可见的协议变化照旧写进它所在的那一节（那一节说的就是现在的协议）。
- **不变量与 schema 漂移只报告**：`pnpm invariants:check` 与 `pnpm schema:check` 在 `pnpm gate` 里和 CI 里只报告（gate 的汇总写 `REPORT`，不算失败），不挡合并；单独跑时退出码照旧，看到了就顺手修。
- **设计文档在设计变了时改**，不是每个改动都改。
