# dsh-byo-service-hosts

[English](README.md)

将开发服务器、文件监听器与本地常驻进程托管到你自己的外部服务宿主（内置 `herdr-core`、`wezterm`、`tmux`、
`pm2` 预设，并支持自定义 CLI Profile），同时让构建、测试等短期有界任务继续留在 DeepSeek Harness 内执行。

需要 DeepSeek Harness `>=0.3.0-alpha.1 <0.3.1-0` 以及至少一个可用的外部服务宿主 CLI。

## 核心能力

- **工作区作用域的 `service_*` 工具**（仅向根 Agent 暴露）：提供 `service_list`、`service_ensure`、
  `service_logs`、`service_stop`，并在存在支持 PTY 交互的启用宿主时提供 `service_send`。
- **主动三态宿主探测与只读工作区发现**：不唤醒冷守护进程即可探测每个启用宿主的 `active` / `ready` / `unavailable` 状态，
  并仅在 `active` 宿主上只读发现当前工作区目录内的未托管会话与标签页，其他工作区详情默认隐藏。
- **服务启动提案**。默认 `ask` 模式下，可从侧栏中控台或会话输入框下方的抽屉打开启动、重启或替换提案。
  两处共用一份草稿，可修改服务名、目标宿主、命令与子目录。
  按 Esc 或点外部收起并保留草稿，点「取消」才拒绝。
  停用中控台后恢复独立卡片和 Enter 确认、Esc 取消的快捷键。
  `decisionMode: "auto"` 直接采纳同一默认推荐方案。
- **插件详情设置面板**：在 **插件** > **自定义服务宿主** 详情页可随时调整决策模式、
  优先宿主（支持刷新实时可用性）与启动观察窗口。

## 本地构建与加载

从源码构建时，在插件目录先运行 `pnpm --dir ../../packages/dsh-interaction-ui install --frozen-lockfile`
和 `pnpm --dir ../../packages/dsh-interaction-ui run build`。
打包后的客户端已包含共享组件。在本目录运行 `pnpm install` 安装依赖并生成 `index.js`、`client.js` 与 `lib/*.js`，
随后运行 `npm run check` 校验单元测试、类型检查、产物一致性与 DSH 版本钉住。

在 DeepSeek Harness 中打开 **插件** > **添加插件** 选择本目录，或通过 `install_bundle` 安装。
在插件列表中停用本插件会彻底卸载工具、路由与前端插槽，同时不会误杀外部宿主中已在运行的服务。

[产品设计](DESIGN.md) · [实现说明](docs/IMPLEMENTATION.md) · [实机验证](docs/VERIFICATION.md) · [变更记录](CHANGELOG.md)
