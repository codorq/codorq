# Antigravity delayed-submit fixture provenance

`permission.txt` is the read-only Gamma pane %28 capture from 2026-10-12 at approximately 08:56 UTC. tmux reported `agy`, pane PID 89101, target `codorq:1.4`; the visible model was Gemini 3.8 Flash with medium effort and accept-edits mode. Only the current command approval dialog is retained, with the personal workspace path replaced by `/workspace`. No command was approved or client key sent.

The fresh delayed-submit test builds controlled idle, pending, busy and submitted frames from the observed horizontal-rule composer and Gemini footer geometry. Those frames are harness states, not captures of successful native delivery. The current observed Gamma dialog has old wake text above it; it is not evidence that the wake remains in an idle composer. An earlier operator observation and the retained runtime delivery receipts cannot be exactly correlated from the available evidence.

The regression is independently reproducible at source parent `24e23e5d`: a busy-after-first-Enter frame causes the old code to skip delayed verification, even when the client becomes idle during that delay. Source fixture success does not establish installed-client, promotion or live success.
