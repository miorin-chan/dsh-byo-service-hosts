# Changelog

All notable changes to `@miorin/dsh-byo-service-hosts` are documented in this file.

## 0.1.6 — 2026-12-30

- Support DSH 0.4.1 and align the installation range and build dependencies with this release line.

## 0.1.5 — 2026-12-29

- Expose switch control in atlas settings.
- Adopt shared storageDomain lifecycle helpers.
- Mount styles via shared mountPluginStyle.
- Wrap placement suggest hover style in hover media query.

## 0.1.4 — 2026-12-28

- Discover `tmux` sessions, including their non-ASCII names and paths, when DSH runs without a UTF-8 locale.
- Explain in Atlas that services run in an external host and keep running after DSH restarts or the plugin is disabled.
- Show reset buttons as icons with tooltips and limit launch dialog styles to the buttons inside it.

## 0.1.3 — 2026-12-26

- Support the DSH 0.4.0 release line.
- Replace the persistent layout sharing setting with on-demand window placement suggestions.

## 0.1.2 — 2026-12-22

- Let the launch confirmation card choose the `herdr-app` space and tab (existing or new,
  with a new pane) while showing the target and refreshing after host, name, or working-directory edits.
- Present `herdr-core` service terminals in `herdr-app` by discovering existing local spaces, placing a named tab
  in the best folder-matching space or a new space, and keeping the service runnable without the app.
- Rename the built-in preset to `herdr-core` (no legacy alias) and migrate it
  to the current `hc` (herdr-core) CLI commands (`hc run` / `get` / `read` / `kill` / `send`)
  with a non-waking core-socket activity probe.
- Redesign the launch card and plugin detail settings around native DSH components and styling:
  replace the host card grid with a native host menu, remove raw probe logs and verbose copy,
  and simplify the detail page.
- Update the eight-locale UI copy and concise unavailable-host cues.
- Review pending service launch proposals in Activity hub and the composer drawer, support `herdr-app` placement,
  and expose native details to Atlas.
- Shorten the plugin detail page and align localized copy across eight locales.

## 0.1.1 — 2026-12-15

- Resolve service hosts through workingDirectory.host on DSH 0.3.0.

## 0.1.0 — 2026-12-09

- Implement declarative Host Profile configuration, validation, and 4 orthogonal built-in presets (`herdr`,
  `wezterm`, `tmux`, `pm2`) without preset-specific driver branches.
- Add active 3-state host availability probing (`active` / `ready` / `unavailable`) without waking cold daemons
  and workspace-scoped read-only discovery (`discover`) deduplicated against managed leases.
- Add workspace-scoped `service_list`, `service_ensure`, `service_logs`, `service_stop`,
  and conditional `service_send` tools plus root-agent standing system-prompt guidance.
- Add interactive `ServiceLaunchComposer` on `conversation.composer` backed by authenticated
  SSE/POST proposal brokering (`decisionMode: "ask" | "auto"`), startup readiness verification
with abort rollback, and `storageDomain` persistence.
- Add plugin detail settings panel (`plugins.bundle.config`) using `@miorin/dsh-plugin-knobs-ui`
  with 8-locale UI copy (`en`, `zh`, `ja`, `de`, `es`, `fr`, `pt`, `ru`).
