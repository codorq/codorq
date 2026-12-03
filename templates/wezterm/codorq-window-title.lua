-- Opt-in native window titles for Codorq tmux tabs.
-- Compose format() into an existing handler, or call setup() once if none exists.
local M = {}

function M.format(tab)
  local title = tab and tab.tab_title
  if type(title) ~= 'string' then return nil end
  -- Only the neutral workspace label written by Codorq's tmux title helper.
  -- Pane/agent titles and unrelated terminal windows remain untouched.
  local workspace = title:match('^(.+) · %[tmux%]$')
  if not workspace or workspace:match('%c') then return nil end
  return workspace .. ' · [tmux]'
end

function M.setup(wezterm)
  wezterm.on('format-window-title', function(tab)
    return M.format(tab)
  end)
end

return M
