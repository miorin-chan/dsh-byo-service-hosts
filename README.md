# dsh-byo-service-hosts

[简体中文](README.zh.md)

Delegates dev servers, file watchers, and local daemons to your own external Service Host
(`herdr-core`, `wezterm`, `tmux`, `pm2`, or custom CLI profiles) while keeping short, bounded
commands inside DeepSeek Harness.

Requires DeepSeek Harness `0.2.3-alpha.4` (`>=0.2.3-alpha.4 <0.2.4-0`) and at least one
configured external Service Host CLI.

## What it provides

- **Workspace-scoped `service_*` tools** (root agents only): `service_list`, `service_ensure`,
  `service_logs`, `service_stop`, and `service_send` (registered when at least one enabled host
  supports interactive PTY input).
- **Active 3-state host availability probing** (`active` / `ready` / `unavailable`) without
  waking cold daemons, plus **workspace-scoped read-only discovery** of active unmanaged
  sessions/tabs inside the current workspace.
- **Interactive Launch Proposal composer** (`decisionMode: "ask"` by default): every start,
  restart, or replace opens a pre-filled card where you can edit the service name, host,
  command, and working directory before launching. Setting `decisionMode: "auto"` accepts the
  same recommended scheme directly.
- **Detail settings panel** under **Plugins** > **BYO service hosts** for switching decision
  mode, preferred host (with live availability refresh), and startup readiness window.

## Local setup

Run `pnpm install` in this directory to install dependencies and build `index.js`, `client.js`,
and `lib/*.js`, then run `npm run check` to verify unit tests, TypeScript types, build
freshness, and DSH version pins.

In DeepSeek Harness **Plugins** > **Add plugin**, select this directory or install it via
`install_bundle`. Disabling the plugin unloads its tools, routes, and UI cleanly without
stopping services already running in your external hosts.

[Product design](DESIGN.md) · [Implementation guide](docs/IMPLEMENTATION.md) ·
[Verification](docs/VERIFICATION.md) · [Changelog](CHANGELOG.md)
