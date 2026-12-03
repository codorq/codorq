# Governance

## Maintainer Model

Codorq is maintained under a **single-maintainer** model by Tomaz Kolmanic (`package.json` `author`).

## How Decisions Are Made

- **Day-to-day changes** go through [GitHub Issues](https://github.com/codorq/codorq/issues). Report bugs or propose improvements there. The maintainer decides what to change, reviews it, and commits it to the official repository.
- **Architectural and contract changes:** Changes to the MCP tool surface, runtime storage boundaries, or security model require a clear problem statement, acceptance criteria, and validation evidence before merge.
- **Security reports:** Suspected vulnerabilities are triaged privately through GitHub private vulnerability reporting as described in [SECURITY.md](SECURITY.md).
- **Release readiness:** Releases require passing typechecks, builds, and the automated test suite. Compatibility and public documentation claims are bounded by [docs/user/PUBLIC_PRODUCT_CONTRACT.md](docs/user/PUBLIC_PRODUCT_CONTRACT.md).

## Contributions

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to report problems and suggest improvements, along with local setup, validation commands, and code style conventions.
