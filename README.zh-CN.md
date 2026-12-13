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
| `examples/dev-gateway` | `aio-dev`，兼容 `aio` 旧名称的包装。 |
| `examples/quickstart` | 快速上手用的配置和桩 agent（见下文）。 |

可选的集成，运行守护进程用不到其中任何一个：

| 包 | 用途 |
| --- | --- |
| `channel/alertmanager` | 入站 Alertmanager webhook，渲染成确定的中文文本和飞书卡片，经 outbox 发到配置的通道，不经 LLM。 |
| `channel/http-webhook` | 入站 HTTP webhook，带 HMAC-SHA256 校验、防重放和 SQLite 持久化。 |
| `channel/provider` | 自定义事件源 provider 的运行时（daemon 与 poll 两种模式），带持久游标和去重；`examples/providers` 里有一个例子。 |
| `packages/native-dispatch` | 在手动打开的 Codex 与 Claude Code 会话之间投递消息。 |
| `channel/persona`、`harness/persona`、`packages/persona-runtime` | 接 [Persona](https://github.com/nwverse/persona) hub：一个通道、一个运行它所管会话的 harness，以及把 agents-io 会话作为 Persona 运行时。 |
| `persona-plugin` | 一个 Persona 扩展（Go），把 Persona 助手作为 backend 接到守护进程上。 |

## 快速开始

需要 **Node.js 24 或更新**（`node --version`）和 **pnpm**。没有 pnpm：`corepack enable` 会提供本仓库锁定的版本（`package.json` 的 `packageManager`）。Node.js 24 自带 corepack，更新的 Node.js 可能不带（`npm install -g corepack`）。没有 root 权限时用 `corepack enable --install-directory ~/bin`，再把 `~/bin` 加进 `PATH`。corepack 第一次下载前会问一句，`export COREPACK_ENABLE_DOWNLOAD_PROMPT=0` 可以跳过。也可以不用 corepack，把下面每条 `pnpm` 命令写成 `npx pnpm@11.28.6 …`。

### 不要账号的快速上手

这一节用一个桩 agent 跑守护进程，它回答 `echo: <你说的话>`。不要模型、不要账号、不联网，除了 Node.js 什么都不用装。在本仓库的克隆里：

<!-- quickstart timeout=1200 -->
```sh
pnpm install
pnpm build
```

用 [`examples/quickstart/aio.config.json`](examples/quickstart/aio.config.json) 在后台启动守护进程。这份配置只有一个 harness，即桩 agent [`stub-agent.mjs`](examples/quickstart/stub-agent.mjs)，数据放在 `~/.agents-io/quickstart`，和别的 `aio` 守护进程分开。`aio` 命令就是 `node packages/daemon/dist/cli.js`，构建不会把它放进 `PATH`。

<!-- quickstart background ready="serving on" -->
```sh
export AIO_CONFIG="$PWD/examples/quickstart/aio.config.json"
node packages/daemon/dist/cli.js serve &
```

它打印 `serving on …` 之后，发一条消息并等回答：

<!-- quickstart expect="echo: hello" -->
```sh
node packages/daemon/dist/cli.js input --wait "hello"
```

先打印这条输入的 id 和 `new_turn`，再打印 `echo: hello`。输入被拒时 `input --wait` 打印原因并以 1 退出。`node packages/daemon/dist/cli.js attach` 可以在同一个会话里交互：输入一行就发一句，`/help` 列出终端的命令，Ctrl-D 退出。想把活派出去、不守着终端、做完时被告知（`aio run --detach`、`aio wait`、`aio notify`），见 [docs/CHANNELS.md](docs/CHANNELS.md) §4 的“派出去，被告知”；只有一个飞书聊天时用 `/run <agent> <文字>` 和 `/waits`（同一文档 §2）。停掉守护进程：

<!-- quickstart -->
```sh
kill $!
```

CI 在干净的环境里照原样跑这段快速上手（`pnpm standalone:check`，见[测试](docs/TESTING.md)）。

### 接真实的 agent

自己写一份 `aio.config.json`，把真实的 harness 设为默认，例如：

```json
{ "harnesses": { "claude": { "use": "claude-code" } }, "defaultHarness": "claude" }
```

- `{ "use": "claude-code" }` 运行 Claude Code，要 `claude` CLI 在 `PATH` 上（或在这一项里写 `"executable": "<路径>"`）并已登录。
- `{ "use": "codex" }` 运行 Codex，要 `codex` CLI 并已登录。

守护进程依次找 `--config <路径>`、`$AIO_CONFIG`（上面 export 过的话先 unset）、`./aio.config.json`。一个配置文件都没有时，它运行 Claude Code、不开通道。配置、命令行和宿主协议见[守护进程的 README](packages/daemon/README.md)（英文）。[`packages/daemon/aio.config.example.json`](packages/daemon/aio.config.example.json) 是更完整的例子，但不能原样运行：它的 `lark-bot` 通道要 `LARK_APP_ID` 和 `LARK_APP_SECRET`，`bridge` 通道要 `python3`，而且 `cwd` 是相对这个文件的路径。

### 另一台机器：执行器

会话的 agent 可以跑在另一台机器上（同事的笔记本、一台服务器），守护进程留在原处。在宿主上，
`aio executor invite <名字>` 打印一个邀请链接；在另一台机器上，一条命令装好执行器并加入（不要
Node.js，不要 sudo；macOS 和 Linux，x64 和 arm64）：

```sh
curl -fsSL https://github.com/<this repo>/releases/download/exec-v<version>/install.sh | sh -s -- join '<invite link>'
```

之后在那台机器上都是 `aio exec …`（`aio exec run`、`aio exec status`、`aio exec --help`）。宿主一侧见
[守护进程的 README](packages/daemon/README.md#executors-a-harness-on-another-machine-remote)（英文）。

### 在 macOS 上连接 Codex App

在这台 Mac 上运行 `aio exec codex-app start`，用 `aio exec codex-app status --json`
确认 `connected: true`。在 App 中打开一个本地对话，执行器就能跟进这个对话并向它发送消息。
如果之前是从普通图标启动的，请先正常退出 App，再用上面的命令启动。
[桌面连接指南](packages/daemon/README.md#codex-app-on-macos)介绍了验证方法和版本要求。

### 测试

```sh
pnpm test                 # 单元测试；真机测试默认跳过
```

真实 Claude Code、Codex 和飞书的端到端测试见 [E2E 指南](docs/E2E.md)，设计与调研资料见 [文档目录](docs/README.md)。

## 许可证

[MIT](LICENSE)
