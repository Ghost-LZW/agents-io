# agents-io

[English](README.md) | **简体中文**

**Agent 的输入输出基建。** 将不同通道的输入变成统一信封，将 Claude Code 和 Codex 会话的过程变成可订阅、可续传的事件流，再把输出投递到各个通道。

agents-io 提供底层机制。信任、审批、模型选择、任务和记忆由宿主管理，通过 `Policy` 钩子接入。项目边界见 [定位文档](docs/POSITIONING.md)。

## 工作原理

```text
飞书 / 邮件 / 私有通道 (JSONL) / 终端
                 │
                 ▼
          InboundEnvelope ─▶ Ingress (Policy) ─▶ Lane (每个 session 一条队列)
                                                        │ startTurn / steer / interrupt / respond
                                                        ▼
                                               Claude Code / Codex harness
                                                        │ HarnessEvent
                                                        ▼
                       多端订阅 ◀── Hub (fromSeq, tier) ◀── SessionLog (seq)
                       通道投递 ◀── Compositor + Outbox (流式卡片、幂等)
```

## 包

| 包 | 用途 |
| --- | --- |
| `packages/protocol` | 入站信封、会话事件、命令、通道与 harness 接口、`Policy` 钩子、进程外 JSONL 帧及客户端帧；`schema/` 下有 JSON Schema。 |
| `packages/testkit` | 事件流、通道与 harness 一致性检查；`FakeChannel` 和 `FakeHarness`。 |
| `packages/session` | 带序号的内存或 SQLite 日志、订阅与快照、Lane 的合批、steer、对账与审批处理，以及默认策略、Outbox 和 Compositor。 |
| `packages/host-mcp` | 给模型的工具：内核的通道中立输出工具（`send_message`、`send_file`、`ask_choice`、`mention`、`reply_to`、`get_channel_context`）和模块的工具组，经 MCP 提供；也是对外 MCP 端点的服务端。 |
| `harness/claude-code` | 通过 Claude Agent SDK 驱动 Claude Code；`aio tui` 的终端接管和它的 `aio tui-bridge` 也在这里。 |
| `harness/codex` | 通过 stdio 或 Unix socket 使用 `codex app-server`；宿主重启不会打断进行中的轮次。 |
| `harness/jsonl-bridge` | 通过 stdio 接入用任何语言编写的 harness（`use: "bridge"`），声明、停止与重启、blob 访问与进程内的一样；`serveHarness` 把一个适配器服务成这样的程序。 |
| `harness/acp` | 把任何 Agent Client Protocol 的 agent（Claude Code 的 ACP agent、Gemini CLI、codex-acp 等）作为 harness 运行（`use: "acp"`）：能力来自 agent 的 `initialize`，审批请求即审批，`session/load` 续接。 |
| `channel/lark-bot` | 官方飞书/Lark 机器人，支持长连接和流式卡片；可用 [create-lark-bot](https://github.com/Ghost-LZW/create-lark-bot) 创建应用，也可以在控制台开通（`POST /api/bots/lark`，schema 在本包的 `schema/` 下）。 |
| `channel/mail` | 通过 IMAP 收信、SMTP 发信，以 DKIM/DMARC 作为身份证据。 |
| `channel/jsonl-bridge` | 通过 stdio 或 socket 接入用任何语言编写的私有通道。 |
| `packages/kernel` | 不含任何模块的守护进程内核：网关、配置解析、模块宿主与注册表、本地 socket、宿主与客户端协议服务、记录、与控制台之间的接缝。不依赖任何通道或 harness 包；不给注册表时就是空的（`coreRegistries`），只跑嵌入方交给它的通道和 harness。 |
| `packages/console` | 给网页界面用的控制台 API：admin HTTP 端点与 `/ws`、登录链接、遮挡机密的配置编辑，以及通道与 harness 模块贡献的 admin 路由。只依赖 protocol 与内核。 |
| `packages/daemon` | `aio` 守护进程与命令行：组合根，在内核上注册内建的通道、harness 和功能模块（话题标题、模型工具组、主人命令、预设、陌生人放行，以及可选的对外 MCP 端点，给守护进程之外的 agent），接上控制台，并以它们为缺省再导出内核与控制台的 API。 |
| `packages/daemon-e2e` | `aio-e2e`（`pnpm e2e`）：对配置里真实的 Claude Code 或 Codex 跑端到端场景，每个场景一个进程内守护进程；私有包，不属于守护进程包。 |
| `plugin/xm-hub` | 插件，不属于守护进程：把会话作为 [xm](https://github.com/Ghost-LZW/xm) hub 的 provider，hub 的客户端（浏览器、手机）经它和会话对话。它是只用公开模块契约（只依赖 `@agents-io/protocol`）的功能模块，只有配置文件在 `modules` 条目里写了它才加载；工作区里没有包依赖它。见[它的 README](plugin/xm-hub/README.md) 和 `examples/xm-hub`。 |
| `examples/dev-gateway` | `aio-dev`，兼容 `aio` 旧名称的包装。 |

## 快速开始

需要 **Node.js 24+** 和 **pnpm**。

```sh
pnpm install
pnpm build
pnpm test                 # 单元测试；真机测试默认跳过
```

真实 Claude Code、Codex 和飞书的完整配置及端到端测试见 [E2E 指南](docs/E2E.md)。设计与调研资料见 [文档目录](docs/README.md)。

## 许可证

[MIT](LICENSE)
