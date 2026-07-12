import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';

import { TARGET_REPO_ROOT, TOOL_ROOT } from './projects.js';
import {
  DEFAULT_SCIP_INDEX_PATH,
  DEFAULT_SCIP_METADATA_PATH,
  DEFAULT_SCIP_PUBLISH_LOCK_PATH,
  SCIP_COVERAGE_FILE_EXTENSIONS,
  SCIP_COVERAGE_ROOTS,
  SCIP_COVERAGE_SKIP_DIRS,
  isScipCoverageExcludedFile,
  type ScipMetadata,
  type ScipWorkspaceIndexFacts,
  ScipIndexManager,
} from './scip.js';

const require = createRequire(import.meta.url);
const { scip } = require('@sourcegraph/scip-typescript/dist/src/scip.js') as { scip: ScipProto };

const DEFAULT_LIMIT = 50;
const LOOKUP_SUMMARY_LIMIT = 10;
const PUBLISH_LOCK_WAIT_MS = 250;
const PUBLISH_LOCK_WAIT_TIMEOUT_MS = 5_000;

interface ScipProto {
  Index: {
    deserializeBinary(bytes: Uint8Array): ScipIndexMessage;
  };
  SymbolRole: Record<string, number> & Record<number, string>;
  SyntaxKind: Record<number, string>;
  SymbolInformation: {
    Kind: Record<number, string>;
  };
}

interface ScipIndexMessage {
  documents: ScipDocumentMessage[];
  external_symbols: ScipSymbolInformationMessage[];
}

interface ScipDocumentMessage {
  language: string;
  relative_path: string;
  occurrences: ScipOccurrenceMessage[];
  symbols: ScipSymbolInformationMessage[];
}

interface ScipSymbolInformationMessage {
  symbol: string;
  documentation: string[];
  relationships: ScipRelationshipMessage[];
  kind: number;
  display_name: string;
  enclosing_symbol: string;
}

interface ScipRelationshipMessage {
  symbol: string;
  is_reference: boolean;
  is_implementation: boolean;
  is_type_definition: boolean;
  is_definition: boolean;
}

interface ScipOccurrenceMessage {
  range: number[];
  symbol: string;
  symbol_roles: number;
  syntax_kind: number;
  override_documentation: string[];
  enclosing_range: number[];
}

interface LoadedScipIndex {
  signature: CacheSignature;
  facts: ScipWorkspaceFacts;
  metadata: ScipMetadata | null;
  documents: ScipDocumentRecord[];
  documentsByPath: Map<string, ScipDocumentRecord>;
  symbolsBySymbol: Map<string, ScipSymbolRecord>;
  occurrencesBySymbol: Map<string, ScipOccurrenceRecord[]>;
  definitionsBySymbol: Map<string, ScipOccurrenceRecord[]>;
  occurrencesByDocument: Map<string, ScipOccurrenceRecord[]>;
}

interface CacheSignature {
  indexMtimeMs: number;
  indexSize: number;
  metadataMtimeMs: number;
  metadataSize: number;
  generationId: string | null;
  indexSha256: string | null;
  metadataIndexBytes: number | null;
}

interface ScipWorkspaceFacts extends ScipWorkspaceIndexFacts {
  coverage: ScipCoverageSummary | null;
  indexReadError?: Record<string, unknown>;
}

interface ScipCoverageSummary {
  totalFiles: number;
  indexedFiles: number;
  missingFiles: number;
  extraIndexedFiles: number;
  coveragePercent: number;
  missingByRoot: Record<string, number>;
  missingSample: string[];
  extraIndexedSample: string[];
}

interface ScipDocumentRecord {
  file: string;
  language: string;
  occurrenceCount: number;
  symbolCount: number;
  raw: ScipDocumentMessage;
}

interface ScipSymbolRecord {
  symbol: string;
  displayName: string;
  kind: number;
  kindName: string;
  documentation: string[];
  enclosingSymbol: string | null;
  relationships: ScipRelationshipResult[];
  file: string | null;
}

interface ScipOccurrenceRecord {
  file: string;
  range: ScipRange;
  symbol: string;
  role: ScipRoleResult;
  syntaxKind: number;
  syntaxKindName: string;
  overrideDocumentation: string[];
  enclosingRange: ScipRange | null;
}

export interface ScipReaderOptions {
  repoRoot?: string;
}

export interface ScipLimitQuery {
  limit?: number;
}

export interface ScipDocumentsQuery extends ScipLimitQuery {
  query?: string;
}

export interface ScipFileQuery extends ScipLimitQuery {
  file: string;
}

export interface ScipSymbolQuery extends ScipLimitQuery {
  symbol: string;
}

export interface ScipSymbolSearchQuery extends ScipLimitQuery {
  query: string;
}

export interface ScipReferencesQuery extends ScipSymbolQuery {
  includeDefinitions?: boolean;
}

export interface ScipOccurrencesQuery extends ScipFileQuery {
  symbol?: string;
}

export interface ScipLookupQuery {
  file: string;
  line: number;
  column: number;
}

export interface ScipCoverageQuery extends ScipLimitQuery {
}

export interface ScipRange {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface ScipRoleResult {
  mask: number;
  names: string[];
  isDefinition: boolean;
}

export interface ScipRelationshipResult {
  symbol: string;
  isReference: boolean;
  isImplementation: boolean;
  isTypeDefinition: boolean;
  isDefinition: boolean;
}

export class ScipQueryError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ScipQueryError';
  }

  toJSON() {
    return {
      error: this.message,
      code: this.code,
      ...this.details,
    };
  }
}

export function formatToolError(error: unknown) {
  if (error instanceof ScipQueryError) {
    return error.toJSON();
  }
  return {
    error: error instanceof Error ? error.message : String(error),
  };
}

export class ScipQueryIndex {
  private readonly repoRoot: string;
  private readonly manager: ScipIndexManager;
  private cache: LoadedScipIndex | null = null;

  constructor(options: ScipReaderOptions = {}) {
    this.repoRoot = path.resolve(options.repoRoot ?? TARGET_REPO_ROOT);
    this.manager = new ScipIndexManager({ repoRoot: this.repoRoot });
  }

  async workspaceFacts() {
    const facts = await this.manager.workspaceIndexFacts();
    if (!facts.index.exists) {
      return {
        source: 'scip' as const,
        ...facts,
        coverage: null,
      };
    }

    try {
      const loaded = await this.load();
      return {
        source: 'scip' as const,
        ...loaded.facts,
      };
    } catch (error) {
      return {
        source: 'scip' as const,
        ...facts,
        coverage: null,
        indexReadError: formatToolError(error),
      };
    }
  }

  async listDocuments(query: ScipDocumentsQuery = {}) {
    const loaded = await this.load();
    const text = query.query?.toLowerCase();
    const documents = loaded.documents
      .filter((document) => !text || document.file.toLowerCase().includes(text))
      .slice(0, this.limit(query.limit))
      .map((document) => this.formatDocument(document));

    return {
      ...this.baseResponse(loaded),
      query: query.query ?? null,
      documents,
    };
  }

  async documentSymbols(query: ScipFileQuery) {
    const loaded = await this.load();
    const file = this.normalizeRepoPath(query.file);
    const document = loaded.documentsByPath.get(file);
    if (!document) {
      throw this.missingDocument(file);
    }

    return {
      ...this.baseResponse(loaded),
      file,
      symbols: document.raw.symbols.slice(0, this.limit(query.limit)).map((symbol) => this.formatSymbol(this.symbolRecord(symbol, file))),
    };
  }

  async symbolSearch(query: ScipSymbolSearchQuery) {
    const loaded = await this.load();
    const text = query.query.toLowerCase();
    if (!text) {
      throw new ScipQueryError('invalid-query', '--query must not be empty');
    }

    const symbols = [...loaded.symbolsBySymbol.values()]
      .filter((symbol) => this.symbolMatches(symbol, text))
      .sort((a, b) => this.compareSymbolSearch(a, b, text))
      .slice(0, this.limit(query.limit))
      .map((symbol) => this.formatSymbol(symbol));

    return {
      ...this.baseResponse(loaded),
      query: query.query,
      symbols,
    };
  }

  async symbolInfo(query: ScipSymbolQuery) {
    const loaded = await this.load();
    const symbol = loaded.symbolsBySymbol.get(query.symbol);

    return {
      ...this.baseResponse(loaded),
      symbol: query.symbol,
      symbolInfo: symbol ? this.formatSymbol(symbol) : null,
      definitionCount: loaded.definitionsBySymbol.get(query.symbol)?.length ?? 0,
      referenceCount: this.referencesFor(loaded, query.symbol, true).length,
    };
  }

  async definitions(query: ScipSymbolQuery) {
    const loaded = await this.load();
    return {
      ...this.baseResponse(loaded),
      symbol: query.symbol,
      definitions: (loaded.definitionsBySymbol.get(query.symbol) ?? []).slice(0, this.limit(query.limit)).map((occurrence) => this.formatOccurrence(occurrence)),
    };
  }

  async references(query: ScipReferencesQuery) {
    const loaded = await this.load();
    return {
      ...this.baseResponse(loaded),
      symbol: query.symbol,
      includeDefinitions: Boolean(query.includeDefinitions),
      references: this.referencesFor(loaded, query.symbol, Boolean(query.includeDefinitions))
        .slice(0, this.limit(query.limit))
        .map((occurrence) => this.formatOccurrence(occurrence)),
    };
  }

  async occurrences(query: ScipOccurrencesQuery) {
    const loaded = await this.load();
    const file = this.normalizeRepoPath(query.file);
    const document = loaded.documentsByPath.get(file);
    if (!document) {
      throw this.missingDocument(file);
    }

    return {
      ...this.baseResponse(loaded),
      file,
      symbol: query.symbol ?? null,
      occurrences: (loaded.occurrencesByDocument.get(file) ?? [])
        .filter((occurrence) => !query.symbol || occurrence.symbol === query.symbol)
        .slice(0, this.limit(query.limit))
        .map((occurrence) => this.formatOccurrence(occurrence)),
    };
  }

  async lookup(query: ScipLookupQuery) {
    const loaded = await this.load();
    const file = this.normalizeRepoPath(query.file);
    const document = loaded.documentsByPath.get(file);
    if (!document) {
      throw this.missingDocument(file);
    }
    this.validatePosition(query.line, query.column);

    const matches = (loaded.occurrencesByDocument.get(file) ?? [])
      .filter((occurrence) => this.rangeContains(occurrence.range, query.line, query.column))
      .sort((a, b) => this.rangeSize(a.range) - this.rangeSize(b.range));
    const primary = matches[0] ?? null;
    const symbolInfo = primary ? loaded.symbolsBySymbol.get(primary.symbol) ?? null : null;

    return {
      ...this.baseResponse(loaded),
      file,
      line: query.line,
      column: query.column,
      occurrence: primary ? this.formatOccurrence(primary) : null,
      matches: matches.map((occurrence) => this.formatOccurrence(occurrence)),
      symbolInfo: symbolInfo ? this.formatSymbol(symbolInfo) : null,
      definitionSummary: primary
        ? (loaded.definitionsBySymbol.get(primary.symbol) ?? []).slice(0, LOOKUP_SUMMARY_LIMIT).map((occurrence) => this.formatOccurrence(occurrence))
        : [],
      referenceSummary: primary
        ? this.referencesFor(loaded, primary.symbol, false).slice(0, LOOKUP_SUMMARY_LIMIT).map((occurrence) => this.formatOccurrence(occurrence))
        : [],
    };
  }

  async coverage(query: ScipCoverageQuery = {}) {
    const loaded = await this.load();
    const coverage = await this.coverageSummary(loaded, query);
    return {
      ...this.baseResponse(loaded),
      ...coverage,
    };
  }

  private async coverageSummary(loaded: LoadedScipIndex, query: ScipCoverageQuery = {}): Promise<ScipCoverageSummary> {
    const totalFiles = await this.listCoverageFiles();
    const totalFileSet = new Set(totalFiles);
    const indexedCoverageFiles = loaded.documents
      .map((document) => document.file)
      .filter((file) => this.isCoverageFile(file));
    const indexedFiles = totalFiles.filter((file) => loaded.documentsByPath.has(file));
    const missingFiles = totalFiles.filter((file) => !loaded.documentsByPath.has(file));
    const extraIndexedFiles = indexedCoverageFiles.filter((file) => !totalFileSet.has(file));
    const coveragePercent = totalFiles.length === 0 ? 100 : (indexedFiles.length / totalFiles.length) * 100;

    return {
      totalFiles: totalFiles.length,
      indexedFiles: indexedFiles.length,
      missingFiles: missingFiles.length,
      extraIndexedFiles: extraIndexedFiles.length,
      coveragePercent: Number(coveragePercent.toFixed(2)),
      missingByRoot: this.groupMissingFiles(missingFiles),
      missingSample: missingFiles.slice(0, this.limit(query.limit)),
      extraIndexedSample: extraIndexedFiles.slice(0, this.limit(query.limit)),
    };
  }

  private async load() {
    if (await this.publishLocked()) {
      if (this.cache) return this.cache;
      await this.waitForPublishLock();
    }

    let facts = await this.manager.workspaceIndexFacts();

    const indexPath = this.resolveStoragePath(DEFAULT_SCIP_INDEX_PATH);
    const metadataPath = this.resolveStoragePath(DEFAULT_SCIP_METADATA_PATH);

    if (!facts.index.exists) {
      throw this.unusableIndex(facts, 'SCIP index is missing.');
    }

    let signature = await this.cacheSignature(indexPath, metadataPath);
    const cached = this.cache && this.sameSignature(this.cache.signature, signature) ? this.cache : null;
    if (cached) {
      const loaded = { ...cached, facts: { ...facts, coverage: null } };
      const coverage = await this.coverageSummary(loaded, { limit: 20 });
      const finalLoaded = { ...loaded, facts: { ...facts, coverage } };
      this.cache = finalLoaded;
      return finalLoaded;
    }

    if (await this.publishLocked()) {
      if (this.cache) return this.cache;
      await this.waitForPublishLock();
      facts = await this.manager.workspaceIndexFacts();
      signature = await this.cacheSignature(indexPath, metadataPath);
    }

    const loaded = await this.readIndexOrCached(signature, facts, indexPath, metadataPath);
    const coverage = await this.coverageSummary(loaded, { limit: 20 });
    const finalLoaded = { ...loaded, facts: { ...facts, coverage } };
    this.cache = finalLoaded;
    return finalLoaded;
  }

  private async readIndexOrCached(signature: CacheSignature, facts: ScipWorkspaceIndexFacts, indexPath: string, metadataPath: string) {
    try {
      return await this.readIndex(signature, facts, indexPath);
    } catch (error) {
      if (!(await this.publishLocked())) throw error;
      if (this.cache) return this.cache;
      await this.waitForPublishLock();
      const refreshedFacts = await this.manager.workspaceIndexFacts();
      if (!refreshedFacts.index.exists) {
        throw this.unusableIndex(refreshedFacts, 'SCIP index is missing.');
      }
      const refreshedSignature = await this.cacheSignature(indexPath, metadataPath);
      return await this.readIndex(refreshedSignature, refreshedFacts, indexPath);
    }
  }

  private publishInProgressError() {
    return new ScipQueryError('scip-index-publish-in-progress', 'SCIP index publish is still in progress.', {
      lockPath: DEFAULT_SCIP_PUBLISH_LOCK_PATH,
      waitedMs: PUBLISH_LOCK_WAIT_TIMEOUT_MS,
      nextCommand: 'pnpm code-intel:scip:facts',
    });
  }

  private async readIndex(signature: CacheSignature, facts: ScipWorkspaceIndexFacts, indexPath: string) {
    if (signature.metadataIndexBytes !== null && signature.metadataIndexBytes !== signature.indexSize) {
      throw new ScipQueryError('scip-index-metadata-mismatch', 'SCIP metadata indexBytes does not match the index artifact size.', {
        indexBytes: signature.indexSize,
        metadataIndexBytes: signature.metadataIndexBytes,
        nextCommand: 'pnpm code-intel:scip',
      });
    }
    const indexBytes = await fs.readFile(indexPath);
    const index = scip.Index.deserializeBinary(indexBytes);
    return this.buildIndex(index, signature, { ...facts, coverage: null }, facts.metadata);
  }

  private buildIndex(index: ScipIndexMessage, signature: CacheSignature, facts: ScipWorkspaceFacts, metadata: ScipMetadata | null): LoadedScipIndex {
    const documents: ScipDocumentRecord[] = [];
    const documentsByPath = new Map<string, ScipDocumentRecord>();
    const symbolsBySymbol = new Map<string, ScipSymbolRecord>();
    const occurrencesBySymbol = new Map<string, ScipOccurrenceRecord[]>();
    const definitionsBySymbol = new Map<string, ScipOccurrenceRecord[]>();
    const occurrencesByDocument = new Map<string, ScipOccurrenceRecord[]>();

    for (const rawDocument of index.documents) {
      const file = this.toRepoRelative(rawDocument.relative_path);
      const document: ScipDocumentRecord = {
        file,
        language: rawDocument.language,
        occurrenceCount: rawDocument.occurrences.length,
        symbolCount: rawDocument.symbols.length,
        raw: rawDocument,
      };
      documents.push(document);
      documentsByPath.set(file, document);

      for (const rawSymbol of rawDocument.symbols) {
        const symbol = this.symbolRecord(rawSymbol, file);
        if (!symbolsBySymbol.has(symbol.symbol)) {
          symbolsBySymbol.set(symbol.symbol, symbol);
        }
      }

      const occurrences = rawDocument.occurrences.map((rawOccurrence) => this.occurrenceRecord(rawOccurrence, file));
      occurrencesByDocument.set(file, occurrences);

      for (const occurrence of occurrences) {
        if (!occurrence.symbol) continue;
        this.pushMap(occurrencesBySymbol, occurrence.symbol, occurrence);
        if (occurrence.role.isDefinition) {
          this.pushMap(definitionsBySymbol, occurrence.symbol, occurrence);
        }
      }
    }

    for (const rawSymbol of index.external_symbols) {
      const symbol = this.symbolRecord(rawSymbol, null);
      if (!symbolsBySymbol.has(symbol.symbol)) {
        symbolsBySymbol.set(symbol.symbol, symbol);
      }
    }

    return {
      signature,
      facts,
      metadata,
      documents,
      documentsByPath,
      symbolsBySymbol,
      occurrencesBySymbol,
      definitionsBySymbol,
      occurrencesByDocument,
    };
  }

  private symbolRecord(rawSymbol: ScipSymbolInformationMessage, file: string | null): ScipSymbolRecord {
    return {
      symbol: rawSymbol.symbol,
      displayName: rawSymbol.display_name,
      kind: rawSymbol.kind,
      kindName: scip.SymbolInformation.Kind[rawSymbol.kind] ?? 'UnspecifiedKind',
      documentation: rawSymbol.documentation ?? [],
      enclosingSymbol: rawSymbol.enclosing_symbol || null,
      relationships: (rawSymbol.relationships ?? []).map((relationship) => ({
        symbol: relationship.symbol,
        isReference: relationship.is_reference,
        isImplementation: relationship.is_implementation,
        isTypeDefinition: relationship.is_type_definition,
        isDefinition: relationship.is_definition,
      })),
      file,
    };
  }

  private occurrenceRecord(rawOccurrence: ScipOccurrenceMessage, file: string): ScipOccurrenceRecord {
    return {
      file,
      range: this.scipRange(rawOccurrence.range),
      symbol: rawOccurrence.symbol,
      role: this.role(rawOccurrence.symbol_roles),
      syntaxKind: rawOccurrence.syntax_kind,
      syntaxKindName: scip.SyntaxKind[rawOccurrence.syntax_kind] ?? 'UnspecifiedSyntaxKind',
      overrideDocumentation: rawOccurrence.override_documentation ?? [],
      enclosingRange: rawOccurrence.enclosing_range.length > 0 ? this.scipRange(rawOccurrence.enclosing_range) : null,
    };
  }

  private scipRange(range: number[]): ScipRange {
    if (range.length !== 3 && range.length !== 4) {
      throw new ScipQueryError('invalid-scip-range', `Unsupported SCIP range shape: [${range.join(', ')}]`);
    }
    const startLine = range[0];
    const startColumn = range[1];
    const endLine = range.length === 3 ? range[0] : range[2];
    const endColumn = range.length === 3 ? range[2] : range[3];
    return {
      line: startLine + 1,
      column: startColumn + 1,
      endLine: endLine + 1,
      endColumn: endColumn + 1,
    };
  }

  private role(mask: number): ScipRoleResult {
    const names = Object.entries(scip.SymbolRole)
      .filter(([name, value]) => typeof value === 'number' && value > 0 && (mask & value) !== 0 && !/^\d+$/.test(name))
      .map(([name]) => name);
    return {
      mask,
      names,
      isDefinition: (mask & scip.SymbolRole.Definition) !== 0,
    };
  }

  private referencesFor(loaded: LoadedScipIndex, symbol: string, includeDefinitions: boolean) {
    return (loaded.occurrencesBySymbol.get(symbol) ?? []).filter((occurrence) => includeDefinitions || !occurrence.role.isDefinition);
  }

  private symbolMatches(symbol: ScipSymbolRecord, query: string) {
    return (
      symbol.symbol.toLowerCase().includes(query) ||
      symbol.displayName.toLowerCase().includes(query) ||
      symbol.documentation.some((entry) => entry.toLowerCase().includes(query))
    );
  }

  private compareSymbolSearch(left: ScipSymbolRecord, right: ScipSymbolRecord, query: string) {
    return this.matchRank(left, query) - this.matchRank(right, query) || left.symbol.localeCompare(right.symbol);
  }

  private matchRank(symbol: ScipSymbolRecord, query: string) {
    const displayName = symbol.displayName.toLowerCase();
    const fullSymbol = symbol.symbol.toLowerCase();
    if (displayName === query) return 0;
    if (displayName.startsWith(query)) return 1;
    if (fullSymbol.endsWith(`${query}().`) || fullSymbol.endsWith(`${query}.`) || fullSymbol.endsWith(`${query}#`)) return 2;
    if (fullSymbol.includes(query)) return 3;
    return 4;
  }

  private rangeContains(range: ScipRange, line: number, column: number) {
    if (line < range.line || line > range.endLine) return false;
    if (line === range.line && column < range.column) return false;
    if (line === range.endLine && column >= range.endColumn) return false;
    return true;
  }

  private rangeSize(range: ScipRange) {
    return (range.endLine - range.line) * 10000 + (range.endColumn - range.column);
  }

  private validatePosition(line: number, column: number) {
    if (!Number.isInteger(line) || line < 1) {
      throw new ScipQueryError('invalid-position', 'line must be a positive 1-based integer');
    }
    if (!Number.isInteger(column) || column < 1) {
      throw new ScipQueryError('invalid-position', 'column must be a positive 1-based integer');
    }
  }

  private formatDocument(document: ScipDocumentRecord) {
    return {
      source: 'scip' as const,
      file: document.file,
      language: document.language,
      occurrenceCount: document.occurrenceCount,
      symbolCount: document.symbolCount,
    };
  }

  private formatSymbol(symbol: ScipSymbolRecord) {
    return {
      source: 'scip' as const,
      symbol: symbol.symbol,
      displayName: symbol.displayName,
      kind: symbol.kind,
      kindName: symbol.kindName,
      file: symbol.file,
      documentation: symbol.documentation,
      enclosingSymbol: symbol.enclosingSymbol,
      relationships: symbol.relationships,
    };
  }

  private formatOccurrence(occurrence: ScipOccurrenceRecord) {
    return {
      source: 'scip' as const,
      file: occurrence.file,
      range: occurrence.range,
      symbol: occurrence.symbol,
      role: occurrence.role,
      syntaxKind: occurrence.syntaxKind,
      syntaxKindName: occurrence.syntaxKindName,
      overrideDocumentation: occurrence.overrideDocumentation,
      enclosingRange: occurrence.enclosingRange,
    };
  }

  private baseResponse(loaded: LoadedScipIndex) {
    const facts = loaded.facts;
    return {
      source: 'scip' as const,
      indexGeneratedAt: facts.index.generatedAt,
      indexMtime: facts.index.mtime,
      indexBytes: facts.index.bytes,
      currentGitHead: facts.git.currentHead,
      indexedGitHead: facts.git.indexedHead,
      changedTsFilesSinceIndex: facts.git.changedTsFilesSinceIndex,
      coveragePercent: facts.coverage?.coveragePercent ?? null,
    };
  }

  private async cacheSignature(indexPath: string, metadataPath: string): Promise<CacheSignature> {
    const [indexStat, metadataStat] = await Promise.all([fs.stat(indexPath), fs.stat(metadataPath).catch(() => null)]);
    const metadata = await this.readMetadata(metadataPath);
    return {
      indexMtimeMs: indexStat.mtimeMs,
      indexSize: indexStat.size,
      metadataMtimeMs: metadataStat?.mtimeMs ?? 0,
      metadataSize: metadataStat?.size ?? 0,
      generationId: metadata?.generationId ?? null,
      indexSha256: metadata?.indexSha256 ?? null,
      metadataIndexBytes: metadata?.indexBytes ?? null,
    };
  }

  private sameSignature(left: CacheSignature, right: CacheSignature) {
    return (
      left.indexMtimeMs === right.indexMtimeMs &&
      left.indexSize === right.indexSize &&
      left.metadataMtimeMs === right.metadataMtimeMs &&
      left.metadataSize === right.metadataSize &&
      left.generationId === right.generationId &&
      left.indexSha256 === right.indexSha256 &&
      left.metadataIndexBytes === right.metadataIndexBytes
    );
  }

  private async readMetadata(metadataPath: string) {
    try {
      const parsed = JSON.parse(await fs.readFile(metadataPath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const record = parsed as Record<string, unknown>;
      return {
        generationId: typeof record.generationId === 'string' ? record.generationId : null,
        indexSha256: typeof record.indexSha256 === 'string' ? record.indexSha256 : null,
        indexBytes: typeof record.indexBytes === 'number' ? record.indexBytes : null,
      };
    } catch {
      return null;
    }
  }

  private async publishLocked() {
    try {
      await fs.stat(this.resolveStoragePath(DEFAULT_SCIP_PUBLISH_LOCK_PATH));
      return true;
    } catch {
      return false;
    }
  }

  private async waitForPublishLock() {
    const startedAt = Date.now();
    while (await this.publishLocked()) {
      if (Date.now() - startedAt >= PUBLISH_LOCK_WAIT_TIMEOUT_MS) {
        throw this.publishInProgressError();
      }
      await new Promise((resolve) => setTimeout(resolve, PUBLISH_LOCK_WAIT_MS));
    }
  }

  private async listCoverageFiles() {
    const files: string[] = [];
    for (const root of SCIP_COVERAGE_ROOTS) {
      const rootPath = this.resolveTargetPath(root);
      await this.walkCoverageFiles(rootPath, files);
    }
    return files
      .map((file) => this.toRepoRelative(file))
      .filter((file) => !isScipCoverageExcludedFile(file, this.repoRoot))
      .sort((left, right) => left.localeCompare(right));
  }

  private async walkCoverageFiles(currentPath: string, files: string[]) {
    const entries = await fs.readdir(currentPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const entryPath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) {
        if (this.shouldSkipCoverageDirectory(entry.name)) continue;
        await this.walkCoverageFiles(entryPath, files);
        continue;
      }
      if (entry.isFile() && (SCIP_COVERAGE_FILE_EXTENSIONS as readonly string[]).includes(path.extname(entry.name))) {
        files.push(entryPath);
      }
    }
  }

  private shouldSkipCoverageDirectory(name: string) {
    return (SCIP_COVERAGE_SKIP_DIRS as readonly string[]).includes(name);
  }

  private isCoverageFile(file: string) {
    if (!(SCIP_COVERAGE_FILE_EXTENSIONS as readonly string[]).includes(path.extname(file))) return false;
    if (isScipCoverageExcludedFile(file, this.repoRoot)) return false;
    const segments = file.split('/');
    if (segments.some((segment) => (SCIP_COVERAGE_SKIP_DIRS as readonly string[]).includes(segment))) return false;
    return SCIP_COVERAGE_ROOTS.some((coverageRoot) => file === coverageRoot || file.startsWith(`${coverageRoot}/`));
  }

  private groupMissingFiles(files: string[]) {
    return files.reduce<Record<string, number>>((groups, file) => {
      const root =
        SCIP_COVERAGE_ROOTS.find((coverageRoot) => file === coverageRoot || file.startsWith(`${coverageRoot}/`)) ?? path.dirname(file);
      groups[root] = (groups[root] ?? 0) + 1;
      return groups;
    }, {});
  }

  private limit(value: number | undefined) {
    if (value === undefined) return DEFAULT_LIMIT;
    if (!Number.isInteger(value) || value < 1) {
      throw new ScipQueryError('invalid-limit', '--limit must be a positive integer');
    }
    return value;
  }

  private missingDocument(file: string) {
    return new ScipQueryError('document-not-indexed', `SCIP index does not contain "${file}".`, {
      file,
      nextCommand: 'pnpm code-intel:scip',
    });
  }

  private unusableIndex(facts: ScipWorkspaceIndexFacts | ScipWorkspaceFacts, message: string) {
    const coverage = 'coverage' in facts ? facts.coverage : null;
    return new ScipQueryError('unusable-scip-index', `${message} Run scip_generate or pnpm code-intel:scip to generate the local SCIP index.`, {
      index: facts.index,
      missingSample: coverage?.missingSample ?? [],
      extraIndexedSample: coverage?.extraIndexedSample ?? [],
      tsFilesNewerThanIndexSample: facts.workspaceFreshness?.tsFilesNewerThanIndexSample ?? [],
      nextCommand: 'pnpm code-intel:scip',
    });
  }

  private pushMap<K, V>(map: Map<K, V[]>, key: K, value: V) {
    const items = map.get(key);
    if (items) {
      items.push(value);
    } else {
      map.set(key, [value]);
    }
  }

  private normalizeRepoPath(inputPath: string) {
    return this.toRepoRelative(this.resolveTargetPath(inputPath));
  }

  private resolveTargetPath(inputPath: string) {
    const resolved = path.resolve(this.repoRoot, inputPath);
    const relative = path.relative(this.repoRoot, resolved);
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new ScipQueryError('path-outside-repo', `Path is outside repo root: ${inputPath}`);
    }
    return resolved;
  }

  private resolveStoragePath(inputPath: string) {
    return path.resolve(inputPath);
  }

  private toRepoRelative(inputPath: string) {
    const resolved = path.resolve(inputPath);
    const toolRelative = path.relative(TOOL_ROOT, resolved);
    if (toolRelative === '' || (!toolRelative.startsWith('..') && !path.isAbsolute(toolRelative))) {
      return toolRelative || '.';
    }
    return path.relative(this.repoRoot, resolved) || '.';
  }
}
