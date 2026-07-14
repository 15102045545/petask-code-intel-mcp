import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { CodeIntel } from './core.js';
import {
  CODE_INTEL_MCP_TOOL_ANNOTATIONS,
  CODE_INTEL_MCP_TOOLS,
  MCP_OUTPUT_SCHEMAS,
  optionalProjectSchema,
  positionInputSchema,
  scipLimitSchema,
  toolError,
  toolResult,
} from './mcp-contract.js';
import { parseProjectName } from './projects.js';
import { ScipIndexManager } from './scip.js';
import { formatToolError, ScipQueryIndex } from './scip-reader.js';

export { CODE_INTEL_MCP_TOOL_ANNOTATIONS, CODE_INTEL_MCP_TOOLS } from './mcp-contract.js';

export interface CodeIntelMcpServices {
  codeIntel: CodeIntel;
  scipIndex: ScipIndexManager;
  scipQuery: ScipQueryIndex;
}

export function createCodeIntelMcpServices(): CodeIntelMcpServices {
  return {
    codeIntel: new CodeIntel(),
    scipIndex: new ScipIndexManager(),
    scipQuery: new ScipQueryIndex(),
  };
}

async function runTool<T extends object>(
  toolName: string,
  callback: () => T | Promise<T>,
  summarize: (value: T) => string,
) {
  try {
    const value = await callback();
    return toolResult(summarize(value), value);
  } catch (error) {
    const formatted = formatToolError(error);
    const code = 'code' in formatted && typeof formatted.code === 'string' ? formatted.code : 'error';
    return toolError(`${toolName}: ${code}`, formatted);
  }
}

function totalNestedCount(value: unknown, key: string) {
  if (!value || typeof value !== 'object' || !Array.isArray((value as Record<string, unknown>).results)) return 0;
  return ((value as { results: Array<Record<string, unknown>> }).results ?? []).reduce((total, result) => {
    const items = result[key];
    return total + (Array.isArray(items) ? items.length : 0);
  }, 0);
}

export function createCodeIntelMcpServer(services: CodeIntelMcpServices = createCodeIntelMcpServices()) {
  const server = new McpServer({
    name: 'petask-code-intel',
    version: '1.0.0',
  });

  server.registerTool(
    'ts_projects',
    {
      description: 'Discover and list current-worktree TypeScript analysis projects, authority commands, and file counts.',
      inputSchema: {},
      outputSchema: MCP_OUTPUT_SCHEMAS.ts_projects,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.ts_projects,
    },
    async () =>
      runTool(
        'ts_projects',
        () => ({ projects: services.codeIntel.listProjects() }),
        (value) => `ts_projects: ${value.projects.length} projects`,
      ),
  );

  server.registerTool(
    'ts_quick_info',
    {
      description: 'Return TypeScript quick info at a file position.',
      inputSchema: positionInputSchema,
      outputSchema: MCP_OUTPUT_SCHEMAS.ts_quick_info,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.ts_quick_info,
    },
    async ({ file, line, column, project }) =>
      runTool(
        'ts_quick_info',
        () => services.codeIntel.quickInfo({ file, line, column, project: project ? parseProjectName(project) : undefined }),
        (value) => `ts_quick_info: ${value.results.length} results`,
      ),
  );

  server.registerTool(
    'ts_definition',
    {
      description: 'Return TypeScript definition locations for the symbol at a file position.',
      inputSchema: positionInputSchema,
      outputSchema: MCP_OUTPUT_SCHEMAS.ts_definition,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.ts_definition,
    },
    async ({ file, line, column, project }) =>
      runTool(
        'ts_definition',
        () => services.codeIntel.definition({ file, line, column, project: project ? parseProjectName(project) : undefined }),
        (value) => `ts_definition: ${totalNestedCount(value, 'definitions')} definitions`,
      ),
  );

  server.registerTool(
    'ts_references',
    {
      description: 'Return TypeScript references for the symbol at a file position.',
      inputSchema: positionInputSchema,
      outputSchema: MCP_OUTPUT_SCHEMAS.ts_references,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.ts_references,
    },
    async ({ file, line, column, project }) =>
      runTool(
        'ts_references',
        () => services.codeIntel.references({ file, line, column, project: project ? parseProjectName(project) : undefined }),
        (value) => `ts_references: ${totalNestedCount(value, 'references')} references`,
      ),
  );

  server.registerTool(
    'ts_diagnostics',
    {
      description: 'Return the authoritative TypeScript typecheck result for a project, owning project, or workspace.',
      inputSchema: {
        project: optionalProjectSchema.describe('Optional TypeScript project name.'),
        file: z.string().optional().describe('Optional repo-relative or absolute file path used to select the owning analysis project.'),
        max: z.number().int().positive().optional().describe('Maximum stdout/stderr lines to return. Defaults to 50.'),
      },
      outputSchema: MCP_OUTPUT_SCHEMAS.ts_diagnostics,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.ts_diagnostics,
    },
    async ({ project, file, max }) =>
      runTool(
        'ts_diagnostics',
        () => services.codeIntel.diagnostics({ project: project ? parseProjectName(project) : undefined, file, max }),
        (value) => `ts_diagnostics: ${value.results.length} results, ok=${value.results.every((result) => result.ok)}`,
      ),
  );

  server.registerTool(
    'scip_generate',
    {
      description: 'Generate the local cached SCIP index for the petask TypeScript workspace.',
      inputSchema: {},
      outputSchema: MCP_OUTPUT_SCHEMAS.scip_generate,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.scip_generate,
    },
    async () =>
      runTool(
        'scip_generate',
        async () => {
          const result = await services.scipIndex.generate();
          services.codeIntel.clearProjectCache();
          return result;
        },
        (value) => `scip_generate: ok, ${value.indexBytes} bytes`,
      ),
  );

  server.registerTool(
    'scip_workspace_facts',
    {
      description: 'Return current-worktree scope, fingerprint freshness, project manifest, git facts, and SCIP coverage.',
      inputSchema: {},
      outputSchema: MCP_OUTPUT_SCHEMAS.scip_workspace_facts,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.scip_workspace_facts,
    },
    async () =>
      runTool(
        'scip_workspace_facts',
        () => services.scipQuery.workspaceFacts(),
        (value) => {
          const coverage = value.coverage && typeof value.coverage === 'object' && 'coveragePercent' in value.coverage ? value.coverage.coveragePercent : null;
          const changedTs =
            value.git && typeof value.git === 'object' && 'changedTsFilesSinceIndex' in value.git ? value.git.changedTsFilesSinceIndex : null;
          return `scip_workspace_facts: coverage=${coverage ?? 'null'}%, changedTs=${changedTs ?? 'unknown'}`;
        },
      ),
  );

  server.registerTool(
    'scip_verify',
    {
      description: 'Generate a temporary SCIP index and verify that SCIP generation works without writing tracked files.',
      inputSchema: {},
      outputSchema: MCP_OUTPUT_SCHEMAS.scip_verify,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.scip_verify,
    },
    async () =>
      runTool(
        'scip_verify',
        () => services.scipIndex.verify(),
        (value) => `scip_verify: ok, ${value.indexBytes} bytes`,
      ),
  );

  server.registerTool(
    'scip_documents',
    {
      description: 'List documents contained in the cached SCIP index.',
      inputSchema: {
        query: z.string().optional().describe('Optional substring filter for repo-relative document paths.'),
        limit: scipLimitSchema,
      },
      outputSchema: MCP_OUTPUT_SCHEMAS.scip_documents,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.scip_documents,
    },
    async ({ query, limit }) =>
      runTool(
        'scip_documents',
        () => services.scipQuery.listDocuments({ query, limit }),
        (value) => `scip_documents: ${value.documents.length} documents`,
      ),
  );

  server.registerTool(
    'scip_document_symbols',
    {
      description: 'List symbols declared in one SCIP-indexed document.',
      inputSchema: {
        file: z.string().describe('Repo-relative or absolute path to a SCIP-indexed file.'),
        limit: scipLimitSchema,
      },
      outputSchema: MCP_OUTPUT_SCHEMAS.scip_document_symbols,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.scip_document_symbols,
    },
    async ({ file, limit }) =>
      runTool(
        'scip_document_symbols',
        () => services.scipQuery.documentSymbols({ file, limit }),
        (value) => `scip_document_symbols: ${value.symbols.length} symbols`,
      ),
  );

  server.registerTool(
    'scip_symbol_search',
    {
      description: 'Search SCIP symbols by symbol id, display name, or documentation text.',
      inputSchema: {
        query: z.string().describe('Search text.'),
        limit: scipLimitSchema,
      },
      outputSchema: MCP_OUTPUT_SCHEMAS.scip_symbol_search,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.scip_symbol_search,
    },
    async ({ query, limit }) =>
      runTool(
        'scip_symbol_search',
        () => services.scipQuery.symbolSearch({ query, limit }),
        (value) => `scip_symbol_search: ${value.symbols.length} symbols`,
      ),
  );

  server.registerTool(
    'scip_symbol_info',
    {
      description: 'Return SCIP metadata for a symbol id.',
      inputSchema: {
        symbol: z.string().describe('SCIP symbol id.'),
      },
      outputSchema: MCP_OUTPUT_SCHEMAS.scip_symbol_info,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.scip_symbol_info,
    },
    async ({ symbol }) =>
      runTool(
        'scip_symbol_info',
        () => services.scipQuery.symbolInfo({ symbol }),
        (value) => `scip_symbol_info: ${value.symbolInfo ? 'found' : 'not found'}, references=${value.referenceCount}`,
      ),
  );

  server.registerTool(
    'scip_definitions',
    {
      description: 'Return definition occurrences for a SCIP symbol id.',
      inputSchema: {
        symbol: z.string().describe('SCIP symbol id.'),
        limit: scipLimitSchema,
      },
      outputSchema: MCP_OUTPUT_SCHEMAS.scip_definitions,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.scip_definitions,
    },
    async ({ symbol, limit }) =>
      runTool(
        'scip_definitions',
        () => services.scipQuery.definitions({ symbol, limit }),
        (value) => `scip_definitions: ${value.definitions.length} definitions`,
      ),
  );

  server.registerTool(
    'scip_references',
    {
      description: 'Return reference occurrences for a SCIP symbol id.',
      inputSchema: {
        symbol: z.string().describe('SCIP symbol id.'),
        includeDefinitions: z.boolean().optional().describe('Include definition occurrences in the result. Defaults to false.'),
        limit: scipLimitSchema,
      },
      outputSchema: MCP_OUTPUT_SCHEMAS.scip_references,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.scip_references,
    },
    async ({ symbol, includeDefinitions, limit }) =>
      runTool(
        'scip_references',
        () => services.scipQuery.references({ symbol, includeDefinitions, limit }),
        (value) => `scip_references: ${value.references.length} references`,
      ),
  );

  server.registerTool(
    'scip_occurrences',
    {
      description: 'List SCIP occurrences in one indexed document, optionally filtered by symbol id.',
      inputSchema: {
        file: z.string().describe('Repo-relative or absolute path to a SCIP-indexed file.'),
        symbol: z.string().optional().describe('Optional SCIP symbol id filter.'),
        limit: scipLimitSchema,
      },
      outputSchema: MCP_OUTPUT_SCHEMAS.scip_occurrences,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.scip_occurrences,
    },
    async ({ file, symbol, limit }) =>
      runTool(
        'scip_occurrences',
        () => services.scipQuery.occurrences({ file, symbol, limit }),
        (value) => `scip_occurrences: ${value.occurrences.length} occurrences`,
      ),
  );

  server.registerTool(
    'scip_lookup',
    {
      description: 'Find the SCIP occurrence covering a 1-based file position.',
      inputSchema: {
        file: z.string().describe('Repo-relative or absolute path to a SCIP-indexed file.'),
        line: z.number().int().positive().describe('1-based line number.'),
        column: z.number().int().positive().describe('1-based column number.'),
      },
      outputSchema: MCP_OUTPUT_SCHEMAS.scip_lookup,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.scip_lookup,
    },
    async ({ file, line, column }) =>
      runTool(
        'scip_lookup',
        () => services.scipQuery.lookup({ file, line, column }),
        (value) => `scip_lookup: ${value.occurrence ? 'found' : 'not found'}, matches=${value.matches.length}`,
      ),
  );

  server.registerTool(
    'scip_coverage',
    {
      description: 'Report SCIP source coverage against the current discovered workspace scope.',
      inputSchema: {
        limit: scipLimitSchema,
      },
      outputSchema: MCP_OUTPUT_SCHEMAS.scip_coverage,
      annotations: CODE_INTEL_MCP_TOOL_ANNOTATIONS.scip_coverage,
    },
    async ({ limit }) =>
      runTool(
        'scip_coverage',
        () => services.scipQuery.coverage({ limit }),
        (value) => `scip_coverage: ${value.coveragePercent}% coverage, missing=${value.missingFiles}`,
      ),
  );

  return server;
}
