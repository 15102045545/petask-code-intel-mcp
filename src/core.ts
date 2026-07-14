import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ts from 'typescript';

import {
  TARGET_REPO_ROOT,
  WORKSPACE_AUTHORITY_COMMAND,
  discoverProjectConfigs,
  displayAnalysisTsconfigPath,
  resolveAnalysisTsconfigPath,
  type ProjectConfig,
  type ProjectName,
} from './projects.js';

const execFileAsync = promisify(execFile);
const DEFAULT_OUTPUT_LINE_LIMIT = 50;
const EXEC_BUFFER_BYTES = 10 * 1024 * 1024;

export interface CodeIntelOptions {
  repoRoot?: string;
}

export interface PositionQuery {
  file: string;
  line: number;
  column: number;
  project?: ProjectName;
}

export interface DiagnosticsQuery {
  project?: ProjectName;
  file?: string;
  max?: number;
}

export interface AuthorityCommandResult {
  source: 'authority-script';
  authoritative: true;
  ok: boolean;
  project: ProjectName | 'workspace';
  command: readonly string[];
  cwd: string;
  durationMs: number;
  exitCode: number;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  outputLineLimit: number;
  outputTruncated: boolean;
  fileScope: string | null;
  note: string | null;
}

interface ScriptVersion {
  mtimeMs: number;
  version: number;
}

interface LoadedProject {
  config: ProjectConfig;
  tsconfigAbsPath: string;
  projectDir: string;
  parsed: ts.ParsedCommandLine;
  service: ts.LanguageService;
  versions: Map<string, ScriptVersion>;
  rootFiles: Set<string>;
}

export class CodeIntel {
  private readonly repoRoot: string;
  private readonly projects = new Map<ProjectName, LoadedProject>();
  private scopeFingerprint: string | null = null;

  constructor(options: CodeIntelOptions = {}) {
    this.repoRoot = path.resolve(options.repoRoot ?? TARGET_REPO_ROOT);
  }

  clearProjectCache(project?: ProjectName) {
    if (project) {
      this.projects.delete(project);
      return;
    }
    this.projects.clear();
  }

  listProjects() {
    return this.projectConfigs().map((config) => {
      const project = this.loadProject(config.name);
      return {
        name: project.config.name,
        analysisTsconfigPath: displayAnalysisTsconfigPath(project.config, this.repoRoot),
        projectDir: project.config.coverageRoot,
        fileCount: project.parsed.fileNames.length,
        authorityCommand: project.config.authorityCommand,
        packageFilter: project.config.packageFilter,
        coverageRoot: project.config.coverageRoot,
        optionsDiagnostics: this.formatDiagnostics(project.parsed.errors, project.config.name).slice(0, 20),
      };
    });
  }

  quickInfo(query: PositionQuery) {
    return this.runPositionQuery(query, (project, fileName, position) => {
      const info = project.service.getQuickInfoAtPosition(fileName, position);
      return {
        project: project.config.name,
        file: this.toRepoRelative(fileName),
        position: this.offsetToRange(fileName, position, 0),
        quickInfo: info
          ? {
              kind: info.kind,
              kindModifiers: info.kindModifiers,
              display: ts.displayPartsToString(info.displayParts),
              documentation: ts.displayPartsToString(info.documentation),
              tags: info.tags?.map((tag) => ({
                name: tag.name,
                text: Array.isArray(tag.text) ? ts.displayPartsToString(tag.text) : tag.text,
              })),
              range: this.offsetToRange(fileName, info.textSpan.start, info.textSpan.length),
            }
          : null,
      };
    });
  }

  definition(query: PositionQuery) {
    return this.runPositionQuery(query, (project, fileName, position) => ({
      project: project.config.name,
      file: this.toRepoRelative(fileName),
      position: this.offsetToRange(fileName, position, 0),
      definitions: this.dedupeLocations(
        (project.service.getDefinitionAtPosition(fileName, position) ?? []).map((definition) => ({
          project: project.config.name,
          name: definition.name,
          kind: definition.kind,
          containerName: definition.containerName,
          file: this.toRepoRelative(definition.fileName),
          range: this.offsetToRange(definition.fileName, definition.textSpan.start, definition.textSpan.length),
        })),
      ),
    }));
  }

  references(query: PositionQuery) {
    return this.runPositionQuery(query, (project, fileName, position) => {
      const referencedSymbols = project.service.findReferences(fileName, position) ?? [];
      const references = referencedSymbols.flatMap((symbol) =>
        symbol.references.map((reference) => ({
          project: project.config.name,
          symbolName: symbol.definition.name,
          symbolKind: symbol.definition.kind,
          isDefinition: reference.isDefinition,
          file: this.toRepoRelative(reference.fileName),
          range: this.offsetToRange(reference.fileName, reference.textSpan.start, reference.textSpan.length),
        })),
      );

      return {
        project: project.config.name,
        file: this.toRepoRelative(fileName),
        position: this.offsetToRange(fileName, position, 0),
        references: this.dedupeLocations(references),
      };
    });
  }

  async diagnostics(query: DiagnosticsQuery = {}) {
    const max = query.max ?? DEFAULT_OUTPUT_LINE_LIMIT;
    if (!Number.isInteger(max) || max < 1) {
      throw new Error('--max must be a positive integer');
    }

    if (!query.project && !query.file) {
      return {
        source: 'authority-script' as const,
        authoritative: true as const,
        max,
        results: [await this.runAuthorityCommand('workspace', WORKSPACE_AUTHORITY_COMMAND, max, null, null)],
      };
    }

    const fileName = query.file ? this.resolveRepoPath(query.file) : null;
    const projects = query.project ? [this.loadProject(query.project)] : this.findProjectsForFile(fileName as string);
    if (projects.length === 0 && fileName) {
      throw new Error(`No TypeScript project includes "${this.toRepoRelative(fileName)}". Pass --project if this file should be queried through a specific project.`);
    }
    if (fileName) {
      projects.splice(0, projects.length, ...projects.map((project) => this.ensureProjectOwnsFile(project, fileName)));
    }
    const fileScope = fileName ? this.toRepoRelative(fileName) : null;
    const note = fileScope ? 'No single-file authoritative typecheck exists; this result runs the owning project authority command.' : null;

    return {
      source: 'authority-script' as const,
      authoritative: true as const,
      max,
      results: await Promise.all(projects.map((project) => this.runAuthorityCommand(project.config.name, project.config.authorityCommand, max, fileScope, note))),
    };
  }

  private runPositionQuery<T>(query: PositionQuery, run: (project: LoadedProject, fileName: string, position: number) => T) {
    const fileName = this.resolveRepoPath(query.file);
    const projects = query.project ? [this.loadProject(query.project)] : this.findProjectsForFile(fileName);
    if (projects.length === 0) {
      throw new Error(`No TypeScript project includes "${this.toRepoRelative(fileName)}". Pass --project if this file should be queried through a specific project.`);
    }

    return {
      file: this.toRepoRelative(fileName),
      line: query.line,
      column: query.column,
      results: projects.map((project) => {
        const owningProject = this.ensureProjectOwnsFile(project, fileName);
        const sourceFile = this.getSourceFile(owningProject, fileName);
        const position = this.lineColumnToOffset(sourceFile, query.line, query.column);
        return run(owningProject, fileName, position);
      }),
    };
  }

  private loadProject(name: ProjectName): LoadedProject {
    const configs = this.projectConfigs();
    const cached = this.projects.get(name);
    if (cached) return cached;

    const config = configs.find((project) => project.name === name);
    if (!config) {
      throw new Error(`Unknown project "${name}"`);
    }

    const tsconfigAbsPath = resolveAnalysisTsconfigPath(config, this.repoRoot);
    const configFile = ts.readConfigFile(tsconfigAbsPath, ts.sys.readFile);
    if (configFile.error) {
      throw new Error(this.formatDiagnostic(configFile.error, name).message);
    }

    const projectDir = path.dirname(tsconfigAbsPath);
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, projectDir, undefined, tsconfigAbsPath);
    const versions = new Map<string, ScriptVersion>();
    const rootFiles = new Set(parsed.fileNames.map((fileName) => this.canonical(fileName)));

    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => parsed.fileNames,
      getScriptVersion: (fileName) => this.getScriptVersion(fileName, versions),
      getScriptSnapshot: (fileName) => {
        if (!ts.sys.fileExists(fileName)) return undefined;
        const text = ts.sys.readFile(fileName);
        return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
      },
      getCurrentDirectory: () => projectDir,
      getCompilationSettings: () => parsed.options,
      getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
      useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
      getNewLine: () => ts.sys.newLine,
    };

    const service = ts.createLanguageService(host, ts.createDocumentRegistry(ts.sys.useCaseSensitiveFileNames, projectDir));
    const project = { config, tsconfigAbsPath, projectDir, parsed, service, versions, rootFiles };
    this.projects.set(name, project);
    return project;
  }

  private findProjectsForFile(fileName: string) {
    const canonicalFileName = this.canonical(fileName);
    const projects = this.projectConfigs().map((project) => this.loadProject(project.name)).filter((project) => project.rootFiles.has(canonicalFileName));
    if (projects.length > 0) return projects;

    this.clearProjectCache();
    return this.projectConfigs().map((project) => this.loadProject(project.name)).filter((project) => project.rootFiles.has(canonicalFileName));
  }

  private projectConfigs() {
    const discovered = discoverProjectConfigs(this.repoRoot);
    if (this.scopeFingerprint !== discovered.scope.fingerprint) {
      this.projects.clear();
      this.scopeFingerprint = discovered.scope.fingerprint;
    }
    return discovered.projects;
  }

  private ensureProjectOwnsFile(project: LoadedProject, fileName: string) {
    if (!project.rootFiles.has(this.canonical(fileName))) {
      const reloadedProject = this.reloadProject(project.config.name);
      if (reloadedProject.rootFiles.has(this.canonical(fileName))) return reloadedProject;
      throw new Error(`Project "${project.config.name}" does not include "${this.toRepoRelative(fileName)}" in ${displayAnalysisTsconfigPath(project.config, this.repoRoot)}`);
    }
    return project;
  }

  private reloadProject(name: ProjectName): LoadedProject {
    this.clearProjectCache(name);
    return this.loadProject(name);
  }

  private getSourceFile(project: LoadedProject, fileName: string) {
    const sourceFile = project.service.getProgram()?.getSourceFile(fileName);
    if (!sourceFile) {
      throw new Error(`Unable to load source file "${this.toRepoRelative(fileName)}" for project "${project.config.name}"`);
    }
    return sourceFile;
  }

  private getScriptVersion(fileName: string, versions: Map<string, ScriptVersion>) {
    const canonical = this.canonical(fileName);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(fileName).mtimeMs;
    } catch {
      return '0';
    }

    const current = versions.get(canonical);
    if (!current) {
      versions.set(canonical, { mtimeMs, version: 1 });
      return '1';
    }

    if (current.mtimeMs !== mtimeMs) {
      current.mtimeMs = mtimeMs;
      current.version += 1;
    }

    return String(current.version);
  }

  private lineColumnToOffset(sourceFile: ts.SourceFile, line: number, column: number) {
    if (!Number.isInteger(line) || line < 1) {
      throw new Error('line must be a positive 1-based integer');
    }
    if (!Number.isInteger(column) || column < 1) {
      throw new Error('column must be a positive 1-based integer');
    }

    const lineStarts = sourceFile.getLineStarts();
    if (line > lineStarts.length) {
      throw new Error(`line ${line} is outside ${this.toRepoRelative(sourceFile.fileName)} (${lineStarts.length} lines)`);
    }

    const lineStart = lineStarts[line - 1];
    const nextLineStart = line < lineStarts.length ? lineStarts[line] : sourceFile.text.length;
    const offset = lineStart + column - 1;
    if (offset > nextLineStart) {
      throw new Error(`column ${column} is outside line ${line} in ${this.toRepoRelative(sourceFile.fileName)}`);
    }
    return offset;
  }

  private offsetToRange(fileName: string, start: number, length: number) {
    const text = ts.sys.readFile(fileName);
    if (text === undefined) {
      return { line: 0, column: 0, endLine: 0, endColumn: 0 };
    }

    const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
    const startPos = sourceFile.getLineAndCharacterOfPosition(start);
    const endPos = sourceFile.getLineAndCharacterOfPosition(start + length);
    return {
      line: startPos.line + 1,
      column: startPos.character + 1,
      endLine: endPos.line + 1,
      endColumn: endPos.character + 1,
    };
  }

  private formatDiagnostics(diagnostics: readonly ts.Diagnostic[], project: ProjectName) {
    return diagnostics.map((diagnostic) => this.formatDiagnostic(diagnostic, project));
  }

  private formatDiagnostic(diagnostic: ts.Diagnostic, project: ProjectName) {
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
    const base = {
      project,
      category: ts.DiagnosticCategory[diagnostic.category].toLowerCase(),
      code: diagnostic.code,
      message,
    };

    if (!diagnostic.file || diagnostic.start === undefined) {
      return base;
    }

    return {
      ...base,
      file: this.toRepoRelative(diagnostic.file.fileName),
      range: this.offsetToRange(diagnostic.file.fileName, diagnostic.start, diagnostic.length ?? 0),
    };
  }

  private dedupeLocations<T extends { file: string; range: { line: number; column: number; endLine: number; endColumn: number } }>(items: T[]) {
    const seen = new Set<string>();
    return items.filter((item) => {
      const key = `${item.file}:${item.range.line}:${item.range.column}:${item.range.endLine}:${item.range.endColumn}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private resolveRepoPath(inputPath: string) {
    const resolved = path.resolve(this.repoRoot, inputPath);
    const relative = path.relative(this.repoRoot, resolved);
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`Path is outside repo root: ${inputPath}`);
    }
    return resolved;
  }

  private toRepoRelative(inputPath: string) {
    return path.relative(this.repoRoot, path.resolve(inputPath)) || '.';
  }

  private canonical(inputPath: string) {
    const normalized = path.resolve(inputPath);
    return ts.sys.useCaseSensitiveFileNames ? normalized : normalized.toLowerCase();
  }

  private async runAuthorityCommand(
    project: ProjectName | 'workspace',
    command: readonly string[],
    outputLineLimit: number,
    fileScope: string | null,
    note: string | null,
  ): Promise<AuthorityCommandResult> {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    let signal: NodeJS.Signals | null = null;
    const [bin, ...args] = command;
    if (!bin) throw new Error(`Missing authority command for ${project}`);

    try {
      const result = await execFileAsync(bin, args, {
        cwd: this.repoRoot,
        maxBuffer: EXEC_BUFFER_BYTES,
        env: process.env,
      });
      stdout = result.stdout;
      stderr = result.stderr;
    } catch (error) {
      if (!this.isExecFileError(error)) throw error;
      stdout = typeof error.stdout === 'string' ? error.stdout : '';
      stderr = typeof error.stderr === 'string' ? error.stderr : '';
      exitCode = typeof error.code === 'number' ? error.code : 1;
      signal = typeof error.signal === 'string' ? error.signal : null;
    }

    const truncatedStdout = this.truncateLines(stdout, outputLineLimit);
    const truncatedStderr = this.truncateLines(stderr, outputLineLimit);

    return {
      source: 'authority-script',
      authoritative: true,
      ok: exitCode === 0,
      project,
      command,
      cwd: this.toRepoRelative(this.repoRoot),
      durationMs: Date.now() - startedAt,
      exitCode,
      signal,
      stdout: truncatedStdout.text,
      stderr: truncatedStderr.text,
      outputLineLimit,
      outputTruncated: truncatedStdout.truncated || truncatedStderr.truncated,
      fileScope,
      note,
    };
  }

  private truncateLines(text: string, limit: number) {
    const lines = text.split(/\r?\n/);
    const trailingEmptyLine = lines.length > 0 && lines[lines.length - 1] === '';
    const contentLines = trailingEmptyLine ? lines.slice(0, -1) : lines;
    if (contentLines.length <= limit) {
      return { text, truncated: false };
    }
    return {
      text: `${contentLines.slice(0, limit).join('\n')}\n[truncated ${contentLines.length - limit} line(s)]\n`,
      truncated: true,
    };
  }

  private isExecFileError(error: unknown): error is NodeJS.ErrnoException & {
    stdout?: string | Buffer;
    stderr?: string | Buffer;
    signal?: NodeJS.Signals;
  } {
    return error instanceof Error && ('code' in error || 'stdout' in error || 'stderr' in error);
  }
}
