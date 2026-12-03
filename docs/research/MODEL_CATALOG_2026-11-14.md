# Model catalog evidence — 14 November 2026

The 14 November calibration introduced a bounded Claude Haiku lane and support for the Gemini 4
Hydrogen model and its reported effort. This page documents Codorq's routing defaults for those
models and related Claude and Codex entries. The [21 November catalog](MODEL_CATALOG_2026-11-21.md)
covers the later Antigravity defaults, including Hydrogen's change from tier 5 to tier 6.

| Family | Capability keys | Seeded model tier |
| --- | --- | ---: |
| Claude | `claude-haiku-5-5` | 3 |
| Claude | `claude-sonnet-5-5` | 4 |
| Claude | `claude-opus-5-5`, `claude-fable-5`, `claude-fable-5-1` | 6 |
| Codex | `gpt-6-astra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-5.6-sol` | 6 |
| Codex | `gpt-6.1-terra`, `gpt-6-sol`, `gpt-5.6-terra` | 5 |
| Codex | `gpt-6-luna`, `gpt-5.6-luna` | 4 |

Codorq seeds Haiku 5.5 for summaries, classification and scoped coding assistance. The numeric
Claude line fallback can use an active Haiku row for an unlisted numeric Haiku release. Codex
Astra and Claude Fable are eligible for complexity-5 work, a task pin set by the lead or operator,
or a PR review covered by standing operator authorization for that reviewer, workspace and review
aspect. The reviewer role alone is insufficient. The usual capability floor and separation of
duties still apply.

The Antigravity resolver recognizes `gemini-4-hydrogen` and the corresponding display label,
with the recognized effort spellings listed in the 21 November catalog. A bare recognized
model leaves effort unspecified. An unrecognized suffix preserves the reported model spelling.
An active exact capability row takes priority over canonical lookup.

The capability matrix stores routing calibration. Vendor benchmark scores, API prices and
subscription quotas measure different things. Compare benchmark results only within the same
evaluation and effort setting. Check the provider's pricing and plan documentation for the terms
that apply to your account.

Fresh SQLite and PostgreSQL capability matrices receive these seeds. Startup backfill inserts
missing rows and preserves existing tier overrides and retired rows. See
[Configuration](../user/CONFIGURATION.md) for the workspace settings.
