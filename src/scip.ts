import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import ts from 'typescript';

import {
  ARTIFACT_ROOT,
  TARGET_REPO_ROOT,
  TOOL_ROOT,
  discoverProjectConfigs,
  displayAnalysisTsconfigPath,
  resolveAnalysisTsconfigPath,
  type ProjectConfig,
  type ProjectName,
} from './projects.js';
import { SOURCE_EXTENSIONS, SOURCE_SKIP_DIRECTORIES, isExcludedSourceFile, type WorkspaceScope } from './workspace-scope.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const { scip } = require('@sourcegraph/scip-typescript/dist/src/scip.js') as {
  scip: {
    Index: {
      deserializeBinary(bytes: Uint8Array): { documents?: unknown[] };
    };
  };
};

export const SCIP_TYPESCRIPT_VERSION = '0.4.0';
export const SCIP_COVERAGE_SKIP_DIRS = SOURCE_SKIP_DIRECTORIES;
export const SCIP_COVERAGE_FILE_EXTENSIONS = SOURCE_EXTENSIONS;
export const DEFAULT_SCIP_INDEX_PATH = path.join(ARTIFACT_ROOT, 'index.scip');
export const DEFAULT_SCIP_METADATA_PATH = path.join(ARTIFACT_ROOT, 'index.scip.json');
export const DEFAULT_SCIP_GENERATIONS_DIR = path.join(ARTIFACT_ROOT, 'generations');
export const DEFAULT_SCIP_REFRESH_LOCK_PATH = path.join(ARTIFACT_ROOT, 'refresh.lock');
export const DEFAULT_SCIP_PUBLISH_LOCK_PATH = path.join(ARTIFACT_ROOT, 'publish.lock');
export const SCIP_REFRESH_LOCK_STALE_MS = 30 * 60 * 1000;
const FACT_SAMPLE_LIMIT = 50;
const LOCK_RETRY_MS = 250;

const refreshFlights = new Map<string, Promise<ScipGenerateResult>>();

export function isScipCoverageExcludedFile(repoRelativePath: string, repoRoot = TARGET_REPO_ROOT) {
  return isExcludedSourceFile(repoRoot, repoRelativePath);
}

export interface ScipManagerOptions {
  repoRoot?: string;
}

export interface ScipGenerateOptions {
  outputPath?: string;
  metadataPath?: string;
}

export type ScipRefreshTrigger = 'manual' | 'scheduled' | 'verify';

export interface ScipRefreshOptions extends ScipGenerateOptions {
  trigger: ScipRefreshTrigger;
  publish: boolean;
}

export interface ScipWorkspaceFile {
  file: string;
  mtime: string;
  mtimeMs: number;
}

export interface ScipWorkspaceFreshness {
  checkedFiles: number;
  tsFilesNewerThanIndex: number;
  tsFilesNewerThanIndexSample: Array<Omit<ScipWorkspaceFile, 'mtimeMs'>>;
  newestFile: Omit<ScipWorkspaceFile, 'mtimeMs'> | null;
}

export interface ScipProjectManifestEntry {
  name: ProjectName;
  analysisTsconfigPath: string;
  coverageRoot: string;
  packageFilter: string;
}

export interface ScipGeneratorFacts {
  scipTypescriptVersion: string;
  typescriptVersion: string;
  command: string[];
}

export interface ScipMetadata {
  schema: 'petask.scip-index.fact-ledger.v2';
  generatedAt: string;
  generationId: string | null;
  trigger: ScipRefreshTrigger | null;
  publishedAt: string | null;
  indexSha256: string | null;
  gitHead: string | null;
  indexPath: string;
  indexBytes: number;
  generator: ScipGeneratorFacts;
  projectManifest: readonly ScipProjectManifestEntry[];
  coverageRoots: readonly string[];
  scopeFingerprint: string;
  eligibleFiles: readonly string[];
}

export interface ScipIndexFacts {
  exists: boolean;
  generatedAt: string | null;
  mtime: string | null;
  bytes: number;
  path: string;
  metadataPath: string;
  metadataSchema: string | null;
}

export interface ScipGitFacts {
  indexedHead: string | null;
  currentHead: string | null;
  commitsSinceIndex: number | null;
  changedFilesSinceIndex: number | null;
  changedFilesSinceIndexSample: string[];
  changedTsFilesSinceIndex: number | null;
  changedTsFilesSinceIndexSample: string[];
  workingTreeChangedFiles: number;
  workingTreeChangedFilesSample: string[];
  workingTreeChangedTsFiles: number;
  workingTreeChangedTsFilesSample: string[];
}

export interface ScipProjectManifestFieldDiff {
  name: ProjectName;
  indexed: string;
  current: string;
}

export interface ScipProjectManifestDiff {
  missingFromIndex: ScipProjectManifestEntry[];
  extraInIndex: ScipProjectManifestEntry[];
  changedAnalysisTsconfigPath: ScipProjectManifestFieldDiff[];
  changedCoverageRoot: ScipProjectManifestFieldDiff[];
  changedPackageFilter: ScipProjectManifestFieldDiff[];
}

export interface ScipWorkspaceIndexFacts {
  currentTime: string;
  index: ScipIndexFacts;
  generator: ScipGeneratorFacts | null;
  git: ScipGitFacts;
  indexedProjectManifest: readonly ScipProjectManifestEntry[] | null;
  currentProjectManifest: readonly ScipProjectManifestEntry[];
  projectManifestDiff: ScipProjectManifestDiff;
  coverageRoots: readonly string[];
  currentScopeFingerprint: string;
  indexedScopeFingerprint: string | null;
  scopeFresh: boolean;
  workspaceFreshness: ScipWorkspaceFreshness | null;
  metadata: ScipMetadata | null;
}

export interface ScipGenerateResult {
  ok: true;
  generationId: string;
  trigger: ScipRefreshTrigger;
  published: boolean;
  indexPath: string;
  metadataPath: string;
  indexBytes: number;
  indexSha256: string;
  durationMs: number;
  metadata: ScipMetadata;
  command: string[];
  stdout: string;
  stderr: string;
}

export function currentScipProjectManifest(repoRoot = TARGET_REPO_ROOT): readonly ScipProjectManifestEntry[] {
  const { projects } = discoverProjectConfigs(repoRoot);
  return projects.map((project) => ({
    name: project.name,
    analysisTsconfigPath: displayAnalysisTsconfigPath(project, repoRoot),
    coverageRoot: project.coverageRoot,
    packageFilter: project.packageFilter,
  }));
}

export class ScipIndexManager {
  private readonly repoRoot: string;

  constructor(options: ScipManagerOptions = {}) {
    this.repoRoot = path.resolve(options.repoRoot ?? TARGET_REPO_ROOT);
  }

  async generate(options: ScipGenerateOptions = {}): Promise<ScipGenerateResult> {
    return this.refresh({
      ...options,
      trigger: 'manual',
      publish: true,
    });
  }

  async verify(): Promise<ScipGenerateResult & { temporary: true }> {
    const result = await this.refresh({
      trigger: 'verify',
      publish: false,
    });
    return {
      ...result,
      temporary: true,
    };
  }

  async refresh(options: ScipRefreshOptions): Promise<ScipGenerateResult> {
    const outputPath = this.resolveRepoPath(options.outputPath ?? DEFAULT_SCIP_INDEX_PATH);
    const metadataPath = this.resolveRepoPath(options.metadataPath ?? DEFAULT_SCIP_METADATA_PATH);
    const flightKey = `${this.repoRoot}:${this.toRepoRelative(outputPath)}:${this.toRepoRelative(metadataPath)}:${options.trigger}:${String(options.publish)}`;
    const existing = refreshFlights.get(flightKey);
    if (existing) return existing;

    const startedAt = Date.now();
    const blockingTrigger = options.publish ? await this.activeLockTrigger(DEFAULT_SCIP_REFRESH_LOCK_PATH) : null;
    if (options.publish && this.isPublishingTrigger(blockingTrigger)) {
      await this.waitForLockClear(DEFAULT_SCIP_REFRESH_LOCK_PATH);
      const published = await this.currentPublishedResult(options.trigger, startedAt, outputPath, metadataPath);
      if (published) return published;
    }

    const flight = this.withRefreshLock(options.trigger, outputPath, metadataPath, startedAt, options.publish, () =>
      this.runRefresh(options, outputPath, metadataPath),
    ).finally(() => {
      refreshFlights.delete(flightKey);
    });
    refreshFlights.set(flightKey, flight);
    return flight;
  }

  async workspaceIndexFacts(): Promise<ScipWorkspaceIndexFacts> {
    const indexPath = this.resolveRepoPath(DEFAULT_SCIP_INDEX_PATH);
    const metadataPath = this.resolveRepoPath(DEFAULT_SCIP_METADATA_PATH);
    const indexStat = await this.statOptional(indexPath);
    const metadata = await this.readMetadata(metadataPath);
    const currentGitHead = await this.gitHead();
    const discovered = discoverProjectConfigs(this.repoRoot);
    const workspaceFreshness = indexStat ? await this.workspaceFreshness(indexStat.mtimeMs, discovered.scope) : null;
    const indexedProjectManifest = metadata?.projectManifest ?? null;
    const currentProjectManifest = discovered.projects.map((project) => ({
      name: project.name,
      analysisTsconfigPath: displayAnalysisTsconfigPath(project, this.repoRoot),
      coverageRoot: project.coverageRoot,
      packageFilter: project.packageFilter,
    }));

    return {
      currentTime: new Date().toISOString(),
      index: {
        exists: Boolean(indexStat),
        generatedAt: metadata?.generatedAt ?? null,
        mtime: indexStat?.mtime.toISOString() ?? null,
        bytes: indexStat?.size ?? 0,
        path: this.toRepoRelative(indexPath),
        metadataPath: this.toRepoRelative(metadataPath),
        metadataSchema: metadata?.schema ?? null,
      },
      generator: metadata?.generator ?? null,
      git: await this.gitFacts(metadata?.gitHead ?? null, currentGitHead),
      indexedProjectManifest,
      currentProjectManifest,
      projectManifestDiff: this.projectManifestDiff(indexedProjectManifest ?? [], currentProjectManifest),
      coverageRoots: discovered.scope.coverageRoots,
      currentScopeFingerprint: discovered.scope.fingerprint,
      indexedScopeFingerprint: metadata?.scopeFingerprint ?? null,
      scopeFresh: metadata?.scopeFingerprint === discovered.scope.fingerprint,
      workspaceFreshness,
      metadata,
    };
  }

  private async runRefresh(options: ScipRefreshOptions, outputPath: string, metadataPath: string): Promise<ScipGenerateResult> {
    const discovered = discoverProjectConfigs(this.repoRoot);
    const generationId = randomUUID();
    const generationDir = this.resolveRepoPath(path.join(DEFAULT_SCIP_GENERATIONS_DIR, generationId));
    const generatedIndexPath = path.join(generationDir, 'index.scip');
    const startedAt = Date.now();
    await fs.mkdir(generationDir, { recursive: true });

    try {
      const command = this.scipCommand(generatedIndexPath, discovered.projects);
      const output = await this.run(command);
      const validation = await this.validateIndex(generatedIndexPath, discovered.scope);
      const currentScope = discoverProjectConfigs(this.repoRoot).scope;
      if (currentScope.fingerprint !== discovered.scope.fingerprint) {
        throw new Error('Target workspace changed during SCIP generation; refusing to publish a stale index.');
      }
      const metadata = await this.buildMetadata({
        indexPath: options.publish ? outputPath : generatedIndexPath,
        command,
        generationId,
        trigger: options.trigger,
        publishedAt: options.publish ? new Date().toISOString() : null,
        indexBytes: validation.indexBytes,
        indexSha256: validation.indexSha256,
        scope: discovered.scope,
        projects: discovered.projects,
      });

      if (options.publish) {
        await this.publishIndex({
          generatedIndexPath,
          outputPath,
          metadataPath,
          metadata,
          trigger: options.trigger,
          generationId,
        });
      } else {
        await fs.writeFile(path.join(generationDir, 'index.scip.json'), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
      }

      return {
        ok: true,
        generationId,
        trigger: options.trigger,
        published: options.publish,
        indexPath: this.toRepoRelative(options.publish ? outputPath : generatedIndexPath),
        metadataPath: this.toRepoRelative(options.publish ? metadataPath : path.join(generationDir, 'index.scip.json')),
        indexBytes: validation.indexBytes,
        indexSha256: validation.indexSha256,
        durationMs: Date.now() - startedAt,
        metadata,
        command,
        stdout: output.stdout,
        stderr: output.stderr,
      };
    } finally {
      await fs.rm(generationDir, { recursive: true, force: true });
    }
  }

  private async buildMetadata(input: {
    indexPath: string;
    command: string[];
    generationId: string;
    trigger: ScipRefreshTrigger;
    publishedAt: string | null;
    indexBytes: number;
    indexSha256: string;
    scope: WorkspaceScope;
    projects: readonly ProjectConfig[];
  }): Promise<ScipMetadata> {
    return {
      schema: 'petask.scip-index.fact-ledger.v2',
      generatedAt: new Date().toISOString(),
      generationId: input.generationId,
      trigger: input.trigger,
      publishedAt: input.publishedAt,
      indexSha256: input.indexSha256,
      gitHead: await this.gitHead(),
      indexPath: this.toRepoRelative(input.indexPath),
      indexBytes: input.indexBytes,
      generator: {
        scipTypescriptVersion: SCIP_TYPESCRIPT_VERSION,
        typescriptVersion: ts.version,
        command: input.command,
      },
      projectManifest: input.projects.map((project) => ({
        name: project.name,
        analysisTsconfigPath: displayAnalysisTsconfigPath(project, this.repoRoot),
        coverageRoot: project.coverageRoot,
        packageFilter: project.packageFilter,
      })),
      coverageRoots: input.scope.coverageRoots,
      scopeFingerprint: input.scope.fingerprint,
      eligibleFiles: input.scope.eligibleFiles,
    };
  }

  private async validateIndex(indexPath: string, scope: WorkspaceScope) {
    const indexBytes = await fs.readFile(indexPath);
    if (indexBytes.length <= 0) {
      throw new Error(`SCIP index was generated but is empty: ${this.toRepoRelative(indexPath)}`);
    }

    const index = scip.Index.deserializeBinary(indexBytes);
    if (!Array.isArray(index.documents) || index.documents.length === 0) {
      throw new Error(`SCIP index contains no documents: ${this.toRepoRelative(indexPath)}`);
    }

    const documents = new Set(
      index.documents
        .map((document) => String((document as { relative_path?: unknown }).relative_path ?? ''))
        .map((file) => this.toRepoRelative(path.isAbsolute(file) ? file : path.join(this.repoRoot, file)))
        .filter(Boolean),
    );
    const missing = scope.eligibleFiles.filter((file) => !documents.has(file));
    if (missing.length > 0) {
      throw new Error(`SCIP index is incomplete for the discovered workspace: ${missing.length} files missing. Sample: ${missing.slice(0, 20).join(', ')}`);
    }

    return {
      indexBytes: indexBytes.length,
      indexSha256: createHash('sha256').update(indexBytes).digest('hex'),
    };
  }

  private async publishIndex(input: {
    generatedIndexPath: string;
    outputPath: string;
    metadataPath: string;
    metadata: ScipMetadata;
    trigger: ScipRefreshTrigger;
    generationId: string;
  }) {
    await this.withFileLock(DEFAULT_SCIP_PUBLISH_LOCK_PATH, input.trigger, async () => {
      await fs.mkdir(path.dirname(input.outputPath), { recursive: true });
      await fs.mkdir(path.dirname(input.metadataPath), { recursive: true });

      const indexTempPath = path.join(path.dirname(input.outputPath), `${path.basename(input.outputPath)}.${input.generationId}.tmp`);
      const metadataTempPath = path.join(path.dirname(input.metadataPath), `${path.basename(input.metadataPath)}.${input.generationId}.tmp`);

      try {
        await fs.copyFile(input.generatedIndexPath, indexTempPath);
        await fs.writeFile(metadataTempPath, `${JSON.stringify(input.metadata, null, 2)}\n`, 'utf8');
        await fs.rename(indexTempPath, input.outputPath);
        await fs.rename(metadataTempPath, input.metadataPath);
      } finally {
        await Promise.all([
          fs.rm(indexTempPath, { force: true }).catch(() => undefined),
          fs.rm(metadataTempPath, { force: true }).catch(() => undefined),
        ]);
      }
    });
  }

  private scipCommand(outputPath: string, projects: readonly ProjectConfig[]) {
    const projectPaths = projects.map((project) => resolveAnalysisTsconfigPath(project, this.repoRoot));
    return [
      '--dir',
      TOOL_ROOT,
      'exec',
      'scip-typescript',
      'index',
      '--cwd',
      this.repoRoot,
      ...projectPaths,
      '--output',
      outputPath,
      '--no-progress-bar',
    ];
  }

  private async run(args: string[]) {
    try {
      return await execFileAsync('pnpm', args, {
        cwd: TOOL_ROOT,
        maxBuffer: 1024 * 1024 * 20,
      });
    } catch (error) {
      if (error instanceof Error && 'stdout' in error && 'stderr' in error) {
        const detail = error as Error & { stdout?: string; stderr?: string };
        throw new Error(`SCIP generation failed: ${detail.message}\nstdout:\n${detail.stdout ?? ''}\nstderr:\n${detail.stderr ?? ''}`);
      }
      throw error;
    }
  }

  private async gitHead() {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: this.repoRoot });
      return stdout.trim();
    } catch {
      return null;
    }
  }

  private async gitFacts(indexedHead: string | null, currentHead: string | null): Promise<ScipGitFacts> {
    const changedFiles = indexedHead && currentHead ? await this.gitChangedFiles(indexedHead, currentHead) : null;
    const commitsSinceIndex = indexedHead && currentHead ? await this.gitCommitCount(indexedHead, currentHead) : null;
    const changedTsFiles = changedFiles?.filter((file) => this.isTsFile(file)) ?? null;
    const workingTreeFiles = await this.gitWorkingTreeFiles();
    const workingTreeTsFiles = workingTreeFiles.filter((file) => this.isTsFile(file));

    return {
      indexedHead,
      currentHead,
      commitsSinceIndex,
      changedFilesSinceIndex: changedFiles?.length ?? null,
      changedFilesSinceIndexSample: changedFiles?.slice(0, FACT_SAMPLE_LIMIT) ?? [],
      changedTsFilesSinceIndex: changedTsFiles?.length ?? null,
      changedTsFilesSinceIndexSample: changedTsFiles?.slice(0, FACT_SAMPLE_LIMIT) ?? [],
      workingTreeChangedFiles: workingTreeFiles.length,
      workingTreeChangedFilesSample: workingTreeFiles.slice(0, FACT_SAMPLE_LIMIT),
      workingTreeChangedTsFiles: workingTreeTsFiles.length,
      workingTreeChangedTsFilesSample: workingTreeTsFiles.slice(0, FACT_SAMPLE_LIMIT),
    };
  }

  private async gitCommitCount(from: string, to: string) {
    try {
      const { stdout } = await execFileAsync('git', ['rev-list', '--count', `${from}..${to}`], { cwd: this.repoRoot });
      const parsed = Number(stdout.trim());
      return Number.isInteger(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private async gitChangedFiles(from: string, to: string) {
    try {
      const { stdout } = await execFileAsync('git', ['diff', '--name-only', `${from}..${to}`], { cwd: this.repoRoot });
      return stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .sort((left, right) => left.localeCompare(right));
    } catch {
      return null;
    }
  }

  private async gitWorkingTreeFiles() {
    try {
      const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: this.repoRoot });
      return stdout
        .split('\n')
        .map((line) => line.slice(3).trim())
        .filter(Boolean)
        .map((file) => file.split(' -> ').at(-1) ?? file)
        .sort((left, right) => left.localeCompare(right));
    } catch {
      return [];
    }
  }

  private async readMetadata(metadataPath: string) {
    try {
      const text = await fs.readFile(metadataPath, 'utf8');
      const parsed = JSON.parse(text) as unknown;
      return this.isScipMetadata(parsed) ? this.normalizeMetadata(parsed) : null;
    } catch {
      return null;
    }
  }

  private isScipMetadata(value: unknown): value is ScipMetadata {
    return Boolean(
      value &&
        typeof value === 'object' &&
        'schema' in value &&
        value.schema === 'petask.scip-index.fact-ledger.v2' &&
        'generator' in value &&
        'projectManifest' in value &&
        Array.isArray(value.projectManifest) &&
        'scopeFingerprint' in value &&
        typeof value.scopeFingerprint === 'string' &&
        'eligibleFiles' in value &&
        Array.isArray(value.eligibleFiles),
    );
  }

  private normalizeMetadata(value: ScipMetadata): ScipMetadata {
    return {
      ...value,
      generationId: typeof value.generationId === 'string' ? value.generationId : null,
      trigger: value.trigger === 'manual' || value.trigger === 'scheduled' || value.trigger === 'verify' ? value.trigger : null,
      publishedAt: typeof value.publishedAt === 'string' ? value.publishedAt : null,
      indexSha256: typeof value.indexSha256 === 'string' ? value.indexSha256 : null,
    };
  }

  private projectManifestDiff(
    indexedProjectManifest: readonly ScipProjectManifestEntry[],
    currentProjectManifest: readonly ScipProjectManifestEntry[],
  ): ScipProjectManifestDiff {
    const indexedByName = new Map(indexedProjectManifest.map((project) => [project.name, project]));
    const currentByName = new Map(currentProjectManifest.map((project) => [project.name, project]));
    const sharedNames = [...currentByName.keys()].filter((name) => indexedByName.has(name)).sort((left, right) => left.localeCompare(right));

    return {
      missingFromIndex: currentProjectManifest.filter((project) => !indexedByName.has(project.name)),
      extraInIndex: indexedProjectManifest.filter((project) => !currentByName.has(project.name)),
      changedAnalysisTsconfigPath: this.fieldDiff(sharedNames, indexedByName, currentByName, 'analysisTsconfigPath'),
      changedCoverageRoot: this.fieldDiff(sharedNames, indexedByName, currentByName, 'coverageRoot'),
      changedPackageFilter: this.fieldDiff(sharedNames, indexedByName, currentByName, 'packageFilter'),
    };
  }

  private fieldDiff(
    names: ProjectName[],
    indexedByName: Map<ProjectName, ScipProjectManifestEntry>,
    currentByName: Map<ProjectName, ScipProjectManifestEntry>,
    field: 'analysisTsconfigPath' | 'coverageRoot' | 'packageFilter',
  ): ScipProjectManifestFieldDiff[] {
    return names.flatMap((name) => {
      const indexed = indexedByName.get(name);
      const current = currentByName.get(name);
      if (!indexed || !current || indexed[field] === current[field]) return [];
      return [{ name, indexed: indexed[field], current: current[field] }];
    });
  }

  private isTsFile(file: string) {
    return /\.(ts|tsx)$/.test(file);
  }

  private async statOptional(filePath: string) {
    try {
      return await fs.stat(filePath);
    } catch {
      return null;
    }
  }

  private async withFileLock<T>(lockPath: string, trigger: ScipRefreshTrigger, callback: () => Promise<T>): Promise<T> {
    const absoluteLockPath = this.resolveRepoPath(lockPath);
    await fs.mkdir(path.dirname(absoluteLockPath), { recursive: true });

    let lockHandle: fs.FileHandle | null = null;
    while (!lockHandle) {
      try {
        lockHandle = await fs.open(absoluteLockPath, 'wx');
        await lockHandle.writeFile(
          `${JSON.stringify(
            {
              pid: process.pid,
              trigger,
              startedAt: new Date().toISOString(),
            },
            null,
            2,
          )}\n`,
          'utf8',
        );
      } catch (error) {
        if (!this.isFileExistsError(error)) throw error;
        if (await this.lockIsStale(absoluteLockPath)) {
          await fs.rm(absoluteLockPath, { force: true });
          continue;
        }
        await this.sleep(LOCK_RETRY_MS);
      }
    }

    try {
      return await callback();
    } finally {
      await lockHandle.close().catch(() => undefined);
      await fs.rm(absoluteLockPath, { force: true }).catch(() => undefined);
    }
  }

  private async withRefreshLock(
    trigger: ScipRefreshTrigger,
    outputPath: string,
    metadataPath: string,
    startedAt: number,
    publish: boolean,
    callback: () => Promise<ScipGenerateResult>,
  ): Promise<ScipGenerateResult> {
    const absoluteLockPath = this.resolveRepoPath(DEFAULT_SCIP_REFRESH_LOCK_PATH);
    await fs.mkdir(path.dirname(absoluteLockPath), { recursive: true });

    let lockHandle: fs.FileHandle | null = null;
    while (!lockHandle) {
      try {
        lockHandle = await fs.open(absoluteLockPath, 'wx');
        await lockHandle.writeFile(
          `${JSON.stringify(
            {
              pid: process.pid,
              trigger,
              startedAt: new Date().toISOString(),
            },
            null,
            2,
          )}\n`,
          'utf8',
        );
      } catch (error) {
        if (!this.isFileExistsError(error)) throw error;
        if (await this.lockIsStale(absoluteLockPath)) {
          await fs.rm(absoluteLockPath, { force: true });
          continue;
        }
        const blockingTrigger = await this.activeLockTrigger(DEFAULT_SCIP_REFRESH_LOCK_PATH);
        await this.waitForLockClear(DEFAULT_SCIP_REFRESH_LOCK_PATH);
        if (publish && this.isPublishingTrigger(blockingTrigger)) {
          const published = await this.currentPublishedResult(trigger, startedAt, outputPath, metadataPath);
          if (published) return published;
        }
      }
    }

    try {
      return await callback();
    } finally {
      await lockHandle.close().catch(() => undefined);
      await fs.rm(absoluteLockPath, { force: true }).catch(() => undefined);
    }
  }

  private async lockIsStale(lockPath: string) {
    const stat = await this.statOptional(lockPath);
    if (!stat) return true;
    if (Date.now() - stat.mtimeMs > SCIP_REFRESH_LOCK_STALE_MS) return true;

    try {
      const text = await fs.readFile(lockPath, 'utf8');
      const parsed = JSON.parse(text) as { pid?: unknown };
      if (typeof parsed.pid !== 'number' || parsed.pid <= 0) return false;
      return !this.pidIsRunning(parsed.pid);
    } catch {
      return false;
    }
  }

  private async lockIsActive(lockPath: string) {
    const absoluteLockPath = this.resolveRepoPath(lockPath);
    const stat = await this.statOptional(absoluteLockPath);
    if (!stat) return false;
    return !(await this.lockIsStale(absoluteLockPath));
  }

  private async activeLockTrigger(lockPath: string): Promise<ScipRefreshTrigger | null> {
    const absoluteLockPath = this.resolveRepoPath(lockPath);
    if (!(await this.lockIsActive(lockPath))) return null;

    try {
      const parsed = JSON.parse(await fs.readFile(absoluteLockPath, 'utf8')) as { trigger?: unknown };
      return this.normalizeTrigger(parsed.trigger);
    } catch {
      return null;
    }
  }

  private normalizeTrigger(value: unknown): ScipRefreshTrigger | null {
    return value === 'manual' || value === 'scheduled' || value === 'verify' ? value : null;
  }

  private isPublishingTrigger(trigger: ScipRefreshTrigger | null) {
    return trigger === 'manual' || trigger === 'scheduled';
  }

  private async waitForLockClear(lockPath: string) {
    while (await this.lockIsActive(lockPath)) {
      await this.sleep(LOCK_RETRY_MS);
    }
  }

  private async currentPublishedResult(trigger: ScipRefreshTrigger, startedAt: number, outputPath: string, metadataPath: string): Promise<ScipGenerateResult | null> {
    const [stat, metadata] = await Promise.all([this.statOptional(outputPath), this.readMetadata(metadataPath)]);
    if (!stat || !metadata || !metadata.generationId || !metadata.indexSha256) return null;
    if (metadata.indexBytes !== stat.size) return null;
    if (metadata.scopeFingerprint !== discoverProjectConfigs(this.repoRoot).scope.fingerprint) return null;

    return {
      ok: true,
      generationId: metadata.generationId,
      trigger: metadata.trigger ?? trigger,
      published: true,
      indexPath: this.toRepoRelative(outputPath),
      metadataPath: this.toRepoRelative(metadataPath),
      indexBytes: stat.size,
      indexSha256: metadata.indexSha256,
      durationMs: Date.now() - startedAt,
      metadata,
      command: metadata.generator.command,
      stdout: '',
      stderr: '',
    };
  }

  private pidIsRunning(pid: number) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return Boolean(error && typeof error === 'object' && 'code' in error && error.code !== 'ESRCH');
    }
  }

  private isFileExistsError(error: unknown) {
    return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST');
  }

  private sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async workspaceFreshness(indexMtimeMs: number, scope: WorkspaceScope): Promise<ScipWorkspaceFreshness> {
    const files = scope.eligibleFiles.map((file) => ({ absolutePath: path.join(this.repoRoot, file) }));
    let newest: { file: string; mtime: string; mtimeMs: number } | null = null;
    const newer: Array<{ file: string; mtime: string; mtimeMs: number }> = [];

    for (const file of files) {
      const stat = await this.statOptional(file.absolutePath);
      if (!stat) continue;
      const record = {
        file: this.toRepoRelative(file.absolutePath),
        mtime: stat.mtime.toISOString(),
        mtimeMs: stat.mtimeMs,
      };
      if (!newest || record.mtimeMs > newest.mtimeMs) newest = record;
      if (record.mtimeMs > indexMtimeMs) newer.push(record);
    }

    newer.sort((left, right) => right.mtimeMs - left.mtimeMs || left.file.localeCompare(right.file));

    return {
      checkedFiles: files.length,
      tsFilesNewerThanIndex: newer.length,
      tsFilesNewerThanIndexSample: newer.slice(0, 20).map(({ file, mtime }) => ({ file, mtime })),
      newestFile: newest ? { file: newest.file, mtime: newest.mtime } : null,
    };
  }

  private resolveRepoPath(inputPath: string) {
    const resolved = path.resolve(this.repoRoot, inputPath);
    const relative = path.relative(this.repoRoot, resolved);
    if ((relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) && !this.isInsideToolRoot(resolved)) {
      throw new Error(`Path is outside repo root: ${inputPath}`);
    }
    return resolved;
  }

  private toRepoRelative(inputPath: string) {
    const resolved = path.resolve(inputPath);
    if (this.isInsideToolRoot(resolved)) return path.relative(TOOL_ROOT, resolved) || '.';
    return path.relative(this.repoRoot, resolved) || '.';
  }

  private isInsideToolRoot(inputPath: string) {
    const relative = path.relative(TOOL_ROOT, path.resolve(inputPath));
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  }
}
