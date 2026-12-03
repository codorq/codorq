#!/usr/bin/env node
// Read-only activation assistance. Never evaluate Lua or edit personal configuration.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const formatter = fileURLToPath(new URL('../templates/wezterm/codorq-window-title.lua', import.meta.url))
const guide = fileURLToPath(new URL('../docs/user/WEZTERM_WINDOW_TITLES.md', import.meta.url))
const args = process.argv.slice(2)
if (args.length !== 0 && (args.length !== 2 || args[0] !== '--config-file' || !args[1])) {
  console.error('Usage: node scripts/wezterm-title-setup.mjs [--config-file /path/to/wezterm.lua]')
  process.exit(2)
}
const xdgConfig = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'wezterm/wezterm.lua')
const config = resolve(args[1] || process.env.WEZTERM_CONFIG_FILE || (existsSync(xdgConfig) ? xdgConfig : join(homedir(), '.wezterm.lua')))
function luaString(value) {
  return '"' + value.replace(/[\\"\x00-\x1f\x7f]/g, (char) => {
    if (char === '\\' || char === '"') return '\\' + char
    return '\\' + char.charCodeAt(0).toString().padStart(3, '0')
  }) + '"'
}
if (!existsSync(formatter) || !existsSync(guide)) {
  console.error('The formatter or setup guide is missing from this installation. Activation is unavailable.')
  process.exit(1)
}
let source = ''
try {
  if (existsSync(config)) source = readFileSync(config, 'utf8')
} catch {
  console.error('Cannot read the selected configuration. Use --config-file to select the actual WezTerm configuration.')
  process.exit(1)
}
const handlerMentioned = /format-window-title/.test(source)
console.log(`Configuration inspected: ${config}\nFormatter shipped: ${formatter}\nGuide: ${guide}`)
console.log('Read-only static inspection: no Lua was executed and no file was changed. Imported or dynamically registered handlers cannot be ruled out; comments may also match.')
console.log(handlerMentioned
  ? 'Existing format-window-title reference detected. Compose format(tab) into the FIRST existing handler; do not register another handler.'
  : 'No format-window-title reference found in this file. Inspect any imported configuration before choosing setup(); only the first registered handler runs.')
console.log(`\nLoad the module before the final return config:\nlocal codorq_titles = dofile(${luaString(formatter)})`)
console.log('\nIf there is no existing handler anywhere in your configuration:\ncodorq_titles.setup(wezterm)')
console.log('\nOtherwise add at the beginning of the existing handler:\nlocal title = codorq_titles.format(tab)\nif title then return title end\n-- Keep the existing non-Codorq title logic below this point.')
console.log('\nActivation is optional and is NOT performed by this check. Back up your configuration, apply one recipe, then reload WezTerm normally. Verify each window and its Window menu while switching active tabs. Roll back by removing only the added module/composition lines and reloading. Moving/upgrading the installation requires updating the absolute dofile path. No Codorq runtime restart is required.')
