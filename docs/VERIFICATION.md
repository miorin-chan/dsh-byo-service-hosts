# 验证记录

## 2026-12-26 无 UTF-8 区域设置时的 `tmux` 发现

在 macOS 27.2.1、`tmux 3.8` 上用隔离 socket 对比 `LC_ALL=C`、无区域变量与 `LC_ALL=en_US.UTF-8` 三种环境。

- 前两种环境下，`list-panes -F` 输出的制表符和非 ASCII 字符都变成 `_`，`discovered` 为空，
  所有窗格都被计入 `hiddenOtherWorkspaceCount`。
  加 `-u` 后三种环境输出一致。
- `capture-pane`、`send-keys`、`new-session` 与 `respawn-pane` 在三种环境下都能正确传递中文、重音字母和 emoji。
- 插件调用子进程时不设置 `env`，区域变量由 DSH 宿主进程原样传入。
  DSH Desktop `0.4.0-alpha.2` 启动宿主前会读取登录 shell 的环境；
  本机 `/etc/zprofile` 在 `LANG` 为空时设为 `C.UTF-8`，因此用 zsh 登录时不受影响。
  登录 shell 未导出 UTF-8 区域设置，或读取失败时，宿主进程就没有 UTF-8 区域设置，修复前会触发该问题。
  关于 Desktop 的结论来自阅读应用代码并重放同一读取命令，未在运行中的应用内确认。

## 2026-12-19 启动提案双入口隔离验证

`@miorin/dsh-byo-service-hosts@0.1.1` 对齐 DSH `0.3.0-rc.4` 与 Cordis `4.2.1`。
运行 `npm test` 和 `npm run check` 时用 `NODE_OPTIONS='--test-skip-pattern=^live'` 排除两个外部宿主实机用例。
另按文件显式运行隔离测试，37 项通过。

- 在 jsdom 加载编译产物，用模拟 SSE 和 HTTP 验证跨入口续改、来源跳转、自定义宿主位置预览、多行命令、
  无可用宿主、输入法、失败重试、重复点击、撤回、迟到响应、注册失败及停用回退。
- 组合实际中控台和服务宿主客户端产物，在 Cordis 中按两种顺序加载，检查警告色条目、断开重连及订阅释放。
- 本轮未启动外部服务，也未在用户窗口验收视觉效果。
  以下为历史版本的实机记录。

## 2026-12-09 实机验证

本文记录 `@miorin/dsh-byo-service-hosts@0.1.0` 在 macOS 本机环境与 DeepSeek Harness `0.2.3-alpha.4` 下的自动化测试、
外部宿主真机验证与 DSH Web 无头浏览器金丝雀检查结果（记录日期：2026-12-09）。

## 环境基线

- **DSH 运行时**：DeepSeek Harness `0.2.3-alpha.4`（`/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh`）
- **Cordis**：`@deepseek-ai/cordis@4.2.0-alpha.3`
- **本机外部宿主 CLI**：`tmux 3.8`（`/opt/homebrew/bin/tmux`）、
  `wezterm 20240203-110809-5046fc22`（`/opt/homebrew/bin/wezterm`）；`herdr` 与 `pm2` 未安装

## 1. 静态检查与单元测试

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 构建、单测、类型、产物与版本钉住 | `npm --prefix plugins/dsh-byo-service-hosts run check` | 通过（23/23 单元测试通过，1 项真机 `tmux` 测试在沙箱禁用 socket 时按预期跳过；`tsc` 0 错误；`build.mjs --check` 全部最新；`sync-types.mjs --check` 匹配 `0.2.3-alpha.4`） |
| 打包清单干跑 | `npm pack --dry-run --json` | 通过（31 个发布文件，含 `index.js`、`client.js`、`lib/*.js`、8 语种 locale、`icon.svg`、`CHANGELOG.md` 与文档，无 `src/` 或 `test/` 泄漏） |
| 骨架与清单校验 | `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-byo-service-hosts` | 通过（`manifest, syntax, patch, 8 locales, icon`） |
| 静态 `inject` 审计 | `node tools/dsh-plugin-ts/check-inject.mts --strict dsh-byo-service-hosts` | 通过（0 issues） |
| 模板政策校验 | `node tools/dsh-plugin-ts/sync-template.mts --check dsh-byo-service-hosts` | 通过（0 issues） |
| 目标版本范围校验 | `node tools/dsh-plugin-ts/check-target.mts --dsh 0.2.3-alpha.4 --engines-only` | 通过（50/50 插件 0 failures） |

## 2. 真实外部宿主探测与隔离 `tmux` 端到端测试

### 主动三态宿主探测（`ServiceManager.probeHosts()`）

在本机直接执行 `probeHosts()` 探测全部 4 个内置预设，输出如下：

- `herdr`：`unavailable`（`"herdr" not found on PATH`）
- `wezterm`：`unavailable`（`wezterm cli --no-auto-start list --format json` 返回无法连接 mux socket，
  未意外拉起 WezTerm GUI）
- `tmux`：`ready`（`tmux -V` 返回 `tmux 3.8`，`tmux list-sessions` 检测到无运行中服务且未唤醒冷 daemon）
- `pm2`：`unavailable`（`"pm2" not found on PATH`）

### 隔离 `tmux 3.8` 全链路端到端验证

在允许 Unix 域套接字的本机环境下运行 `node --test plugins/dsh-byo-service-hosts/test/tmux-live.test.mts`：

- **结果**：1/1 通过（0 skipped，0 failed，耗时约 534 ms）。
- **验证覆盖**：
  1. 隔离 socket（`tmux -L dsh-byo-test-<id> -f /dev/null`）初始态探测为 `ready`；
  2. 拉起工作区内/外两个未托管会话后，宿主跃迁为 `active`，
     `listWorkspace` 仅在 `discovered` 中返回当前工作区子目录会话，
     另一工作区会话被正确计入 `hiddenOtherWorkspaceCount: 1`；
  3. `service_ensure`（`auto` 模式 + `readyPattern`）启动成功并命中就绪特征，再次调用命中 `already_running` 幂等复用；
  4. `service_send` 注入交互文本后，`service_logs` 非消费式读取到完整输出与注入回显；
  5. `service_stop` 正常清理会话并释放软租约；
  6. 立即退出的故障命令借逐会话 `remain-on-exit on` 保留崩溃日志并返回 `status: "failed"`；
  7. `finally` 阶段执行 `kill-server` 并清理测试 socket，核验 `/tmp/tmux-*` 下无残留 `dsh-byo-test-*` 文件。

## 3. DSH Web 无头浏览器金丝雀检查

针对真实安装的 DeepSeek Harness `0.2.3-alpha.4` 运行：

```bash
node tools/dsh-plugin-canary/cli.mts dsh-byo-service-hosts --plugins-page
```

实测输出：

```text
PASS  batch #1 (@miorin/dsh-byo-service-hosts)
      [hero] active=322 shadowed=0 abdicated=0 crashes=0 moduleErrors=0 selectorDrifts=0/17
      [session] active=322 shadowed=0 abdicated=0 crashes=0 moduleErrors=0 selectorDrifts=0/17
      [plugins] active=322 shadowed=0 abdicated=0 crashes=0 moduleErrors=0 selectorDrifts=0/17

1/1 canary batch(es) passed.
```

三个页面状态（`hero`、`session`、`plugins`）全部 0 崩溃、0 模块加载错误、0 槽位退位、0 选择器漂移。

## 4. 界面重设计实机验证（2026-12-19，DSH 0.3.0-rc.4）

本次验证针对启动方案确认卡（`conversation.composer`）与详情页设置面板的重设计：在一次性 `DSH_HOME` 中链接本地插件源码，
使用本地模型夹具触发真实 `service_ensure` 启动提案，并在无头 Chrome 中检查真实页面。

- **静态与单测**：`npm run check` 通过（26/26 单测，含新增的方案卡内联校验测试；类型检查、构建产物与版本钉住一致）。
- **启动方案卡（浅色/深色，1440px）**：方案卡使用原生卡片 token、`Input`、`Button`、`StateDot` 与 `Menu` 下拉；
  宿主菜单列出 `herdr` / `wezterm` / `tmux` / `pm2` 三态，不可用项禁用且不显示原始探测日志。
  出现时焦点自动进入名称字段；将名称改为非法值时就地显示校验提示；未先点击卡片直接按 `Esc` 可取消并恢复原生输入框。
  真实页面无 console 异常。
- **详情页设置（浅色/深色，1440px）**：三行平铺设置无行首图标、说明收敛为单行；首选宿主下拉列出实时可用性，
  切换后保存成功；启动观察窗口提交 `2500` 后点击重置图标恢复为 `4000`。
- **窄屏（390×844，触屏模拟，浅色）**：方案卡与设置面板均无横向溢出；字段自动折为单列，操作按钮可见。
  命令单行输入在触屏下保留原生 16px 字号，可在输入框内横向滚动查看完整命令。
- **UX 评审**：通过子代理完成一次独立评审。
  评审指出的焦点接管与内联校验问题已在本轮修复并在真实页面复验；其余为可选打磨项，不影响交付。

## 5. `herdr-core` 预设迁移至 `hc` CLI（2026-12-19，DSH 0.3.0-rc.4）

本机 Herdr 当前通过 `hc`（`herdr-core 0.1.23`，`/Users/arctic/.local/bin/hc`）提供 CLI；
旧 `herdr` 命令已不在 PATH，且其 `status` / `tab` / `pane` 子命令与当前协议不一致。
本轮将内置预设改为调用 `hc` 并命名为 `herdr-core`，不保留旧的 `herdr` ID 或兼容别名：

- 在隔离的 `HC_SESSION` / `XDG_*` 环境中实测，
  `hc server status` 会按需启动 cold core（创建套接字并启动 `herdr-core` 进程），
  因此 `activityProbe` 改为按 `hc` 的解析顺序直接检查会话 Unix 套接字；`availabilityProbe` 只执行 `hc --version`。
- 套接字检查脚本在真实环境返回 `0`（当前 `default` core 活跃），隔离且未启动 core 的环境返回 `1`，
  在隔离环境启动 core 后返回 `0`。
- **静态与单测**：`npm run build && npm run check` 通过；27 项单元测试中 25 项通过，
  2 项隔离实机测试（`tmux` 与新增的 `hc`）因 DSH 沙箱禁止外部宿主 fork 子进程而按预期跳过，0 失败；`tsc` 0 错误；
  `build.mjs --check` 全部最新；`sync-types.mjs --check` 匹配 DSH `0.3.0-rc.4`。
- **真实 core 端到端验证**（使用当前 `default` 会话，临时工作区与服务，结束时 `hc kill` + `hc rm` 清理）：
  `probeHosts()` 返回 `{"id":"herdr-core","label":"herdr-core","launchMode":"exec","availability":"active"}`；
  `ensureService()` 以 `echo HC_READY; read line; echo GOT:$line; sleep 30` 启动并命中 `readyPattern: "HC_READY"`，
  返回句柄 `t43` 与 `locationHint: "herdr-core · terminal t43 (hc attach t43)"`；再次调用命中 `already_running`；
  `sendInput("ping")` 后日志包含 `HC_READY`、`ping` 与 `GOT:ping`；`readLogs()` 返回 `running`；
  工作区列表仅保留该托管服务并隐藏 5 个其他工作区现场；`stopService()` 返回 `stopped`；
  立即退出的故障命令返回 `failed` 且捕获到 `CRASH_ME`。
- **隔离 `hc` 实机测试**：新增 `test/herdr-core-live.test.mts`，
  在独立 `HC_SESSION` 与 `/tmp` 短路径下验证 `ready → active` 探测、工作区发现、启动/幂等/日志/输入/停止与秒崩日志；
  沙箱禁止宿主 fork 时自动跳过，在允许启动外部进程的环境可直接运行。

## 6. `herdr-core` 服务终端呈现在 `herdr-app`（2026-12-19，DSH 0.3.0-rc.4）

本轮为 `HostProfile` 增加可选的 `presentation` 声明式能力，并让内置 `herdr-core` 预设接入：
启动前只读执行 `herdr-app ls` 发现本地空间，按服务 `cwd` 落在空间 `folder` 内选择最深匹配；
没有匹配时用 `dsh-{{workspaceKey}}` 新建空间。
启动命令携带 `--keep` 与 `herdr.space` / `herdr.tab` 标签，
随后在发现可用时重试执行 `herdr-app do tab.rename` 将标签页命名为服务标题；
`herdr-app` 不可用时跳过命名并仍正常启动服务。

- **静态与单测**：`npm run check` 通过；30 项单元测试中 28 项通过，2 项隔离实机测试因沙箱限制跳过，
  0 失败；`tsc` 0 错误；`build.mjs --check` 与 `sync-types.mjs --check` 通过。
  新增覆盖包括：配置校验/禁用 `presentation`、占位符展开、按最深本地空间匹配并跳过远端空间、重试命名、
  无匹配时使用新容器、命名重试耗尽不影响启动，以及隔离 `hc` 启动终端携带新容器标签。
- **真实 `herdr-app` 端到端验证**（当前 `default` 会话，临时工作区与服务，结束后清理）：
  1. 在工作区空间 `spf998e0d407e0d2314932f684545bacb9`（名称 `isentab`）中启动服务，
     新标签页 `dsh-default-workspace-eb0a72-app-verify-1` 自动出现并命名为 `default-workspace:app-verify-1`，
     终端句柄 `t4f`；启动前后 `herdr-app status` 的聚焦空间、标签页与窗格保持一致。
  2. 在无匹配空间的临时工作区启动服务，新建空间 `dsh-b5e498ceb038`（名称 `dsh-app-new-PopGfa`），
     标签页 `dsh-dsh-app-new-popgfa-ede7b0-app-verify-2` 命名为 `dsh-app-new-PopGfa:app-verify-2`，终端句柄 `t4g`。
  3. 通过 `service_stop` 停止后，使用 `herdr-app do tab.close` / `space.close` 与 `hc kill` / `hc rm` 清理；
     确认 `herdr-app ls` 恢复为原有 3 个空间，且不再存在 `t4f` / `t4g`。

## 7. 启动方案卡显示打开位置预览（2026-12-19，DSH 0.3.0-rc.4）

本轮新增 `/api/byo-service-hosts/placement/preview` 路由与启动卡预览区：
当候选宿主声明了 `surfaceLabel` 时，客户端按当前宿主、名称与目录防抖请求预览，
展示空间（已有/新建）、标签页（已有/新建及名称）与新建窗格；应用不可达时显示提示。
预览与真实启动共用 `resolvePresentationPreview()`，避免显示结果与实际落点分叉。

- **静态与单测**：`npm run check` 通过；32 项测试中 30 项通过、2 项因沙箱限制跳过、
  0 失败；`tsc` 0 错误；构建产物与类型钉住均通过。
  新增覆盖包括：
  1. `config.test.mts`：`herdr-core` 预设的 `surfaceLabel` / `nameFields` / `tabsPath` / `leafName` 配置；
  2. `driver.test.mts`：预览区分已有空间与已有标签页、已有空间与新标签页、无匹配空间与新空间，
     以及应用不可达时的 `appAvailable: false`；
  3. `client.test.mts`：启动卡渲染 `herdr-app` 打开位置并随名称、目录修改刷新请求与新建/不可达提示；
  4. `host.test.mts`：预览路由注册与非法请求体 400 校验。
- **真实后端预览核对**（当前 `default` 会话与打开的 `herdr-app`）：
  1. 对工作区根目录预览 `trial-service`：返回 `surfaceLabel: "herdr-app"`、`appAvailable: true`、
     已有空间 `isentab`（`spf998e0d407e0d2314932f684545bacb9`）、新标签页 `default-workspace:trial-service` 与新窗格；
  2. 对临时工作区预览 `preview-service`：返回新空间 `dsh-d25bf9298f93`（名称取目录 basename）、
     新标签页 `dsh-preview-new-JPISPw:preview-service` 与新窗格；
  3. 对未声明 `presentation` 的 `tmux` 宿主预览返回 `undefined`，启动卡不显示该区域。

## 8. 启动方案卡可改选空间与标签页（2026-12-19，DSH 0.3.0-rc.4）

本轮将打开位置从只读预览扩展为可编辑选择：预览接口同时返回可选空间及其 tabs、
新建空间与新建标签页；卡片与共享抽屉使用原生菜单 / `select` 选择已有或新建空间、
已有或新建标签页，窗格保持新建，选择随提案草稿保存并随确认提交 `placement`。
启动时重新校验所选空间/标签页仍存在，已有标签页不重命名，显式新建标签页与已有 id 冲突时生成新 id。

- **静态与单测**：`npm run check` 通过；42 项测试中 40 项通过、2 项因沙箱限制跳过、
  0 失败；`tsc` 0 错误；构建产物与类型钉住均通过。
  新增覆盖包括启动卡菜单改选空间/标签页并提交 `placement`、共享抽屉原生 `select` 改选、
  驱动层显式选择已有标签页/冲突新标签页/过期与非法目标拒绝，以及决定负载中 `placement` 的解析与校验。
- **真实 `herdr-app` 端到端验证**（当前 `default` 会话与打开的应用，结束后清理）：
  1. 通过决定显式选择已有空间 `5esim`（`sp54f889700a9bf29039838c288a77a700`）与新建标签页：
     服务终端 `t4m` 出现在该空间的新标签页 `default-workspace:place-one` 中，而非默认工作区空间；
  2. 创建临时空间 `dsh-place-probe`（`sp2234a35954bbffb982d969318fd9b046`，tab `tb983df3fe693c3edd652268d45b67a40a`，
     含终端 `t4n`）后显式选择该已有空间与已有标签页：服务终端 `t4p` 加入同一标签页（`terminals: ["t4n","t4p"]`），
     标签页名称保持 `1` 未被改写；
  3. 停止服务并通过 `tab.close` / `space.close` 与 `hc kill` / `hc rm` 清理，
     确认 `herdr-app ls` 恢复原有 3 个空间且无残留测试终端。
