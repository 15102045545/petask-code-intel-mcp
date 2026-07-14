import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { discoverWorkspaceScope, type WorkspaceScope } from './workspace-scope.js';

export type ProjectName = string;

export interface ProjectConfig {
  name: ProjectName;
  authorityCommand: readonly string[];
  packageFilter: string;
  coverageRoot: string;
  sourceConfigPath: string | null;
  eligibleFiles: readonly string[];
}

const packageSourceDir = path.dirname(fileURLToPath(import.meta.url));

export const TOOL_ROOT = path.resolve(packageSourceDir, '..');
export const DEFAULT_TARGET_REPO_ROOT = path.resolve(TOOL_ROOT, '..', 'petaskApp');
export const TARGET_REPO_ROOT = path.resolve(process.env.PETASK_CODE_INTEL_TARGET_ROOT ?? process.env.PETASK_CODE_INTEL_ROOT ?? DEFAULT_TARGET_REPO_ROOT);
export const ARTIFACT_ROOT = path.resolve(process.env.PETASK_CODE_INTEL_ARTIFACT_ROOT ?? path.join(TOOL_ROOT, 'artifacts/petaskApp'));
export const ANALYSIS_TSCONFIG_ROOT = path.join(ARTIFACT_ROOT, 'analysis-tsconfigs');
export const WORKSPACE_AUTHORITY_COMMAND = ['pnpm', 'typecheck'] as const;

export function discoverProjectConfigs(repoRoot = TARGET_REPO_ROOT) {
  const scope = discoverWorkspaceScope(repoRoot);
  return { scope, projects: projectConfigsFromScope(scope) };
}

export function projectConfigsFromScope(scope: WorkspaceScope): readonly ProjectConfig[] {
  return scope.projects.map((project) => ({
    name: project.name,
    authorityCommand: project.authorityCommand,
    packageFilter: project.packageName,
    coverageRoot: project.packagePath,
    sourceConfigPath: project.sourceConfigPath,
    eligibleFiles: project.eligibleFiles,
  }));
}

export function displayAnalysisTsconfigPath(config: ProjectConfig, repoRoot = TARGET_REPO_ROOT) {
  return toToolRelativeOrAbsolute(resolveAnalysisTsconfigPath(config, repoRoot));
}

export function resolveAnalysisTsconfigPath(config: ProjectConfig, repoRoot = TARGET_REPO_ROOT) {
  const targetRoot = path.resolve(repoRoot);
  const analysisTsconfigPath = path.join(ANALYSIS_TSCONFIG_ROOT, `${safeProjectName(config.name)}.tsconfig.json`);
  writeGeneratedAnalysisTsconfig(config, targetRoot, analysisTsconfigPath);
  return analysisTsconfigPath;
}

export function parseProjectName(value: string, repoRoot = TARGET_REPO_ROOT): ProjectName {
  const { projects } = discoverProjectConfigs(repoRoot);
  const match = projects.find((project) => project.name === value);
  if (!match) throw new Error(`Unknown project "${value}". Expected one of: ${projects.map((project) => project.name).join(', ')}`);
  return match.name;
}

function writeGeneratedAnalysisTsconfig(config: ProjectConfig, repoRoot: string, outputPath: string) {
  const content = generatedAnalysisTsconfig(config, repoRoot);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  if (fs.existsSync(outputPath) && fs.readFileSync(outputPath, 'utf8') === content) return;
  fs.writeFileSync(outputPath, content, 'utf8');
}

function generatedAnalysisTsconfig(config: ProjectConfig, repoRoot: string) {
  const files = config.eligibleFiles.map((file) => path.join(repoRoot, file));
  if (files.length === 0) throw new Error(`Analysis project "${config.name}" has no eligible files`);
  if (config.sourceConfigPath) {
    return json({
      extends: path.join(repoRoot, config.sourceConfigPath),
      compilerOptions: {
        allowJs: true,
        checkJs: false,
        noEmit: true,
      },
      files,
      include: [],
    });
  }
  return json({
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      allowJs: true,
      checkJs: false,
      noEmit: true,
      strict: false,
      resolveJsonModule: true,
      types: ['node'],
    },
    files,
    include: [],
  });
}

function safeProjectName(value: string) {
  if (!/^[A-Za-z0-9._-]+$/.test(value)) throw new Error(`Unsafe analysis project name: ${value}`);
  return value;
}

function json(value: unknown) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function toToolRelativeOrAbsolute(inputPath: string) {
  const relative = path.relative(TOOL_ROOT, path.resolve(inputPath));
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return path.resolve(inputPath);
  return relative;
}
