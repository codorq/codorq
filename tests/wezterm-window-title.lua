local module = dofile(assert(arg[1]))
assert(module.format({ tab_title = 'alpha · [tmux]' }) == 'alpha · [tmux]')
assert(module.format({ tab_title = 'beta · [tmux]' }) == 'beta · [tmux]')
assert(module.format({ tab_title = 'shell', window_title = 'alpha · [tmux]' }) == nil)
assert(module.format({ tab_title = 'cx-agent DRQ busy' }) == nil)
assert(module.format({ tab_title = 'bad\nlabel · [tmux]' }) == nil)
assert(module.format({}) == nil)
assert(module.format(nil) == nil)
local handler
module.setup({ on = function(event, callback)
  assert(event == 'format-window-title')
  handler = callback
end })
assert(handler({ tab_title = 'restored · [tmux]' }) == 'restored · [tmux]')
assert(handler({ tab_title = 'switched · [tmux]' }) == 'switched · [tmux]')
assert(handler({ tab_title = 'shell' }) == nil)
-- Each callback receives the active tab for its own window. Other window/pane
-- titles, inactive tabs and the ordering of calls must not become global state.
local first = { tab_title = 'project-a · [tmux]' }
local second = { tab_title = 'project-b · [tmux]' }
assert(handler(first, { title = 'agent one' }, { second }, {}, {}) == 'project-a · [tmux]')
assert(handler(second, { title = 'agent two' }, { first }, {}, {}) == 'project-b · [tmux]')
assert(handler(first, {}, { second }, {}, {}) == 'project-a · [tmux]')
assert(handler({ tab_title = 'shell' }, {}, { first, second }, {}, {}) == nil)
assert(module.format({ tab_title = 42 }) == nil)
assert(module.format({ tab_title = 'a\0b · [tmux]' }) == nil)
assert(module.format({ tab_title = 'alpha · [tmux] trailing' }) == nil)
assert(module.format({ tab_title = ' · [tmux]' }) == nil)
local function personal(tab)
  return module.format(tab) or ('personal: ' .. tab.tab_title)
end
assert(personal(first) == 'project-a · [tmux]')
assert(personal({ tab_title = 'shell' }) == 'personal: shell')
