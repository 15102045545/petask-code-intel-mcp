#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

import { CodeIntel } from './core.js';
import { TARGET_REPO_ROOT, discoverProjectConfigs } from './projects.js';
import { ScipQueryIndex } from './scip-reader.js';

interface Candidate {
  file: string;
  line: number;
  column: number;
  symbol: string;
}

async function main() {
  const discovered = discoverProjectConfigs(TARGET_REPO_ROOT);
  const codeIntel = new CodeIntel({ repoRoot: TARGET_REPO_ROOT });
  const scip = new ScipQueryIndex({ repoRoot: TARGET_REPO_ROOT });
  const results = [];

  for (const project of discovered.projects) {
    const candidates = representativeCandidates(project.eligibleFiles);
    let accepted: Record<string, unknown> | null = null;
    const failures: string[] = [];

    for (const candidate of candidates.slice(0, 40)) {
      try {
        const query = { ...candidate, project: project.name };
        const quickInfo = codeIntel.quickInfo(query);
        const definition = codeIntel.definition(query);
        const references = codeIntel.references(query);
        const documentSymbols = await scip.documentSymbols({ file: candidate.file, limit: 20 });
        const lookup = await scip.lookup(candidate);
        const quickInfoCount = quickInfo.results.filter((result) => result.quickInfo !== null).length;
        const definitionCount = definition.results.reduce((total, result) => total + result.definitions.length, 0);
        const referenceCount = references.results.reduce((total, result) => total + result.references.length, 0);
        if (quickInfoCount === 0 || definitionCount === 0 || referenceCount === 0 || documentSymbols.symbols.length === 0 || !lookup.occurrence) {
          failures.push(`${candidate.file}:${candidate.line}:${candidate.column} incomplete query result`);
          continue;
        }
        accepted = {
          project: project.name,
          candidate,
          quickInfoCount,
          definitionCount,
          referenceCount,
          scipDocumentSymbols: documentSymbols.symbols.length,
          scipLookup: true,
        };
        break;
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }

    if (!accepted) {
      throw new Error(`No representative query passed for ${project.name}. Sample failures: ${failures.slice(0, 5).join(' | ')}`);
    }
    results.push(accepted);
  }

  console.log(JSON.stringify({ ok: true, scopeFingerprint: discovered.scope.fingerprint, projects: results }, null, 2));
}

function representativeCandidates(files: readonly string[]) {
  const candidates: Candidate[] = [];
  for (const file of files) {
    if (/\.d\.(?:ts|mts|cts)$/.test(file)) continue;
    const absolutePath = path.join(TARGET_REPO_ROOT, file);
    const text = fs.readFileSync(absolutePath, 'utf8');
    const source = ts.createSourceFile(absolutePath, text, ts.ScriptTarget.Latest, true, scriptKind(file));
    visit(source);
    if (candidates.length >= 100) break;

    function visit(node: ts.Node) {
      if (isNamedDeclarationCandidate(node)) {
        const position = source.getLineAndCharacterOfPosition(node.name.getStart(source));
        candidates.push({ file, line: position.line + 1, column: position.character + 1, symbol: node.name.text });
      }
      if (candidates.length < 100) ts.forEachChild(node, visit);
    }
  }
  return candidates;
}

function isNamedDeclarationCandidate(node: ts.Node): node is ts.NamedDeclaration & { name: ts.Identifier } {
  const name = (node as ts.NamedDeclaration).name;
  if (!name || !ts.isIdentifier(name)) return false;
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isVariableDeclaration(node)
  );
}

function scriptKind(file: string) {
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  if (/\.(?:js|mjs|cjs)$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
