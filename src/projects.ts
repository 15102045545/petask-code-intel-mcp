import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_NAMES = ['server', 'mobile', 'shared-types', 'workspace-scripts'] as const;
export type ProjectName = (typeof PROJECT_NAMES)[number];

export interface ProjectConfig {
  name: ProjectName;
  authorityCommand: readonly string[];
  packageFilter: string;
  coverageRoot: string;
}

const packageSourceDir = path.dirname(fileURLToPath(import.meta.url));

export const TOOL_ROOT = path.resolve(packageSourceDir, '..');
export const DEFAULT_TARGET_REPO_ROOT = path.resolve(TOOL_ROOT, '..', 'petaskApp');
export const TARGET_REPO_ROOT = path.resolve(process.env.PETASK_CODE_INTEL_TARGET_ROOT ?? process.env.PETASK_CODE_INTEL_ROOT ?? DEFAULT_TARGET_REPO_ROOT);
export const ARTIFACT_ROOT = path.resolve(process.env.PETASK_CODE_INTEL_ARTIFACT_ROOT ?? path.join(TOOL_ROOT, 'artifacts/petaskApp'));
export const ANALYSIS_TSCONFIG_ROOT = path.join(ARTIFACT_ROOT, 'analysis-tsconfigs');
export const WORKSPACE_AUTHORITY_COMMAND = ['pnpm', 'typecheck'] as const;

export const PROJECT_CONFIGS: readonly ProjectConfig[] = [
  {
    name: 'server',
    authorityCommand: ['pnpm', '--filter', 'server', 'typecheck'],
    packageFilter: 'server',
    coverageRoot: 'apps/server',
  },
  {
    name: 'mobile',
    authorityCommand: ['pnpm', '--filter', 'mobile', 'typecheck'],
    packageFilter: 'mobile',
    coverageRoot: 'apps/mobile',
  },
  {
    name: 'shared-types',
    authorityCommand: ['pnpm', '--filter', '@chongwen/shared-types', 'build'],
    packageFilter: '@chongwen/shared-types',
    coverageRoot: 'packages/shared-types',
  },
  {
    name: 'workspace-scripts',
    authorityCommand: ['pnpm', 'typecheck'],
    packageFilter: 'workspace',
    coverageRoot: 'scripts',
  },
];

export function displayAnalysisTsconfigPath(config: ProjectConfig, repoRoot = TARGET_REPO_ROOT) {
  const absolutePath = resolveAnalysisTsconfigPath(config, repoRoot);
  return toToolRelativeOrAbsolute(absolutePath);
}

export function resolveAnalysisTsconfigPath(config: ProjectConfig, repoRoot = TARGET_REPO_ROOT) {
  const targetRoot = path.resolve(repoRoot);
  if (config.name === 'shared-types') {
    return path.join(targetRoot, 'packages/shared-types/tsconfig.json');
  }

  const analysisTsconfigPath = path.join(ANALYSIS_TSCONFIG_ROOT, `${config.name}.tsconfig.json`);
  writeGeneratedAnalysisTsconfig(config.name, targetRoot, analysisTsconfigPath);
  return analysisTsconfigPath;
}

export function parseProjectName(value: string): ProjectName {
  const match = PROJECT_CONFIGS.find((project) => project.name === value);
  if (!match) {
    throw new Error(`Unknown project "${value}". Expected one of: ${PROJECT_CONFIGS.map((project) => project.name).join(', ')}`);
  }
  return match.name;
}

function writeGeneratedAnalysisTsconfig(project: ProjectName, repoRoot: string, outputPath: string) {
  const content = generatedAnalysisTsconfig(project, repoRoot);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  if (fs.existsSync(outputPath) && fs.readFileSync(outputPath, 'utf8') === content) return;
  fs.writeFileSync(outputPath, content, 'utf8');
}

function generatedAnalysisTsconfig(project: ProjectName, repoRoot: string) {
  const targetRoot = path.resolve(repoRoot);
  switch (project) {
    case 'server':
      return json({
        extends: path.join(targetRoot, 'apps/server/tsconfig.json'),
        compilerOptions: {
          allowJs: true,
          checkJs: false,
          types: ['node', 'vitest/globals'],
        },
        include: [
          path.join(targetRoot, 'apps/server/src/**/*'),
          path.join(targetRoot, 'apps/server/prisma/**/*.ts'),
          path.join(targetRoot, 'apps/server/tests/**/*.ts'),
          path.join(targetRoot, 'apps/server/tools/**/*.ts'),
          path.join(targetRoot, 'apps/server/tools/**/*.mts'),
          path.join(targetRoot, 'apps/server/tools/**/*.js'),
          path.join(targetRoot, 'apps/server/tools/**/*.mjs'),
          path.join(targetRoot, 'apps/server/vitest.config.ts'),
        ],
        exclude: ['node_modules', 'dist'],
      });
    case 'mobile':
      return json({
        extends: path.join(targetRoot, 'apps/mobile/tsconfig.json'),
        compilerOptions: {
          allowJs: true,
          checkJs: false,
          paths: {
            '@chongwen/shared-types': ['../../packages/shared-types/src/index.ts'],
            '@chongwen/shared-types/*': ['../../packages/shared-types/src/*'],
            '@/*': ['src/*'],
            'petask-widget-cache': ['native/petask-widget-cache/src/index.ts'],
          },
          types: ['vitest/globals'],
        },
        include: [
          path.join(targetRoot, 'apps/mobile/app/**/*.ts'),
          path.join(targetRoot, 'apps/mobile/app/**/*.tsx'),
          path.join(targetRoot, 'apps/mobile/src/**/*.ts'),
          path.join(targetRoot, 'apps/mobile/src/**/*.tsx'),
          path.join(targetRoot, 'apps/mobile/native/petask-widget-cache/src/**/*.ts'),
          path.join(targetRoot, 'apps/mobile/native/petask-widget-cache/src/**/*.tsx'),
          path.join(targetRoot, 'apps/mobile/*.js'),
          path.join(targetRoot, 'apps/mobile/plugins/**/*.js'),
          path.join(targetRoot, 'apps/mobile/scripts/**/*.js'),
          path.join(targetRoot, 'apps/mobile/scripts/**/*.mjs'),
          path.join(targetRoot, 'apps/mobile/app.config.ts'),
          path.join(targetRoot, 'apps/mobile/vitest.config.ts'),
          path.join(targetRoot, 'apps/mobile/nativewind-env.d.ts'),
        ],
        exclude: ['node_modules', '.expo', 'dist', 'build'],
      });
    case 'workspace-scripts':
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
        include: [
          path.join(targetRoot, 'scripts/**/*.js'),
          path.join(targetRoot, 'scripts/**/*.mjs'),
          path.join(targetRoot, 'scripts/**/*.cjs'),
        ],
        exclude: ['node_modules', 'dist', 'build', '.xiaokeer'],
      });
    case 'shared-types':
      throw new Error('shared-types uses the target repository tsconfig directly.');
  }
}

function json(value: unknown) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function toToolRelativeOrAbsolute(inputPath: string) {
  const relative = path.relative(TOOL_ROOT, path.resolve(inputPath));
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return path.resolve(inputPath);
  return relative;
}
