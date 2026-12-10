# dsh-byo-service-hosts

[简体中文](README.zh.md)

Delegates dev servers and long-running services to your own terminal or process host
while keeping short jobs inside DeepSeek Harness.

Requires DeepSeek Harness `0.2.3-alpha.4` (`>=0.2.3-alpha.4 <0.2.4-0`) and
at least one configured external service host CLI (such as `herdr`, `tmux`, `wezterm`, `pm2`, or `pueue`).

> Repository scaffolded; built-in host presets and Host runtime tools are currently in design and upcoming implementation. See [DESIGN.md](DESIGN.md) for the product design and boundaries.

## Local setup

Run `pnpm install` in this directory to build the bundle, then run `npm run check`
to verify types, unit tests, and DSH version pins.
In **Plugins** > **Add plugin**, choose this directory or install it with `install_bundle`.
The bundle appears as **BYO service hosts** and can be disabled in **Plugins** to unload its registrations cleanly.

[Product design](DESIGN.md) · [Project documentation](docs/README.md)
