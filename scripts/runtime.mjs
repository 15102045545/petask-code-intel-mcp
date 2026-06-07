#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const toolRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const home = process.env.HOME ?? homedir();
const targetRoot = process.env.PETASK_CODE_INTEL_TARGET_ROOT ?? resolve(toolRoot, '..', 'petaskApp');
const artifactRoot = process.env.PETASK_CODE_INTEL_ARTIFACT_ROOT ?? `${toolRoot}/artifacts/petaskApp`;
const host = process.env.PETASK_CODE_INTEL_MCP_HOST ?? '127.0.0.1';
const port = process.env.PETASK_CODE_INTEL_MCP_PORT ?? '37371';
const scipRefreshEnabled = process.env.PETASK_CODE_INTEL_SCIP_REFRESH_ENABLED ?? '1';
const pnpmBin = process.env.PETASK_CODE_INTEL_PNPM_BIN ?? detectPnpmBin();
const codexConfigPath = `${home}/.codex/config.toml`;
const codexBinDir = `${home}/.codex/bin`;
const proxyScriptPath = `${codexBinDir}/petask-code-intel-mcp.sh`;
const launchAgentPath = `${home}/Library/LaunchAgents/com.petask.code-intel.mcp.plist`;
const launchLabel = 'com.petask.code-intel.mcp';
const mcpUrl = `http://${host}:${port}/mcp`;
const healthUrl = `http://${host}:${port}/health`;

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim();
}

function runOptional(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
  };
}

function detectPnpmBin() {
  const result = spawnSync('/bin/sh', ['-lc', 'command -v pnpm'], { encoding: 'utf8' });
  const detected = result.stdout.trim();
  return result.status === 0 && detected ? detected : 'pnpm';
}

function redactSensitiveText(value) {
  return value.replace(/((?:TOKEN|KEY|SECRET|PASSWORD|DATABASE_URL|REDIS_URL|Authorization|api_key|bearer)[A-Za-z0-9_ -]*=>\s*)[^\n]+/gi, '$1<redacted>');
}

function redactOptionalOutput(result) {
  return {
    ...result,
    stdout: redactSensitiveText(result.stdout),
    stderr: redactSensitiveText(result.stderr),
  };
}

function ensureDirs() {
  mkdirSync(artifactRoot, { recursive: true });
  mkdirSync(dirname(codexConfigPath), { recursive: true });
  mkdirSync(codexBinDir, { recursive: true });
  mkdirSync(dirname(launchAgentPath), { recursive: true });
}

function proxyScript() {
  return `#!/usr/bin/env bash
set -euo pipefail
export PETASK_CODE_INTEL_MCP_URL="\${PETASK_CODE_INTEL_MCP_URL:-${mcpUrl}}"
exec "\${PETASK_CODE_INTEL_PNPM_BIN:-${pnpmBin}}" --dir "${toolRoot}" exec tsx src/mcp-proxy.ts
`;
}

function writeProxyScript() {
  writeFileSync(proxyScriptPath, proxyScript(), { encoding: 'utf8', mode: 0o755 });
}

function upsertCodexConfig() {
  const header = '[mcp_servers.petask-code-intel]';
  const block = `${header}\ncommand = "${proxyScriptPath}"`;
  const existing = existsSync(codexConfigPath) ? readFileSync(codexConfigPath, 'utf8') : '';
  const lines = existing.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === header);

  let nextContent;
  if (start === -1) {
    const prefix = existing.trim().length > 0 ? `${existing.replace(/\s*$/, '\n\n')}` : '';
    nextContent = `${prefix}${block}\n`;
  } else {
    let end = start + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end])) end += 1;
    const nextLines = [...lines.slice(0, start), ...block.split('\n'), ...lines.slice(end)];
    nextContent = `${nextLines.join('\n').replace(/\s*$/, '')}\n`;
  }

  writeFileSync(codexConfigPath, nextContent, 'utf8');
}

function plistXml() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${launchLabel}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-lc</string>
    <string>exec "\${PETASK_CODE_INTEL_PNPM_BIN:-${pnpmBin}}" --dir "${toolRoot}" mcp:http</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${toolRoot}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${artifactRoot}/mcp-http.launchd.log</string>
  <key>StandardErrorPath</key>
  <string>${artifactRoot}/mcp-http.launchd.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>PETASK_CODE_INTEL_TARGET_ROOT</key>
    <string>${targetRoot}</string>
    <key>PETASK_CODE_INTEL_ARTIFACT_ROOT</key>
    <string>${artifactRoot}</string>
    <key>PETASK_CODE_INTEL_MCP_HOST</key>
    <string>${host}</string>
    <key>PETASK_CODE_INTEL_MCP_PORT</key>
    <string>${port}</string>
    <key>PETASK_CODE_INTEL_SCIP_REFRESH_ENABLED</key>
    <string>${scipRefreshEnabled}</string>
    <key>PETASK_CODE_INTEL_PNPM_BIN</key>
    <string>${pnpmBin}</string>
  </dict>
</dict>
</plist>
`;
}

function writeLaunchAgent() {
  writeFileSync(launchAgentPath, plistXml(), 'utf8');
  run('plutil', ['-lint', launchAgentPath]);
}

function bootout() {
  runOptional('launchctl', ['bootout', `gui/${process.getuid()}`, launchAgentPath]);
}

function bootstrap() {
  const result = runOptional('launchctl', ['bootstrap', `gui/${process.getuid()}`, launchAgentPath]);
  if (!result.ok && !result.stderr.includes('Service is already loaded')) {
    throw new Error(`launchctl bootstrap failed: ${result.stderr || result.stdout}`);
  }
  runOptional('launchctl', ['enable', `gui/${process.getuid()}/${launchLabel}`]);
  const kickstart = runOptional('launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${launchLabel}`]);
  if (!kickstart.ok) {
    throw new Error(`launchctl kickstart failed: ${kickstart.stderr || kickstart.stdout}`);
  }
}

async function readHealth() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(healthUrl, { signal: controller.signal });
    const body = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function assertHealth() {
  const deadline = Date.now() + 30_000;
  let health;
  let lastError;

  while (Date.now() < deadline) {
    try {
      health = await readHealth();
      if (health.ok && health.body?.ok) break;
      lastError = new Error(`petask-code-intel health returned unhealthy response: ${JSON.stringify(health)}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(500);
  }

  if (!health) {
    throw new Error(`petask-code-intel health failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }
  if (!health.ok || !health.body?.ok) {
    throw new Error(`petask-code-intel health failed: ${JSON.stringify(health)}`);
  }
  if (health.body.toolRoot !== toolRoot) {
    throw new Error(`petask-code-intel is not served by this external project: ${JSON.stringify(health.body)}`);
  }
  return health;
}

async function install() {
  ensureDirs();
  writeProxyScript();
  upsertCodexConfig();
  writeLaunchAgent();
  bootout();
  bootstrap();
  const health = await assertHealth();
  process.stdout.write(`${JSON.stringify({ ok: true, action: 'install', codexConfigPath, proxyScriptPath, launchAgentPath, health }, null, 2)}\n`);
}

async function start() {
  ensureDirs();
  if (!existsSync(launchAgentPath)) writeLaunchAgent();
  bootstrap();
  const health = await assertHealth();
  process.stdout.write(`${JSON.stringify({ ok: true, action: 'start', health }, null, 2)}\n`);
}

function stop() {
  bootout();
  process.stdout.write(`${JSON.stringify({ ok: true, action: 'stop', launchAgentPath }, null, 2)}\n`);
}

async function restart() {
  stop();
  await start();
}

async function health() {
  const result = await assertHealth();
  process.stdout.write(`${JSON.stringify({ ok: true, action: 'health', health: result }, null, 2)}\n`);
}

async function doctor() {
  const healthResult = await readHealth().catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  const launchctl = redactOptionalOutput(runOptional('launchctl', ['print', `gui/${process.getuid()}/${launchLabel}`]));
  const codexMcp = redactOptionalOutput(runOptional('codex', ['mcp', 'get', 'petask-code-intel']));
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: Boolean(healthResult.ok),
        codexConfigPath,
        proxyScriptPath,
        launchAgentPath,
        toolRoot,
        targetRoot,
        artifactRoot,
        pnpmBin,
        mcpUrl,
        health: healthResult,
        launchctl,
        codexMcp,
      },
      null,
      2,
    )}\n`,
  );
}

const action = process.argv[2];

try {
  if (action === 'install') await install();
  else if (action === 'start') await start();
  else if (action === 'stop') stop();
  else if (action === 'restart') await restart();
  else if (action === 'health') await health();
  else if (action === 'doctor') await doctor();
  else throw new Error('Usage: node scripts/runtime.mjs <install|start|stop|restart|health|doctor>');
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
