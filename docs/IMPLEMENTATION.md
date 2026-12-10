# 实现说明

本文定义 `@miorin/dsh-byo-service-hosts` 的模块分层、数据结构、四大内置预设模板、
DSH `0.2.3-alpha.4` 宿主绑定与验证方案。
产品目标与验收标准见 [产品设计](../DESIGN.md)。

## 模块分层与构建边界

遵循工作区 TypeScript 插件基座约束：所有 `@deepseek-ai/*` 包仅通过 `import type` 引用，构建产物 `index.js`、
`client.js` 与 `lib/**/*.js` 不含任何运行时 `@deepseek-ai/*` 依赖；核心引擎留在 `src/lib/` 以便单元测试直接按模块导入。

| 模块路径 | 职责 | 依赖边界 |
| --- | --- | --- |
| `src/lib/config.ts` | 解析与校验插件配置（`defaultHost`、`adHocApproval`、`readinessWindowMs`、`hosts` 覆盖与自定义 Profile） | 纯 TypeScript，零宿主依赖 |
| `src/lib/presets.ts` | 内置 `herdr`、`tmux`、`wezterm`、`pm2` 四套 `HostProfile` 预设与用户配置合并 | 仅依赖 `config.ts` |
| `src/lib/template.ts` | `argv` 占位符展开、安全 `{{id}}` 清洗（屏蔽 `.` / `:` 等 `tmux` 目标分隔符）、POSIX 单引号转义与跨 shell 退出哨兵封装 | 纯 TypeScript，零 I/O |
| `src/lib/driver.ts` | 基于注入的 `SubprocessRunner` 执行 `hostProbe`、`spawn`（含 `handleCapture` 与 `afterSpawn`）、`probe`（退出码 + `stdoutRegex` + `shell` 哨兵检查）、`logs`、`stop`、`send` | 仅依赖 `template.ts` 与抽象子进程回调 |
| `src/lib/store.ts` | 基于 `ctx.storageDomain` 的工作区软租约与已批准服务目录写穿缓存（域未就绪时回落内存并记单次告警） | 仅以 `import type` 引用 `@deepseek-ai/dsh-storage-domain` |
| `src/lib/manager.ts` | 按 `(workspaceKey, serviceName)` 串行化的异步互斥锁、宿主自动探测、幂等预检、审批门禁、观察窗轮询握手与取消回收 | 组合 `presets.ts`、`driver.ts`、`store.ts` |
| `src/lib/tools.ts` | `service_ensure`、`service_logs`、`service_stop`、`service_list` 与可选 `service_send` 的 `ToolDefinition` 与 `output.render` | 仅以 `import type` 引用 `@deepseek-ai/dsh-tools` / `@deepseek-ai/dsh-llm` |
| `src/host/index.ts` | Cordis Host 入口：注册根会话工具、`agent.ctx.systemPrompt.section` 路由指引与可选 `storageDomain` 生命周期 | 仅以 `import type` 引用 DSH Host 类型包 |
| `src/client/index.tsx` | 轻量插件详情页配置（`plugins.bundle.config` + `configForms` + 构建期内联的 `@miorin/dsh-plugin-knobs-ui`） | 外置 `react` 与 `@deepseek-ai/*` |

## 核心数据结构

### 配置与宿主 Profile 契约

```ts
export type LaunchMode = 'exec' | 'shell'
export type AdHocApprovalPolicy = 'ask-and-remember' | 'ask-once' | 'catalog-only'

/** 单条无 shell `argv` 执行步骤。 */
export interface CommandStep {
  readonly argv: readonly string[]
  /** 辅助步骤（如设置标签页标题或清理残留）失败时不中断主流程。 */
  readonly ignoreFailure?: boolean
  /** 单步执行超时（毫秒），默认 10_000。 */
  readonly timeoutMs?: number
}

/** 从 `spawn` 标准输出提取宿主分配句柄的规则；省略时以确定性 `{{id}}` 为句柄。 */
export interface HandleCapture {
  /** 提取正则；若省略则取 `stdout` 首行非空修剪文本。 */
  readonly regex?: string
  /** 正则捕获组序号，默认 1（无捕获组时取 0）。 */
  readonly group?: number
}

/** 探活规则：退出码为 0 且（若声明 `stdoutRegex`）修剪后的 `stdout` 匹配该正则即视为存活。 */
export interface ProbeSpec {
  readonly argv: readonly string[]
  readonly stdoutRegex?: string
  readonly timeoutMs?: number
}

/** 一个外部服务宿主的声明式驱动定义。 */
export interface HostProfile {
  readonly id: string
  readonly label: string
  readonly enabled: boolean
  /** 用于可用性探测的可执行文件名或路径（经 `ctx.subprocess.resolveExecutable` 解析）。 */
  readonly cli: string
  readonly launchMode: LaunchMode
  /** `shell` 模式下是否用逐租约随机数哨兵包裹命令以精确判定退出与退出码。 */
  readonly exitSentinel: boolean
  /** 在重新启动陈旧死槽位前，先以 `ignoreFailure: true` 执行一次 `stop` 清理同名残留。 */
  readonly cleanupBeforeSpawn: boolean
  /** 可选宿主可达性检查（如 WezTerm GUI 或 Herdr 守护进程是否已运行）；无头自启宿主省略。 */
  readonly hostProbe?: ProbeSpec
  readonly spawn: CommandStep & { readonly capture?: HandleCapture }
  readonly afterSpawn: readonly CommandStep[]
  readonly probe: ProbeSpec
  readonly logs: CommandStep
  readonly stop: CommandStep
  /** 仅交互式 PTY 宿主声明；无窗格守护宿主省略。 */
  readonly send?: CommandStep
  /** 返回给用户与模型的宿主定位模板，例如 `tmux · session {{handle}}`。 */
  readonly locationHint: string
}

export interface ByoServiceHostsConfig {
  /** `'auto'` 或显式指定的 `HostProfile.id`。 */
  readonly defaultHost: 'auto' | string
  readonly adHocApproval: AdHocApprovalPolicy
  /** 默认启动就绪观察窗（毫秒，默认 4_000，范围 500–30_000）。 */
  readonly readinessWindowMs: number
  /** 内置预设与用户自定义合并后的宿主列表。 */
  readonly hosts: readonly HostProfile[]
}
```

### 持久化状态（`storageDomain`）

工作区状态以纯对象字面量声明给 `ctx.storageDomain.open(domainSpec)`（复用 `dsh-acp-agents` 的零运行时
`@deepseek-ai/*` 导入模式）：

- 域名：`byo_service_hosts`，`version: 1`，`layout: 'per-record'`，`invalidRecords: 'backup-and-skip'`。
- 表：`workspaces`，
  键为 `sha256(realpath(workspaceRoot))` 的 64 位小写十六进制字符串（满足 `per-record` 后端文件名安全约束）。
- 值结构 `WorkspaceRecord`（由 `zod` 校验）：

```ts
export interface ServiceLease {
  readonly name: string
  readonly hostId: string
  readonly handle: string
  /** 16 位十六进制随机串，用于 `shell` 模式退出哨兵去重。 */
  readonly nonce: string
  readonly command: string
  readonly cwd: string
  readonly startedAt: number
}

export interface ApprovedService {
  readonly name: string
  readonly command: string
  /** 相对工作区根的规范子路径（工作区根本身为 `'.'`）。 */
  readonly cwdSubpath: string
  readonly approvedAt: number
}

export interface WorkspaceRecord {
  readonly workspacePath: string
  readonly leases: Readonly<Record<string, ServiceLease>>
  readonly approved: Readonly<Record<string, ApprovedService>>
}
```

**安全不变量**：
`approved` 目录只写入经 `ctx.approval.request(...) === 'allowed-once'` 放行（或用户在插件配置中显式静态配置）的条目，
绝不读取工作区仓库内的任意配置文件来跳过审批。

## 占位符展开与跨 Shell 退出哨兵

### 占位符表

模板按 `argv` 数组元素逐项展开，不经过外层 shell 二次解析：

| 占位符 | 含义与来源 |
| --- | --- |
| `{{id}}` | 确定性槽位标识 `dsh-<workspaceSlug>-<hash6>-<name>`；清洗为 `[a-z0-9-]`，消除 `.`、`:`、空白等特殊字符，规避 `tmux -t` 将 `:` 与 `.` 解析为 `session:window.pane` 的歧义。 |
| `{{name}}` | 语义化服务短名，校验正则 `/^[a-z][a-z0-9-]{0,31}$/`。 |
| `{{title}}` | 面向人类界面的短标题 `<workspaceBase>:<name>`（用于 `herdr` / `wezterm` 标签页命名）。 |
| `{{cwd}}` | 经校验落在工作区根内的绝对工作目录路径。 |
| `{{shell}}` | 用户登录 shell 可执行路径（`process.env.SHELL` 优先，缺省回退 `/bin/sh`）。 |
| `{{command}}` | 模型或目录提供的原始启动命令文本。 |
| `{{wrappedCommand}}` | `shell` 模式且 `exitSentinel: true` 时包裹退出哨兵后的单行命令；否则等价于 `{{command}}`。 |
| `{{handle}}` | 宿主分配句柄或确定性 `{{id}}`。 |
| `{{lines}}` | 请求读取的尾部日志行数（整型字符串，`1`–`500`）。 |
| `{{input}}` | `service_send` 发送的交互文本。 |

### `shell` 模式的跨 Shell 退出哨兵

在 `herdr` 等持久交互窗格宿主中，命令通过向已打开的交互 shell 窗格投递文本执行；
一旦服务报错退回提示符，窗格本身依然存活。
为避免脆弱的提示符正则猜测并兼容 `zsh`、`bash`、`sh` 与 `fish`，
当 `launchMode === 'shell'` 且 `exitSentinel === true` 时，引擎将 `{{wrappedCommand}}` 封装为：

```text
/bin/sh -c '<posixSingleQuoteEscapedCommand>; printf "\n[dsh-exit:<nonce>:%d]\n" "$?"'
```

- 单引号转义统一采用 `'` → `'\''`，该形式在 `sh`、`bash`、`zsh` 与 `fish` 中语义完全一致。
- 外层交互式窗格已导出的 `PATH`、`HOME`、版本管理器环境变量与真实 PTY 均完整透传给子进程。
- 当服务退出时，哨兵打印 `[dsh-exit:<nonce>:<code>]` 后交还交互式提示符，崩溃堆栈完整留在用户窗格内。
- `driver.probe()` 在 `shell + exitSentinel` 模式下先检查 `probe.argv` 退出码为 `0`（确认窗格未被手动关闭），
  再读取最近日志匹配 `/\[dsh-exit:<nonce>:(\d+)\]/`；一旦匹配即判定 `alive: false` 并带出 `exitCode`。
- `driver.logs()` 返回前自动过滤所有匹配 `/^\[dsh-exit:[0-9a-f]{16}:\d+\]$/` 的内部哨兵行，不污染模型上下文。

## 四大内置预设的精确契约

以下四套预设均使用同一 `HostProfile` 数据结构，驱动层不包含按 `profile.id` 分支的硬编码逻辑：

### 1. `herdr`（Agent 原生持久终端工作区）

- `cli`: `'herdr'` · `launchMode`: `'shell'` · `exitSentinel`: `true` · `cleanupBeforeSpawn`: `false`
- `hostProbe`: `{ argv: ['herdr', 'pane', 'list'] }`
- `spawn`:
  `{ argv: ['herdr', 'tab', 'create', '--cwd', '{{cwd}}', '--label', '{{title}}', '--no-focus'], capture: { regex: '"pane_id"\\s*:\\s*"([^"]+)"', group: 1 } }`
- `afterSpawn`: `[{ argv: ['herdr', 'pane', 'run', '{{handle}}', '{{wrappedCommand}}'] }]`
- `probe`: `{ argv: ['herdr', 'pane', 'get', '{{handle}}'] }`（叠加 `exitSentinel` 日志检查）
- `logs`: `{ argv: ['herdr', 'pane', 'read', '{{handle}}', '--source', 'recent-unwrapped', '--lines', '{{lines}}'] }`
- `stop`: `{ argv: ['herdr', 'pane', 'close', '{{handle}}'] }`
- `send`: `{ argv: ['herdr', 'pane', 'send-text', '{{handle}}', '{{input}}'] }`
- `locationHint`: `'herdr · pane {{handle}} (tab "{{title}}")'`

### 2. `tmux`（无头 TUI 复用器基线）

- `cli`: `'tmux'` · `launchMode`: `'exec'` · `exitSentinel`: `false` · `cleanupBeforeSpawn`: `true`
- `hostProbe`: 无（`tmux new-session -d` 无需预开客户端即可无头自启 server，仅需 `resolveExecutable('tmux')`）
- `spawn`: `{ argv: ['tmux', 'new-session', '-d', '-s', '{{id}}', '-c', '{{cwd}}'] }`（无 `capture`，句柄即 `{{id}}`）
- `afterSpawn`:
  1. `{ argv: ['tmux', 'set-option', '-t', '{{handle}}', 'remain-on-exit', 'on'] }`（仅作用于当前托管会话，
     不改动全局 `-g`，防止毫秒级秒崩瞬间销毁窗格导致抓不到日志）
  2. `{ argv: ['tmux', 'respawn-pane', '-k', '-t', '{{handle}}', '{{shell}}', '-lc', '{{command}}'] }`（零
     `send-keys` 转义风险，进程退出时 `#{pane_dead}` 立即置 `1`）
- `probe`: `{ argv: ['tmux', 'list-panes', '-t', '{{handle}}', '-F', '#{pane_dead}'], stdoutRegex: '^0$' }`
- `logs`: `{ argv: ['tmux', 'capture-pane', '-p', '-J', '-t', '{{handle}}', '-S', '-{{lines}}'] }`
- `stop`: `{ argv: ['tmux', 'kill-session', '-t', '{{handle}}'] }`
- `send`: `{ argv: ['tmux', 'send-keys', '-l', '-t', '{{handle}}', '{{input}}'] }`
- `locationHint`: `'tmux · session {{handle}} (tmux attach -t {{handle}})'`

### 3. `wezterm`（桌面 GUI 终端 CLI 直控）

- `cli`: `'wezterm'` · `launchMode`: `'exec'` · `exitSentinel`: `false` · `cleanupBeforeSpawn`: `false`
- `hostProbe`: `{ argv: ['wezterm', 'cli', '--no-auto-start', 'list', '--format', 'json'] }`（避免未打开
  GUI 时暗起不可见的孤立 mux 后台）
- `spawn`:
  `{ argv: ['wezterm', 'cli', '--no-auto-start', 'spawn', '--cwd', '{{cwd}}', '--', '{{shell}}', '-lc', '{{command}}'], capture: { regex: '^\\s*(\\d+)\\s*$', group: 1 } }`
- `afterSpawn`:
  `[{ argv: ['wezterm', 'cli', '--no-auto-start', 'set-tab-title', '--pane-id', '{{handle}}', '{{title}}'], ignoreFailure: true }]`
- `probe`:
  `{ argv: ['wezterm', 'cli', '--no-auto-start', 'get-text', '--pane-id', '{{handle}}', '--start-line', '0', '--end-line', '1'] }`
- `logs`:
  `{ argv: ['wezterm', 'cli', '--no-auto-start', 'get-text', '--pane-id', '{{handle}}', '--start-line', '-{{lines}}'] }`
- `stop`: `{ argv: ['wezterm', 'cli', '--no-auto-start', 'kill-pane', '--pane-id', '{{handle}}'] }`
- `send`:
  `{ argv: ['wezterm', 'cli', '--no-auto-start', 'send-text', '--no-paste', '--pane-id', '{{handle}}', '{{input}}'] }`
- `locationHint`: `'wezterm · pane {{handle}} (tab "{{title}}")'`

### 4. `pm2`（无窗格后台守护进程）

- `cli`: `'pm2'` · `launchMode`: `'exec'` · `exitSentinel`: `false` · `cleanupBeforeSpawn`: `true`
- `hostProbe`: 无（仅检查 `resolveExecutable('pm2')`）
- `spawn`:
  `{ argv: ['pm2', 'start', '{{shell}}', '--name', '{{id}}', '--cwd', '{{cwd}}', '--interpreter', 'none', '--no-autorestart', '--', '-lc', '{{command}}'] }`
  （禁用默认无限重拉循环，防止启动配置报错被瞬时假 PID 掩盖）
- `probe`: `{ argv: ['pm2', 'pid', '{{handle}}'], stdoutRegex: '^[1-9]\\d*$' }`（规避 `pm2 pid` 在进程处
  于 `stopped` / `errored` 时仍以退出码 `0` 输出 `0` 的行为）
- `logs`: `{ argv: ['pm2', 'logs', '{{handle}}', '--lines', '{{lines}}', '--nostream', '--raw'] }`
- `stop`: `{ argv: ['pm2', 'delete', '{{handle}}'] }`
- `send`: `undefined`
- `locationHint`: `'pm2 · app {{handle}} (pm2 monit / pm2 logs {{handle}})'`

## DSH `0.2.3-alpha.4` 服务绑定与运行不变量

### 宿主依赖与根会话门控

- Host 顶层导出：`export const name = 'dsh-byo-service-hosts'`，
  `export const inject = ['tools', 'subprocess', 'workingDirectory', 'approval', 'agents', 'systemPrompt']`；
  持久化存储经可选 `ctx.inject(['storageDomain'], scope => ...)` 挂载，确保无存储域的极简环境也能降级运行。
- 根会话门控沿用工作区 `dsh-next-actions` 模式：监听 `agent/created` 与 `agent/disposed` 并遍历 `ctx.agents.list()`，
  仅对 `agent.session.header.origin !== 'subagent'` 的根会话放入 `allowed` 集合，
  通过 `ctx.tools.include(registry)` 暴露工具，
  并在 `agent.ctx.effect` 中经 `agent.ctx.systemPrompt.section` 注入简短静态路由提示（前缀稳定，不破坏 KV Cache）。

### 路径边界、审批门禁与子进程调用

- **工作目录解析**：每次工具执行调用 `await ctx.workingDirectory.ensure(exec.agent, exec.signal)` 获取工作区根路径；
  若 `ctx.workingDirectory.environment(exec.agent.session)` 存在（非本地环境），
  直接拒绝并说明外部服务宿主仅支持本地工作区。
  可选 `cwd` 相对路径经 `resolve(workspaceRoot, cwd)` 与 `relative(workspaceRoot, target)` 校验，禁止跳出工作区根目录。
- **审批调用**：需要放行自由命令或变更已登记服务的 `(command, cwdSubpath)` 时，调用
  `await ctx.approval.request({ agent: exec.agent, toolName: 'service_ensure', callId: exec.callId, reason, displayReason, signal: exec.signal })`。
  结果严格 fail-closed：仅 `'allowed-once'` 放行，`'rejected'`、
  `'cancelled'` 与 `'unavailable'` 一律终止并返回结构化拒绝原因，不触发任何 `spawn`。
- **子进程隔离与超时**：所有驱动命令均经
  `ctx.subprocess.spawn({ argv, cwd, stdio: { stdin: 'ignore', stdout: { maxBytes: 131_072 }, stderr: { maxBytes: 65_536 } }, graceMs: 1_500, signal })`
  执行，天然剥离 `DEEPSEEK_API_KEY` 等敏感变量与 `DSH_*` 内部变量，同时保留 `PATH`、
  `HOME`、locale 与宿主 Socket 发现所需环境变量。

### 并发串行、就绪握手与生命周期分野

- **按槽位串行化**：`ServiceManager` 按 `${workspaceKey}:${serviceName}` 维护串行队列，
  避免并行工具调用同时拉起两个同名服务。
- **自动宿主探测顺序**：`defaultHost === 'auto'` 时按 `['herdr', 'wezterm', 'tmux', 'pm2']`（后接启用的
  自定义 Profile 声明顺序）依次校验 `resolveExecutable(profile.cli)` 与可选 `hostProbe`；
  显式指定 `host` 或非 `'auto'` `defaultHost` 时仅校验目标宿主，不可达则给出含安装或启动指引的明确报错。
- **就绪观察窗与取消回收**：`spawn` + `afterSpawn` 完成后，
  每 `400 ms` 轮询一次 `probe`（配置了 `readyPattern` 或 `shell + exitSentinel` 时同步读取尾部 `logs`），
  直至命中 `readyPattern`、进程退出或观察窗期满。
  若 `exec.signal` 在观察窗内触发中止，引擎立即以独立超时信号对刚创建的 `handle` 执行尽力 `stop` 并移除租约，
  避免中断回合泄漏半启动服务。
- **卸载不误杀**：插件停用或 DSH 退出时仅释放 Cordis 注册并调用 `domain.close()`，
  **绝不停止**外部宿主中已正常运行的服务。

## 模型侧工具契约

| 工具名 | 必填参数 | 可选参数 | 返回状态与核心字段 |
| --- | --- | --- | --- |
| `service_ensure` | `name` | `command`, `cwd`, `host`, `restart`, `readyPattern`, `readyTimeoutMs` | `already_running` / `started` / `failed`；附 `name`、`host`、`handle`、`locationHint`、`command`、`cwd`、`readiness`、`exitCode?` 与尾部 `logs` |
| `service_logs` | `name` | `lines`（默认 `80`，范围 `1`–`500`） | `running` / `stopped` / `not_found`；服务中途崩溃时仍尽力取回残留死窗格或历史日志并清理旧租约 |
| `service_stop` | `name` | 无 | `stopped` / `not_running`；仅移除租约，保留已批准的 `approved[name]` 以便下次免审重启 |
| `service_list` | 无 | `includeCatalog`（默认 `true`） | 并行探活当前工作区所有租约，返回存活 `running` 列表、本次检出失活的 `recentlyExited` 列表、已登记 `catalog` 与可用宿主概览 |
| `service_send` | `name`, `input` | 无 | 仅在至少一个启用宿主声明 `send` 时注册；在不支持 `send` 的宿主（如 `pm2`）上返回明确不支持提示并建议改用 `service_ensure(restart: true)` |

## 测试与实机验证规划

1. **纯逻辑与夹具单元测试（`test/*.test.mts`）**：
   - `config.test.mts`：预设合并、自定义 Profile 校验、非法 `name`/`regex`/`readinessWindowMs` 拒绝与边界值。
   - `template.test.mts`：`{{id}}` 清洗（含 `.`/`:`/空格/Unicode）、占位符展开、
     单引号嵌套转义及 `[dsh-exit:<nonce>:<code>]` 哨兵匹配与日志剥离。
   - `manager.test.mts`：使用内存 `FakeSubprocess`、`FakeApproval` 与 `FakeStorageDomain` 验证四大预设完整命令序列、
     `auto` 跳过不可达宿主 vs 显式宿主不回落、跨会话幂等复用、外部手动关停自愈、启动期秒崩抓日志、
     观察窗中途取消回收、审批三策略及并发同名调用串行化。
   - `host.test.mts` 与 `client.test.mts`：根会话/子代理工具隔离、`systemPrompt.section` 安装与停用清理、
     插件详情页设置项保存与停用恢复。
2. **本机真实宿主集成测试**：
   - 使用本机已安装的 `tmux 3.8`（经自定义独立 socket `-L dsh-byo-test-<pid>` 隔离，
     不碰用户日常 tmux 会话）实测 `remain-on-exit` 秒崩抓日志、长驻保活、跨进程复用、`send-keys` 与 `kill-session`。
   - 在本机开启 WezTerm GUI 时实测 `wezterm cli --no-auto-start` 的 `spawn`、`set-tab-title`、
     `get-text` 与 `kill-pane`；未开启时验证 `hostProbe` 自动回落 `tmux` 与显式指定 `wezterm` 清晰报错。
3. **DSH 一次性 Profile 实机与金丝雀校验**：
   - 使用 `tools/dsh-web-dev.mts` 一次性 `DSH_HOME` 安装链接插件，配合 `dsh-plugin-canary` 验证零退槽、
     详情页设置面板与停用完整恢复。
