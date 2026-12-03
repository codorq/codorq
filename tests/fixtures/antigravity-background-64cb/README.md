# Native Antigravity background command captures

Task `64cbeaad-1457-438a-8ad7-096acc742dde`, captured by cx-codorq-alpha on 2026-10-11.

These frames came from the installed Antigravity CLI 1.3.3, Gemini 3.8 Flash (Medium), in an owned disposable 130-column/45-row tmux server (`-L cq38864cb`, pane `%0`). The client ran in `/private/tmp/cq388-agy-background-client`, separately from every fleet pane. No Codorq registration or automated wake was sent to this client.

The fixture's `npm test` script ran a bounded 90-second Node process and recorded its PID and automatic completion. It exercises the client's native command background UI; it is not a full Codorq repository test run. One initial sandbox attempt failed; the client requested permission for the same `npm test`, and the operator harness approved that single displayed command. The successful background PID was 85683, owned client PID83318. The active frame has both the background running row below the composer and an idle prompt, with no live-turn `esc to cancel` footer. PID evidence recorded that the command was still alive. The completed frame comes from the same client after automatic completion, with the process gone and `BACKGROUND_COMPLETE` rendered.

`provenance.json` records capture/completion times, installed binary checksum, and raw/fixture checksums. Only the header email is redacted. Command, composer, footer, and transcript rows are unchanged; no busy row or idle footer was fabricated. Raw frames and timestamped PID checks are retained in `/private/tmp/cq388-agy-background-evidence/native-frames.json` and the referenced files.

Read-only classification against the actual pane on canonical `7627d086` reported `busy:true,input:empty` at14:25:20Z and `busy:false,input:empty` at14:26:49Z. The existing task5dc87107 running-command guard already covers this current shape. The September post-injection `esc to cancel` incident is not used as the active negative control.

Regression replay uses these captures for busy and completed eligibility. Composer responses after a simulated paste reuse the existing test harness solely to verify delivery after completion. Assertions cover the common serialized gate with assigned, idle, directed-channel and role-ready reasons: zero pane writes while busy, one delivery once idle. Separate existing tests cover a stale running row above the composer and delivery races.

The owned server, client and background job were stopped/drained; `/private/tmp/cq388-agy-background-evidence/cleanup-final.json` verifies both exact PIDs gone. No foreign pane keys, shared checkout changes, runtime restart or installed-runtime acceptance are part of this fixture.
