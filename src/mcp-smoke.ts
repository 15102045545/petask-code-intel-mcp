#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { TARGET_REPO_ROOT, TOOL_ROOT, discoverProjectConfigs, displayAnalysisTsconfigPath } from './projects.js';
import { CODE_INTEL_MCP_TOOL_ANNOTATIONS, CODE_INTEL_MCP_TOOLS } from './mcp-server.js';

const PROJECT_CONFIGS = discoverProjectConfigs(TARGET_REPO_ROOT).projects;
const DEFAULT_TIMEOUT_MS = 45_000;

interface TextToolContent {
  type: 'text';
  text: string;
}

interface SmokeOptions {
  repoRoot: string;
  timeoutMs: number;
  serverScript: string;
  clientName: string;
}

const TOOL_REQUIRED_OUTPUT_FIELDS = {
  scip_coverage: ['source', 'coveragePercent', 'missingSample'],
  scip_definitions: ['source', 'symbol', 'definitions'],
  scip_document_symbols: ['source', 'file', 'symbols'],
  scip_documents: ['source', 'query', 'documents'],
  scip_generate: ['ok', 'generationId', 'trigger', 'published', 'indexPath', 'metadataPath', 'indexBytes', 'indexSha256'],
  scip_lookup: ['source', 'file', 'occurrence', 'matches', 'symbolInfo'],
  scip_occurrences: ['source', 'file', 'occurrences'],
  scip_references: ['source', 'symbol', 'includeDefinitions', 'references'],
  scip_symbol_info: ['source', 'symbol', 'symbolInfo', 'referenceCount'],
  scip_symbol_search: ['source', 'query', 'symbols'],
  scip_verify: ['ok', 'temporary', 'generationId', 'trigger', 'published', 'indexBytes', 'indexSha256'],
  scip_workspace_facts: ['source', 'currentTime', 'index', 'git', 'coverage'],
  ts_definition: ['file', 'line', 'column', 'results'],
  ts_diagnostics: ['source', 'authoritative', 'max', 'results'],
  ts_projects: ['projects'],
  ts_quick_info: ['file', 'line', 'column', 'results'],
  ts_references: ['file', 'line', 'column', 'results'],
} satisfies Record<(typeof CODE_INTEL_MCP_TOOLS)[number], readonly string[]>;

function stringOption(argv: string[], name: string) {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`Missing value for --${name}`);
  return value;
}

function numberOption(argv: string[], name: string) {
  const value = stringOption(argv, name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`--${name} must be a positive integer`);
  return parsed;
}

function parseOptions(): SmokeOptions {
  const argv = process.argv.slice(2);
  return {
    repoRoot: stringOption(argv, 'repo-root') ?? TARGET_REPO_ROOT,
    timeoutMs: numberOption(argv, 'timeout-ms') ?? DEFAULT_TIMEOUT_MS,
    serverScript: stringOption(argv, 'server-script') ?? 'src/mcp.ts',
    clientName: stringOption(argv, 'client-name') ?? 'petask-code-intel-smoke',
  };
}

async function withTimeout<T>(label: string, timeoutMs: number, callback: () => Promise<T>) {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      callback(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function textContent(result: Awaited<ReturnType<Client['callTool']>>) {
  if (!('content' in result) || !Array.isArray(result.content)) return '';
  return result.content
    .filter((item): item is TextToolContent => {
      return typeof item === 'object' && item !== null && 'type' in item && item.type === 'text' && 'text' in item && typeof item.text === 'string';
    })
    .map((item) => item.text)
    .join('\n');
}

function assertSummaryText(result: Awaited<ReturnType<Client['callTool']>>, name: string) {
  const text = textContent(result).trim();
  if (!text) throw new Error(`MCP ${name} returned empty text summary`);
  if (text.startsWith('{') || text.startsWith('[')) {
    throw new Error(`MCP ${name} returned JSON text instead of a summary: ${text.slice(0, 120)}`);
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object') {
      throw new Error(`MCP ${name} returned parseable JSON text instead of a summary: ${text.slice(0, 120)}`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('parseable JSON text')) throw error;
  }
}

async function callStructuredTool(client: Client, timeoutMs: number, name: string, args: Record<string, unknown> = {}) {
  const result = await withTimeout(`MCP ${name}`, timeoutMs, () => client.callTool({ name, arguments: args }));
  assertSummaryText(result, name);
  if ('isError' in result && result.isError) {
    throw new Error(`MCP ${name} returned error: ${textContent(result)}`);
  }
  if (!('structuredContent' in result) || !result.structuredContent || typeof result.structuredContent !== 'object' || Array.isArray(result.structuredContent)) {
    throw new Error(`MCP ${name} returned no structuredContent object`);
  }
  return result.structuredContent;
}

async function callStructuredError(client: Client, timeoutMs: number, name: string, args: Record<string, unknown> = {}) {
  const result = await withTimeout(`MCP ${name} error`, timeoutMs, () => client.callTool({ name, arguments: args }));
  assertSummaryText(result, `${name}.error`);
  if (!('isError' in result) || !result.isError) {
    throw new Error(`MCP ${name} error call did not return isError=true`);
  }
  if ('structuredContent' in result && result.structuredContent !== undefined) {
    throw new Error(`MCP ${name} error call returned structuredContent that would conflict with outputSchema validation`);
  }
}

function asRecord(value: unknown, label: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} returned non-object JSON`);
  }
  return value as Record<string, unknown>;
}

function assertArray(value: unknown, label: string) {
  if (!Array.isArray(value)) throw new Error(`${label} returned non-array JSON`);
  return value;
}

function assertNonEmptyArray(value: unknown, label: string) {
  const array = assertArray(value, label);
  if (array.length === 0) throw new Error(`${label} returned an empty array`);
  return array;
}

function assertEmptyArray(value: unknown, label: string) {
  const array = assertArray(value, label);
  if (array.length !== 0) throw new Error(`${label} must be empty, received ${JSON.stringify(array)}`);
}

function assertExactProjectSet(projects: unknown[], label: string) {
  const expected = PROJECT_CONFIGS.map((project) => project.name).sort();
  const actual = projects.map((project) => String(asRecord(project, `${label}.project`).name)).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label} project set changed: expected ${expected.join(', ')}, received ${actual.join(', ')}`);
  }
}

function findProject(projects: unknown[], name: string) {
  const project = projects.find((item) => asRecord(item, 'ts_projects.item').name === name);
  if (!project) throw new Error(`ts_projects did not include ${name}`);
  return asRecord(project, `ts_projects.${name}`);
}

function assertWorkspaceFacts(value: unknown, label: string) {
  const facts = asRecord(value, label);
  if (typeof facts.currentTime !== 'string') throw new Error(`${label}.currentTime missing`);
  const index = asRecord(facts.index, `${label}.index`);
  if (typeof index.path !== 'string') throw new Error(`${label}.index.path missing`);
  const currentProjectManifest = assertNonEmptyArray(facts.currentProjectManifest, `${label}.currentProjectManifest`);
  assertExactProjectSet(currentProjectManifest, `${label}.currentProjectManifest`);
  if (facts.scopeFresh !== true) throw new Error(`${label}.scopeFresh must be true`);
  if (typeof facts.currentScopeFingerprint !== 'string' || facts.currentScopeFingerprint !== facts.indexedScopeFingerprint) {
    throw new Error(`${label} scope fingerprints must match`);
  }
  const coverageRoots = assertArray(facts.coverageRoots, `${label}.coverageRoots`);
  const expectedCoverageRoots = PROJECT_CONFIGS.map((project) => project.coverageRoot).sort();
  const actualCoverageRoots = coverageRoots.map(String).sort();
  if (JSON.stringify(actualCoverageRoots) !== JSON.stringify(expectedCoverageRoots)) {
    throw new Error(`${label}.coverageRoots changed: expected ${expectedCoverageRoots.join(', ')}, received ${actualCoverageRoots.join(', ')}`);
  }
  const manifestDiff = asRecord(facts.projectManifestDiff, `${label}.projectManifestDiff`);
  assertEmptyArray(manifestDiff.missingFromIndex, `${label}.projectManifestDiff.missingFromIndex`);
  assertEmptyArray(manifestDiff.extraInIndex, `${label}.projectManifestDiff.extraInIndex`);
  assertEmptyArray(manifestDiff.changedAnalysisTsconfigPath, `${label}.projectManifestDiff.changedAnalysisTsconfigPath`);
  assertEmptyArray(manifestDiff.changedCoverageRoot, `${label}.projectManifestDiff.changedCoverageRoot`);
  assertEmptyArray(manifestDiff.changedPackageFilter, `${label}.projectManifestDiff.changedPackageFilter`);
  const coverage = asRecord(facts.coverage, `${label}.coverage`);
  if (typeof coverage.coveragePercent !== 'number') throw new Error(`${label}.coverage.coveragePercent missing`);
  const missingFiles = Number(coverage.missingFiles);
  const extraIndexedFiles = Number(coverage.extraIndexedFiles);
  if (!Number.isInteger(missingFiles) || missingFiles !== 0) {
    throw new Error(`${label}.coverage.missingFiles must be 0, received ${JSON.stringify(coverage.missingFiles)}`);
  }
  if (!Number.isInteger(extraIndexedFiles) || extraIndexedFiles !== 0) {
    throw new Error(`${label}.coverage.extraIndexedFiles must be 0, received ${JSON.stringify(coverage.extraIndexedFiles)}`);
  }
  assertArray(coverage.missingSample, `${label}.coverage.missingSample`);
  assertArray(coverage.extraIndexedSample, `${label}.coverage.extraIndexedSample`);
  return { facts, currentProjectManifest };
}

function assertToolContracts(tools: Array<{ name: string; outputSchema?: unknown; annotations?: Record<string, unknown> }>) {
  for (const requiredTool of CODE_INTEL_MCP_TOOLS) {
    const tool = tools.find((item) => item.name === requiredTool);
    if (!tool) throw new Error(`MCP tool missing from smoke list: ${requiredTool}`);

    const outputSchema = asRecord(tool.outputSchema, `${requiredTool}.outputSchema`);
    if (outputSchema.type !== 'object') throw new Error(`${requiredTool}.outputSchema must be an object schema`);
    const properties = asRecord(outputSchema.properties, `${requiredTool}.outputSchema.properties`);
    for (const field of TOOL_REQUIRED_OUTPUT_FIELDS[requiredTool]) {
      if (!(field in properties)) throw new Error(`${requiredTool}.outputSchema.properties missing ${field}`);
    }

    const annotations = asRecord(tool.annotations, `${requiredTool}.annotations`);
    const expected = CODE_INTEL_MCP_TOOL_ANNOTATIONS[requiredTool];
    for (const [key, value] of Object.entries(expected)) {
      if (annotations[key] !== value) {
        throw new Error(`${requiredTool}.annotations.${key} expected ${String(value)}, received ${String(annotations[key])}`);
      }
    }
  }
}

function toolPosition(repoRoot: string) {
  const file = 'apps/server/src/app.ts';
  const source = fs.readFileSync(path.join(repoRoot, file), 'utf8');
  const offset = source.indexOf('buildApp');
  if (offset < 0) throw new Error(`${file} does not contain buildApp`);
  const before = source.slice(0, offset);
  return {
    file,
    line: before.split('\n').length,
    column: offset - before.lastIndexOf('\n'),
    project: 'server',
  };
}

export async function runSmoke(options: SmokeOptions) {
  const transport = new StdioClientTransport({
    command: 'pnpm',
    args: ['--dir', TOOL_ROOT, 'exec', 'tsx', options.serverScript],
    cwd: TOOL_ROOT,
    stderr: 'pipe',
    env: {
      ...process.env,
      PETASK_CODE_INTEL_TARGET_ROOT: options.repoRoot,
    },
  });
  const stderrChunks: string[] = [];
  transport.stderr?.on('data', (chunk) => stderrChunks.push(String(chunk)));

  const client = new Client({ name: options.clientName, version: '1.0.0' });

  try {
    await withTimeout('MCP connect', options.timeoutMs, () => client.connect(transport));

    const tools = await withTimeout('MCP tools/list', options.timeoutMs, () => client.listTools());
    const toolNames = tools.tools.map((tool) => tool.name).sort();
    assertToolContracts(tools.tools);
    if (toolNames.length !== CODE_INTEL_MCP_TOOLS.length) {
      throw new Error(`MCP tool count changed: expected ${CODE_INTEL_MCP_TOOLS.length}, received ${toolNames.length}`);
    }

    const scipWorkspaceFacts = assertWorkspaceFacts(
      await callStructuredTool(client, options.timeoutMs, 'scip_workspace_facts'),
      'scip_workspace_facts',
    );
    const projectsPayload = asRecord(await callStructuredTool(client, options.timeoutMs, 'ts_projects'), 'ts_projects');
    const projects = assertNonEmptyArray(projectsPayload.projects, 'ts_projects.projects');
    assertExactProjectSet(projects, 'ts_projects.projects');
    const serverProject = findProject(projects, 'server');
    const expectedServerTsconfig = displayAnalysisTsconfigPath(PROJECT_CONFIGS.find((project) => project.name === 'server')!, options.repoRoot);
    if (serverProject.analysisTsconfigPath !== expectedServerTsconfig) {
      throw new Error(`server analysis tsconfig changed: ${JSON.stringify(serverProject)}`);
    }
    if (projects.some((project) => asRecord(project, 'ts_projects.project').name === 'code-intel')) {
      throw new Error('ts_projects must not include code-intel after extraction');
    }
    const quickInfo = asRecord(await callStructuredTool(client, options.timeoutMs, 'ts_quick_info', toolPosition(options.repoRoot)), 'ts_quick_info');
    const quickInfoResults = assertNonEmptyArray(quickInfo.results, 'ts_quick_info.results');
    const symbolSearch = asRecord(
      await callStructuredTool(client, options.timeoutMs, 'scip_symbol_search', { query: 'buildApp', limit: 5 }),
      'scip_symbol_search',
    );
    const symbolSearchResults = assertNonEmptyArray(symbolSearch.symbols, 'scip_symbol_search.symbols');
    await callStructuredError(client, options.timeoutMs, 'scip_lookup', { file: 'apps/server/src/does-not-exist.ts', line: 1, column: 1 });

    return {
      ok: true,
      repoRoot: options.repoRoot,
      serverScript: options.serverScript,
      toolCount: toolNames.length,
      expectedTools: CODE_INTEL_MCP_TOOLS,
      checks: {
        scipWorkspaceFacts: scipWorkspaceFacts.currentProjectManifest.length,
        tsProjects: projects.length,
        tsQuickInfoResults: quickInfoResults.length,
        scipSymbolSearchResults: symbolSearchResults.length,
      },
      stderrSample: stderrChunks.join('').trim().split('\n').filter(Boolean).slice(0, 5),
    };
  } finally {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runSmoke(parseOptions())
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    });
}
