# Contributing

Thanks for helping improve Codorq. This project is a TypeScript, ESM-based local collaboration runtime for coding agents and human operators.

## Reporting bugs and suggesting improvements

Use GitHub Issues to report bugs, describe problems, or suggest improvements. Include the Codorq version, your environment, and steps to reproduce a problem when available.

The maintainer implements and commits changes to the official repository. Report suspected security vulnerabilities through the private channel described in [SECURITY.md](SECURITY.md).

## Development Setup

Install dependencies:

```bash
npm install
```

Build backend and web UI:

```bash
npm run build:all
```

Run the local runtime after building:

```bash
npm run up
```

Run CLI commands from TypeScript during development:

```bash
npm run dev -- <command>
```

## Validation

Use the narrowest meaningful checks while developing, then run broader checks before review.

Common checks:

```bash
npm run build
npm run web:build
npm run typecheck
npm run test
```

For code that touches only the backend, `npm run build` and `npm run typecheck` are usually required. For UI changes, run `npm run web:build` as well. For shared runtime behavior, add or update focused tests in `tests/` and run the relevant `node --import tsx --test ...` command before the full suite when practical.

`npm run test:pure` is a fast pre-check, not a replacement for `npm run test`. It runs only the test files listed in `scripts/pure-unit-manifest.json`: tests that were reviewed as free of terminal, process, database, network and provider effects, plus the repository-wide pane and session namespacing guard and the changelog format check. Each listed test and every module it reaches is pinned by the SHA-256 of its reviewed content. Before running, `scripts/test-pure-units.mjs` refuses a changed pin, an import of an unlisted module, a package outside its allowlist, an `import()` whose argument is not one closed string literal, any `require`, `createRequire`, `eval` or `new Function` anywhere in the closure, and an empty manifest. The import walk is regex-based, so the effect-free judgment is the reviewer's; the pins make every later edit a new review. The tests run with a scrubbed environment (no `CODORQ_*`, `TMUX*` or session variables) and an owned temporary `HOME` and `TMPDIR` that is removed afterwards; this does not sandbox network or process access. Use `node scripts/test-pure-units.mjs --check` to validate the manifest without running tests. To change a listed test or a module it reaches, review the change and update its pin in the manifest; anything that touches a terminal, process, database, network or provider belongs in the full suite.

On pushes to `main`, CI runs the same lane in the separate `pure-units` job. It needs no `verify` job, Postgres or tmux, so it can report before `verify` finishes, but a green `pure-units` says nothing about the full suite: only `verify` is the complete check. A stale pin fails that job before any test runs. Its 10-minute timeout only bounds a hung run; its typical duration has not been measured yet.

## Code Style

- TypeScript with ESM modules
- Explicit `.js` import extensions where required by runtime code
- 2-space indentation
- Single quotes
- No semicolons
- `camelCase` for variables and functions
- `PascalCase` for types and classes
- `SCREAMING_SNAKE_CASE` for constants
- Lowercase filenames aligned with the domain structure
- Zod validation for typed external input boundaries

Prefer existing local helpers and patterns over new abstractions. Keep changes scoped to the task being solved.

## Project Layout

- `src/core/`: runtime service logic and workflow behavior
- `src/db/`: database adapters and migrations
- `src/mcp/`: MCP server and tool bindings
- `src/memory/`: memory files, events, snapshots, scopes, and policy
- `src/tasks/`: task helpers
- `src/web/`: backend web server
- `web/src/`: operator cockpit frontend
- `scripts/`: runtime, hook, and maintenance helpers
- `tests/`: Node test runner suites
- `docs/`: user, agent, architecture, operations, and reference docs

## Preparing changes for review

Before requesting review:

- Keep unrelated local changes out of the diff.
- Include tests or explain why the change is documentation-only.
- Run the checks listed in the task description.
- Update docs when changing runtime behavior, workflows, commands, or configuration.
- Record user-visible changes in `CHANGELOG.md` when appropriate.
- Avoid committing local runtime data, generated diagnostics, scratch files, secrets, or personal paths.

For Codorq-managed work, route implementation to review and QA through the task record with evidence. Terminal chat alone is not a completion record.

## Security and Secrets

Never commit secrets, tokens, database dumps, local runtime data, or private diagnostics. Avoid placing secrets in task text, memory, channel messages, approval requests, or examples. Use neutral placeholders such as `example.com`, `$HOME`, and `/path/to/project`.
