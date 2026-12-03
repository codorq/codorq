// A test that derives a pane id from a coordinate pane index produces a live pane id: pane index 10
// becomes `%10`, and binding materialization resolves that against the operator's real tmux server
// whenever the service under test has no stubbed runner. Route every derived id through here so the
// result stays in the range no real pane occupies.
//
// The static guard is tests/test-pane-id-namespacing.test.ts; it flags a raw `%${index}` template and
// treats a call to this helper as the sanctioned form.
export const NAMESPACED_PANE_ID_BASE = 900000

export const namespacedPaneId = (paneIndex: number) => `%${NAMESPACED_PANE_ID_BASE + paneIndex}`
