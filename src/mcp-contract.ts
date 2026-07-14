import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

export const CODE_INTEL_MCP_TOOLS = [
  'scip_coverage',
  'scip_definitions',
  'scip_document_symbols',
  'scip_documents',
  'scip_generate',
  'scip_lookup',
  'scip_occurrences',
  'scip_references',
  'scip_symbol_info',
  'scip_symbol_search',
  'scip_verify',
  'scip_workspace_facts',
  'ts_definition',
  'ts_diagnostics',
  'ts_projects',
  'ts_quick_info',
  'ts_references',
] as const;

export type CodeIntelMcpToolName = (typeof CODE_INTEL_MCP_TOOLS)[number];

const readOnlyAnnotation: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const cacheWriteAnnotation: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const authorityCommandAnnotation: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

export const CODE_INTEL_MCP_TOOL_ANNOTATIONS: Record<CodeIntelMcpToolName, ToolAnnotations> = {
  scip_coverage: readOnlyAnnotation,
  scip_definitions: readOnlyAnnotation,
  scip_document_symbols: readOnlyAnnotation,
  scip_documents: readOnlyAnnotation,
  scip_generate: cacheWriteAnnotation,
  scip_lookup: readOnlyAnnotation,
  scip_occurrences: readOnlyAnnotation,
  scip_references: readOnlyAnnotation,
  scip_symbol_info: readOnlyAnnotation,
  scip_symbol_search: readOnlyAnnotation,
  scip_verify: cacheWriteAnnotation,
  scip_workspace_facts: readOnlyAnnotation,
  ts_definition: readOnlyAnnotation,
  ts_diagnostics: authorityCommandAnnotation,
  ts_projects: readOnlyAnnotation,
  ts_quick_info: readOnlyAnnotation,
  ts_references: readOnlyAnnotation,
};

export const projectSchema = z.string().min(1);
export const optionalProjectSchema = projectSchema.optional();
export const scipLimitSchema = z.number().int().positive().optional().describe('Maximum results to return. Defaults to 50.');
export const positionInputSchema = {
  file: z.string().describe('Repo-relative or absolute path to a TypeScript or JavaScript source file inside the petask repo.'),
  line: z.number().int().positive().describe('1-based line number.'),
  column: z.number().int().positive().describe('1-based column number.'),
  project: optionalProjectSchema.describe('Optional explicit TypeScript project name.'),
};

const nullableStringSchema = z.string().nullable();
const stringArraySchema = z.array(z.string());
const rangeSchema = z.object({
  line: z.number(),
  column: z.number(),
  endLine: z.number(),
  endColumn: z.number(),
});

const diagnosticSchema = z.object({
  project: projectSchema,
  category: z.string(),
  code: z.number(),
  message: z.string(),
  file: z.string().optional(),
  range: rangeSchema.optional(),
});

const projectResultSchema = z.object({
  name: projectSchema,
  analysisTsconfigPath: z.string(),
  projectDir: z.string(),
  fileCount: z.number(),
  authorityCommand: stringArraySchema,
  packageFilter: z.string(),
  coverageRoot: z.string(),
  optionsDiagnostics: z.array(diagnosticSchema),
});

const quickInfoTagSchema = z.object({
  name: z.string(),
  text: z.string().optional(),
});

const quickInfoSchema = z.object({
  kind: z.string(),
  kindModifiers: z.string(),
  display: z.string(),
  documentation: z.string(),
  tags: z.array(quickInfoTagSchema).optional(),
  range: rangeSchema,
});

const tsPositionResultBaseSchema = z.object({
  project: projectSchema,
  file: z.string(),
  position: rangeSchema,
});

const definitionLocationSchema = z.object({
  project: projectSchema,
  name: z.string(),
  kind: z.string(),
  containerName: z.string().optional(),
  file: z.string(),
  range: rangeSchema,
});

const referenceLocationSchema = z.object({
  project: projectSchema,
  symbolName: z.string(),
  symbolKind: z.string(),
  isDefinition: z.boolean(),
  file: z.string(),
  range: rangeSchema,
});

const authorityCommandResultSchema = z.object({
  source: z.literal('authority-script'),
  authoritative: z.literal(true),
  ok: z.boolean(),
  project: z.union([projectSchema, z.literal('workspace')]),
  command: stringArraySchema,
  cwd: z.string(),
  durationMs: z.number(),
  exitCode: z.number(),
  signal: nullableStringSchema,
  stdout: z.string(),
  stderr: z.string(),
  outputLineLimit: z.number(),
  outputTruncated: z.boolean(),
  fileScope: nullableStringSchema,
  note: nullableStringSchema,
});

const scipBaseOutputSchema = {
  source: z.literal('scip'),
  indexGeneratedAt: nullableStringSchema,
  indexMtime: nullableStringSchema,
  indexBytes: z.number(),
  currentGitHead: nullableStringSchema,
  indexedGitHead: nullableStringSchema,
  changedTsFilesSinceIndex: z.number().nullable(),
  coveragePercent: z.number().nullable(),
};

const scipRelationshipSchema = z.object({
  symbol: z.string(),
  isReference: z.boolean(),
  isImplementation: z.boolean(),
  isTypeDefinition: z.boolean(),
  isDefinition: z.boolean(),
});

const scipSymbolSchema = z.object({
  source: z.literal('scip'),
  symbol: z.string(),
  displayName: z.string(),
  kind: z.number(),
  kindName: z.string(),
  file: nullableStringSchema,
  documentation: stringArraySchema,
  enclosingSymbol: nullableStringSchema,
  relationships: z.array(scipRelationshipSchema),
});

const scipRoleSchema = z.object({
  mask: z.number(),
  names: stringArraySchema,
  isDefinition: z.boolean(),
});

const scipOccurrenceSchema = z.object({
  source: z.literal('scip'),
  file: z.string(),
  range: rangeSchema,
  symbol: z.string(),
  role: scipRoleSchema,
  syntaxKind: z.number(),
  syntaxKindName: z.string(),
  overrideDocumentation: stringArraySchema,
  enclosingRange: rangeSchema.nullable(),
});

const scipDocumentSchema = z.object({
  source: z.literal('scip'),
  file: z.string(),
  language: z.string(),
  occurrenceCount: z.number(),
  symbolCount: z.number(),
});

const scipCoverageSummarySchema = {
  totalFiles: z.number(),
  indexedFiles: z.number(),
  missingFiles: z.number(),
  extraIndexedFiles: z.number(),
  coveragePercent: z.number(),
  missingByRoot: z.record(z.number()),
  missingSample: stringArraySchema,
  extraIndexedSample: stringArraySchema,
};

const scipProjectManifestEntrySchema = z.object({
  name: projectSchema,
  analysisTsconfigPath: z.string(),
  coverageRoot: z.string(),
  packageFilter: z.string(),
});

const scipGeneratorSchema = z.object({
  scipTypescriptVersion: z.string(),
  typescriptVersion: z.string(),
  command: stringArraySchema,
});

const scipRefreshTriggerSchema = z.enum(['manual', 'scheduled', 'verify']);

const scipMetadataSchema = z.object({
  schema: z.literal('petask.scip-index.fact-ledger.v2'),
  generatedAt: z.string(),
  generationId: nullableStringSchema,
  trigger: scipRefreshTriggerSchema.nullable(),
  publishedAt: nullableStringSchema,
  indexSha256: nullableStringSchema,
  gitHead: nullableStringSchema,
  indexPath: z.string(),
  indexBytes: z.number(),
  generator: scipGeneratorSchema,
  projectManifest: z.array(scipProjectManifestEntrySchema),
  coverageRoots: stringArraySchema,
  scopeFingerprint: z.string(),
  eligibleFiles: stringArraySchema,
});

const scipWorkspaceIndexSchema = z.object({
  exists: z.boolean(),
  generatedAt: nullableStringSchema,
  mtime: nullableStringSchema,
  bytes: z.number(),
  path: z.string(),
  metadataPath: z.string(),
  metadataSchema: nullableStringSchema,
});

const scipGitFactsSchema = z.object({
  indexedHead: nullableStringSchema,
  currentHead: nullableStringSchema,
  commitsSinceIndex: z.number().nullable(),
  changedFilesSinceIndex: z.number().nullable(),
  changedFilesSinceIndexSample: stringArraySchema,
  changedTsFilesSinceIndex: z.number().nullable(),
  changedTsFilesSinceIndexSample: stringArraySchema,
  workingTreeChangedFiles: z.number(),
  workingTreeChangedFilesSample: stringArraySchema,
  workingTreeChangedTsFiles: z.number(),
  workingTreeChangedTsFilesSample: stringArraySchema,
});

const scipProjectManifestFieldDiffSchema = z.object({
  name: projectSchema,
  indexed: z.string(),
  current: z.string(),
});

const scipProjectManifestDiffSchema = z.object({
  missingFromIndex: z.array(scipProjectManifestEntrySchema),
  extraInIndex: z.array(scipProjectManifestEntrySchema),
  changedAnalysisTsconfigPath: z.array(scipProjectManifestFieldDiffSchema),
  changedCoverageRoot: z.array(scipProjectManifestFieldDiffSchema),
  changedPackageFilter: z.array(scipProjectManifestFieldDiffSchema),
});

const scipWorkspaceFreshnessSchema = z.object({
  checkedFiles: z.number(),
  tsFilesNewerThanIndex: z.number(),
  tsFilesNewerThanIndexSample: z.array(
    z.object({
      file: z.string(),
      mtime: z.string(),
    }),
  ),
  newestFile: z
    .object({
      file: z.string(),
      mtime: z.string(),
    })
    .nullable(),
});

export const MCP_OUTPUT_SCHEMAS = {
  ts_projects: {
    projects: z.array(projectResultSchema),
  },
  ts_quick_info: {
    file: z.string(),
    line: z.number(),
    column: z.number(),
    results: z.array(
      tsPositionResultBaseSchema.extend({
        quickInfo: quickInfoSchema.nullable(),
      }),
    ),
  },
  ts_definition: {
    file: z.string(),
    line: z.number(),
    column: z.number(),
    results: z.array(
      tsPositionResultBaseSchema.extend({
        definitions: z.array(definitionLocationSchema),
      }),
    ),
  },
  ts_references: {
    file: z.string(),
    line: z.number(),
    column: z.number(),
    results: z.array(
      tsPositionResultBaseSchema.extend({
        references: z.array(referenceLocationSchema),
      }),
    ),
  },
  ts_diagnostics: {
    source: z.literal('authority-script'),
    authoritative: z.literal(true),
    max: z.number(),
    results: z.array(authorityCommandResultSchema),
  },
  scip_generate: {
    ok: z.literal(true),
    generationId: z.string(),
    trigger: scipRefreshTriggerSchema,
    published: z.boolean(),
    indexPath: z.string(),
    metadataPath: z.string(),
    indexBytes: z.number(),
    indexSha256: z.string(),
    durationMs: z.number(),
    metadata: scipMetadataSchema,
    command: stringArraySchema,
    stdout: z.string(),
    stderr: z.string(),
  },
  scip_verify: {
    ok: z.literal(true),
    temporary: z.literal(true),
    generationId: z.string(),
    trigger: scipRefreshTriggerSchema,
    published: z.boolean(),
    indexBytes: z.number(),
    indexSha256: z.string(),
    durationMs: z.number(),
    metadata: scipMetadataSchema,
    command: stringArraySchema,
    stdout: z.string(),
    stderr: z.string(),
  },
  scip_workspace_facts: {
    source: z.literal('scip'),
    currentTime: z.string(),
    index: scipWorkspaceIndexSchema,
    generator: scipGeneratorSchema.nullable(),
    git: scipGitFactsSchema,
    indexedProjectManifest: z.array(scipProjectManifestEntrySchema).nullable(),
    currentProjectManifest: z.array(scipProjectManifestEntrySchema),
    projectManifestDiff: scipProjectManifestDiffSchema,
    coverageRoots: stringArraySchema,
    currentScopeFingerprint: z.string(),
    indexedScopeFingerprint: nullableStringSchema,
    scopeFresh: z.boolean(),
    workspaceFreshness: scipWorkspaceFreshnessSchema.nullable(),
    metadata: scipMetadataSchema.nullable(),
    coverage: z.object(scipCoverageSummarySchema).nullable(),
    indexReadError: z.record(z.unknown()).optional(),
  },
  scip_documents: {
    ...scipBaseOutputSchema,
    query: nullableStringSchema,
    documents: z.array(scipDocumentSchema),
  },
  scip_document_symbols: {
    ...scipBaseOutputSchema,
    file: z.string(),
    symbols: z.array(scipSymbolSchema),
  },
  scip_symbol_search: {
    ...scipBaseOutputSchema,
    query: z.string(),
    symbols: z.array(scipSymbolSchema),
  },
  scip_symbol_info: {
    ...scipBaseOutputSchema,
    symbol: z.string(),
    symbolInfo: scipSymbolSchema.nullable(),
    definitionCount: z.number(),
    referenceCount: z.number(),
  },
  scip_definitions: {
    ...scipBaseOutputSchema,
    symbol: z.string(),
    definitions: z.array(scipOccurrenceSchema),
  },
  scip_references: {
    ...scipBaseOutputSchema,
    symbol: z.string(),
    includeDefinitions: z.boolean(),
    references: z.array(scipOccurrenceSchema),
  },
  scip_occurrences: {
    ...scipBaseOutputSchema,
    file: z.string(),
    symbol: nullableStringSchema,
    occurrences: z.array(scipOccurrenceSchema),
  },
  scip_lookup: {
    ...scipBaseOutputSchema,
    file: z.string(),
    line: z.number(),
    column: z.number(),
    occurrence: scipOccurrenceSchema.nullable(),
    matches: z.array(scipOccurrenceSchema),
    symbolInfo: scipSymbolSchema.nullable(),
    definitionSummary: z.array(scipOccurrenceSchema),
    referenceSummary: z.array(scipOccurrenceSchema),
  },
  scip_coverage: {
    ...scipBaseOutputSchema,
    ...scipCoverageSummarySchema,
  },
} satisfies Record<CodeIntelMcpToolName, Record<string, z.ZodTypeAny>>;

export function toolResult(summary: string, structuredContent: object): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: summary,
      },
    ],
    structuredContent: structuredContent as Record<string, unknown>,
  };
}

export function toolError(summary: string, error: Record<string, unknown>): CallToolResult {
  const message = typeof error.error === 'string' ? error.error : null;
  return {
    content: [
      {
        type: 'text',
        text: message ? `${summary}: ${message}` : summary,
      },
    ],
    isError: true,
  };
}
