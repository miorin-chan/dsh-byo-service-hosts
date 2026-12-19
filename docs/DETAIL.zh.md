将开发服务器、文件监听器和本地代理等长期常驻进程托管给外部终端或进程管理器（内置 `herdr-core`、`wezterm`、
`tmux`、`pm2` 预设，也支持自定义宿主配置），短期命令继续留在 DSH 内执行。

启动前可在方案卡中确认或修改宿主、名称、启动命令与工作目录。

[查看中文使用指南](https://github.com/miorin-chan/dsh-byo-service-hosts/blob/main/README.zh.md)
