# MCP Response Budgets

MCP returns a bounded summary for routine calls and offers more detail through follow-up requests or a file reference.

## Query scope

- Use `workspace_my_work` to check assignments and inbox state. Request a selected task, finding, or brief when you need more detail.
- Use narrow filters, pagination, and explicit detail options for larger histories and task graphs.
- A response shaped as `file-ref` carries a summary and a `cachedPath`. Read the referenced file when the summary is insufficient. The cache expires, so rerun the scoped request if the file is gone.

The [Tools Reference](../user/TOOLS_REFERENCE.md) describes the tool-specific options and [Configuration](../user/CONFIGURATION.md) describes response budget settings.
