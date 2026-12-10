# dsh-byo-service-hosts

[English](README.md)

将开发服务器、文件监听器等长期常驻服务托管到你自己的终端或进程管理器，短期有界任务继续留在 DeepSeek Harness 内执行。

需要 DeepSeek Harness `0.2.3-alpha.4`（`>=0.2.3-alpha.4 <0.2.4-0`）以及至少一个可用的外部服务宿主 CLI（例如 `herdr`、
`tmux`、`wezterm`、`pm2` 或 `pueue`）。

> 本仓库已完成骨架初始化，首版内置宿主预设与 Host 控制面工具即将落地；完整产品边界与验收标准见 [产品设计](DESIGN.md)。

## 本地构建与加载

在本目录运行 `pnpm install` 完成构建，再运行 `npm run check` 校验测试、类型与 DSH 版本钉住。
随后在 **插件** > **添加插件** 选择本目录，或通过 `install_bundle` 安装。
插件显示为 **自定义服务宿主**，在插件列表中停用即可卸载其注册项。

[产品设计](DESIGN.md) · [项目文档](docs/README.md)
