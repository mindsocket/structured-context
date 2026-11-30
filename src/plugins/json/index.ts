import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import fg from 'fast-glob';
import type { FromSchema } from 'json-schema-to-ts';
import type { BaseNode, NodeId, ParseIssue } from '../../types';
import { BUILTIN_PLUGIN_NAMES } from '../builtin-names';
import type { ParseOptions, ParseResult, PluginContext, StructuredContextPlugin } from '../util';

const JSON_CONFIG_SCHEMA = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    fieldMap: { type: 'object', additionalProperties: { type: 'string' } },
  },
  additionalProperties: false,
} as const;

type JsonPluginConfig = FromSchema<typeof JSON_CONFIG_SCHEMA>;

function isJsonFile(file: string): boolean {
  const lower = file.toLowerCase();
  return lower.endsWith('.json') || lower.endsWith('.jsonl');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function applyFieldMap(
  data: Record<string, unknown>,
  fieldMap: Record<string, string> | undefined,
): Record<string, unknown> {
  if (!fieldMap || Object.keys(fieldMap).length === 0) return data;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    result[fieldMap[key] ?? key] = value;
  }
  return result;
}

function pathLinkTargets(file: string): string[] {
  const segments = file
    .replace(/\\/g, '/')
    .replace(/\.jsonl?$/i, '')
    .split('/');
  return segments.map((_, i) => segments.slice(i).join('/'));
}

function recordToNode(
  raw: unknown,
  file: string,
  fallbackId: string,
  line: number,
  fieldMap: Record<string, string> | undefined,
  extraTargets: string[],
  parseIssues: ParseIssue[],
): BaseNode | null {
  if (!isPlainObject(raw)) {
    parseIssues.push({
      source: { file, line },
      severity: 'warning',
      type: 'no-type',
      message: 'Expected a JSON object for node',
    });
    return null;
  }

  const data = applyFieldMap(raw, fieldMap);
  if (typeof data.type !== 'string' || data.type.trim() === '') {
    parseIssues.push({
      source: { file, line },
      severity: 'warning',
      type: 'no-type',
      message: 'No type specified',
    });
    return null;
  }

  const explicitId = typeof data.id === 'string' && data.id.trim() !== '' ? data.id : undefined;
  const id = (explicitId ?? fallbackId) as NodeId;
  const explicitTitle = typeof data.title === 'string' ? data.title : undefined;
  const title = explicitTitle ?? (typeof data.name === 'string' ? data.name : id);

  return {
    id,
    title,
    schemaData: { title, ...data },
    linkTargets: [...new Set([id, ...(explicitTitle !== undefined ? [explicitTitle] : []), ...extraTargets])],
    type: data.type,
    source: { file, line },
    ...(typeof data.content === 'string' ? { content: data.content } : {}),
  };
}

function parseJsonFile(
  file: string,
  content: string,
  fieldMap: Record<string, string> | undefined,
  nodes: BaseNode[],
  parseIssues: ParseIssue[],
): void {
  const isJsonl = file.toLowerCase().endsWith('.jsonl');

  if (isJsonl) {
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed) continue;
      const lineNumber = i + 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        parseIssues.push({
          source: { file, line: lineNumber },
          severity: 'error',
          type: 'parse',
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      const node = recordToNode(parsed, file, `${file}:${lineNumber}`, lineNumber, fieldMap, [], parseIssues);
      if (node) nodes.push(node);
    }
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    parseIssues.push({
      source: { file, line: 1 },
      severity: 'error',
      type: 'parse',
      message: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  if (Array.isArray(parsed)) {
    for (let i = 0; i < parsed.length; i++) {
      const node = recordToNode(parsed[i], file, `${file}#${i}`, 1, fieldMap, [], parseIssues);
      if (node) nodes.push(node);
    }
    return;
  }

  const node = recordToNode(parsed, file, file, 1, fieldMap, pathLinkTargets(file), parseIssues);
  if (node) nodes.push(node);
}

async function parse(context: PluginContext, options?: ParseOptions): Promise<ParseResult | null> {
  const cfg = (context.pluginConfig ?? {}) as JsonPluginConfig;
  if (cfg.enabled === false) return null;

  const spacePath = context.space.path;
  if (!existsSync(spacePath)) return null;

  const stat = statSync(spacePath);
  const nodes: BaseNode[] = [];
  const parseIssues: ParseIssue[] = [];

  if (stat.isFile()) {
    if (!isJsonFile(spacePath)) return null;
    const file = basename(spacePath);
    const content = readFileSync(spacePath, 'utf-8');
    parseJsonFile(file, content, cfg.fieldMap, nodes, parseIssues);
    return {
      nodes,
      parseIssues,
      diagnostics: { kind: 'file' },
    };
  }

  const resolvedSchema = resolve(context.resolvedSchemaPath);
  const isPartial = options?.files !== undefined;
  let files: string[];

  if (options?.files !== undefined) {
    const relevant = options.files.filter(
      (rel) => isJsonFile(rel) && !rel.split(/[\\/]/).some((segment) => segment.startsWith('.')),
    );
    if (relevant.length === 0) return null;
    files = relevant.filter((rel) => {
      const abs = resolve(spacePath, rel);
      return abs !== resolvedSchema && existsSync(abs) && statSync(abs).isFile();
    });
  } else {
    const found = await fg(['**/*.json', '**/*.jsonl'], {
      cwd: spacePath,
      followSymbolicLinks: true,
      ignore: ['**/node_modules/**'],
    });
    files = found.filter((rel) => resolve(spacePath, rel) !== resolvedSchema);
    if (files.length === 0) return null;
  }

  for (const file of files) {
    const content = readFileSync(join(spacePath, file), 'utf-8');
    parseJsonFile(file, content, cfg.fieldMap, nodes, parseIssues);
  }

  return {
    nodes,
    parseIssues,
    diagnostics: { kind: 'directory' },
    ...(isPartial ? { partial: true } : {}),
  };
}

export const jsonPlugin: StructuredContextPlugin = {
  name: BUILTIN_PLUGIN_NAMES.json,
  configSchema: JSON_CONFIG_SCHEMA,
  parse,
};
