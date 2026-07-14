# AGENTS.md

This file is the root instruction layer for agents working inside `petask-code-intel-mcp`.

## Core Mental Model

This repository is an external code-intelligence harness for `petaskApp`. It should be treated as infrastructure, not as `petaskApp` application code.

The MCP server has two complementary intelligence paths:

- live TypeScript Language Service queries in `src/core.ts`;
- cached SCIP index generation and reading in `src/scip.ts` and `src/scip-reader.ts`.

Do not use the running `petask-code-intel` MCP as evidence about this repository unless it has explicitly been configured to target this repository. By default, this project exists to inspect `petaskApp`.

## Fact Sources

Use source and config as facts, in this order:

1. `package.json` for scripts, dependencies, package metadata, and package-manager expectations.
2. `src/workspace-scope.ts` for pnpm workspace discovery, TypeScript/JavaScript source inventory, exact exclusions, and current-worktree fingerprinting.
3. `src/projects.ts` for target/artifact roots, discovered-project conversion, generated analysis tsconfigs, and authority commands.
4. `src/mcp-contract.ts` for tool names, input/output schemas, annotations, and result shape.
5. `src/mcp-server.ts` for registered MCP behavior.
6. `src/core.ts`, `src/scip.ts`, and `src/scip-reader.ts` for implementation behavior.
7. `src/mcp.ts`, `src/mcp-http.ts`, and `scripts/runtime.mjs` for transports and local runtime behavior.
8. Smoke tests for expected public contract assertions.

`artifacts/`, `node_modules/`, `dist/`, and any recreated `.xiaokeer/` directory are not source facts. Use them only as local runtime evidence when debugging.

## Editing Rules

- Keep README focused on project overview, architecture, public tools, commands, and stable operation model.
- Keep this AGENTS file focused on agent behavior, source-of-truth rules, side-effect boundaries, and validation routes.
- Do not duplicate long reference material between README and AGENTS.
- Do not add snapshot facts such as coverage percentage, index size, git head, session count, latest generation id, health timestamp, or one-time launchd state.
- Do not manually edit `pnpm-lock.yaml`. If dependency changes require lockfile changes, regenerate it with pnpm.
- Do not create or preserve `.xiaokeer/` as project documentation. If it reappears, treat it as scratch material and exclude it from project-wide searches unless the user explicitly asks to inspect it.
- Do not add compatibility shims or temporary env switches for short-term convenience. Environment variables must represent durable runtime configuration.

## Side-Effect Boundaries

Understand command side effects before running them:

| Command or surface | Side effect |
| --- | --- |
| `pnpm typecheck` / `pnpm build` | Checks or emits this project according to `tsconfig.json`. |
| `pnpm test:scope` | Uses temporary pnpm workspaces to validate dynamic scope discovery, Harmony exclusion, project movement, and fingerprint changes. |
| `pnpm test:acceptance` | Selects a representative declaration from every discovered project and verifies TypeScript quick info/definition/references plus SCIP document symbols/lookup. |
| `pnpm mcp` | Starts a stdio MCP process for the current shell. |
| `pnpm mcp:proxy` | Starts a lightweight stdio proxy that forwards to the configured HTTP MCP endpoint. |
| `pnpm mcp:http` | Starts an HTTP MCP server; the scheduled SCIP refresh loop runs only when `PETASK_CODE_INTEL_SCIP_REFRESH_ENABLED` is true. |
| `pnpm scip:facts` | Reads local SCIP facts and cache metadata. |
| `pnpm scip:verify` | Generates and validates a temporary SCIP index without publishing the main cache. |
| `pnpm scip:generate` | Generates local analysis tsconfigs as needed, then generates and publishes the main local SCIP cache under the artifact root. |
| `pnpm mcp:smoke` | Starts a stdio MCP server and validates the tool contract. |
| `pnpm mcp:proxy:smoke` | Starts the stdio proxy and validates the forwarded tool contract against the HTTP singleton. |
| `pnpm mcp:http:smoke` | Connects to an HTTP MCP endpoint and validates health plus tool contract. |
| `pnpm service:install` | Writes local Codex MCP config and a macOS LaunchAgent with scheduled SCIP refresh enabled by default, then starts the service. |
| `pnpm service:start` / `pnpm service:stop` / `pnpm service:restart` | Changes local LaunchAgent runtime state. |
| `pnpm health` / `pnpm doctor` | Reads local runtime state; `doctor` may expose machine-local paths and launchd details. |

`ts_diagnostics` is intentionally authoritative: it runs the configured target-workspace command. Do not present it as a cheap Language Service diagnostic.

## Validation Matrix

Use the smallest validation that covers the changed surface:

| Changed surface | Minimum validation |
| --- | --- |
| Documentation only | Read the rendered Markdown mentally for fact drift and duplication. |
| TypeScript implementation | `pnpm typecheck` |
| Workspace discovery or fingerprinting | `pnpm test:scope` and `pnpm typecheck` |
| Cross-project TypeScript and SCIP query completeness | `pnpm test:acceptance` |
| MCP tool names, schemas, annotations, or result shape | `pnpm typecheck` and `pnpm mcp:smoke` |
| HTTP transport, sessions, health, or runtime endpoint behavior | `pnpm typecheck` and `pnpm mcp:http:smoke` against the intended endpoint |
| Stdio proxy or Codex MCP registration | `pnpm typecheck`, `pnpm mcp:proxy:smoke`, then `pnpm doctor` or the relevant service command |
| SCIP generation, metadata, locks, or manifest handling | `pnpm typecheck` and `pnpm scip:verify` |
| Local runtime install/start/doctor behavior | `pnpm typecheck`, then `pnpm doctor` or the specific service command needed for the task |
| Dependency changes | `pnpm install`, then `pnpm typecheck`; add smoke or SCIP validation when the changed dependency affects those paths |

Prefer `pnpm scip:verify` over `pnpm scip:generate` unless publishing the main local cache is part of the task.

## Contract Coupling

When one of these changes, update the coupled files in the same task:

- Workspace discovery, eligible-file rules, project naming, or scope fingerprinting: update `src/workspace-scope.ts`, its regression test, SCIP metadata expectations, and smoke assertions.
- Generated analysis tsconfig behavior: update `src/projects.ts`, SCIP manifest expectations, and smoke assertions.
- MCP tool list: update `CODE_INTEL_MCP_TOOLS`, `CODE_INTEL_MCP_TOOL_ANNOTATIONS`, `MCP_OUTPUT_SCHEMAS`, registration in `src/mcp-server.ts`, CLI parity when applicable, and smoke required fields.
- MCP output shape: update schemas, formatter/result code, smoke assertions, and README if public behavior changes.
- SCIP metadata schema: update `src/scip.ts`, `src/scip-reader.ts`, smoke assertions, and README if the public facts model changes.
- Runtime service wiring: update `scripts/runtime.mjs`, HTTP docs, and smoke/doctor expectations.

## Search And Cleanup

- Use `rg` / `rg --files` for repository search.
- Exclude `node_modules`, `dist`, `artifacts`, and `.xiaokeer` from ordinary project searches.
- Remove temporary scripts, throwaway probes, and generated test helpers before finishing.
- Generated artifacts may be deleted and regenerated when that is the cleanest validation route. Do not preserve cache data for convenience.

## Documentation Standard

Docs should read as if the design has always been true. Do not keep historical comparison text such as "previously", "now", "old", "new", or migration leftovers unless the document is explicitly a migration guide.

Every durable public behavior documented here must be traceable to source, package scripts, config, or a verified command. If source and scratch notes disagree, source wins.
