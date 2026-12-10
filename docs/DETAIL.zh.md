将开发服务器、文件监听器和本地代理等长期常驻进程托管给外部终端或进程管理器（内置 `herdr`、`wezterm`、
`tmux`、`pm2` 四大预设，也支持自定义宿主配置），短期命令继续留在 DSH 内执行。

发起启动前，agent 可先通过只读工具探测各宿主可用性并列出当前工作区已运行的服务；
发起启动时在输入框上方展示预填方案卡（默认 `ask` 模式，可修改名称、宿主、命令与目录后确认，
也可在下方设置切为 `auto` 自动采纳推荐方案）。

需要 DSH 0.2.3-alpha.4 与本机至少一个已安装的宿主 CLI。

[查看中文使用指南](https://github.com/miorin-chan/dsh-byo-service-hosts/blob/main/README.zh.md)
