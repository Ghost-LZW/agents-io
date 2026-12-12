# 怎样跑测试

> 决定 14（`docs/design/locus/DECISIONS.md`）：测试按不变量组织。复查与分类依据见 `docs/design/test-suite-review/`。承诺清单是 `docs/INVARIANTS.md`。真实平台与守护进程的手工步骤见 `docs/E2E.md`。

## 四层

层由文件后缀决定（`vitest.config.ts` 的 `projects`）：

| 层 | 文件 | 内容 | 命令 | 何时跑 |
|---|---|---|---|---|
| `core` | `*.test.ts` | 守着 INVARIANTS 里某条承诺的测试；每个测试名都带 `#编号` | `pnpm test:core` | 每次改动 |
| `local` | `*.local.test.ts` | 功能路径上便宜的测试（渲染、配置解析、适配器内部映射），没有承诺 | `pnpm test:local` | 与 core 一起 |
| `e2e` | `*.e2e.test.ts` | 起子进程、靠真实计时或轮询、跨很多层的冒烟；同样带编号 | `pnpm test:e2e` | 碰到它守的路径时；合并后的总门禁 |
| `live` | `*.live.test.ts` | 真实飞书、IMAP、Claude Code、Codex、ACP agent；没有对应环境变量时跳过 | `pnpm test:live` | 改通道或 harness 适配器、发布前，手动 |

`pnpm test` = core + local。测试直接跑源码（vitest 把 `@agents-io/*` 指向各包的 `src/`；起子进程的 fixture 用 `scripts/source-loader.mjs`），不需要先 `pnpm build`。live 的门：`LARK_APP_ID` + `LARK_APP_SECRET` + `LARK_TEST_CHAT_ID`、`MAIL_LIVE_IMAP_HOST`、`AGENTS_IO_LIVE_CLAUDE=1`、`AGENTS_IO_LIVE_CODEX=1`、`AGENTS_IO_LIVE_ACP=1` + `AIO_ACP_COMMAND`（ACP agent 的程序，装法见 `docs/E2E.md` §1.6）。

## 标签

- 测试名末尾写它守着的编号，可以多个：`it('close rejects queued inputs … #IN-1 #RS-6', …)`。失败报告里直接看到打破了哪条承诺。
- 按编号选：`npx vitest run --project core -t '#IN-1\b'`（`\b` 让 `#IN-1` 不命中 `#IN-10`）；不带 `--project` 时 core 与 e2e 一起选。
- 已知不成立的路径写成 `it.fails('… #IN-1', …)`，上面一行注释写它对应 INVARIANTS 的哪一条"不成立"。现在它"按预期失败"所以是绿的；有人修好了，它变红：把它改成 `it`，并改 INVARIANTS 的状态。
- 没法测的承诺先写 `it.todo('… #ID')`，让缺口在报告里可见。标了"不成立"的条目必须有 `it.fails`，只有 `it.todo` 时 `check` 报错：先设法复现（LN-4 曾以为假 harness 复现不了，其实可以）。

## 一致性 fixture

与语言无关的 fixture（`packages/testkit/conformance/`，格式见 `docs/design/conformance-fixtures/`）：录下的 harness transcript 和内核场景，都是 NDJSON。

- 一个场景文件（`.ndjson`，第一行是头 `{ "scenario", "description", "invariants": [编号] }`）就是这些编号的一条 core 测试：`scripts/invariants.mjs` 读头部，`check`、`list`、`affected` 都算它。跑它们的是 core 测试 `packages/kernel/test/scenarios.test.ts`（`scenarios/kernel/`，没有模块的内核）和 `packages/session/test/attention.test.ts`（`scenarios/attention/`），各跑自己目录顶层的 `*.ndjson`（不含子目录）；测试名带头部的编号，`-t '#IN-1\b'` 照样选得到。只有这些文件算数：别处（子目录里、别的目录里）带场景头的 `.ndjson` 没有运行器跑，`check` 把它报为漂移。加一个新的场景目录，先加跑它的测试，再把目录和运行器写进 `scripts/invariants.mjs` 的 `SCENARIO_DIRS`（`packages/testkit/test/conformance.local.test.ts` 查 `scenarios/` 下的每个场景都在运行器跑的目录顶层，且正是 `invariants.mjs` 算的那些）。
- 写场景时用 `AIO_SCENARIO_TRACE=1 npx vitest run packages/kernel/test/scenarios.test.ts` 看各端实际有什么；只写承诺说的，不写时机决定的先后（端与端之间本来就不排序）。
- 北向投影的映射表（L3，`projections/acp/`、`projections/ag-ui/`，格式见 `docs/design/conformance-fixtures/` §4a）不是场景：由 core 测试 `packages/daemon/test/projections.test.ts` 逐个文件跑（`#PR-4`），每条输出还要过它的协议自己的 schema。表有意变了就改 fixture 的 `out` 行，并说明为什么（它们是别的语言的实现对照的东西）。
- 录下的 transcript 不手改去迁就代码：适配器写出的帧有意变了，就重新录（Codex：`harness/codex/scripts/record-transcripts.ts`，真模型，手动跑，`harness/codex/README.md`；ACP：`harness/acp/scripts/record-transcripts.ts`，同样，`harness/acp/README.md`）。

## 对照脚本

`scripts/invariants.mjs` 只读文本，不跑测试：

- `pnpm invariants:check`（一致性场景的头部也算标签，见上一节）：标签指向不存在的编号；没有任何测试的编号；core 里没有标签的测试；标了"不成立"却没有 `it.fails` 的编号；INVARIANTS 里引用了、但已经不存在的测试名；没有运行器跑的场景文件（上一节）。单独跑时任何一项都让退出码为 1；在 `pnpm gate` 与 CI 里它只报告，不挡合并（决定 18）。
- `pnpm invariants:affected [文件…]`：不给文件时取相对 `main` 的改动。按 INVARIANTS 各条"实现"里写的文件找出受影响的编号，列出每个编号在各层的测试数，打印要跑的 vitest 命令；没有任何编号提到的源文件也列出来（要么它不承担承诺，要么清单漏了一条）。
- `node scripts/invariants.mjs list [编号…]`：每个编号下的测试。

`scripts/boundaries.mjs` 也只读文本，守核心与模块的边界（`docs/design/core-slimming/` §6）：

- `pnpm boundaries:check`：核心文件新增了不该有的包引用（`import:<包>`），或多了具体模块的名字（`vendor`：标识符里带 lark / codex / claude 等词，字符串等于模块 id）；包的 `package.json` 依赖了不该依赖的工作区包（`dep:<包>`：生产依赖不在它的许可列表里，或者组合根之外的核心包在任何依赖里写了模块包，没有 import 也算）。分类在 `scripts/boundaries.json`，已知违例在 `scripts/boundaries.baseline.json`。计数高于基线就报错，退出码 1。守卫自己的测试是 `packages/kernel/test/boundaries.local.test.ts`（`--root` 指向临时的工作区）。
- 基线只降不升：修掉违例后跑 `node scripts/boundaries.mjs shrink` 把新计数写进基线。新违例不许加进基线，要在代码里修掉。`report` 按文件列出现有计数。

`scripts/standalone-check.mjs` 守"agents-io 自己就能用"：不装、不配、不跑任何兄弟项目（CI 的 `standalone` 任务；`pnpm standalone:check` 两步都跑）。兄弟项目的名字不写进本仓库（其中有私有的）：由环境变量 `STANDALONE_SIBLINGS`（逗号分隔；CI 里是同名的仓库变量）给出，脚本里只存它们的 SHA-256，名单缺了、多了或写错都直接失败。`scan` 只读文本：核心源码、脚本、例子、清单、工作流和 README 里不许 import、运行兄弟项目的程序、读它的环境变量或配置，连提到也不行；有正当理由的提及写进 `scripts/standalone-allowlist.json`（带理由，匹配不到任何行的条目也报错）。`quickstart` 照 README 的"Quick start"原样跑一遍：工作树复制到临时目录、全新的 HOME、最小的环境变量，PATH 最前面是以兄弟项目程序命名的绊线（被调用就记一笔并退出 97），依次执行 `<!-- quickstart … -->` 标记后的 sh 代码块（安装、构建、带桩 agent 起守护进程、`aio input --wait` 等到 `echo: hello`、停掉），任一块失败、回答没出现、守护进程没停或绊线被碰都失败。它要完整的安装与构建，本机只跑 `scan`；改了 README 的快速上手就让 CI 跑。中文 README 的标记块必须与英文的一字不差（`scan` 检查）。

## 给改 agents-io 的人和 agent 的规则

1. 改之前：`pnpm invariants:affected <要改的文件>`，读命中的那几节 INVARIANTS。
2. 迭代中：跑受影响编号的 core 测试（`affected` 打印的命令），以及 `pnpm test`（core + local）和 `pnpm boundaries:check`。
3. **合并之前**：`pnpm typecheck`（或 `pnpm build`）和改动碰到的测试。**总门禁 `pnpm gate` 在合并之后对 `main` 跑**：按顺序以受限 worker 数和超时上限跑完 `pnpm build`、schema 漂移检查（`pnpm schema:check`）、`pnpm invariants:check`、`pnpm boundaries:check`、全量 `core` / `local` / `e2e` 测试套件（以及 PATH 上有 `go` 时 `persona-plugin` 的 `gofmt` / `go vet` / `go test`）。schema 漂移与不变量只报告（汇总里是 `REPORT`），不算失败；别的红了，`main` 红了就立刻修（往前修或回退）。
   默认串行。专用构建机可设 `AIO_GATE_PARALLEL=1`，在构建和静态检查后并行跑三个测试层和 Go 检查，全部结束后再验 canary。`AIO_GATE_WORKERS`、`AIO_GATE_LOCAL_WORKERS` 和 `AIO_GATE_E2E_WORKERS` 分别限制三个测试层的并发；`AIO_GATE_GO_CACHE` 可指定可信的 Go 构建缓存绝对路径，不复用测试结果。两槽更新的多进程场景分文件隔离，单独运行整组用 `pnpm test:e2e two-slot`。
   文档不挡合并（决定 18）：变更记录就是 git，不往 HOSTS、INVARIANTS 的带日期条目里追加；设计文档在设计变了时才改。
4. **core 红了 = 可能打破了一条承诺。** 先读那条不变量。是有意改变承诺的，先改 INVARIANTS（和相关决定），再改测试；不允许只改断言让它变绿。确实是测试写错了的，要能说清为什么。
5. **local 红了 = 一个细节变了。** 确认是有意改的，就删掉或重写这个测试；它不是信任的来源。
6. 改了通道或 harness 适配器：列出要跑的 live 项（`pnpm test:live` 加对应环境变量、`pnpm e2e --only …`（即 `aio-e2e`，`packages/daemon-e2e`）、`docs/E2E.md` 的手工步骤）交给人，写明没跑。Codex 或 ACP 适配器写出的帧有意变了时，录下的 transcript 的回放（`harness/codex/test/transcripts.test.ts`、`harness/acp/test/transcripts.test.ts`）会红：重新录也列给人（要真模型）。
7. 新承诺：先在 INVARIANTS 写一节、给编号，再写带标签的测试。新功能没有承诺的，测试放 `*.local.test.ts`。
8. 发现一条不成立的路径：先写 `it.fails`，在 INVARIANTS 的"不成立"里记一条，再决定修不修。
9. **测试拥有它起的每个进程。** 起子进程用 `@agents-io/testkit` 的 `spawnTracked`（`packages/testkit/src/procs.ts`），不要直接 `spawn`、`fork` 或 `detached: true`：子进程在自己的进程组里，带着这个测试文件的标记（环境变量 `TESTKIT_PROC_OWNER`，它起的后代也继承），测试结束（`beforeAll` 里起的是文件结束；钩子由每个项目的 setup 文件 `scripts/vitest-procs-setup.mjs` 注册）时整组先 SIGTERM、2 秒后 SIGKILL；worker 退出或被信号杀掉时还有一个同步的退出钩子。别的东西起的进程（keeper 记下的 daemon、hold daemon）用 `trackPid` 交给同一套清理。临时目录用 `tmpDir(prefix)`：在本次运行的密闭 `TMPDIR` 下（已经很短），它检查 Unix socket 路径放得下（macOS 104 字节）；不要再在 `/tmp` 下建目录。写出来的 fixture 脚本如果自己监听 socket，宿主关掉它的 stdin 后要关掉服务并 `process.exit`，不能靠一个还开着的 server 活下去。
