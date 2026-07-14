import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;
export const SOURCE_SKIP_DIRECTORIES = [
  'node_modules',
  'dist',
  'build',
  '.next',
  '.expo',
  '.cache',
  'coverage',
  'generated',
  'ios',
  'android',
  '.xiaokeer',
] as const;
const EXACT_EXCLUDED_FILES = new Set(['apps/mobile/expo-env.d.ts']);
const SHADOW_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  '.js': ['.ts', '.tsx', '.mts', '.cts'],
  '.jsx': ['.tsx', '.ts'],
  '.mjs': ['.mts', '.ts', '.tsx'],
  '.cjs': ['.cts', '.ts', '.tsx'],
};

interface PnpmWorkspaceEntry {
  name?: unknown;
  path?: unknown;
}

interface PackageJson {
  name?: unknown;
  scripts?: unknown;
}

export interface WorkspaceProject {
  name: string;
  packageName: string;
  packagePath: string;
  sourceConfigPath: string | null;
  eligibleFiles: readonly string[];
  authorityCommand: readonly string[];
}

export interface WorkspaceScope {
  repoRoot: string;
  fingerprint: string;
  projects: readonly WorkspaceProject[];
  coverageRoots: readonly string[];
  eligibleFiles: readonly string[];
  factFiles: readonly string[];
}

export function discoverWorkspaceScope(repoRoot: string): WorkspaceScope {
  const root = fs.realpathSync(path.resolve(repoRoot));
  const workspaceFile = path.join(root, 'pnpm-workspace.yaml');
  if (!fs.statSync(workspaceFile).isFile()) throw new Error(`Missing pnpm workspace definition: ${workspaceFile}`);

  const entries = readPnpmWorkspace(root);
  const seenPaths = new Set<string>();
  const seenNames = new Set<string>();
  const projects: WorkspaceProject[] = [];
  const factFiles = new Set<string>(['package.json', 'pnpm-workspace.yaml']);
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) factFiles.add('pnpm-lock.yaml');
  for (const configFile of listWorkspaceConfigFiles(root)) factFiles.add(configFile);

  for (const entry of entries) {
    if (typeof entry.path !== 'string') throw new Error('pnpm workspace entry is missing a string path');
    const absolutePackagePath = fs.realpathSync(path.resolve(entry.path));
    const packagePath = repoRelative(root, absolutePackagePath);
    if (packagePath === '.') continue;
    if (isHarmonyPath(packagePath)) continue;
    if (seenPaths.has(packagePath)) throw new Error(`Duplicate pnpm workspace path: ${packagePath}`);
    seenPaths.add(packagePath);

    const packageJsonPath = path.join(absolutePackagePath, 'package.json');
    const packageJson = readJsonObject<PackageJson>(packageJsonPath);
    if (typeof packageJson.name !== 'string' || packageJson.name.trim() === '') {
      throw new Error(`Workspace package must declare a non-empty name: ${toPosix(path.relative(root, packageJsonPath))}`);
    }

    const eligibleFiles = listEligibleFiles(root, absolutePackagePath);
    if (eligibleFiles.length === 0) continue;
    const sourceConfigPath = chooseSourceConfig(root, absolutePackagePath);
    const configClosure = validateSourceConfig(root, sourceConfigPath);
    const name = analysisProjectName(packageJson.name, packagePath);
    if (seenNames.has(name)) throw new Error(`Duplicate analysis project name "${name}" derived from workspace packages`);
    seenNames.add(name);

    factFiles.add(`${packagePath}/package.json`);
    factFiles.add(sourceConfigPath);
    for (const configFile of configClosure) factFiles.add(configFile);
    for (const configFile of listConfigFiles(root, absolutePackagePath)) factFiles.add(configFile);
    projects.push({
      name,
      packageName: packageJson.name,
      packagePath,
      sourceConfigPath,
      eligibleFiles,
      authorityCommand: authorityCommand(packageJson, packageJson.name),
    });
  }

  const rootScripts = listEligibleFiles(root, path.join(root, 'scripts'));
  if (rootScripts.length > 0) {
    if (seenNames.has('workspace-scripts')) throw new Error('Workspace package name collides with reserved root analysis project "workspace-scripts"');
    const rootPackage = readJsonObject<PackageJson>(path.join(root, 'package.json'));
    projects.push({
      name: 'workspace-scripts',
      packageName: typeof rootPackage.name === 'string' ? rootPackage.name : 'workspace',
      packagePath: 'scripts',
      sourceConfigPath: null,
      eligibleFiles: rootScripts,
      authorityCommand: ['pnpm', 'typecheck'],
    });
  }

  projects.sort((left, right) => left.packagePath.localeCompare(right.packagePath));
  const eligibleFiles = [...new Set(projects.flatMap((project) => project.eligibleFiles))].sort((left, right) => left.localeCompare(right));
  const sortedFactFiles = [...factFiles].sort((left, right) => left.localeCompare(right));
  const fingerprint = scopeFingerprint(root, projects, eligibleFiles, sortedFactFiles);

  return {
    repoRoot: root,
    fingerprint,
    projects,
    coverageRoots: projects.map((project) => project.packagePath),
    eligibleFiles,
    factFiles: sortedFactFiles,
  };
}

function readPnpmWorkspace(repoRoot: string): PnpmWorkspaceEntry[] {
  let stdout: string;
  try {
    stdout = execFileSync('pnpm', ['ls', '-r', '--depth', '-1', '--json'], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = error as Error & { stderr?: string };
    throw new Error(`Unable to discover pnpm workspace: ${detail.message}${detail.stderr ? `\n${detail.stderr}` : ''}`);
  }
  const parsed = JSON.parse(stdout) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('pnpm workspace discovery returned no projects');
  return parsed as PnpmWorkspaceEntry[];
}

function chooseSourceConfig(repoRoot: string, packageRoot: string) {
  const tsconfig = path.join(packageRoot, 'tsconfig.json');
  const jsconfig = path.join(packageRoot, 'jsconfig.json');
  const hasTsconfig = fs.existsSync(tsconfig);
  const hasJsconfig = fs.existsSync(jsconfig);
  if (hasTsconfig && hasJsconfig) {
    throw new Error(`Workspace has ambiguous TypeScript configuration: ${repoRelative(repoRoot, packageRoot)}`);
  }
  if (!hasTsconfig && !hasJsconfig) {
    throw new Error(`Workspace contains TypeScript/JavaScript sources but no tsconfig.json or jsconfig.json: ${repoRelative(repoRoot, packageRoot)}`);
  }
  return repoRelative(repoRoot, hasTsconfig ? tsconfig : jsconfig);
}

function validateSourceConfig(repoRoot: string, configPath: string) {
  const absolutePath = path.join(repoRoot, configPath);
  const loaded = ts.readConfigFile(absolutePath, ts.sys.readFile);
  if (loaded.error) throw new Error(formatDiagnostic(loaded.error, configPath));
  const parsed = ts.parseJsonConfigFileContent(loaded.config, ts.sys, path.dirname(absolutePath), undefined, absolutePath);
  const fatal = parsed.errors.filter((diagnostic) => diagnostic.code !== 18003);
  if (fatal.length > 0) throw new Error(fatal.map((diagnostic) => formatDiagnostic(diagnostic, configPath)).join('\n'));
  const closure = new Set<string>([configPath]);
  for (const reference of parsed.projectReferences ?? []) {
    const referenceConfig = ts.resolveProjectReferencePath(reference);
    if (isInside(repoRoot, referenceConfig)) closure.add(repoRelative(repoRoot, referenceConfig));
  }
  return [...closure];
}

function listWorkspaceConfigFiles(repoRoot: string) {
  const files: string[] = [];
  walk(repoRoot);
  return files.sort((left, right) => left.localeCompare(right));

  function walk(currentPath: string) {
    for (const entry of fs.readdirSync(currentPath, { withFileTypes: true })) {
      const absolutePath = path.join(currentPath, entry.name);
      const relativePath = repoRelative(repoRoot, absolutePath);
      if (isHarmonyPath(relativePath)) continue;
      if (entry.isDirectory()) {
        if ((SOURCE_SKIP_DIRECTORIES as readonly string[]).includes(entry.name)) continue;
        walk(absolutePath);
      } else if (entry.isFile() && /^(?:ts|js)config(?:\.[^.]+)?\.json$/.test(entry.name)) {
        files.push(relativePath);
      }
    }
  }
}

function listConfigFiles(repoRoot: string, packageRoot: string) {
  return fs
    .readdirSync(packageRoot, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^(?:ts|js)config(?:\.[^.]+)?\.json$/.test(entry.name))
    .map((entry) => repoRelative(repoRoot, path.join(packageRoot, entry.name)))
    .sort((left, right) => left.localeCompare(right));
}

function listEligibleFiles(repoRoot: string, sourceRoot: string) {
  const files: string[] = [];
  if (!fs.existsSync(sourceRoot)) return files;
  walk(sourceRoot);
  return files.sort((left, right) => left.localeCompare(right));

  function walk(currentPath: string) {
    for (const entry of fs.readdirSync(currentPath, { withFileTypes: true })) {
      const absolutePath = path.join(currentPath, entry.name);
      const relativePath = repoRelative(repoRoot, absolutePath);
      if (isHarmonyPath(relativePath)) continue;
      if (entry.isDirectory()) {
        if ((SOURCE_SKIP_DIRECTORIES as readonly string[]).includes(entry.name)) continue;
        walk(absolutePath);
        continue;
      }
      if (!entry.isFile() || !(SOURCE_EXTENSIONS as readonly string[]).includes(path.extname(entry.name))) continue;
      if (isExcludedSourceFile(repoRoot, relativePath)) continue;
      files.push(relativePath);
    }
  }
}

export function isExcludedSourceFile(repoRoot: string, repoRelativePath: string) {
  const normalized = toPosix(repoRelativePath);
  if (EXACT_EXCLUDED_FILES.has(normalized) || isHarmonyPath(normalized)) return true;
  const extension = path.posix.extname(normalized);
  const shadows = SHADOW_EXTENSIONS[extension];
  if (!shadows) return false;
  const stem = normalized.slice(0, -extension.length);
  return shadows.some((shadow) => fs.existsSync(path.join(repoRoot, `${stem}${shadow}`)));
}

function authorityCommand(packageJson: PackageJson, packageName: string): readonly string[] {
  const scripts = packageJson.scripts;
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) {
    throw new Error(`Workspace package ${packageName} has sources but no scripts object`);
  }
  if ('typecheck' in scripts && typeof scripts.typecheck === 'string') return ['pnpm', '--filter', packageName, 'typecheck'];
  if ('build' in scripts && typeof scripts.build === 'string') return ['pnpm', '--filter', packageName, 'build'];
  throw new Error(`Workspace package ${packageName} must declare a typecheck or build authority script`);
}

function analysisProjectName(packageName: string, packagePath: string) {
  const candidate = packageName.includes('/') ? packageName.slice(packageName.lastIndexOf('/') + 1) : packageName;
  const normalized = candidate.trim();
  if (!normalized || normalized === 'workspace-scripts') {
    throw new Error(`Unable to derive analysis project name from ${packageName} at ${packagePath}`);
  }
  return normalized;
}

function scopeFingerprint(repoRoot: string, projects: readonly WorkspaceProject[], eligibleFiles: readonly string[], factFiles: readonly string[]) {
  const hash = createHash('sha256');
  hash.update('petask-code-intel-worktree-scope-v1\0');
  hash.update(JSON.stringify(projects.map(({ name, packageName, packagePath, sourceConfigPath, authorityCommand }) => ({ name, packageName, packagePath, sourceConfigPath, authorityCommand }))));
  for (const file of [...new Set([...factFiles, ...eligibleFiles])].sort((left, right) => left.localeCompare(right))) {
    hash.update('\0');
    hash.update(file);
    hash.update('\0');
    hash.update(fs.readFileSync(path.join(repoRoot, file)));
  }
  return hash.digest('hex');
}

function readJsonObject<T extends object>(filePath: string): T {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Expected JSON object: ${filePath}`);
  return parsed as T;
}

function formatDiagnostic(diagnostic: ts.Diagnostic, configPath: string) {
  return `${configPath}: TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`;
}

function repoRelative(repoRoot: string, absolutePath: string) {
  const relative = path.relative(repoRoot, path.resolve(absolutePath));
  if (relative === '') return '.';
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Workspace path escapes target root: ${absolutePath}`);
  return toPosix(relative);
}

function isHarmonyPath(relativePath: string) {
  const normalized = toPosix(relativePath);
  return normalized === 'apps/harmony' || normalized.startsWith('apps/harmony/');
}

function isInside(root: string, candidate: string) {
  const relative = path.relative(root, path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function toPosix(value: string) {
  return value.split(path.sep).join('/');
}
