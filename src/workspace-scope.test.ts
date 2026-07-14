import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { discoverWorkspaceScope } from './workspace-scope.js';

function writeJson(filePath: string, value: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'petask-code-intel-scope-'));
  fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n  - 'packages/*'\n", 'utf8');
  writeJson(path.join(root, 'package.json'), {
    name: 'fixture-root',
    private: true,
    packageManager: 'pnpm@10.33.0',
    scripts: { typecheck: 'tsc --noEmit' },
  });
  for (const [relativePath, packageName] of [
    ['apps/alpha', '@fixture/alpha'],
    ['apps/harmony', '@fixture/harmony'],
    ['packages/beta', '@fixture/beta'],
  ] as const) {
    writeJson(path.join(root, relativePath, 'package.json'), {
      name: packageName,
      private: true,
      scripts: { typecheck: 'tsc --noEmit' },
    });
    writeJson(path.join(root, relativePath, 'tsconfig.json'), {
      compilerOptions: { strict: true, noEmit: true },
      include: ['src/**/*.ts'],
    });
    fs.mkdirSync(path.join(root, relativePath, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, relativePath, 'src/index.ts'), `export const name = ${JSON.stringify(packageName)};\n`, 'utf8');
  }
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts/check.mjs'), 'export const check = true;\n', 'utf8');
  return root;
}

test('discovers pnpm TypeScript projects and root scripts while excluding Harmony exactly', () => {
  const root = createFixture();
  try {
    const scope = discoverWorkspaceScope(root);
    assert.deepEqual(scope.projects.map((project) => project.name), ['alpha', 'beta', 'workspace-scripts']);
    assert.deepEqual(scope.coverageRoots, ['apps/alpha', 'packages/beta', 'scripts']);
    assert.equal(scope.eligibleFiles.some((file) => file.startsWith('apps/harmony/')), false);
    assert.equal(scope.eligibleFiles.includes('apps/alpha/src/index.ts'), true);
    assert.equal(scope.eligibleFiles.includes('packages/beta/src/index.ts'), true);
    assert.equal(scope.eligibleFiles.includes('scripts/check.mjs'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('workspace and source changes alter the current-worktree scope fingerprint', () => {
  const root = createFixture();
  try {
    const initial = discoverWorkspaceScope(root);
    fs.writeFileSync(path.join(root, 'apps/alpha/src/index.ts'), 'export const name = "changed";\n', 'utf8');
    const modified = discoverWorkspaceScope(root);
    assert.notEqual(modified.fingerprint, initial.fingerprint);

    writeJson(path.join(root, 'packages/delta/package.json'), {
      name: '@fixture/delta',
      private: true,
      scripts: { typecheck: 'tsc --noEmit' },
    });
    writeJson(path.join(root, 'packages/delta/tsconfig.json'), {
      compilerOptions: { strict: true, noEmit: true },
      include: ['src/**/*.ts'],
    });
    fs.mkdirSync(path.join(root, 'packages/delta/src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'packages/delta/src/index.ts'), 'export const delta = true;\n', 'utf8');
    const added = discoverWorkspaceScope(root);
    assert.equal(added.projects.some((project) => project.name === 'delta'), true);
    assert.notEqual(added.fingerprint, modified.fingerprint);
    fs.rmSync(path.join(root, 'packages/delta'), { recursive: true, force: true });

    fs.renameSync(path.join(root, 'packages/beta'), path.join(root, 'packages/gamma'));
    writeJson(path.join(root, 'packages/gamma/package.json'), {
      name: '@fixture/gamma',
      private: true,
      scripts: { typecheck: 'tsc --noEmit' },
    });
    const moved = discoverWorkspaceScope(root);
    assert.deepEqual(moved.projects.map((project) => project.name), ['alpha', 'gamma', 'workspace-scripts']);
    assert.notEqual(moved.fingerprint, added.fingerprint);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fails closed when a source-owning workspace has no reliable project configuration', () => {
  const root = createFixture();
  try {
    fs.rmSync(path.join(root, 'packages/beta/tsconfig.json'));
    assert.throws(
      () => discoverWorkspaceScope(root),
      /contains TypeScript\/JavaScript sources but no tsconfig\.json or jsconfig\.json/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
