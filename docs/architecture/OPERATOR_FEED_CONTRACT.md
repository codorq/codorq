# Codorq Operator Feed Metadata Contract

This document defines and documents the channel metadata contract for operator-facing messages. The Codorq UI uses this contract to dynamically filter durably posted channel messages to generate a clean "Operator Feed," completely bypassing low-level terminal MCP transcript and tool-call noise.

## 1. Classification Contract

A channel message is qualified as **operator-facing** and included in the Operator Feed if it meets **either** of the following conditions:

1. **Explicit Audience Property:**
   The message's JSON `metadata` object contains `"audience": "operator"`.

2. **Operator-Facing Topics (Fallback):**
   The message is posted to a known operator-facing fallback topic:
   - `workspace/{workspaceId}/instructions`
   - `global/instructions`

> [!NOTE]
> Routine lead-channel messages (such as task updates, actor status changes, and dispatcher logs) posted to `workspace/{workspaceId}/lead` or `global/lead` are intentionally hidden from the Operator Feed by default to prevent noise. Lead-channel/topic messages will only enter the Operator Feed if they carry explicit operator metadata (e.g., `"audience": "operator"`).

All low-level terminal transcript logs, developer trace records, and routine tick updates that do not possess these properties are automatically hidden from the feed.


---

## 2. Metadata Schema Definition

An operator-facing message should include a JSON `metadata` object adhering to the following TypeScript/JSON schema:

```typescript
export interface OperatorMessageMetadata {
  /**
   * The intended recipient role. MUST be "operator" to be routed to the human operator feed.
   */
  audience: 'operator'

  /**
   * The classification of the operator message.
   */
  kind: 'status' | 'blocker' | 'handoff' | 'question' | 'approval'

  /**
   * Importance level, controlling feed indicators and highlight colors.
   */
  severity?: 'low' | 'medium' | 'high' | 'critical'

  /**
   * Optional reference to a Codorq task ID, allowing inline task links.
   */
  taskId?: string

  /**
   * The user-friendly name of the agent instance generating this message.
   */
  sourceDisplayName?: string

  /**
   * Optional navigation or action payload.
   */
  action?: {
    /**
     * Label to render on the action button in the feed.
     */
    label: string
    /**
     * Frontend route or local hash to navigate the operator to when clicked.
     */
    route?: string
    /**
     * Optional parameters or payload associated with the action.
     */
    payload?: Record<string, unknown>
  }

  /**
   * Optional approval block for decision gates.
   */
  approval?: {
    /**
     * The ID of the Codorq approval request record.
     */
    id: string
    /**
     * Whether the approval has already been resolved.
     */
    resolved?: boolean
    /**
     * The decision choice if resolved.
     */
    status?: 'approved' | 'denied'
  }
}
```

---

## 3. Supported Message Types & Renders

| Message `kind` | Standard Renders | Feed Action Attributes |
| :--- | :--- | :--- |
| **`status`** | Informational progress milestones, daily summaries, or run success notes. | Inline `taskId` links, optional progress indicators. |
| **`blocker`** | Actionable issues requiring operator attention or dependency clearances. | Highlighted red borders, high/critical severity, clear "Resolve" action button. |
| **`handoff`** | Review request, QA gates, or shift handovers. | Quick links to the review or tasks tab via `action.route`. |
| **`question`** | Clarifications or design choices requiring operator write-ins. | Interactive text reply fields in the UI. |
| **`approval`** | Formulated approvals (e.g. command permissions or build execution releases). | Inline "Approve" and "Deny" buttons directly in the feed. |

## 4. Active Alerts vs History

Channel history is append-only. Nothing retracts a watchdog or workflow alert when the task it
describes moves on, so the raw `.../instructions` rows cannot be counted as "active alerts".
`GET /api/operator-feed` therefore returns two views (`src/core/operator-feed.ts`):

- `items` / `total` / `page` — the full audit history, newest first, paginated. Never filtered.
- `active` / `activeCount` — the current alerts, derived on read from the task's present status.

A row is active only when all of the following hold:

1. It is newer than the 24-hour active window (`OPERATOR_FEED_ACTIVE_WINDOW_MS`).
2. It is the newest row for its task and cause (`metadata.kind` + `metadata.taskId`; task-less
   rows key on topic and sender). Older repeats are counted as `alert.supersededCount`.
3. Its `metadata.approval.resolved` is not `true`.
4. If it names a task, that task still exists, is not `done`/`cancelled`, and is in a status the
   alert kind still applies to: `stale_in_progress`/`session_watchdog` need `in_progress`,
   `worktree_discipline_warning` needs `ready_for_review`/`review_in_progress`, `assignment`
   needs `ready`; other kinds stay active in any non-terminal status.

The Cockpit renders `active` as the alert cards and `items` under a collapsed History section.
