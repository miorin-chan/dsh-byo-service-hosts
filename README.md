# dsh-byo-service-hosts

[简体中文](README.zh.md)

Delegates dev servers, file watchers, and local daemons to your own external Service Host (`herdr-core`,
`wezterm`, `tmux`, `pm2`, or custom CLI profiles) while keeping short, bounded commands inside DeepSeek Harness.

Requires DeepSeek Harness `>=0.3.0-alpha.1 <0.3.1-0` and at least one configured external Service Host CLI.

## What it provides

- **Workspace-scoped `service_*` tools** (root agents only): `service_list`, `service_ensure`, `service_logs`,
  `service_stop`, and `service_send` (registered when at least one enabled host supports interactive PTY input).
- **Active 3-state host availability probing** (`active` / `ready` / `unavailable`) without waking cold daemons,
  plus **workspace-scoped read-only discovery** of active unmanaged sessions/tabs inside the current workspace.
- **Launch proposals**. In the default `ask` mode, open a start, restart or replacement proposal
  from Activity hub or the drawer below the message editor.
  Both share edits to the name, host, command and working directory.
  Escape and outside clicks keep the draft. Choose Cancel to decline.
  Without Activity hub, the standalone card retains its Enter and Escape shortcuts.
  Setting `decisionMode: "auto"` accepts the same recommended scheme directly.
- **Detail settings panel** under **Plugins** > **BYO service hosts** for switching decision mode,
  preferred host (with live availability refresh), and startup readiness window.

## Local setup

For source builds, first run `pnpm --dir ../../packages/dsh-interaction-ui install --frozen-lockfile`
and `pnpm --dir ../../packages/dsh-interaction-ui run build`.
The packaged client includes the shared components.
Run `pnpm install` in this directory to install dependencies and build `index.js`, `client.js`, and `lib/*.js`,
then run `npm run check` to verify unit tests, TypeScript types, build freshness, and DSH version pins.

In DeepSeek Harness **Plugins** > **Add plugin**, select this directory or install it via `install_bundle`.
Disabling the plugin unloads its tools, routes, and UI cleanly without stopping services already running
in your external hosts.

[Product design](DESIGN.md) · [Implementation guide](docs/IMPLEMENTATION.md) · [Verification](docs/VERIFICATION.md)
· [Changelog](CHANGELOG.md)
