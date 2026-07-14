# petask-code-intel-mcp

`petask-code-intel-mcp` is a local Model Context Protocol server that gives Codex deeper code intelligence for the `petaskApp` TypeScript workspace. It combines live TypeScript Language Service navigation with a cached SCIP index so agents can ask for definitions, references, symbol facts, document coverage, index freshness, and authoritative typecheck commands without scanning the whole monorepo by hand.

This repository is infrastructure for `petaskApp`. It is not application code, and it is not a generic MCP template. The analysis scope is discovered from the target repository's active pnpm workspace, package manifests, TypeScript configuration, and current source tree. `apps/harmony` is the exact excluded subtree because ArkTS/ETS is outside this server's TypeScript/JavaScript boundary.

## Quick Start

Clone this repository next to `petaskApp`, or set `PETASK_CODE_INTEL_TARGET_ROOT` explicitly.

```bash
git clone https://github.com/15102045545/petask-code-intel-mcp.git
cd petask-code-intel-mcp
pnpm install
pnpm typecheck
```

Bind the target workspace and run the local checks:

```bash
export PETASK_CODE_INTEL_TARGET_ROOT="/absolute/path/to/petaskApp"
pnpm mcp:smoke
pnpm scip:verify
```

Install the managed macOS runtime for Codex:

```bash
export PETASK_CODE_INTEL_TARGET_ROOT="/absolute/path/to/petaskApp"
pnpm service:install
pnpm health
pnpm mcp:proxy:smoke
```

After `service:install`, restart Codex and run `/mcp` in the Codex UI. The server should appear as `petask-code-intel`.

For an agent-grade zero-to-one rollout, read [CODEX_GO.md](./CODEX_GO.md). For the current maintainer Mac boundaries, read [BOUNDARIES.local.md](./BOUNDARIES.local.md).

## What This Provides

- Live TypeScript quick info, definition, and reference queries for configured `petaskApp` analysis projects.
- Authoritative diagnostics by running the target workspace package commands.
- Cached SCIP document, symbol, occurrence, lookup, definition, and reference queries.
- SCIP workspace facts for freshness, git state, manifest drift, and coverage.
- A direct stdio MCP server.
- A Streamable HTTP MCP singleton with health checks and session cleanup.
- A stdio proxy for Codex that forwards to the HTTP singleton.
- A JSON CLI for local inspection and scripted checks.
- A macOS LaunchAgent installer for local Codex use.

## Runtime Model

```text
Codex
  -> stdio proxy: src/mcp-proxy.ts
  -> Streamable HTTP singleton: src/mcp-http.ts
  -> shared MCP services
  -> TypeScript Language Service
  -> generated analysis tsconfigs
  -> cached SCIP index
  -> target petaskApp workspace
```

Direct MCP clients can also run `src/mcp.ts` over stdio. Local scripts can use `src/cli.ts` for JSON output.

The HTTP runtime shares one `CodeIntelMcpServices` instance across MCP sessions. This keeps TypeScript and SCIP caches warm while Codex opens and closes short-lived stdio proxy sessions.

## Repository Layout

| Path | Role |
| --- | --- |
| `src/workspace-scope.ts` | Discovers pnpm workspace packages, validates TypeScript configuration, inventories eligible current-worktree source files, and computes the scope fingerprint. |
| `src/projects.ts` | Converts the discovered scope into analysis projects and deterministic artifact-local analysis tsconfigs. |
| `src/core.ts` | Implements live TypeScript Language Service queries and authoritative diagnostics command execution. |
| `src/scip.ts` | Generates, verifies, publishes, and describes the local SCIP index cache. |
| `src/scip-reader.ts` | Reads the cached SCIP protobuf index and serves document, symbol, reference, lookup, and coverage queries. |
| `src/mcp-contract.ts` | Defines MCP tool names, input schemas, output schemas, annotations, and result formatting. |
| `src/mcp-server.ts` | Registers all MCP tools against shared code-intelligence services. |
| `src/mcp.ts` | Starts the direct stdio MCP server. |
| `src/mcp-proxy.ts` | Starts the stdio proxy that forwards Codex requests to the local HTTP singleton. |
| `src/mcp-http.ts` | Starts the Streamable HTTP MCP server, `/health`, `/mcp`, sessions, and scheduled SCIP refresh. |
| `src/cli.ts` | Exposes JSON CLI commands for TypeScript and SCIP operations. |
| `src/mcp-smoke.ts` | Smoke-tests stdio MCP transport and tool contracts. |
| `src/mcp-http-smoke.ts` | Smoke-tests HTTP MCP transport, health, and tool contracts. |
| `scripts/runtime.mjs` | Installs and manages Codex config plus the macOS LaunchAgent runtime. |
| `artifacts/petaskApp/` | Local generated SCIP index, generated analysis tsconfigs, locks, generations, and runtime logs. Ignored by Git. |

## Target Workspace

The target workspace defaults to a sibling `../petaskApp` directory. Set one of these variables when the target repo is elsewhere:

| Variable | Meaning |
| --- | --- |
| `PETASK_CODE_INTEL_TARGET_ROOT` | Target repository root for TypeScript and SCIP analysis. Preferred. |
| `PETASK_CODE_INTEL_ROOT` | Alternate target repository root variable. |
| `PETASK_CODE_INTEL_ARTIFACT_ROOT` | Storage root for generated SCIP artifacts, generated analysis tsconfigs, locks, and runtime logs. |
| `PETASK_CODE_INTEL_MCP_HOST` | HTTP MCP bind host. Defaults to `127.0.0.1`. |
| `PETASK_CODE_INTEL_MCP_PORT` | HTTP MCP bind port. Defaults to `37371`. |
| `PETASK_CODE_INTEL_MCP_SESSION_IDLE_MS` | HTTP MCP session idle timeout. |
| `PETASK_CODE_INTEL_MCP_URL` | HTTP MCP endpoint used by the stdio proxy. |
| `PETASK_CODE_INTEL_SCIP_REFRESH_ENABLED` | Enables automatic SCIP refresh in the HTTP runtime when set to `1` or `true`. |
| `PETASK_CODE_INTEL_PNPM_BIN` | pnpm executable used by the generated proxy script and LaunchAgent. |

Analysis tsconfigs are generated under the artifact root from the discovered target workspace. They are local runtime files, not source files. Each workspace package that owns eligible TypeScript/JavaScript files must have an unambiguous `tsconfig.json` or `jsconfig.json` and a `typecheck` or `build` authority script. Root `scripts` files form the deterministic `workspace-scripts` analysis project.

Workspace package discovery delegates `pnpm-workspace.yaml` glob and exclusion semantics to the target repository's declared pnpm through `pnpm ls -r --depth -1 --json`. Discovery fails closed for invalid JSON, duplicate paths or names, escaping paths, missing package names, ambiguous or invalid TypeScript configuration, and source-owning packages without an authority command. It never falls back to a cached project list.

The same immutable discovery result drives TypeScript project listing, generated analysis configs, SCIP arguments, metadata, coverage roots, scheduled refresh, manual refresh, and queries. Eligible source paths and contents, workspace/package/config facts, and the lockfile form a current-worktree fingerprint. A cached index with a different fingerprint is unusable: coverage is unavailable and HTTP health is degraded until a complete refresh succeeds.

## MCP Tool Surface

The tool list is source-defined in `src/mcp-contract.ts`.

| Category | Tools | Notes |
| --- | --- | --- |
| Live TypeScript | `ts_projects`, `ts_quick_info`, `ts_definition`, `ts_references`, `ts_diagnostics` | Position queries use the TypeScript Language Service. `ts_diagnostics` runs configured authority commands. |
| SCIP lifecycle and facts | `scip_generate`, `scip_verify`, `scip_workspace_facts`, `scip_coverage` | `scip_generate` publishes the local cache. `scip_verify` generates and validates without publishing the main cache. |
| SCIP queries | `scip_documents`, `scip_document_symbols`, `scip_symbol_search`, `scip_symbol_info`, `scip_definitions`, `scip_references`, `scip_occurrences`, `scip_lookup` | These read the cached SCIP index. They do not repair the index. |

Successful MCP tool calls return machine-readable data in `structuredContent` and a short text summary in `content`. Error results return `isError: true` and omit `structuredContent`.

## Local Commands

Install and check this project:

```bash
pnpm install
pnpm test:scope
pnpm typecheck
pnpm build
```

Run MCP transports:

```bash
pnpm mcp
pnpm mcp:http
pnpm mcp:proxy
```

Inspect through the JSON CLI:

```bash
pnpm cli projects
pnpm cli quick-info --file apps/server/src/app.ts --line 5 --column 10 --project server
pnpm cli definition --file apps/server/src/app.ts --line 5 --column 10 --project server
pnpm cli references --file apps/server/src/app.ts --line 5 --column 10 --project server
pnpm cli diagnostics --project server
```

Work with SCIP:

```bash
pnpm scip:facts
pnpm scip:verify
pnpm scip:generate
pnpm cli scip-symbol-search --query buildApp --limit 5
pnpm cli scip-lookup --file apps/server/src/app.ts --line 5 --column 10
pnpm cli scip-coverage
```

Run smoke checks:

```bash
pnpm mcp:smoke
pnpm mcp:http:smoke
pnpm mcp:proxy:smoke
pnpm test:acceptance
```

Manage the local macOS runtime:

```bash
pnpm service:install
pnpm service:start
pnpm service:stop
pnpm service:restart
pnpm health
pnpm doctor
```

`service:install` writes a Codex MCP registration under `~/.codex/config.toml`, writes a proxy script under `~/.codex/bin/`, writes a user LaunchAgent under `~/Library/LaunchAgents/`, and starts the HTTP singleton. Treat service commands as local machine operations.

## Codex Configuration

The managed installer writes this shape:

```toml
[mcp_servers.petask-code-intel]
command = "/absolute/path/to/home/.codex/bin/petask-code-intel-mcp.sh"
```

For manual stdio registration, use absolute paths and pass the target root explicitly:

```toml
[mcp_servers.petask-code-intel]
command = "/absolute/path/to/pnpm"
args = ["--dir", "/absolute/path/to/petask-code-intel-mcp", "mcp"]
cwd = "/absolute/path/to/petask-code-intel-mcp"
startup_timeout_sec = 30
tool_timeout_sec = 120
env = { PETASK_CODE_INTEL_TARGET_ROOT = "/absolute/path/to/petaskApp" }
```

For Codex verification, restart Codex and run `/mcp`. For protocol-level verification outside Codex, use MCP Inspector against the stdio command.

## Generated Artifacts

`artifacts/petaskApp/` is a rebuildable local runtime output area. It can contain:

- generated analysis tsconfigs;
- published SCIP index and metadata;
- temporary generation directories;
- refresh and publish lock files;
- HTTP launchd stdout/stderr logs.

These files describe local runtime state. They are ignored by Git and can be deleted completely; `pnpm scip:generate` reconstructs scope and index state solely from the current target worktree. Metadata records the discovered manifest, eligible files, and scope fingerprint. Generation validates every expected source document before atomically publishing the index and metadata.

## Development Rules

- Keep workspace discovery, exact Harmony exclusion, source inventory, and fingerprint behavior in `src/workspace-scope.ts`.
- Keep discovered-project conversion and generated analysis tsconfig behavior in `src/projects.ts`.
- Keep MCP names, schemas, annotations, and output shape in `src/mcp-contract.ts` and `src/mcp-server.ts`.
- Keep SCIP generation and metadata behavior in `src/scip.ts`.
- Keep SCIP read/query behavior in `src/scip-reader.ts`.
- Keep local service installation, Codex registration, LaunchAgent behavior, and health/doctor output in `scripts/runtime.mjs`.
- Use `pnpm scip:verify` for generation validation unless publishing the main local cache is required.

Minimum validation by change type:

| Changed surface | Minimum validation |
| --- | --- |
| Documentation only | Read for factual drift and stale local paths. |
| TypeScript implementation | `pnpm typecheck` |
| Workspace discovery or freshness fingerprint | `pnpm test:scope` and `pnpm typecheck` |
| Cross-project TypeScript and SCIP query completeness | `pnpm test:acceptance` |
| MCP tool names, schemas, annotations, or result shape | `pnpm typecheck` and `pnpm mcp:smoke` |
| HTTP transport, sessions, health, or runtime endpoint behavior | `pnpm typecheck` and `pnpm mcp:http:smoke` |
| Stdio proxy or Codex registration | `pnpm typecheck`, `pnpm mcp:proxy:smoke`, then `pnpm doctor` |
| SCIP generation, metadata, locks, or manifest handling | `pnpm typecheck` and `pnpm scip:verify` |
| Runtime install/start/doctor behavior | `pnpm typecheck`, then `pnpm doctor` or the relevant service command |

## References

- [pnpm Workspace](https://pnpm.io/pnpm-workspace_yaml)
- [pnpm list](https://pnpm.io/cli/list)
- [TypeScript TSConfig include](https://www.typescriptlang.org/tsconfig/include.html)
- [scip-typescript pnpm workspace indexing](https://github.com/sourcegraph/scip-typescript#user-content-index-a-typescript-project-using-pnpm-workspaces)
- [OpenAI Codex MCP](https://developers.openai.com/codex/mcp)
- [OpenAI Codex Config Reference](https://developers.openai.com/codex/config-reference)
- [Model Context Protocol Inspector](https://modelcontextprotocol.io/docs/tools/inspector)
- [Model Context Protocol Debugging](https://modelcontextprotocol.io/docs/tools/debugging)

## License

MIT. See [LICENSE](./LICENSE).
