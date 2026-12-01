import { posix } from 'node:path';
import type { AnySchemaObject } from 'ajv';
import {
  binaryTag,
  CORE_SCHEMA,
  type DumpOptions,
  defineScalarTag,
  dump,
  load,
  mergeTag,
  omapTag,
  pairsTag,
  type Schema,
  setTag,
  visit,
} from 'js-yaml';
import { isMap, isScalar, isSeq, LineCounter, parseDocument } from 'yaml';
import { resolveNodeType } from '../../schema/schema';
import { mergeVariantProperties } from '../../schema/schema-refs';
import type { BaseNode, SchemaWithMetadata } from '../../types';
import type { PluginContext } from '../util';
import type { TypeInferenceConfig } from '.';

export function inferTypeFromPath(
  filePath: string,
  config: TypeInferenceConfig,
  knownTypes: Set<string>,
  typeAliases: Record<string, string> | undefined,
): string | undefined {
  if (config.mode === 'off') return undefined;

  const normalized = filePath.replace(/\\/g, '/');
  const dir = posix.dirname(normalized);

  if (config.folderMap) {
    const normalizedMap = Object.fromEntries(
      Object.entries(config.folderMap).map(([k, v]) => [k.replace(/\\/g, '/').replace(/\/+$/, '') || '.', v]),
    );

    let bestKey: string | undefined;
    if (dir === '.') {
      if ('.' in normalizedMap) bestKey = '.';
    } else {
      for (const key of Object.keys(normalizedMap)) {
        if (key === '.' || key === '*') continue;
        if (dir === key || dir.startsWith(`${key}/`)) {
          if (!bestKey || key.length > bestKey.length) bestKey = key;
        }
      }
    }

    if (!bestKey && '*' in normalizedMap) {
      bestKey = '*';
    }

    if (!bestKey) return undefined;

    const value = normalizedMap[bestKey]!;
    if (typeAliases?.[value] !== undefined) return typeAliases[value];
    if (knownTypes.has(value)) return value;

    throw new Error(
      `typeInference.folderMap: "${value}" does not resolve to a known type or alias (from key "${bestKey}")`,
    );
  }

  if (dir === '.') return undefined;

  const leafDir = posix.basename(dir).toLowerCase();

  for (const type of knownTypes) {
    if (type.toLowerCase() === leafDir) return type;
  }

  if (typeAliases) {
    for (const [alias, canonical] of Object.entries(typeAliases)) {
      if (alias.toLowerCase() === leafDir) return canonical;
    }
  }

  return undefined;
}

const dateTag = defineScalarTag('tag:yaml.org,2002:timestamp', {
  identify: (data: unknown) => data instanceof Date,
  represent: (data: unknown) => (data as Date).toISOString(),
  resolve: (source: string) => source,
});

/**
 * YAML schema for frontmatter and embedded YAML blocks: YAML 1.2 Core schema extended with
 * YAML 1.1 merge keys (`<<`), collections (binary, omap, pairs, set), and custom Date scalar
 * handling that avoids js-yaml's timestamp type. Dates and datetimes stay as the strings
 * written (e.g. `2026-03-31`, `2026-06-20T22:53:05+10:00`) rather than becoming Date objects,
 * which lose precision and offset and are not valid JSON.
 */
export const YAML_SCHEMA: Schema = CORE_SCHEMA.withTags(mergeTag, binaryTag, omapTag, pairsTag, setTag, dateTag);

export function parseYaml(text: string): unknown {
  return load(text, { schema: YAML_SCHEMA });
}

function escapeJsonPointer(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

/**
 * Extract 1-based line numbers and original key names for YAML mapping keys and sequence items,
 * keyed by canonical JSON pointer (with `fieldMap` applied to top-level keys).
 */
export function extractYamlFieldSources(
  yamlText: string,
  baseLine: number,
  fieldMap?: Record<string, string>,
): Record<string, { sourceKey: string; line?: number }> {
  const result: Record<string, { sourceKey: string; line?: number }> = {};
  const lineCounter = new LineCounter();
  const doc = parseDocument(yamlText, { lineCounter });
  if (doc.errors.length > 0 || !doc.contents) return result;

  const lineOf = (node: { range?: [number, number, number] | null }): number | undefined => {
    const start = node.range?.[0];
    return start !== undefined ? baseLine + lineCounter.linePos(start).line - 1 : undefined;
  };

  const walk = (node: unknown, prefix: string, sourceKey: string, depth: number): void => {
    if (isMap(node)) {
      for (const pair of node.items) {
        if (!isScalar(pair.key) || pair.key.value == null) continue;
        const rawKey = String(pair.key.value);
        const canonicalKey = depth === 0 && fieldMap?.[rawKey] ? fieldMap[rawKey] : rawKey;
        const pointer = `${prefix}/${escapeJsonPointer(canonicalKey)}`;
        const line = lineOf(pair.key);
        result[pointer] = { sourceKey: rawKey, ...(line !== undefined ? { line } : {}) };
        walk(pair.value, pointer, rawKey, depth + 1);
      }
    } else if (isSeq(node)) {
      for (let i = 0; i < node.items.length; i++) {
        const item = node.items[i] as { range?: [number, number, number] | null } | null;
        if (!item) continue;
        const pointer = `${prefix}/${i}`;
        const line = lineOf(item);
        result[pointer] = { sourceKey, ...(line !== undefined ? { line } : {}) };
        walk(item, pointer, sourceKey, depth + 1);
      }
    }
  };

  walk(doc.contents, '', '', 0);
  return result;
}

export type DumpYamlOptions = DumpOptions & {
  replacer?: (key: string, value: unknown) => unknown;
};

function applyReplacer(key: string, value: unknown, replacer: (key: string, value: unknown) => unknown): unknown {
  const replaced = replacer(key, value);
  if (Array.isArray(replaced)) {
    return replaced.map((item, index) => applyReplacer(String(index), item, replacer));
  }
  if (replaced !== null && typeof replaced === 'object' && Object.getPrototypeOf(replaced) === Object.prototype) {
    const res: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(replaced)) {
      const vReplaced = applyReplacer(k, v, replacer);
      if (vReplaced !== undefined) {
        res[k] = vReplaced;
      }
    }
    return res;
  }
  return replaced;
}

/** Dumps with YAML_SCHEMA. Date values (e.g. from non-markdown plugins) are written as ISO 8601 strings. */
export function dumpYaml(data: unknown, options?: DumpYamlOptions): string {
  const input = options?.replacer ? applyReplacer('', data, options.replacer) : data;
  const { replacer: _ignored, transform, ...dumpOpts } = options ?? {};
  return dump(input, {
    ...dumpOpts,
    schema: YAML_SCHEMA,
    transform: (docs) => {
      visit(docs, (node) => {
        if (node.kind === 'scalar' && (node.tag === '!!timestamp' || node.tag === 'tag:yaml.org,2002:timestamp')) {
          node.tagged = false;
          node.tag = 'tag:yaml.org,2002:str';
        }
      });
      transform?.(docs);
    },
  });
}

/**
 * gray-matter options using YAML_SCHEMA. Passing options also bypasses gray-matter's parse cache,
 * which is corrupted by a caught parse error (https://github.com/jonschlinkert/gray-matter/issues/166).
 */
export const MATTER_OPTIONS = {
  engines: {
    yaml: { parse: (text: string) => parseYaml(text) as object, stringify: (data: object) => dumpYaml(data) },
  },
};

/**
 * Apply field remapping to a data object.
 * Renames keys according to fieldMap (file field name → canonical field name).
 * Fields not in the map are passed through unchanged.
 */
export function applyFieldMap(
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

/**
 * Invert a fieldMap (file→canonical) to produce a reverse map (canonical→file).
 * Used for write operations (e.g. template-sync) to translate back to file field names.
 */
export function invertFieldMap(fieldMap: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(fieldMap).map(([src, canonical]) => [canonical, src]));
}

/**
 * Link targets for a page, most specific first: the space-relative path without `.md` and every shorter
 * path suffix down to the basename. Obsidian writes these when a bare name is ambiguous.
 */
export function pathLinkTargets(file: string): string[] {
  const segments = file.replace(/\\/g, '/').replace(/\.md$/i, '').split('/');
  return segments.map((_, i) => segments.slice(i).join('/'));
}

/**
 * Display title for a page without an explicit `title`: the containing folder's name when the file is a
 * folder index (its basename is listed in `folderIndex`, case-insensitively), otherwise the basename.
 * An index at the space root has no folder to name it and keeps its basename.
 */
export function defaultPageTitle(file: string, folderIndex: string[] | undefined): string {
  const segments = file.replace(/\\/g, '/').replace(/\.md$/i, '').split('/');
  const base = segments[segments.length - 1]!;
  const folder = segments[segments.length - 2];
  if (folder !== undefined && folderIndex?.some((name) => name.toLowerCase() === base.toLowerCase())) return folder;
  return base;
}

const STRICT_NUMERIC_STRING = /^-?\d+(?:\.\d+)?$/;

function isNumericSchemaType(prop: AnySchemaObject | undefined): boolean {
  if (!prop) return false;
  const type = prop.type;
  if (type === 'number' || type === 'integer') return true;
  if (Array.isArray(type)) {
    return (type.includes('number') || type.includes('integer')) && !type.includes('string');
  }
  return false;
}

function numericFieldsByType(
  schema: SchemaWithMetadata,
  schemaRefRegistry: Map<string, AnySchemaObject>,
): Map<string, Set<string>> {
  const byType = new Map<string, Set<string>>();
  for (const variant of schema.oneOf ?? []) {
    const merged = mergeVariantProperties(variant, schema, schemaRefRegistry);
    const typeProp = merged.properties.type;
    const typeNames: string[] = [];
    if (typeof typeProp?.const === 'string') typeNames.push(typeProp.const);
    if (Array.isArray(typeProp?.enum)) {
      for (const v of typeProp.enum) {
        if (typeof v === 'string') typeNames.push(v);
      }
    }
    if (typeNames.length === 0) continue;
    const fields = new Set<string>();
    for (const [name, prop] of Object.entries(merged.properties)) {
      if (isNumericSchemaType(prop)) fields.add(name);
    }
    if (fields.size > 0) {
      for (const typeName of typeNames) byType.set(typeName, fields);
    }
  }
  return byType;
}

/**
 * Coerce strict numeric strings (e.g. `"5"`, `"-2.5"`) to numbers on fields whose schema type is
 * `number` or `integer`. Non-numeric strings are left untouched so schema validation reports them.
 */
export function coerceNumericFields(nodes: BaseNode[], context: PluginContext): void {
  const byType = numericFieldsByType(context.schema, context.schemaRefRegistry);
  if (byType.size === 0) return;
  const aliases = context.schema.metadata.typeAliases;
  for (const node of nodes) {
    if (!node.type) continue;
    const fields = byType.get(resolveNodeType(node.type, aliases));
    if (!fields) continue;
    for (const field of fields) {
      const raw = node.schemaData[field];
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!STRICT_NUMERIC_STRING.test(trimmed)) continue;
      const num = Number(trimmed);
      if (Number.isFinite(num)) node.schemaData[field] = num;
    }
  }
}
