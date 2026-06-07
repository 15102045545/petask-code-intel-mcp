#!/usr/bin/env node
import { CodeIntel, type DiagnosticsQuery, type PositionQuery } from './core.js';
import { parseProjectName } from './projects.js';
import { ScipIndexManager } from './scip.js';
import { formatToolError, ScipQueryIndex } from './scip-reader.js';

type Command =
  | 'projects'
  | 'quick-info'
  | 'definition'
  | 'references'
  | 'diagnostics'
  | 'scip'
  | 'scip-facts'
  | 'scip-check'
  | 'scip-documents'
  | 'scip-document-symbols'
  | 'scip-symbol-search'
  | 'scip-symbol-info'
  | 'scip-definitions'
  | 'scip-references'
  | 'scip-occurrences'
  | 'scip-lookup'
  | 'scip-coverage';

function parseArgs(argv: string[]) {
  const [command, ...rest] = argv;
  const options = new Map<string, string | boolean>();

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument: ${token}`);
    }

    const key = token.slice(2);
    const next = rest[index + 1];
    if (next === undefined || next.startsWith('--')) {
      options.set(key, true);
      continue;
    }

    options.set(key, next);
    index += 1;
  }

  return { command, options };
}

function stringOption(options: Map<string, string | boolean>, name: string, required: true): string;
function stringOption(options: Map<string, string | boolean>, name: string, required?: false): string | undefined;
function stringOption(options: Map<string, string | boolean>, name: string, required = false) {
  const value = options.get(name);
  if (typeof value === 'string') return value;
  if (required) throw new Error(`Missing required option --${name}`);
  return undefined;
}

function numberOption(options: Map<string, string | boolean>, name: string, required: true): number;
function numberOption(options: Map<string, string | boolean>, name: string, required?: false): number | undefined;
function numberOption(options: Map<string, string | boolean>, name: string, required = false) {
  const rawValue = options.get(name);
  const value = typeof rawValue === 'string' ? rawValue : undefined;
  if (value === undefined && required) {
    throw new Error(`Missing required option --${name}`);
  }
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new Error(`--${name} must be an integer`);
  }
  return parsed;
}

function booleanOption(options: Map<string, string | boolean>, name: string) {
  const value = options.get(name);
  if (value === undefined) return false;
  if (value === true) return true;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`--${name} must be a boolean flag or true/false`);
}

function positionQuery(options: Map<string, string | boolean>): PositionQuery {
  const project = stringOption(options, 'project');
  return {
    file: stringOption(options, 'file', true),
    line: numberOption(options, 'line', true),
    column: numberOption(options, 'column', true),
    project: project ? parseProjectName(project) : undefined,
  };
}

function diagnosticsQuery(options: Map<string, string | boolean>): DiagnosticsQuery {
  const project = stringOption(options, 'project');
  return {
    project: project ? parseProjectName(project) : undefined,
    file: stringOption(options, 'file'),
    max: numberOption(options, 'max'),
  };
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  const repoRoot = stringOption(options, 'repo-root');
  const codeIntel = new CodeIntel({ repoRoot });
  const scipIndex = new ScipIndexManager({ repoRoot });
  const scipQuery = new ScipQueryIndex({ repoRoot });
  let result: unknown;

  switch (command as Command) {
    case 'projects':
      result = codeIntel.listProjects();
      break;
    case 'quick-info':
      result = codeIntel.quickInfo(positionQuery(options));
      break;
    case 'definition':
      result = codeIntel.definition(positionQuery(options));
      break;
    case 'references':
      result = codeIntel.references(positionQuery(options));
      break;
    case 'diagnostics':
      result = await codeIntel.diagnostics(diagnosticsQuery(options));
      break;
    case 'scip':
      result = await scipIndex.generate({
        outputPath: stringOption(options, 'output'),
        metadataPath: stringOption(options, 'metadata'),
      });
      break;
    case 'scip-facts':
      result = await scipQuery.workspaceFacts();
      break;
    case 'scip-check':
      result = await scipIndex.verify();
      break;
    case 'scip-documents':
      result = await scipQuery.listDocuments({
        query: stringOption(options, 'query'),
        limit: numberOption(options, 'limit'),
      });
      break;
    case 'scip-document-symbols':
      result = await scipQuery.documentSymbols({
        file: stringOption(options, 'file', true),
        limit: numberOption(options, 'limit'),
      });
      break;
    case 'scip-symbol-search':
      result = await scipQuery.symbolSearch({
        query: stringOption(options, 'query', true),
        limit: numberOption(options, 'limit'),
      });
      break;
    case 'scip-symbol-info':
      result = await scipQuery.symbolInfo({
        symbol: stringOption(options, 'symbol', true),
      });
      break;
    case 'scip-definitions':
      result = await scipQuery.definitions({
        symbol: stringOption(options, 'symbol', true),
        limit: numberOption(options, 'limit'),
      });
      break;
    case 'scip-references':
      result = await scipQuery.references({
        symbol: stringOption(options, 'symbol', true),
        includeDefinitions: booleanOption(options, 'include-definitions'),
        limit: numberOption(options, 'limit'),
      });
      break;
    case 'scip-occurrences':
      result = await scipQuery.occurrences({
        file: stringOption(options, 'file', true),
        symbol: stringOption(options, 'symbol'),
        limit: numberOption(options, 'limit'),
      });
      break;
    case 'scip-lookup':
      result = await scipQuery.lookup({
        file: stringOption(options, 'file', true),
        line: numberOption(options, 'line', true),
        column: numberOption(options, 'column', true),
      });
      break;
    case 'scip-coverage':
      result = await scipQuery.coverage({
        limit: numberOption(options, 'limit'),
      });
      break;
    default:
      throw new Error(
        `Unknown command "${command ?? ''}". Expected projects, quick-info, definition, references, diagnostics, scip, scip-facts, scip-check, or a scip-* query command.`,
      );
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${JSON.stringify(formatToolError(error), null, 2)}\n`);
  process.exitCode = 1;
});
