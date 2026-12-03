# Antigravity model catalog, 21 November 2026

The operator approved these Codorq model tiers on 22 November 2026 at 08:40 UTC. The approval puts Hydrogen at tier 6 alongside Codex Sol and Argon at tier 6 alongside Hydrogen. The operator kept both available for routine work. Codorq combines model tier with harness tier and reported effort when computing a routing score. The score must meet the task complexity, even when an explicit selection passes the exceptional-use fence.

| Picker row | Codorq capability key | CLI ID or base and supported suffixes | Model tier | Google AI quota group | Dated benchmark evidence |
| --- | --- | --- | ---: | --- | --- |
| Gemini 4 Neon | `gemini-4-neon` | `gemini-4-neon`: low, medium, high, xhigh | 6 | Gemini Models | Artificial Analysis 61 at xhigh |
| Gemini 4 Carbon | `gemini-4-carbon` | `gemini-4-carbon`: low, medium, high | 6 | Gemini Models (observed 23 November) | Artificial Analysis 60 at high. Provisional operator tier |
| Gemini 4 Argon | `gemini-4-argon` | `gemini-4-argon`: low, medium, high | 6 | Separate Argon weekly limit on Pro, Gemini Models on Ultra | Artificial Analysis 50 at high |
| Gemini 4 Hydrogen | `gemini-4-hydrogen` | `gemini-4-hydrogen`: low, medium, high, xhigh | 6 | Gemini Models | Artificial Analysis 27 at low, 41 at medium, 51 at high, 54 at xhigh |
| Orchestrator | `orchestrator` | Bare picker label, planner unspecified | 5 | Gemini Models | Provisional operator tier |
| Orchestrator (Neon) | `gemini-4-neon` | `gemini-pro-orchestrator-neon` | 6 | Gemini Models | Neon planner with Hydrogen executor in the CLI |
| Orchestrator (Carbon) | `gemini-4-carbon` | `gemini-pro-orchestrator` | 6 | Gemini Models | Carbon planner with Hydrogen executor in the CLI |
| Orchestrator (Argon) | `gemini-4-argon` | `gemini-pro-orchestrator-argon` in Google docs, `gemini-pro-orchestrator-g1-pro` in the observed CLI | 6 | Gemini Models | Argon planner with Hydrogen executor in the CLI |
| Gemini 3.8 Flash | `Gemini 3.8 Flash (Medium)` | `gemini-3.8-flash`: low, medium, high | 4 | Gemini Models | Artificial Analysis 30 at medium |
| Claude Opus 5.5 | `claude-opus-5-5` | `claude-opus-5-5`: low, medium, high, Enterprise max | 6 | Claude and GPT models | Artificial Analysis 59 at max |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | `claude-sonnet-5-5`: low, medium, high, Enterprise max | 4 | Claude and GPT models | Artificial Analysis 55 at max |
| GPT-OSS 120B | `GPT-OSS 120B (Medium)` | `gpt-oss-120b-medium` | 2 | Claude and GPT models | OpenAI 52.6% on SWE-bench Verified at medium |

## Picker and routing

The 23 November picker and quota view showed the four Gemini 4 models and three named Orchestrator entries. The observed account grouped those entries and Gemini 3.8 Flash under Gemini Models. It grouped Claude Opus 5.5, Claude Sonnet 5.5, and GPT-OSS 120B (Medium) under Claude and GPT models. Availability and quota grouping can vary by plan. [Google picker](https://antigravity.google/docs/models?app=antigravity), [headless CLI](https://antigravity.google/docs/cli/headless/), [Enterprise](https://antigravity.google/docs/enterprise)

Orchestrator pairs a planner with an executor in the same conversation. Codorq uses the named planner's capability row by default and keeps the native Orchestrator ID for observation and launch. An explicit active Orchestrator override takes precedence. Startup retires only unedited generated duplicate rows for named variants. Bare Orchestrator retains its own tier for an unspecified planner. [Google picker](https://antigravity.google/docs/models?app=antigravity)

Known effort suffixes use a hyphen in CLI IDs and parentheses in picker labels. Neon and Hydrogen accept `XHigh`, `Extra`, and `Extra High` picker spellings as `xhigh`. The Claude `(Thinking)` label identifies the model and leaves effort unspecified. The resolver keeps the existing Flash and GPT-OSS capability keys so old tier edits remain effective. Active exact-ID and exact-label overrides keep priority. Existing Argon or Hydrogen tier edits still apply.

Automatic routing reserves Neon, Carbon, their Orchestrator variants and bare Orchestrator for
complexity-5 work, a task pin set by the lead or operator, or a PR review covered by standing
operator authorization for that reviewer, workspace and review aspect. The reviewer role alone is
insufficient. The usual capability floor and separation of duties still apply. Hydrogen, Argon
and Orchestrator (Argon) remain eligible for routine routing.

## Benchmarks and quota

Artificial Analysis Intelligence Index v5.0.1 scores were recorded on 21 November 2026 at the stated effort. The index is a composite. Antigravity, Claude Code, and the benchmark harnesses can yield different results. GPT-OSS is listed with the medium-effort SWE-bench Verified result from OpenAI's model card. [Artificial Analysis index](https://artificialanalysis.ai/leaderboards/models), [Google results](https://artificialanalysis.ai/providers/google), [Hydrogen results](https://artificialanalysis.ai/models/gemini-4-hydrogen), [OpenAI evaluation](https://deploymentsafety.openai.com/gpt-oss/evaluation)

Google reported 57% for Hydrogen and 18.2% for Flash on Terminal-Bench 4.1. Its Carbon and Hydrogen Orchestrator used 24% less quota and ran 19% faster than standalone Carbon in that comparison. The Neon and Argon Orchestrator tiers use their documented planners and operator calibration. The available evidence contains no independent composite scores for any Orchestrator configuration. [Google Hydrogen and Orchestrator comparison, 12 November](https://antigravity.google/blog/gemini-4-hydrogen-in-google-antigravity), [Google Neon announcement, 18 November](https://antigravity.google/blog/gemini-4-neon-in-google-antigravity)

The table describes the Gemini Models and Claude and GPT models groups in Google AI individual plans. The operator observed shared weekly and five-hour limits across Neon, Hydrogen, Orchestrator (Neon), and Gemini 3.8 Flash on Pro. Argon had its own weekly limit on that plan. The operator reported that token cost drives quota consumption. On Ultra, Argon shares the larger Gemini allocation. The available evidence gives no breakdown of usage between the planner and executor for Argon Orchestrator on Pro. Enterprise uses its own pooled seat credits and third-party charges. The reported Terminal-Bench quota saving applies to Google's tested configuration. API prices and model tiers do not predict the reduction in an account's weekly quota. [Google AI plan quota groups](https://antigravity.google/blog/changes-to-antigravity-plans/), [Antigravity plans](https://antigravity.google/docs/plans), [Enterprise](https://antigravity.google/docs/enterprise)
