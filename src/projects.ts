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

interface PackageJson {
  main?: unknown;
  types?: unknown;
  typings?: unknown;
  dependencies?: unknown;
  devDependencies?: unknown;
  optionalDependencies?: unknown;
}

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
      const mobileNativePackages = findMobileNativePackages(targetRoot);
      return json({
        extends: path.join(targetRoot, 'apps/mobile/tsconfig.json'),
        compilerOptions: {
          allowJs: true,
          checkJs: false,
          paths: {
            '@chongwen/shared-types': ['../../packages/shared-types/src/index.ts'],
            '@chongwen/shared-types/*': ['../../packages/shared-types/src/*'],
            '@/*': ['src/*'],
            ...Object.fromEntries(mobileNativePackages.map((entry) => [entry.packageName, [entry.entryPath]])),
          },
          types: ['vitest/globals'],
        },
        include: [
          path.join(targetRoot, 'apps/mobile/app/**/*.ts'),
          path.join(targetRoot, 'apps/mobile/app/**/*.tsx'),
          path.join(targetRoot, 'apps/mobile/src/**/*.ts'),
          path.join(targetRoot, 'apps/mobile/src/**/*.tsx'),
          ...mobileNativePackages.flatMap((entry) => [
            path.join(targetRoot, 'apps/mobile', entry.sourceDir, '**/*.ts'),
            path.join(targetRoot, 'apps/mobile', entry.sourceDir, '**/*.tsx'),
          ]),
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

function findMobileNativePackages(targetRoot: string) {
  const mobileRoot = path.join(targetRoot, 'apps/mobile');
  const mobilePackageJson = readPackageJson(path.join(mobileRoot, 'package.json'));
  const packageNamesByDir = new Map<string, string>();

  for (const dependencies of [mobilePackageJson.dependencies, mobilePackageJson.devDependencies, mobilePackageJson.optionalDependencies]) {
    if (!isStringRecord(dependencies)) continue;
    for (const [packageName, specifier] of Object.entries(dependencies)) {
      if (typeof specifier !== 'string') continue;
      const match = /^file:native\/([^/]+)$/.exec(specifier.split(path.sep).join('/'));
      if (match) packageNamesByDir.set(match[1], packageName);
    }
  }

  return [...packageNamesByDir.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([packageDir, packageName]) => {
      const packageJson = readPackageJson(path.join(mobileRoot, 'native', packageDir, 'package.json'));
      const entryPath = normalizePackageRelativePath(packageJson.types ?? packageJson.typings ?? packageJson.main ?? 'src/index.ts', packageDir);
      const sourceDir = normalizePackageSourceDir(path.dirname(entryPath), packageDir);
      return {
        packageName,
        entryPath: toPosixPath(path.join('native', packageDir, entryPath)),
        sourceDir: toPosixPath(path.join('native', packageDir, sourceDir)),
      };
    });
}

function readPackageJson(filePath: string): PackageJson {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected package.json object at ${filePath}`);
  }
  return parsed;
}

function isStringRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function normalizePackageRelativePath(value: unknown, packageDir: string) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Native package ${packageDir} must declare a string main, types, or typings entry`);
  }

  const normalized = path.posix.normalize(value.replace(/\\/g, '/').replace(/^\.\//, ''));
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    throw new Error(`Native package ${packageDir} entry must stay inside its package: ${value}`);
  }
  return normalized;
}

function normalizePackageSourceDir(value: string, packageDir: string) {
  const normalized = path.posix.normalize(value.replace(/\\/g, '/').replace(/^\.\//, ''));
  if (normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    throw new Error(`Native package ${packageDir} source directory must stay inside its package: ${value}`);
  }
  return normalized;
}

function toPosixPath(value: string) {
  return value.split(path.sep).join('/');
}

function toToolRelativeOrAbsolute(inputPath: string) {
  const relative = path.relative(TOOL_ROOT, path.resolve(inputPath));
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return path.resolve(inputPath);
  return relative;
}
