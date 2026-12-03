# Workspace names in WezTerm native windows

Codorq tmux panes retain agent labels, while their outer WezTerm tabs use `<workspace> · [tmux]`. WezTerm's default native window title uses the active pane title (often `tmux`), not that tab label. Install this opt-in formatter to make the title bar and macOS Window menu follow the active Codorq tab. The asset ships in `templates/wezterm/codorq-window-title.lua`; nothing edits your personal configuration automatically.

## Setup

Use a WezTerm build with `TabInformation.tab_title` support (see the WezTerm reference below). Verify the native title and Window menu on your installation. Keep the module at a stable absolute path in your unpacked Codorq installation. Add this before the final `return config` in your existing WezTerm Lua configuration:

```lua
local codorq_titles = dofile('/absolute/path/to/codorq/templates/wezterm/codorq-window-title.lua')
codorq_titles.setup(wezterm)
```

Do this only if you have no `format-window-title` handler. WezTerm executes only its first handler for this event. If you already have one, preserve its non-Codorq behavior and insert this at the start of that existing callback instead:

```lua
local title = codorq_titles.format(tab)
if title then return title end
-- Continue your existing formatter here.
```

Reload the configuration using your usual WezTerm reload action. No Codorq runtime restart is needed. The formatter reads only the active tab snapshot; it performs no shell commands, environment lookups or background writes. Unrelated tab titles return nil, leaving WezTerm's default title or your composed custom handler unchanged. A manually named unrelated tab ending in ` · [tmux]` opts into the same convention.

## Attach, restore and switching

Codorq managed attach writes the workspace tab and window labels immediately. Existing session-start and title-sync hooks refresh the neutral label independently of which tmux pane is focused. If all pane directories resolve to the same registered workspace, the outer label uses that workspace ID. A verified agent can refresh the label when the session has no registered project mapping. A mixed or ambiguous mapping leaves the outer labels alone.

The Lua formatter survives configuration reloads and new windows. After restoring a WezTerm tab, manually attaching tmux, or using `tmux switch-client`, the next title sync can restore the label from the newly attached session's registered projects even when its agent binding is missing. Pane labels still require that pane's verified agent identity. Each native window uses its active tab for the formatter, including when you switch between workspaces.

Inside tmux, the title helper verifies the process-owned session's attached client tty against `wezterm cli list`. An inherited `WEZTERM_PANE` is accepted only if it matches such a client. One unambiguous client can be resolved without the hint; multiple matching clients with no verified hint fail closed for outer-title writes. No default focused-tab write is used. Agent pane labels remain separately scoped to the verified tmux pane.

Without this opt-in module, workspace tab labels remain available, but native window/menu naming depends on terminal configuration. `wezterm cli set-window-title` stores a mux window label; it alone is not proof of a native title change. Other terminals, restored stale tabs before sync, and arbitrary custom formatters remain outside the native-title guarantee.

Official references: [format-window-title](https://wezterm.org/config/lua/window-events/format-window-title.html), [TabInformation](https://wezterm.org/config/lua/TabInformation.html), [set-window-title](https://wezterm.org/cli/cli/set-window-title.html).

## Inspect setup without changing configuration

From the installed Codorq folder, run:

```sh
node scripts/wezterm-title-setup.mjs --config-file /absolute/path/to/wezterm.lua
```

The helper prints the installed module path and both recipes above. It reads the selected configuration only; it does not execute Lua, write configuration, install a handler or activate the feature. Without `--config-file`, it uses `WEZTERM_CONFIG_FILE`, then an existing `$XDG_CONFIG_HOME/wezterm/wezterm.lua` (default `~/.config/wezterm/wezterm.lua`), then `~/.wezterm.lua`. Pass the actual path when WezTerm was launched with an explicit configuration or loads another entry point.

A reference to `format-window-title` is reported as an existing-handler warning. No reference in this file does **not** prove that imported or dynamically generated configuration has no handler. Inspect those files too: WezTerm calls only the first registered formatter. Compose `format(tab)` into that handler and retain its original fallback logic. Do not add a second handler or call `setup()` on top of one.

Back up your configuration before manually applying the chosen recipe. After normal reload, check two windows with different workspace tabs, switch the active tab, then switch to a non-Codorq tab. Check the native title bar and macOS Window menu separately from tab labels. This procedure is an activation check; a passing source test or mux title update does not establish native UI success.

To roll back, remove only the added module load and `setup()` or composition lines, keep your original handler, and reload. Keep the module at a stable absolute location; if you move or upgrade the Codorq folder, update the `dofile` path before removing the old installation. A recipient ZIP includes the exact formatter, this guide and the read-only helper; package inclusion does not activate your personal configuration.
