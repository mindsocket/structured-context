import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import fg from 'fast-glob';
import type { FromSchema } from 'json-schema-to-ts';
import type { BaseNode, NodeId, ParseIssue } from '../../types';
import { BUILTIN_PLUGIN_NAMES } from '../builtin-names';
import {
  type ParseOptions,
  type ParseResult,
  type PluginContext,
  type StructuredContextPlugin,
  shortenPluginName,
} from '../util';

const DEFAULT_INCLUDE = ['**/*.json', '**/*.jsonl'];

const JSON_CONFIG_SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'string', format: 'path' },
    include: { type: 'array', items: { type: 'string', minLength: 1 } },
    fieldMap: { type: 'object', additionalProperties: { type: 'string' } },
  },
  additionalProperties: false,
} as const;

type JsonPluginConfig = FromSchema<typeof JSON_CONFIG_SCHEMA>;

function isPluginConfigured(plugins: Record<string, Record<string, unknown>> | undefined): boolean {
  if (!plugins) return false;
  return BUILTIN_PLUGIN_NAMES.json in plugins || shortenPluginName(BUILTIN_PLUGIN_NAMES.json) in plugins;
}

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
  if (!isPluginConfigured(context.space.plugins)) return null;

  const cfg = (context.pluginConfig ?? {}) as JsonPluginConfig;
  const targetPath = cfg.path ?? context.space.path;
  if (!existsSync(targetPath)) return null;

  const stat = statSync(targetPath);
  const nodes: BaseNode[] = [];
  const parseIssues: ParseIssue[] = [];

  if (stat.isFile()) {
    if (!isJsonFile(targetPath)) return null;
    if (options?.files !== undefined) {
      const absTarget = resolve(targetPath);
      const touched = options.files.some((rel) => resolve(context.space.path, rel) === absTarget);
      if (!touched) return null;
    }
    const file = basename(targetPath);
    const content = readFileSync(targetPath, 'utf-8');
    parseJsonFile(file, content, cfg.fieldMap, nodes, parseIssues);
    return {
      nodes,
      parseIssues,
      diagnostics: { kind: 'file' },
      ...(options?.files !== undefined ? { partial: true } : {}),
    };
  }

  const resolvedSchema = resolve(context.resolvedSchemaPath);
  const absTarget = resolve(targetPath);
  const isPartial = options?.files !== undefined;
  let files: string[];

  if (options?.files !== undefined) {
    const relevant: string[] = [];
    for (const rel of options.files) {
      const abs = resolve(context.space.path, rel);
      const relToTarget = relative(absTarget, abs).replace(/\\/g, '/');
      if (relToTarget.startsWith('..') || isAbsolute(relToTarget)) continue;
      if (!isJsonFile(relToTarget) || relToTarget.split('/').some((segment) => segment.startsWith('.'))) continue;
      relevant.push(relToTarget);
    }
    if (relevant.length === 0) return null;
    files = relevant.filter((rel) => {
      const abs = resolve(targetPath, rel);
      return abs !== resolvedSchema && existsSync(abs) && statSync(abs).isFile();
    });
  } else {
    const patterns = cfg.include && cfg.include.length > 0 ? cfg.include : DEFAULT_INCLUDE;
    const found = await fg(patterns, {
      cwd: targetPath,
      followSymbolicLinks: true,
      ignore: ['**/node_modules/**'],
    });
    files = found.filter((rel) => resolve(targetPath, rel) !== resolvedSchema);
    if (files.length === 0) return null;
  }

  for (const file of files) {
    const content = readFileSync(join(targetPath, file), 'utf-8');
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
