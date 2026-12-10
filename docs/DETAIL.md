Delegate dev servers, file watchers, and local proxies to your own external terminal or process host (`herdr`,
`wezterm`, `tmux`, `pm2`, or custom profiles) while keeping short-lived commands inside DSH.

Before proposing a launch, the agent can run read-only availability probes
and list workspace-scoped services already running in active hosts.
Launching a service opens an inline launch composer with recommended host, name, command,
and working directory pre-filled so you can confirm or edit them (`ask` by default,
or `auto` to accept the recommendation automatically).

Requires DSH 0.2.3-alpha.4 and at least one supported host CLI installed locally.

[Read the English user guide](https://github.com/miorin-chan/dsh-byo-service-hosts/blob/main/README.md)
