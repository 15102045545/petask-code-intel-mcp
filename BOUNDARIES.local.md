# BOUNDARIES.local.md

本文档记录当前维护者 Mac 上 `petask-code-intel-mcp` 的本地边界。它是事实边界，不是同事机器的通用默认配置。

## 本机路径边界

| 项 | 当前值 |
| --- | --- |
| MCP 工程根目录 | `/Users/chongwen002/project/petask-code-intel-mcp` |
| 目标 `petaskApp` 工程根目录 | `/Users/chongwen002/project/petaskApp` |
| 默认目标工程推导 | MCP 工程的相邻目录 `../petaskApp` |
| 本机 artifact 根目录 | `/Users/chongwen002/project/petask-code-intel-mcp/artifacts/petaskApp` |
| 本机生成 analysis tsconfig 目录 | `/Users/chongwen002/project/petask-code-intel-mcp/artifacts/petaskApp/analysis-tsconfigs` |
| pnpm 可执行文件 | `/opt/homebrew/bin/pnpm` |
| Codex 用户配置 | `/Users/chongwen002/.codex/config.toml` |
| Codex stdio proxy 脚本 | `/Users/chongwen002/.codex/bin/petask-code-intel-mcp.sh` |
| macOS LaunchAgent | `/Users/chongwen002/Library/LaunchAgents/com.petask.code-intel.mcp.plist` |

源码公共默认不绑定 `/Users/chongwen002/project/petaskApp`。运行时优先读取 `PETASK_CODE_INTEL_TARGET_ROOT`，否则使用 MCP 工程相邻的 `../petaskApp`。

## 本机 Codex MCP 边界

当前 Codex 配置中的 server 名称是 `petask-code-intel`：

```toml
[mcp_servers.petask-code-intel]
command = "/Users/chongwen002/.codex/bin/petask-code-intel-mcp.sh"
```

这个配置只启动 stdio proxy。proxy 再连接本机 HTTP MCP singleton：

```text
http://127.0.0.1:37371/mcp
```

HTTP 健康检查地址：

```text
http://127.0.0.1:37371/health
```

当前 HTTP runtime 边界：

| 项 | 当前值 |
| --- | --- |
| 绑定 host | `127.0.0.1` |
| 绑定 port | `37371` |
| transport | Streamable HTTP |
| MCP endpoint | `/mcp` |
| health endpoint | `/health` |
| session idle timeout | `1800000` ms |
| scheduled SCIP refresh | LaunchAgent runtime 默认启用 |
| refresh interval | `300000` ms |

## 本机生成物边界

`artifacts/petaskApp/` 是本地缓存和运行输出目录，包含：

- `index.scip`
- `index.scip.json`
- `generations/*`
- `analysis-tsconfigs/*.tsconfig.json`
- `refresh.lock`
- `publish.lock`
- `mcp-http.launchd.log`
- `mcp-http.launchd.err.log`

这些文件不进入 Git。需要清理时可以删除整个 `artifacts/`，再通过下面命令重建：

```bash
pnpm scip:generate
pnpm service:restart
```

## 本机健康判定

`mcp__petask_code_intel` 的工具面包括：

- `ts_projects`
- `ts_quick_info`
- `ts_definition`
- `ts_references`
- `ts_diagnostics`
- `scip_workspace_facts`
- `scip_coverage`
- `scip_documents`
- `scip_document_symbols`
- `scip_symbol_search`
- `scip_symbol_info`
- `scip_definitions`
- `scip_references`
- `scip_occurrences`
- `scip_lookup`
- `scip_generate`
- `scip_verify`

健康必须同时满足：

| 检查 | 结果 |
| --- | --- |
| Workspace discovery | 目标 pnpm workspace、package manifests 和 TypeScript 配置全部解析成功，精确排除 `apps/harmony` |
| TypeScript projects | 与当前发现的 TypeScript/JavaScript workspace 单元及根 `scripts` 一致 |
| Scope freshness | metadata fingerprint 与目标当前工作树路径及内容 fingerprint 一致 |
| SCIP publication | 每个 expected eligible source 均有 SCIP document，生成中发生工作树变化时拒绝发布 |
| `scip_coverage` | missing 与 extra 均为零时才允许表达完整覆盖 |
| `pnpm health` | index 存在、scope fresh、index 可读、coverage 完整时才返回健康；否则返回 degraded |
| Transport consistency | stdio、HTTP singleton 与 stdio proxy 读取同一动态 scope 和发布 artifact |

## 本机副作用边界

这些命令会改变本机运行状态：

| 命令 | 本机副作用 |
| --- | --- |
| `pnpm service:install` | 写入 `~/.codex/config.toml`、`~/.codex/bin/petask-code-intel-mcp.sh`、`~/Library/LaunchAgents/com.petask.code-intel.mcp.plist`，并启动 LaunchAgent |
| `pnpm service:start` | 启动 LaunchAgent |
| `pnpm service:stop` | 停止 LaunchAgent |
| `pnpm service:restart` | 停止后启动 LaunchAgent |
| `pnpm scip:generate` | 发布新的本地 SCIP index 到 artifact 根目录 |
| `pnpm scip:verify` | 生成临时 SCIP index 并验证，不发布主缓存 |
| `pnpm doctor` | 读取本机 Codex、LaunchAgent、health 状态并输出本机路径 |

## Git 入库边界

这些路径不属于公开源码仓库：

- `node_modules/`
- `dist/`
- `artifacts/`
- `.idea/`
- `.DS_Store`
- `.xiaokeer/`
- `.codex/`
- `.env`
- `.env.*`
- `*.log`
- `*.tsbuildinfo`

`BOUNDARIES.local.md` 自身可以入库，因为它的作用是公开说明当前维护者 Mac 的本地边界，避免把本地运行状态误读成通用工程契约。
