# 实机验证记录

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
