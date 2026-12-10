# agents-io docs 索引

agents-io 的 agent IO 层（多端输入 / 多端输出 / 过程可见 / 可扩展 gateway，runtime 直接用 Claude Code 与 Codex）调研、方案与评审。

**先读：[POSITIONING.md](POSITIONING.md)**：仓库定位与边界。agents-io 是输入输出基建，只提供机制；信任、审批、模型选择等策略通过钩子交给宿主（使用 agents-io 的系统，例如你自己的服务）。§9 说明它在众多 agent 框架之间的位置：各框架共用的会话 IO 运行时。

**方向：[ROADMAP.md](ROADMAP.md)**：要解决的问题、核心原则（决定 12）、agent 之间通信的能力清单与路线。判断新功能是否跑偏先读这里。

**动手跑：[E2E.md](E2E.md)**：`packages/daemon`（`aio`，`examples/dev-gateway` 的 `aio-dev` 是它的旧名包装）把全部包接进一个进程，本地两个终端、真实飞书、多端与重启的端到端测试。

**生产部署与双槽热更新：[DEPLOY.md](DEPLOY.md)**：`systemd` / `launchd` 单机部署与 Docker / Kubernetes 容器编排指南，包含双槽目录结构、权限与 `noexec` 说明、`--seed` 入口、`aio host update / status / rollback / keeper-reload` 与不可逆迁移备份恢复流程。

**改代码前后：[TESTING.md](TESTING.md)**：测试的四层（core / local / e2e / live）、测试名里的 `#编号` 标签、`pnpm invariants:affected`、合并前跑什么、合并后的总门禁 `pnpm gate` 和红灯时该做什么。承诺清单在 [INVARIANTS.md](INVARIANTS.md)。

**通道行为：[CHANNELS.md](CHANNELS.md)**：每个通道里 agent 能看到什么、它的输出怎么被渲染，以及和原生启动 harness 的区别。

**凭据代理与密钥库：[CREDENTIAL-PROXY.md](CREDENTIAL-PROXY.md)**：按实例关闭缺省、由执行端/宿主本地持有的 loopback HTTP 凭据代理与 `aio secret set|list|rm` 密钥库，以及诚实的安全边界说明。

**编写 IO 规则：[writing-io-rules.md](writing-io-rules.md)**：用统一的 `rules` 配置收件箱、延迟渠道推送、到期停放与有边界的 agent 协同应答，以及用 `aio rules test` 做演练（设计文档见 [design/io-rules/README.md](design/io-rules/README.md)）。

**确认与终端提示矩阵：[CONFIRMATIONS.md](CONFIRMATIONS.md)**：每个 harness（Claude Code、Codex、Antigravity、ACP）在无头、托管窗格、观察窗格和窗格外的全部 14 类确认/启动/权限/提问行为矩阵、启动自动策略（`launchAutoPolicy`）与不可远端应答项说明（由 `confirmations-contract.test.ts` 守卫）。

**再读：[RECOMMENDATION.md](RECOMMENDATION.md)**：边界内的设计，包括对比表、问题解答、架构、核心类型、实时端处理、批评取舍和 MVP 路线（r1 已按定位修订）。

## research/：参考项目与原生协议调研

| 文件 | 内容 |
|---|---|
| [research/claude-code.md](research/claude-code.md) | Claude Code 嵌入面：`-p` stream-json、Agent SDK、Channels、Remote Control、cross-session、hooks、续接；priority/origin、`can_use_tool` |
| [research/codex.md](research/codex.md) | Codex app-server（Thread/Turn/Item、steer/expectedTurnId、多连接广播、审批 first-wins）、exec/SDK、ACP 对比 |
| [research/happyclaw.md](research/happyclaw.md) | happyclaw：Claude SDK runner、共享 `StreamEvent`、观察与投递分离、CardKit 流式卡、封闭的渠道集合 |
| [research/botmux.md](research/botmux.md) | botmux：飞书 ↔ 真实 CLI 进程桥、4 条输出通道、remote-runner 协议、MCP gateway、会议设计 |
| [research/openclaw-channels.md](research/openclaw-channels.md) | openclaw channel 侧：ChannelPlugin 契约、MsgContext、路由/session key、progress drafts、pairing/信任分级 |
| [research/openclaw-runtime.md](research/openclaw-runtime.md) | openclaw runtime 侧：harness、`AgentEventPayload`、Gateway WS 订阅、queue mode、实时语音 consult |
| [research/multica.md](research/multica.md) | multica：Task 统一输入、`agent.Message` 7 类事件、bus fan-out、IM Channel 注册表、supplement 注入 |
| [research/meeting.md](research/meeting.md) | 飞书会议：实时转写、视频（无官方接口）、会议文档、会中聊天、语音发声（需 realtime 权限，本租户未开放）；Codex realtime 接口与真机探测 |

## design/：三份候选方案

| 文件 | 视角 |
|---|---|
| [design/thin-bridge.md](design/thin-bridge.md) | 极简：最小信封 + `native` 透传，只自建带 seq 的日志和订阅 |
| [design/event-sourced.md](design/event-sourced.md) | 事件溯源：一切 IO 都是 session 日志上的读写，Sequencer 作为唯一写者 |
| [design/human-ux.md](design/human-ux.md) | 体验优先：从每个端的需求倒推，RenderProfile、headline、handoff |

## critique/：对抗性评审

| 文件 | 视角 |
|---|---|
| [critique/feasibility.md](critique/feasibility.md) | 可行性与事实核查：Claude 合批、音箱无音频通道、Codex TUI 不能只读、重启丢 turn |
| [critique/ops-security.md](critique/ops-security.md) | 运维与安全：trust 粒度、身份伪造、审批安全、崩溃重放、限流、成本 |

## 待实现方案

| 文件 | 内容 |
|---|---|
| [design/claude-persistence.md](design/claude-persistence.md) | Claude Code 跨守护进程重启的轮次接管：`spawnClaudeCodeProcess` + `reinitialize()` + 常驻的 `aio-hold` 进程 |
| [design/channel-stamping/](design/channel-stamping/README.md) | 通道实例只能以自己的 `(channel, account)` 盖章；待拍板 |
| [design/harness-env/](design/harness-env/README.md) | harness 子进程继承哪些环境变量（inheritEnv）；待拍板 |
| [design/multi-lark-bot/](design/multi-lark-bot/README.md) §6 | 多机器人第二阶段：识别同部署的其他机器人；等 live 核实 |
| [design/external-holder/](design/external-holder/README.md) | 外部持有的会话：原生 TUI（桌面模式）与宿主自己拉起的 agent 挂到 agents-io 上做 IO；待拍板 |
| [design/core-slimming/](design/core-slimming/README.md) | 瘦身：核心流程、每个功能分级（core / module / opt-in / host / delete）、接缝缺口、阶段计划、只降不升的边界守卫（`pnpm boundaries:check`）、从 persona 学到的、实现语言；已采纳（决定 16） |
