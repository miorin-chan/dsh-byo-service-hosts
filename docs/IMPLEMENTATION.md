# 实现说明

本文定义 `@miorin/dsh-byo-service-hosts` 的模块分层、数据结构、四大内置预设模板、
交互式启动方案桥接、DSH 服务绑定与验证方案。
产品目标与验收标准见 [产品设计](../DESIGN.md)。

## 模块分层与构建边界

遵循工作区 TypeScript 插件基座约束：所有 `@deepseek-ai/*` 包仅通过 `import type` 引用，构建产物 `index.js`、
`client.js` 与 `lib/**/*.js` 不含任何运行时 `@deepseek-ai/*` 依赖；核心引擎留在 `src/lib/` 以便单元测试直接按模块导入。

| 模块路径 | 职责 | 依赖边界 |
| --- | --- | --- |
| `src/lib/config.ts` | 解析与校验插件配置（`decisionMode`、`preferredHost`、`readinessWindowMs`、`hosts` 覆写与自定义 Profile） | 纯 TypeScript，零宿主依赖 |
| `src/lib/presets.ts` | 内置 `herdr-core`、`tmux`、`wezterm`、`pm2` 四套 `HostProfile` 预设与用户配置合并 | 仅依赖 `config.ts` |
| `src/lib/template.ts` | `argv` 占位符展开、安全 `{{id}}` 清洗（屏蔽 `.` / `:` 等 `tmux` 目标分隔符）、POSIX 单引号转义与跨 shell 退出哨兵封装 | 纯 TypeScript，零 I/O |
| `src/lib/driver.ts` | 基于注入的 `SubprocessRunner` 执行双层主动可用性探测（`availabilityProbe` + `activityProbe`）、呈现容器发现与 `spawn`（含 `handleCapture`、`afterSpawn` 与可选 `presentation`）、`probe`（退出码 + `stdoutRegex` + `shell` 哨兵检查）、`logs`、`stop`、`send` | 仅依赖 `template.ts` 与抽象子进程回调 |
| `src/lib/protocol.ts` | Host 与 Client 共享的提案与宿主状态通信协议类型（`LaunchProposal`、`HostCandidate`、`HostAvailability`、`LaunchDecision`、SSE 快照与 POST 负载） | 纯 TypeScript，零 DOM / Node 依赖 |
| `src/lib/broker.ts` | Host 侧 `LaunchProposalBroker`：管理会话级待决提案、在线客户端计数、中止联动，以及 `/api/byo-service-hosts/proposals/{events,decide}` 与 `/api/byo-service-hosts/hosts/status` 路由处理器 | 仅以 `import type` 引用 `@deepseek-ai/dsh-client-connection` |
| `src/lib/store.ts` | 基于 `ctx.storageDomain` 的工作区软租约与最近偏好历史写穿缓存（域未就绪时回落内存并记单次告警） | 仅以 `import type` 引用 `@deepseek-ai/dsh-storage-domain` |
| `src/lib/manager.ts` | 按 `(workspaceKey, serviceName)` 串行化的异步互斥锁、只读宿主探测、推荐方案生成、`ask`/`auto` 决策路由、观察窗轮询握手与取消回收 | 组合 `presets.ts`、`driver.ts`、`broker.ts`、`store.ts` |
| `src/lib/tools.ts` | `service_list`、`service_ensure`、`service_logs`、`service_stop` 与可选 `service_send` 的 `ToolDefinition` 与 `output.render` | 仅以 `import type` 引用 `@deepseek-ai/dsh-tools` / `@deepseek-ai/dsh-llm` |
| `src/host/index.ts` | Cordis Host 入口：注册根会话工具、`agent.ctx.systemPrompt.section` 路由与只读探测指引，以及可选 `connection` / `storageDomain` 挂载 | 仅以 `import type` 引用 DSH Host 类型包 |
| `src/client/launch-composer.tsx` | 提案草稿、提交状态、共享方案表单与独立卡片 | 外置 `react` 与 `@deepseek-ai/*` |
| `src/client/proposal-views.tsx` | 会话底部抽屉与中控台浮层管理 | 内联 `@miorin/dsh-interaction-ui` |
| `src/client/index.tsx` | Client 入口：订阅 `/api/byo-service-hosts/proposals/events`，经 `ctx.uiSession.registerPendingInteraction` 发布待决提案并挂载 `conversation.composer` 与 `plugins.bundle.config` 设置行（内联 `@miorin/dsh-plugin-knobs-ui`） | 外置 `react` 与 `@deepseek-ai/*` |

## 核心数据结构

### 配置与宿主 Profile 契约

```ts
export type LaunchMode = 'exec' | 'shell'
export type DecisionMode = 'ask' | 'auto'

/** 单条无 shell `argv` 执行步骤。 */
export interface CommandStep {
  readonly argv: readonly string[]
  /** 辅助步骤（如设置标签页标题或清理残留）失败时不中断主流程。 */
  readonly ignoreFailure?: boolean
  /** 单步执行超时（毫秒），默认 10_000。 */
  readonly timeoutMs?: number
  /** 失败后的重试次数（0–20），默认 0。 */
  readonly retries?: number
  /** 重试间隔（毫秒，10–5000），默认 200。 */
  readonly retryDelayMs?: number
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

export type HostAvailability = 'active' | 'ready' | 'unavailable'

/** 在 `availabilityProbe` 通过后，进一步区分宿主机上是否已有活跃守护/会话的轻量检查。 */
export type ActivityProbeSpec =
  | { readonly kind: 'command'; readonly probe: ProbeSpec }
  | { readonly kind: 'socket'; readonly path: string }

/** 宿主应用展示容器（如 `herdr-app` 的 space）的只读发现规则。 */
export interface PresentationDiscoverSpec {
  readonly argv: readonly string[]
  readonly timeoutMs?: number
  /** 容器数组的点路径，如 `spaces`。 */
  readonly containersPath: string
  /** 候选字段：容器 id 与工作目录。 */
  readonly idFields: readonly string[]
  readonly folderFields: readonly string[]
  /** 容器显示名称字段，用于预览。 */
  readonly nameFields?: readonly string[]
  /** 可选机器字段；非空表示远端容器，不参与本地匹配。 */
  readonly machineFields?: readonly string[]
  /** 容器内 tabs 数组点路径与字段，用于预览已有标签页。 */
  readonly tabsPath?: string
  readonly tabIdFields?: readonly string[]
  readonly tabNameFields?: readonly string[]
}

/** 可选的服务终端呈现规则：先发现已有容器，再挂入匹配项或新建。 */
export interface PresentationSpec {
  /** 应用展示层名称，如 `herdr-app`。 */
  readonly surfaceLabel?: string
  readonly discover: PresentationDiscoverSpec
  /** 未匹配到包含 `cwd` 的容器时使用的新容器 id 模板。 */
  readonly newContainerId: string
  /** 服务终端加入的标签页/窗格组 id 模板。 */
  readonly leafId: string
  /** 新建标签页/窗格组的显示名模板。 */
  readonly leafName?: string
  /** 可选命名步骤，接收 `{{container}}`、`{{leaf}}`。 */
  readonly name?: CommandStep
}

/** 一个外部服务宿主的声明式驱动定义。 */
export interface HostProfile {
  readonly id: string
  readonly label: string
  /** 面向工具输出与状态展示的短形态说明，如 `持久终端窗格 · shell`、`后台守护进程 · exec`。 */
  readonly formSummary: string
  readonly enabled: boolean
  /** 用于定位可执行文件的命令名或路径（经 `ctx.subprocess.resolveExecutable` 解析）。 */
  readonly cli: string
  readonly launchMode: LaunchMode
  /** `shell` 模式下是否用逐租约随机数哨兵包裹命令以精确判定退出与退出码。 */
  readonly exitSentinel: boolean
  /** 在重新启动陈旧死槽位前，先以 `ignoreFailure: true` 执行一次 `stop` 清理同名残留。 */
  readonly cleanupBeforeSpawn: boolean
  /**
   * 主动、无副作用的可用性探针（自定义 Profile 缺省回退 `{ argv: [cli, '--version'] }`）。
   * 实际执行以验证二进制与运行前提真实可用（规避 `mise`/`nvm` 失效垫片），且绝不唤醒未启动的守护进程。
   */
  readonly availabilityProbe: ProbeSpec
  /**
   * 可选活跃态检查：仅在 `availabilityProbe` 通过后执行，用于区分 `'active'`（当前已有活跃守护/会话）与 `'ready'`（冷待命按需自启）。
   * 未声明此字段的宿主在 `availabilityProbe` 通过后直接判为 `'active'`（如 `wezterm`）。
   */
  readonly activityProbe?: ActivityProbeSpec
  /** 可选只读活跃现场列举原语（仅在 `availability === 'active'` 时执行），支持 `tsv` 或 `json` 声明式解析。 */
  readonly discover?: DiscoverSpec
  readonly spawn: CommandStep & { readonly capture?: HandleCapture }
  readonly afterSpawn: readonly CommandStep[]
  readonly presentation?: PresentationSpec
  readonly probe: ProbeSpec
  readonly logs: CommandStep
  readonly stop: CommandStep
  /** 仅交互式 PTY 宿主声明；无窗格守护宿主省略。 */
  readonly send?: CommandStep
  /** 返回给用户与模型的宿主定位模板，例如 `tmux · session {{handle}}`。 */
  readonly locationHint: string
}

export interface ByoServiceHostsConfig {
  /** `'ask'`（默认）每次启动请求用户确认/修改方案；`'auto'` 自动替用户采纳推荐默认方案。 */
  readonly decisionMode: DecisionMode
  /** 可选首选宿主 ID；可用时在生成推荐方案时优先作为默认选中项。 */
  readonly preferredHost?: string
  /** 默认启动就绪观察窗（毫秒，默认 4_000，范围 500–30_000）。 */
  readonly readinessWindowMs: number
  /** 内置预设与用户自定义合并后的宿主列表。 */
  readonly hosts: readonly HostProfile[]
}
```

### 启动方案提案协议（Host ↔ Client）

```ts
export interface HostCandidate {
  readonly id: string
  readonly label: string
  readonly launchMode: LaunchMode
  readonly formSummary: string
  /** 三态主动探测结果：`'active'`（已活跃运行）、`'ready'`（已安装可按需自启）或 `'unavailable'`。 */
  readonly availability: HostAvailability
  /** `availability !== 'unavailable'` 的派生便捷字段。 */
  readonly available: boolean
  readonly unavailableReason?: string
  readonly recommended: boolean
}

export interface LaunchProposal {
  readonly proposalId: string
  readonly sessionId: string
  readonly workspacePath: string
  /** 本次是首次启动、重启还是替换已有命令。 */
  readonly intent: 'start' | 'restart' | 'replace'
  /** 预填进名称输入框的推荐服务短名。 */
  readonly recommendedName: string
  /** 预选的推荐宿主 ID（若无可用宿主则为 undefined，卡片提示原因且禁用确认）。 */
  readonly recommendedHostId?: string
  /** 预填进命令输入框的推荐命令。 */
  readonly recommendedCommand: string
  /** 预填进目录输入框的相对工作区子路径（工作区根为 `'.'`）。 */
  readonly recommendedCwd: string
  /** 仅在用户本轮按需点击「让智能体推荐」后，携带模型针对该宿主建议的目标 space / tab（及可选简短理由）。 */
  readonly recommendedPlacement?: RecommendedPlacement
  readonly candidates: readonly HostCandidate[]
  readonly createdAt: number
}

export type LaunchDecision =
  | {
      readonly proposalId: string
      readonly action: 'confirm'
      readonly name: string
      readonly hostId: string
      readonly command: string
      readonly cwd: string
      readonly placement?: PlacementSelection
    }
  | {
      readonly proposalId: string
      readonly action: 'suggest_placement'
      readonly name: string
      readonly hostId: string
      readonly command: string
      readonly cwd: string
    }
  | {
      readonly proposalId: string
      readonly action: 'cancel'
      readonly reason?: string
    }
```

### 持久化状态（`storageDomain`）

工作区状态以纯对象字面量声明给 `ctx.storageDomain.open(domainSpec)`（零运行时 `@deepseek-ai/*` 导入）：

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

/** 该工作区上次经用户确认（或 auto 采纳）启动的偏好记录，仅用于下次预填默认推荐。 */
export interface ServicePreference {
  readonly name: string
  readonly hostId: string
  readonly command: string
  /** 相对工作区根的规范子路径（工作区根本身为 `'.'`）。 */
  readonly cwdSubpath: string
  readonly updatedAt: number
}

export interface WorkspaceRecord {
  readonly workspacePath: string
  readonly leases: Readonly<Record<string, ServiceLease>>
  readonly preferences: Readonly<Record<string, ServicePreference>>
}
```

**安全不变量**：`preferences` 仅用于生成更贴合习惯的默认推荐值，绝不在 `decisionMode: 'ask'` 下跳过启动方案确认卡；
插件也绝不自动读取克隆仓库内的任意文件来免除确认。

## 占位符展开与跨 Shell 退出哨兵

### 占位符表

模板按 `argv` 数组元素逐项展开，不经过外层 shell 二次解析：

| 占位符 | 含义与来源 |
| --- | --- |
| `{{id}}` | 确定性槽位标识 `dsh-<workspaceSlug>-<hash6>-<name>`；清洗为 `[a-z0-9-]`，消除 `.`、`:`、空白等特殊字符，规避 `tmux -t` 将 `:` 与 `.` 解析为 `session:window.pane` 的歧义。 |
| `{{name}}` | 语义化服务短名，校验正则 `/^[a-z][a-z0-9-]{0,31}$/`。 |
| `{{title}}` | 面向人类界面的短标题 `<workspaceBase>:<name>`（用于 `wezterm` 标签页命名）。 |
| `{{cwd}}` | 经校验落在工作区根内的绝对工作目录路径。 |
| `{{shell}}` | 用户登录 shell 可执行路径（`process.env.SHELL` 优先，缺省回退 `/bin/sh`）。 |
| `{{command}}` | 用户最终确认（或 `auto` 采纳）的启动命令文本。 |
| `{{wrappedCommand}}` | `shell` 模式且 `exitSentinel: true` 时包裹退出哨兵后的单行命令；否则等价于 `{{command}}`。 |
| `{{handle}}` | 宿主分配句柄或确定性 `{{id}}`。 |
| `{{lines}}` | 请求读取的尾部日志行数（整型字符串，`1`–`500`）。 |
| `{{input}}` | `service_send` 发送的交互文本。 |
| `{{workspaceKey}}` | 工作区规范化路径 SHA-256 哈希的前 12 位十六进制，用于稳定、隔离地生成新展示容器 ID。 |
| `{{container}}` | 展示容器 ID：优先取按 `cwd` 匹配到的最深本地容器，否则为 `newContainerId` 展开值。 |
| `{{leaf}}` | 展示标签页/窗格组 ID：`leafId` 展开值。 |

### `shell` 模式的跨 Shell 退出哨兵

在自定义的持久交互 shell 宿主中，命令通过向已打开的交互 shell 窗格投递文本执行；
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

## 四大内置预设的精确契约与零副作用探测

以下四套预设均使用同一 `HostProfile` 数据结构，驱动层不包含按 `profile.id` 分支的硬编码逻辑：

### 1. `herdr-core`（通过 `hc` CLI 的持久终端工作区）

- `cli`: `'hc'` · `formSummary`: `'持久终端 · exec'` · `launchMode`: `'exec'` · `exitSentinel`:
  `false` · `cleanupBeforeSpawn`: `false`
- `availabilityProbe`: `{ argv: ['hc', '--version'] }`（只验证 CLI 可用；任何 `hc` API 命令都会按需启动 cold core，
  因此不在探测中调用）
- `activityProbe`: `{ kind: 'command', probe: { argv: ['/bin/sh', '-c', '<socket check>'] } }`
  （按 `HC_SOCKET` → `$XDG_RUNTIME_DIR/herdr-core/<HC_SESSION>.sock` →
  `${XDG_STATE_HOME:-$HOME/.local/state}/herdr-core/<session>/<session>.sock` 解析 herdr-core 会话套接字
  并 `[ -S ]` 检查，不唤醒 cold core；存在判 `'active'`，否则 `'ready'`）
- `discover`:
  `{ argv: ['hc', 'ls', '--json'], parser: { format: 'json', itemsPath: 'terminals', fields: { handle: ['address'], label: ['name', 'where'], container: ['where'], cwd: ['cwd'], command: ['agent'], status: ['state'] } } }`
- `spawn`:
  `{ argv: ['hc', 'run', '--bg', '--json', '--keep', '--cwd', '{{cwd}}', '--no-parent', '--no-notify', '--label', 'herdr.space={{container}}', '--label', 'herdr.tab={{leaf}}', '--', '{{shell}}', '-lc', '{{command}}'], capture: { regex: '"address"\\s*:\\s*"([^"]+)"', group: 1 } }`
- `afterSpawn`: `[]`
- `presentation`:
  - `surfaceLabel`: `'herdr-app'`；
  - `discover`:
    `{ argv: ['herdr-app', 'ls'], containersPath: 'spaces', idFields: ['id'], folderFields: ['folder'], nameFields: ['name'], machineFields: ['machine'], tabsPath: 'tabs', tabIdFields: ['id'], tabNameFields: ['name'] }`
    （只读发现本地空间，按 `cwd` 落在空间 `folder` 内的规则选择最深匹配，不切换当前聚焦空间/标签页）；
  - `newContainerId`: `'dsh-{{workspaceKey}}'`；`leafId`: `'{{id}}'`；`leafName`: `'{{title}}'`；
  - `name`:
    `{ argv: ['herdr-app', 'do', 'tab.rename', '--id', '{{leaf}}', '--name', '{{title}}'], retries: 12, retryDelayMs: 150, ignoreFailure: true }`
    （等待 `herdr-app` 采纳标签后命名；发现失败时跳过且不影响服务启动）。
- `probe`: `{ argv: ['hc', 'get', '{{handle}}', '--json'], stdoutRegex: '"state"\\s*:\\s*"live"' }`
- `logs`: `{ argv: ['hc', 'read', '{{handle}}', '--lines', '{{lines}}'] }`（管道输出为纯文本）
- `stop`: `{ argv: ['hc', 'kill', '{{handle}}', '--json'] }`（已结束终端保留在 `hc` 历史中，可按需 `hc rm`）
- `send`: `{ argv: ['hc', 'send', '--json', '--', '{{handle}}', '{{input}}'] }`
- `locationHint`: `'herdr-core · terminal {{handle}} (hc attach {{handle}})'`

### 2. `tmux`（无头 TUI 复用器基线）

- `cli`: `'tmux'` · `formSummary`: `'无头终端会话 · exec'` · `launchMode`: `'exec'` · `exitSentinel`:
  `false` · `cleanupBeforeSpawn`: `true`
- `availabilityProbe`: `{ argv: ['tmux', '-V'] }`（主动验证 `tmux` 二进制真实可执行且不启动 server，拦截损坏安装）
- `activityProbe`: `{ kind: 'command', probe: { argv: ['tmux', 'list-sessions'] } }`（存在运行中会话时判 `'active'`，
  否则不启动 server 并判 `'ready'`）
- `discover`:
  `{ argv: ['tmux', '-u', 'list-panes', '-a', '-F', '#{session_name}:#{window_index}.#{pane_index}\t#{window_name}\t#{session_name}\t#{pane_current_path}\t#{?pane_start_command,#{pane_start_command},#{pane_current_command}}\t#{?pane_dead,dead,running}'], parser: { format: 'tsv', columns: ['handle', 'label', 'container', 'cwd', 'command', 'status'] } }`
  （宿主进程没有 UTF-8 区域设置时，`tmux` 会把 `-F` 输出中的制表符和非 ASCII 字符都替换成 `_`，
  使列解析失效；`-u` 让它原样输出。
  其余命令只输出 ASCII，或像 `capture-pane` 那样不受区域设置影响，无需此参数）
- `spawn`: `{ argv: ['tmux', 'new-session', '-d', '-s', '{{id}}', '-c', '{{cwd}}'] }`（无 `capture`，句柄即 `{{id}}`）
- `afterSpawn`:
  1. `{ argv: ['tmux', 'set-option', '-t', '{{handle}}', 'remain-on-exit', 'on'] }`（仅作用于当前托管会话，
     不改动全局 `-g`，确保毫秒级秒崩也完整保留现场供 `capture-pane` 与人工排查）
  2. `{ argv: ['tmux', 'respawn-pane', '-k', '-t', '{{handle}}', '{{shell}}', '-lc', '{{command}}'] }`（零
     `send-keys` 转义风险，进程退出时 `#{pane_dead}` 立即置 `1`）
- `probe`: `{ argv: ['tmux', 'list-panes', '-t', '{{handle}}', '-F', '#{pane_dead}'], stdoutRegex: '^0$' }`
- `logs`: `{ argv: ['tmux', 'capture-pane', '-p', '-J', '-t', '{{handle}}', '-S', '-{{lines}}'] }`
- `stop`: `{ argv: ['tmux', 'kill-session', '-t', '{{handle}}'] }`
- `send`: `{ argv: ['tmux', 'send-keys', '-l', '-t', '{{handle}}', '{{input}}'] }`
- `locationHint`: `'tmux · session {{handle}} (tmux attach -t {{handle}})'`

### 3. `wezterm`（桌面 GUI 终端 CLI 直控）

- `cli`: `'wezterm'` · `formSummary`: `'GUI 终端标签页 · exec'` · `launchMode`: `'exec'` · `exitSentinel`:
  `false` · `cleanupBeforeSpawn`: `false`
- `availabilityProbe`:
  `{ argv: ['wezterm', 'cli', '--no-auto-start', 'list', '--format', 'json'] }`（`--no-auto-start` 保证严格只读，
  未打开 WezTerm 窗口时判 `'unavailable'` 而不暗起孤立后台；通过即 `'active'`）
- `activityProbe`: 省略（通过 `availabilityProbe` 即判定 `'active'`）
- `discover`:
  `{ argv: ['wezterm', 'cli', '--no-auto-start', 'list', '--format', 'json'], parser: { format: 'json', fields: { handle: ['pane_id'], label: ['tab_title', 'title'], container: ['workspace'], cwd: ['cwd'], command: ['title'] } } }`
  （`cwd` 中的 `file://hostname/path` URI 经 `URL.pathname` + `decodeURIComponent` 与 `realpathSync` 归一，
  规避 `fileURLToPath` 在非空主机名上抛错）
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

- `cli`: `'pm2'` · `formSummary`: `'后台守护进程 · exec'` · `launchMode`: `'exec'` · `exitSentinel`:
  `false` · `cleanupBeforeSpawn`: `true`
- `availabilityProbe`: `{ argv: ['pm2', '--help'] }`（主动验证 `pm2` CLI 及 Node 垫片真实可执行，
  在 `pm2.connect()` 前即退出、绝不提前唤醒 `PM2 God Daemon`）
- `activityProbe`: `{ kind: 'socket', path: '${PM2_HOME || ~/.pm2}/rpc.sock' }`（检查本地 Unix socket 存在性：
  已存在判 `'active'`，否则判 `'ready'`）
- `discover`:
  `{ argv: ['pm2', 'jlist'], parser: { format: 'json', fields: { handle: ['name'], label: ['name'], cwd: ['pm2_env.pm_cwd', 'pm_cwd'], command: ['pm2_env.args', 'pm2_env.pm_exec_path'], status: ['pm2_env.status'] } } }`
  （仅 `active` 时执行，不唤醒冷态守护进程）
- `spawn`:
  `{ argv: ['pm2', 'start', '{{shell}}', '--name', '{{id}}', '--cwd', '{{cwd}}', '--interpreter', 'none', '--no-autorestart', '--', '-lc', '{{command}}'] }`
  （禁用默认无限重拉循环，防止启动配置报错被瞬时假 PID 掩盖）
- `probe`: `{ argv: ['pm2', 'pid', '{{handle}}'], stdoutRegex: '^[1-9]\\d*$' }`（规避 `pm2 pid` 在进程处
  于 `stopped` / `errored` 时仍以退出码 `0` 输出 `0` 的行为）
- `logs`: `{ argv: ['pm2', 'logs', '{{handle}}', '--lines', '{{lines}}', '--nostream', '--raw'] }`
- `stop`: `{ argv: ['pm2', 'delete', '{{handle}}'] }`
- `send`: `undefined`
- `locationHint`: `'pm2 · app {{handle}} (pm2 monit / pm2 logs {{handle}})'`

## DSH 服务绑定与交互桥接

### Host 入口与根会话门控

- Host 顶层导出：`export const name = 'dsh-byo-service-hosts'`，
  `export const inject = ['tools', 'subprocess', 'workingDirectory', 'agents', 'systemPrompt']`。
- 可选扩展挂载：
  - `ctx.inject(['connection'], scope => ...)`：
    注册同源鉴权路由 `/api/byo-service-hosts/proposals/events`（SSE 推送当前待决提案与心跳，
    同时追踪活跃前端订阅计数）、`/api/byo-service-hosts/proposals/decide`（POST 校验并提交用户最终确认或取消结果）、
    `/api/byo-service-hosts/hosts/status`（GET 主动探测全部启用宿主的实时三态可用性，
    供详情页打开或手动刷新展示 `StateDot`）、
    `/api/byo-service-hosts/settings`（GET/POST 读取并热更新运行期详情页设置覆写，持久化至 `storageDomain` `meta` 表，
    无需引入 `@deepseek-ai/schemastery` 运行时打包）与 `/api/byo-service-hosts/placement/preview`（POST 按待决提案、
    宿主、名称与 `cwd` 只读返回空间/标签页/窗格预览及可选空间、标签页列表）。
  - `ctx.inject(['storageDomain'], scope => ...)`：挂载 `byo_service_hosts` 持久化域，停用时执行 `domain.close()`。
  - 可选读取 `ctx.get('approval')`：当会话被显式置于无头 `never` 审批策略且插件处于 `decisionMode: 'ask'` 时，
    直接以不可交互拒绝，避免无头会话无限挂起。
- 根会话门控沿用 `dsh-next-actions` 模式：监听 `agent/created`、`agent/disposed` 并遍历 `ctx.agents.list()`，
  仅对 `agent.session.header.origin !== 'subagent'` 的根会话经 `ctx.tools.include(registry)` 暴露工具，
  并在 `agent.ctx.systemPrompt.section` 注入静态前缀稳定的路由与只读探测指引。

### Client 交互式启动方案卡（`conversation.composer`）

- Client `package.json` 的 `dsh.client.inject` 声明 `@deepseek-ai/dsh-client-locale`、
  `@deepseek-ai/dsh-client-ui-renderer`、`@deepseek-ai/dsh-client-ui-session`、
  `@deepseek-ai/dsh-client-ui-conversation`（`configForms` 通过 `ctx.inject(['configForms'], ...)`
  可选挂载详情页设置）。
- 声明合并公开扩展接口 `SessionPendingInteractionMap`（`@deepseek-ai/dsh-client-ui-session/client`），
  定义 `PendingServiceLaunch` 载体并调用 `ctx.uiSession.registerPendingInteraction<PendingServiceLaunch>(() => 0)`。
- `conversation.composer` 以优先级 1 选择 `PendingServiceLaunch`。
  按提案 UUID 保存实例，重复 SSE 快照保留草稿。
  `sidebarActivityHub` 注册成功后，通过 `renderOverlay` 原地审阅，输入区用 `ComposerNotice` 和文档门户打开同一表单。
  未注册或停用时恢复独立卡片。两个入口和独立卡片通过 `useSyncExternalStore` 共用草稿与提交状态。
  - 表单预填推荐的 `name`、`hostId`、`command` 与 `cwd`。
    共享面板使用系统 `select`，避免菜单落在模态框外部，命令框支持多行。
    独立卡片沿用 `Menu` 和 `StateDot`。两处均展示宿主三态并禁用不可用项。
    前端提交前校验 `name` 合法、目标宿主可用且 `command` 非空；
  - 当所选宿主带有 `surfaceLabel`（声明了 `presentation`）时，
    防抖请求 `/api/byo-service-hosts/placement/preview` 并以原生控件允许改选空间（已有/新建）、
    标签页（已有/新建与名称）；窗格固定为新建，应用不可达时显示提示，切换宿主或修改名称、目录后自动刷新；
    选择保存在共享提案草稿中并随确认决定提交 `placement`。
  - 共享面板收起时保留草稿，独立卡片沿用名称字段聚焦与原快捷键。
    提交前同步校验快照与宿主可用性，发送期间锁定提案，失败可重试。
    SSE 撤回时先使旧实例失效，再移除待决载体。
    迟到的 HTTP 响应无法重新启用已撤回的表单。
- 插件详情页（`plugins.bundle.config`，仅 `view === 'page'` 渲染）内联 `@miorin/dsh-plugin-knobs-ui`，
  提供三行平铺设置：`decisionMode`（`SegmentedControl`：`ask` / `auto`）、
  `preferredHost`（`Menu` + 实时可用性状态文案）与 `readinessWindowMs`（`Input` + 32×32 重置图标 `Button`）；
  行首不放图标，说明文字保持单行简短。

### 推荐计算、决策路由与生命周期不变量

1. **路径与环境边界**：调用 `await ctx.workingDirectory.ensure(exec.agent, exec.signal)` 获取规范化工作区根路径；
   若 `ctx.workingDirectory.environment(exec.agent.session)` 为非本地环境则直接报错。
   用户或模型传入的相对 `cwd` 必须经 `resolve` + `relative` 校验落在工作区根内。
2. **推荐默认项生成规则**（`ask` 与 `auto` 共用同一份函数 `buildLaunchProposal()`）：
   - 对全部启用的 `HostProfile` 并行执行双层主动探测（`resolveExecutable` → `availabilityProbe` → 可
     选 `activityProbe`），
     生成带三态 `availability: 'active' | 'ready' | 'unavailable'` 的 `candidates` 列表。
   - **默认名称**：优先采用模型传入的 `name`（若存在同命令的历史偏好且模型未显式区别命名，也可在描述中提示）。
   - **默认宿主选中顺序**：`args.recommendedHost`（若已指定且 `available`） → 工作区历史 `preferences[name].hostId`
     （若 `available`） → 用户设置的 `config.preferredHost`（若 `available`） → `candidates`
     中**优先首个 `availability === 'active'`（当前活跃运行）的宿主**，再其次首个 `availability === 'ready'`（已安
     装待命）的宿主（同档内按 `['herdr-core', 'wezterm', 'tmux', 'pm2', ...custom]` 顺序）；`unavailable` 宿主永不入选。
   - **默认命令与子目录**：优先取模型本次传入的 `command` / `cwd`，省略时回落至工作区 `preferences[name]` 的上次记录。
3. **决策路由**：
   - `decisionMode === 'auto'`：直接将上述默认推荐项转为 `LaunchDecision(action: 'confirm')`（若
     `recommendedHostId === undefined` 则报错列出各宿主不可用原因）。
   - `decisionMode === 'ask'`：校验存在在线前端订阅且会话未处于 `never` 策略（否则立即 fail-closed 报错）；
     通过 `LaunchProposalBroker.request(proposal, exec.signal)` 挂起等待用户提交、请求位置推荐或取消。
     用户点击「让智能体推荐」提交 `action: 'suggest_placement'` 时，
     仅查询所选单个宿主（须声明 `presentation` 且可用）的呈现空间/标签页与（仅 `active` 时）活跃条目，
     在内存 `placementGrants` 中记录一次性授权 `${sessionId}:${wsKey} -> hostId`，
     返回 `EnsureServiceResult(status: 'needs_placement_suggestion')` 连同用户当前草稿与 `intent` 交回模型重新提案；
     随后的 `confirm` / `cancel` / 中止均会清除该授权，仅在 `ask` 模式且授权匹配目标宿主时透传 `recommendedPlacement`。
     收到 `confirm` 后再次校验用户编辑后的 `name`、目标 `hostId` 可用性、`cwd` 不越界及 `command` 非空，
     校验 `placement` 引用的空间/标签页仍存在后，再按最终 `(workspaceKey, finalName)` 获取互斥锁执行启动。
4. **启动握手、取消回收与卸载不误杀**：
   - `spawn` + `afterSpawn` 后每 `400 ms` 轮询 `probe`（及 `readyPattern` / `shell` 哨兵所需的 `logs`），
     直至命中 `readyPattern`、进程退出或观察窗满；
   - 声明了 `presentation` 的宿主会在 `spawn` 前只读发现已有容器；
     无显式 `placement` 时按 `cwd` 选择最深匹配或使用 `newContainerId`，
     显式选择则校验并采用所选空间/标签页（新标签页与已有标签页 id 冲突时生成新 id）；
     展开 `{{container}}` / `{{leaf}}` 后启动，仅新建标签页时执行带重试的 `name` 步骤。
   - 若 `exec.signal` 在启动观察窗期间取消，立即以独立短超时对刚创建的 `handle` 执行尽力 `stop` 并清理租约；
   - 成功进入常驻后写入 `leases[finalName]` 与 `preferences[finalName]`，并在工具结果中明确返回最终 `name`、
     `host`、`handle`、`locationHint`、`command`、`cwd` 与尾部 `logs`；
   - 插件停用或 DSH 退出时仅释放 Cordis 注册、中止未决提案卡片并调用 `domain.close()`，
     **绝不停止**外部宿主中已正常运行的服务。

## 模型侧工具契约

| 工具名 | 必填参数 | 可选参数 | 职责与核心返回 |
| --- | --- | --- | --- |
| `service_list` | 无 | `includePreferences`（默认 `true`） | **提案前最小只读探测入口**：零副作用探测各启用宿主三态可用性，并行探活当前工作区存量租约，并在 `active` 宿主上执行可选 `discover`（始终按当前工作区 `cwd` 过滤）；返回 `running`、`recentlyExited`、`discovered`、`hiddenOtherWorkspaceCount`、`preferences` 与 `hosts` 可用状态表。 |
| `service_ensure` | `name` | `command`, `cwd`, `recommendedHost`, `recommendedPlacement`, `restart`, `readyPattern`, `readyTimeoutMs` | 若同名同命令已存活且 `!restart`，直接返回 `already_running`；否则经只读探测构建推荐方案（仅当用户在 `ask` 模式下本轮对目标宿主点击「让智能体推荐」并持有一次性授权时透传 `recommendedPlacement` 及可选 `reason`），按 `decisionMode` 请求用户确认/修改（或 `auto` 自动代选）后启动并完成观察窗握手；用户点击「让智能体推荐」时返回 `needs_placement_suggestion`（含单个目标宿主的 space/tab、活跃条目与当前草稿）；启动完成返回最终生效的 `name`、`host`、`handle`、`locationHint`、`command`、`cwd` 与尾部 `logs`（用户取消时返回 `cancelled`）。 |
| `service_logs` | `name` | `lines`（默认 `80`，范围 `1`–`500`） | 非消耗式读取尾部日志快照；服务中途崩溃时仍尽力取回残留死窗格或历史日志，汇报 `stopped` 并清理失效租约。 |
| `service_stop` | `name` | 无 | 停止指定服务并移除租约（保留 `preferences[name]` 供下次预填参考）。 |
| `service_send` | `name`, `input` | 无 | 仅在至少一个启用宿主声明 `send` 时注册；在不支持 `send` 的宿主（如 `pm2`）上返回明确不支持提示并建议改用 `service_ensure(restart: true)`。 |

## 测试与实机验证规划

1. **纯逻辑与夹具单元测试（`test/*.test.mts`）**：
   - `config.test.mts`：`decisionMode` / `preferredHost` / 预设合并与自定义 Profile 校验、非法值拒绝。
   - `template.test.mts`：`{{id}}` 清洗（含 `.`/`:`/空格/Unicode）、占位符展开、
     单引号嵌套转义及 `[dsh-exit:<nonce>:<code>]` 哨兵匹配与日志剥离。
   - `broker.test.mts`：SSE 提案广播、用户修改 `name`/`hostId`/`command`/`cwd` 后校验回传、取消拒绝、
     中止信号撤回提案、无活跃前端订阅时 fail-closed。
   - `manager.test.mts`：使用 `FakeSubprocess`、`FakeBroker`、
     `FakeStorageDomain` 验证双层主动可用性探测（含失效 shim 被 `availabilityProbe` 拦截、
     不唤醒 `pm2`/`tmux` 守护进程、以及 `active` 宿主优先于 `ready` 宿主被默认推荐与 `auto` 采纳）、
     `ask` 改名换宿主按实值启动并写入 `preferences`、`auto` 自动代选同一推荐方案、四大预设完整命令序列、
     跨会话幂等复用、外部手动关停/延迟崩溃取日志、观察窗秒崩与中途取消回收及并发串行化。
   - `host.test.mts` 与 `client.test.mts`：根会话/子代理工具隔离、`systemPrompt.section` 路由与只读探测指引、
     `PendingServiceLaunch` 在 `conversation.composer` 的选择/卸载与详情页设置面板恢复。
2. **本机真实宿主集成测试**：
   - 利用本机已安装的 `tmux 3.8`（独立测试 socket `-L dsh-byo-test-<pid>`，
     零干扰用户日常会话）验证 `remain-on-exit` 秒崩抓日志、长驻保活、跨进程复用、`send-keys` 与 `kill-session`。
     测试固定以 `LC_ALL=C` 调用 `tmux`，覆盖宿主进程没有 UTF-8 区域设置的情形。
   - 验证 WezTerm GUI 未打开时 `wezterm cli --no-auto-start list` 只读返回不可用而不拉起孤立后台；
     打开 WezTerm GUI 时验证 `spawn`、`set-tab-title`、`get-text` 与 `kill-pane`。
3. **DSH 一次性 Profile 实机与金丝雀校验**：
   - 使用 `tools/dsh-web-dev.mts` 一次性 `DSH_HOME` 安装链接插件，
     验证聊天底部 `ServiceLaunchComposer` 预填与原地改名/切宿主/改命令、`auto` 模式直通、
     详情页 `knobs-ui` 设置及 `dsh-plugin-canary` 零退槽。
