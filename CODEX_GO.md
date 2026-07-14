# CODEX_GO.md

本文档面向接手同事电脑的 agent。目标是在一台新的 macOS 机器上，从 0 到 1 将 `petask-code-intel-mcp` 接入 Codex，并让它对本机 `petaskApp` 工程健康可用。

执行原则：先拿本地事实，再做配置；先独立验证 MCP，再接入 Codex；所有路径使用本机绝对路径；不要把生成物、IDE 状态、日志、`.env`、`.codex` 加入 Git。

## 0. 成功标准

完成时必须同时满足：

- `petask-code-intel-mcp` 依赖安装完成。
- `PETASK_CODE_INTEL_TARGET_ROOT` 指向本机真实 `petaskApp` 根目录。
- `pnpm typecheck` 在 MCP 工程内通过。
- `pnpm mcp:smoke` 在 MCP 工程内通过。
- `pnpm scip:verify` 在 MCP 工程内通过。
- `pnpm service:install` 或等价 Codex MCP 配置完成。
- `pnpm health` 返回 HTTP singleton 健康。
- `pnpm mcp:proxy:smoke` 通过。
- Codex 内 `/mcp` 能看到 `petask-code-intel`。
- 至少一个只读工具调用可返回结构化结果，例如 `ts_projects` 或 `scip_workspace_facts`。

## 1. 收集本机事实

先确认当前时间、系统、工具和路径。

```bash
date '+%Y-%m-%d %H:%M:%S %Z'
uname -a
command -v git || true
command -v node || true
command -v pnpm || true
command -v codex || true
```

最低要求：

- macOS，因托管 runtime 使用 user LaunchAgent。
- Node.js `>=20.11`。
- pnpm `>=10`。
- Git 可用。
- Codex CLI 或 Codex app 可用。

如果 `pnpm` 不在 PATH 内，先补齐本机工具。不要把缺工具问题绕成临时代码。

## 2. 准备目录

推荐把两个工程放在同一个父目录下：

```text
/absolute/workspace/
  petaskApp/
  petask-code-intel-mcp/
```

如果 `petaskApp` 已存在，记录它的绝对路径：

```bash
cd /absolute/path/to/petaskApp
pwd
pnpm --version
```

如果 `petaskApp` 不存在，先按团队仓库入口 clone `petaskApp`。本文档不假设 `petaskApp` 是公开仓库。

clone MCP 工程：

```bash
cd /absolute/workspace
git clone https://github.com/15102045545/petask-code-intel-mcp.git
cd petask-code-intel-mcp
```

如果 GitHub 仓库地址不同，以当前团队提供的远端地址为准，但不要改本文档里的执行模型。

## 3. 安装 MCP 工程

在 MCP 工程内安装依赖：

```bash
pnpm install
```

确认 `package.json` 中这些事实：

- `type` 是 `module`。
- `scripts.mcp` 指向 `tsx src/mcp.ts`。
- `scripts.mcp:http` 指向 `tsx src/mcp-http.ts`。
- `scripts.mcp:proxy` 指向 `tsx src/mcp-proxy.ts`。
- `scripts.service:install` 指向 `node scripts/runtime.mjs install`。

不要手动编辑 `pnpm-lock.yaml`。依赖变化只通过 `pnpm install` 生成。

## 4. 绑定目标 petaskApp

为当前 shell 设置目标根目录：

```bash
export PETASK_CODE_INTEL_TARGET_ROOT="/absolute/path/to/petaskApp"
```

可选地固定 artifact 根目录：

```bash
export PETASK_CODE_INTEL_ARTIFACT_ROOT="/absolute/path/to/petask-code-intel-mcp/artifacts/petaskApp"
```

确认目标根目录有效：

```bash
test -f "$PETASK_CODE_INTEL_TARGET_ROOT/package.json"
test -f "$PETASK_CODE_INTEL_TARGET_ROOT/pnpm-workspace.yaml"
pnpm --dir "$PETASK_CODE_INTEL_TARGET_ROOT" ls -r --depth -1 --json
```

MCP 会在 artifact 根目录下生成本机 analysis tsconfig。不要在源码仓库里创建或提交 `config/petaskApp/*.json`。

## 5. 独立验证 MCP 工程

先验证动态范围回归与 MCP 自身类型：

```bash
pnpm test:scope
pnpm typecheck
```

验证 stdio MCP 工具契约：

```bash
pnpm mcp:smoke
```

验证 SCIP 可以为目标工程生成临时索引：

```bash
pnpm scip:verify
```

如果 `scip:verify` 很慢，等待它完成。不要为了速度跳过这一步；它证明目标工程、analysis tsconfig、`scip-typescript` 和 artifact 边界能闭环。

可选协议级验证：

```bash
npx -y @modelcontextprotocol/inspector pnpm --dir "$(pwd)" mcp
```

在 Inspector 中确认 tools/list 和至少一个只读工具调用可用。MCP Inspector 是独立于 Codex 的验证面。

## 6. 安装 Codex 托管 runtime

在 MCP 工程内执行：

```bash
export PETASK_CODE_INTEL_TARGET_ROOT="/absolute/path/to/petaskApp"
export PETASK_CODE_INTEL_PNPM_BIN="$(command -v pnpm)"
pnpm service:install
```

该命令会写入本机：

- `~/.codex/config.toml`
- `~/.codex/bin/petask-code-intel-mcp.sh`
- `~/Library/LaunchAgents/com.petask.code-intel.mcp.plist`

它也会启动 HTTP singleton，并默认启用 scheduled SCIP refresh。

安装后验证：

```bash
pnpm health
pnpm doctor
pnpm mcp:proxy:smoke
```

`pnpm doctor` 会输出本机路径。检查输出时不要把 token、私钥、`.env` 内容复制进项目文档。

## 7. Codex 内验证

重启 Codex 会话，让 MCP 配置重新加载。

在 Codex UI 中执行：

```text
/mcp
```

确认 `petask-code-intel` 是 active。

让 Codex 调用只读工具：

- `ts_projects`
- `scip_workspace_facts`
- `scip_coverage`

可接受的结果：

- `ts_projects` 与目标仓库当前 pnpm workspace 中有 TypeScript/JavaScript 源码的项目一致，并包含根 `scripts` 分析项目。
- `scip_workspace_facts` 返回 index、git、动态 manifest、scope fingerprint 和 coverage facts，`apps/harmony` 不在 manifest 或 coverage roots 中。
- `scip_coverage` 仅在索引 fingerprint 与当前工作树一致时返回覆盖统计；完整状态要求 missing 与 extra 均为零。

如果 Codex 看不到工具，但 `pnpm mcp:proxy:smoke` 通过，优先重启 Codex 会话；不要改源码。

## 8. 手动 Codex 配置路径

如果不使用 `service:install`，可以手动配置 `~/.codex/config.toml`。

stdio 直连配置：

```toml
[mcp_servers.petask-code-intel]
command = "/absolute/path/to/pnpm"
args = ["--dir", "/absolute/path/to/petask-code-intel-mcp", "mcp"]
cwd = "/absolute/path/to/petask-code-intel-mcp"
startup_timeout_sec = 30
tool_timeout_sec = 120
env = { PETASK_CODE_INTEL_TARGET_ROOT = "/absolute/path/to/petaskApp" }
```

HTTP singleton + stdio proxy 配置：

```toml
[mcp_servers.petask-code-intel]
command = "/absolute/path/to/home/.codex/bin/petask-code-intel-mcp.sh"
startup_timeout_sec = 30
tool_timeout_sec = 120
```

Codex MCP 配置使用 `[mcp_servers.<name>]`，不是 Claude 风格的 `mcpServers` JSON。

## 9. 故障分支

### `pnpm typecheck` 失败

处理顺序：

1. 查看 TypeScript 报错文件。
2. 确认依赖已安装。
3. 确认没有手动编辑生成物。
4. 修复源码后重新运行 `pnpm typecheck`。

### `pnpm mcp:smoke` 失败

处理顺序：

1. 确认 `PETASK_CODE_INTEL_TARGET_ROOT` 是真实 `petaskApp` 根目录。
2. 运行目标仓库声明的 pnpm workspace 枚举，并修复任何 package/config 解析错误。
3. 删除 artifact 后重试：

```bash
rm -rf artifacts
pnpm mcp:smoke
```

### `pnpm scip:verify` 失败

处理顺序：

1. 检查 `stderr` 中的 tsconfig 或 module resolution 报错。
2. 确认目标工程依赖已安装。
3. 确认 generated analysis tsconfig 指向本机目标根目录。
4. 删除 artifact 后重试：

```bash
rm -rf artifacts
pnpm scip:verify
```

### `pnpm health` 失败

处理顺序：

1. 查看 LaunchAgent：

```bash
launchctl print "gui/$(id -u)/com.petask.code-intel.mcp" || true
```

2. 查看日志：

```bash
tail -80 artifacts/petaskApp/mcp-http.launchd.err.log 2>/dev/null || true
tail -80 artifacts/petaskApp/mcp-http.launchd.log 2>/dev/null || true
```

3. 重新安装 runtime：

```bash
pnpm service:restart
pnpm health
```

### `/mcp` 看不到 `petask-code-intel`

处理顺序：

1. 确认 `~/.codex/config.toml` 中存在 `[mcp_servers.petask-code-intel]`。
2. 确认 `command` 指向存在且可执行的脚本。
3. 运行 `pnpm mcp:proxy:smoke`。
4. 重启 Codex 会话。

## 10. 回收和重建

停止本机服务：

```bash
pnpm service:stop
```

删除本地缓存：

```bash
rm -rf artifacts
```

重新生成并启动：

```bash
export PETASK_CODE_INTEL_TARGET_ROOT="/absolute/path/to/petaskApp"
pnpm scip:generate
pnpm service:start
pnpm health
```

## 11. 不入库清单

确认这些内容不进入 Git：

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

使用 `git status --ignored --short` 检查忽略规则。不要用 `git add .` 盲目暂存。

## 12. 外部事实入口

需要复核 Codex 或 MCP 行为时，优先查：

- OpenAI Codex MCP: <https://developers.openai.com/codex/mcp>
- OpenAI Codex config reference: <https://developers.openai.com/codex/config-reference>
- MCP Inspector: <https://modelcontextprotocol.io/docs/tools/inspector>
- MCP debugging: <https://modelcontextprotocol.io/docs/tools/debugging>

如果官方文档和本机命令输出不一致，以本机命令输出作为当前环境事实，并在交付说明中指出差异。
