import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { AnySchemaObject } from 'ajv';
import { loadConfig, loadConfigOrEmpty } from '../config';
import { SctxError } from '../errors';
import { discoverPlugins } from '../plugins/loader';
import {
  normalizePluginName,
  resolvePluginSchemasDir,
  resolveSpacePluginSchemas,
  shortenPluginName,
} from '../plugins/util';
import { DEFAULT_SEVERITY_BY_CATEGORY, ruleSemantic } from '../rule/rule-severity';
import { generateSchemaTypes } from '../schema/generate-types';
import { listSchemas } from '../schema/list-schemas';
import type { Rule } from '../schema/metadata-contract';
import {
  bundledSchemasDir,
  type EntityInfo,
  extractEntityInfo,
  loadSchema,
  type PluginSchemaSource,
  readRawSchema,
} from '../schema/schema';
import { mergeVariantProperties, resolveRef } from '../schema/schema-refs';
import { createSpaceContext } from '../space-context';
import type { RuleCategory, SchemaMetadata, SchemaWithMetadata } from '../types';

function extractRefs(obj: unknown, refs: Set<string>): void {
  if (typeof obj !== 'object' || obj === null) return;
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    if (key === '$ref' && typeof value === 'string') {
      refs.add(value);
    } else {
      extractRefs(value, refs);
    }
  }
}

interface EntityVariant {
  types: string[];
  description?: string;
  properties: string[];
  required: string[];
}

function extractEntities(
  oneOf: unknown[],
  schemaRefRegistry: Map<string, AnySchemaObject>,
  schema: SchemaWithMetadata,
): EntityVariant[] {
  return oneOf.map((entry) => {
    const entryObj = entry as AnySchemaObject;
    const resolvedObj = resolveRef(entryObj, schema, schemaRefRegistry) ?? entryObj;
    const { properties, required } = mergeVariantProperties(entryObj, schema, schemaRefRegistry);
    const typeDef = properties.type as AnySchemaObject | undefined;
    let types: string[] = [];
    if (typeDef?.const) types = [String(typeDef.const)];
    else if (Array.isArray(typeDef?.enum)) types = (typeDef.enum as unknown[]).map(String);

    return {
      types,
      description: typeof resolvedObj.description === 'string' ? resolvedObj.description : undefined,
      properties: Object.keys(properties).filter((k) => k !== 'type'),
      required: required.filter((r) => r !== 'type'),
    };
  });
}

function showEntities(
  oneOf: unknown[],
  schemaRefRegistry: Map<string, AnySchemaObject>,
  schema: SchemaWithMetadata,
): void {
  const entities = extractEntities(oneOf, schemaRefRegistry, schema);
  console.log('\nEntities:');
  for (const { types, description, properties, required } of entities) {
    const label = types.length > 0 ? types.join(', ') : '(unknown)';
    if (properties.length === 0) {
      console.log(`  ${label}${description ? ` — ${description}` : ''}`);
    } else {
      const propList = properties.map((p) => (required.includes(p) ? `${p}*` : p)).join('  ');
      console.log(`  ${label}${description ? ` — ${description}` : ''}`);
      console.log(`    ${propList}`);
    }
  }
}

function showDefs(defs: Record<string, unknown>): void {
  const keys = Object.keys(defs).filter((k) => !k.startsWith('_'));
  if (keys.length === 0) return;
  console.log('\nDefinitions:');
  for (const key of keys) {
    const def = defs[key] as Record<string, unknown>;
    const props = def.properties ? Object.keys(def.properties as object) : [];
    const desc = def.description ? ` — ${def.description}` : '';
    if (props.length > 0) {
      console.log(`  ${key}${desc}`);
      console.log(`    properties: ${props.join(', ')}`);
    } else {
      const typeInfo = def.type ? ` (${def.type})` : '';
      const enumInfo = Array.isArray(def.enum) ? ` [${(def.enum as unknown[]).join(', ')}]` : '';
      console.log(`  ${key}${typeInfo}${enumInfo}${desc}`);
    }
  }
}

function showMetadata(metadata: SchemaMetadata): void {
  const hierarchies = metadata.hierarchies ?? [];
  if (hierarchies.length > 0) {
    console.log('');
    for (const hierarchy of hierarchies) {
      const parts = hierarchy.levels.map((l) => (l.selfRef ? `${l.type}(+)` : l.type));
      const main = hierarchy === metadata.hierarchy ? ' (main)' : '';
      console.log(`hierarchy "${hierarchy.name}"${main}: ${parts.join(' → ')}`);
    }
  } else {
    console.log('\nhierarchy: (none)');
  }

  if (metadata.typeAliases && Object.keys(metadata.typeAliases).length > 0) {
    const aliasParts = Object.entries(metadata.typeAliases).map(([k, v]) => `${k} → ${v}`);
    console.log(`type aliases: ${aliasParts.join(', ')}`);
  }

  if (metadata.rules) {
    const groups = new Map<RuleCategory, Rule[]>();
    for (const rule of metadata.rules) {
      const rules = groups.get(rule.category) ?? [];
      rules.push(rule);
      groups.set(rule.category, rules);
    }

    if (groups.size > 0) {
      console.log('\nRules:');
      for (const [category, rules] of groups) {
        console.log(`  ${category} (default severity: ${DEFAULT_SEVERITY_BY_CATEGORY[category]}):`);
        for (const rule of rules) {
          console.log(`    ${rule.id}: ${rule.description}${ruleAnnotations(rule)}`);
        }
      }
    }
  }

  if (metadata.relationships && metadata.relationships.length > 0) {
    console.log('\nRelationships:');
    for (const rel of metadata.relationships) {
      const fields = rel.embeddedTemplateFields?.length ? ` [fields: ${rel.embeddedTemplateFields.join(', ')}]` : '';
      const matchers = rel.matchers?.length ? ` (matches: ${rel.matchers.join(', ')})` : '';
      console.log(`  ${rel.parent} → ${rel.type} [${rel.templateFormat ?? 'page'}]${fields}${matchers}`);
    }
  }
}

function showRegistry(
  schemaPath: string,
  schemaRefRegistry: Map<string, AnySchemaObject>,
  pluginSchemas?: PluginSchemaSource[],
): void {
  const bundledIds = new Set<string>();
  if (existsSync(bundledSchemasDir)) {
    for (const file of readdirSync(bundledSchemasDir).filter((f) => f.endsWith('.json'))) {
      const s = readRawSchema(join(bundledSchemasDir, file));
      if (typeof s.$id === 'string') bundledIds.add(s.$id);
    }
  }
  const pluginIds = new Set<string>();
  if (pluginSchemas) {
    for (const { schemasDir } of pluginSchemas) {
      if (!existsSync(schemasDir)) continue;
      for (const file of readdirSync(schemasDir).filter((f) => f.endsWith('.json'))) {
        const s = readRawSchema(join(schemasDir, file));
        if (typeof s.$id === 'string') pluginIds.add(s.$id);
      }
    }
  }
  console.log(`\nRegistry (${schemaPath}):`);
  for (const [id] of schemaRefRegistry) {
    const origin = bundledIds.has(id) ? 'bundled' : pluginIds.has(id) ? 'plugin' : 'local';
    console.log(`  [${origin}]  ${id}`);
  }
}

/**
 * Generate Mermaid ERD from schema metadata.
 * Shows entity types, properties, and parent-child relationships.
 */
function generateMermaidErd(metadata: SchemaMetadata, entities: EntityInfo[]): string {
  let mmd = 'erDiagram\n';

  // Generate entity definitions with properties
  for (const entity of entities) {
    const safeName = entity.type.replace(/[^a-zA-Z0-9_]/g, '_');
    mmd += `  ${safeName} {\n`;
    mmd += `    string title PK\n`;

    for (const prop of entity.properties) {
      if (prop === 'title') continue; // Skip title since it's already declared as PK
      const isRequired = entity.required.includes(prop);
      const optional = isRequired ? '' : ' "optional"';
      mmd += `    string ${prop}${optional}\n`;
    }
    mmd += '  }\n';
  }

  // Generate relationships based on the levels of each hierarchy
  for (const { levels: hierarchyLevels } of metadata.hierarchies ?? []) {
    for (let i = 0; i < hierarchyLevels.length - 1; i++) {
      const current = hierarchyLevels[i];
      const next = hierarchyLevels[i + 1];
      if (!current || !next) continue;

      const currentSafe = current.type.replace(/[^a-zA-Z0-9_]/g, '_');
      const nextSafe = next.type.replace(/[^a-zA-Z0-9_]/g, '_');

      // Determine cardinality based on selfRef
      // If next.selfRef is true, the child type can have parents of the same type
      if (next.selfRef) {
        mmd += `  ${currentSafe} ||--|{ ${nextSafe} : "parent"\n`;
      } else {
        mmd += `  ${currentSafe} ||--o{ ${nextSafe} : "parent"\n`;
      }
    }
  }

  return mmd;
}

/** Bracketed notes on a rule: semantic, severity (and verdict severities) and `when`. Empty for a plain rule. */
function ruleAnnotations(rule: Rule): string {
  const notes: string[] = [];
  const semantic = ruleSemantic(rule);
  if (rule.global) notes.push('global');
  if (semantic) notes.push('semantic');
  if (rule.severity) notes.push(`severity: ${rule.severity}`);
  if (semantic?.severity) {
    notes.push(
      `verdict severity: ${Object.entries(semantic.severity)
        .map(([verdict, sev]) => `${verdict}=${sev}`)
        .join(', ')}`,
    );
  }
  if (rule.when) notes.push(`when: ${rule.when}`);
  return notes.length > 0 ? ` [${notes.join('] [')}]` : '';
}

export async function printSchemas(options: { json?: boolean } = {}): Promise<void> {
  const listings = await listSchemas();
  if (options.json) {
    console.log(JSON.stringify(listings, null, 2));
    return;
  }

  const sources = [...new Set(listings.map((l) => l.source))].sort(
    (a, b) => Number(b === 'core') - Number(a === 'core') || Number(a === 'configured') - Number(b === 'configured'),
  );
  for (const source of sources) {
    const group = listings.filter((l) => l.source === source);
    if (source === 'core') console.log('Bundled schemas:');
    else if (source === 'configured') console.log('\nConfigured schemas:');
    else console.log(`\nPlugin schemas (${source}):`);
    for (const l of group) {
      if (source === 'configured')
        console.log(`  ${l.usedBy.join(', ')}: ${l.path ?? l.schema}${l.error ? `  [${l.error}]` : ''}`);
      else {
        const notes = [l.partial && '[partial]', l.id && `(${l.id})`, l.error && `[${l.error}]`].filter(Boolean);
        console.log(`  ${l.schema}${notes.length > 0 ? `  ${notes.join('  ')}` : ''}`);
      }
    }
  }
}

async function resolveSchemaInput(
  file: string | undefined,
  spaceName: string | undefined,
): Promise<{
  schemaPath: string;
  schema: SchemaWithMetadata | undefined;
  schemaRefRegistry: Map<string, AnySchemaObject> | undefined;
  pluginSchemas: PluginSchemaSource[] | undefined;
}> {
  // A schema named by file needs no config; a space does, so a missing one is worth a warning.
  const config = spaceName ? loadConfig() : loadConfigOrEmpty();

  let schemaPath: string;
  let schema: SchemaWithMetadata | undefined;
  let schemaRefRegistry: Map<string, AnySchemaObject> | undefined;
  let pluginSchemas: PluginSchemaSource[] | undefined;

  if (spaceName) {
    const space = config.spaces.find((s) => s.name === spaceName);
    if (!space) {
      console.error(`Error: Unknown space "${spaceName}"`);
      process.exit(1);
    }
    const context = createSpaceContext(spaceName, config);
    schemaPath = context.resolvedSchemaPath;
    schema = context.schema;
    schemaRefRegistry = context.schemaRefRegistry;
    pluginSchemas = resolveSpacePluginSchemas(context.space, config, context.configDir);
  } else if (!file) {
    console.error('Error: specify a file argument or use --space');
    process.exit(1);
  } else if (file.startsWith('/') || file.startsWith('./') || file.startsWith('../')) {
    schemaPath = file;
  } else {
    const discovered = await discoverPlugins();
    pluginSchemas = discovered
      .filter((p) => p.schemasDir)
      .map((p) => ({ pluginName: shortenPluginName(p.name), schemasDir: p.schemasDir! }));

    let candidatePath: string | undefined;
    if (file.includes('/')) {
      const slashIdx = file.indexOf('/');
      const prefix = file.slice(0, slashIdx);
      const subPath = file.slice(slashIdx + 1);
      const norm = normalizePluginName(prefix);
      const short = shortenPluginName(prefix);
      const pluginDir = resolvePluginSchemasDir(prefix, process.cwd());
      if (pluginDir) {
        candidatePath = resolve(pluginDir, subPath.endsWith('.json') ? subPath : `${subPath}.json`);
        if (!pluginSchemas.some((ps) => ps.pluginName === short)) {
          pluginSchemas.push({ pluginName: short, schemasDir: pluginDir });
        }
      } else {
        const match = discovered.find((p) => (p.name === norm || p.name === short) && p.schemasDir);
        if (match?.schemasDir) {
          candidatePath = resolve(match.schemasDir, subPath.endsWith('.json') ? subPath : `${subPath}.json`);
        }
      }
    } else {
      for (const p of discovered) {
        if (p.schemasDir) {
          const c = resolve(p.schemasDir, file.endsWith('.json') ? file : `${file}.json`);
          if (existsSync(c)) {
            candidatePath = c;
            break;
          }
        }
      }
    }

    if (candidatePath && existsSync(candidatePath)) {
      schemaPath = candidatePath;
    } else {
      schemaPath = join(bundledSchemasDir, file.endsWith('.json') ? file : `${file}.json`);
    }
  }

  if (!existsSync(schemaPath)) {
    console.error(`Schema not found: ${schemaPath}`);
    console.error('\nHint: Use ./ or / prefix for local paths (e.g. ./schemas/my_schema.json),');
    console.error("      or use --space to use a space's configured schema.");
    const matchingSpace = config.spaces.find((s) => s.schema?.includes(file || ''));
    if (matchingSpace) {
      console.error(`      Did you mean: --space ${matchingSpace.name}?`);
    }
    process.exit(1);
  }

  return { schemaPath, schema, schemaRefRegistry, pluginSchemas };
}

export async function showSchema(
  file: string | undefined,
  options: { space?: string; raw: boolean; mermaidErd?: boolean },
): Promise<void> {
  const resolved = await resolveSchemaInput(file, options.space);
  const { schemaPath, pluginSchemas } = resolved;
  let { schema, schemaRefRegistry } = resolved;

  const content = readFileSync(schemaPath, 'utf-8');

  if (options.raw) {
    process.stdout.write(content);
    return;
  }

  if (!schema || !schemaRefRegistry) {
    const loaded = loadSchema(schemaPath, pluginSchemas);
    schema = loaded.schema;
    schemaRefRegistry = loaded.schemaRefRegistry;
  }

  // Handle --mermaid-erd: generate ERD and exit
  if (options.mermaidErd) {
    const entityInfo = extractEntityInfo(schema, schemaRefRegistry);
    const mermaid = generateMermaidErd(schema.metadata, entityInfo);
    process.stdout.write(mermaid);
    return;
  }

  console.log(`$id: ${schema.$id ?? '(none)'}`);
  if (schema.title) console.log(`title: ${schema.title}`);
  if (schema.description) console.log(`description: ${schema.description}`);

  showMetadata(schema.metadata);

  if (Array.isArray(schema.oneOf)) {
    showEntities(schema.oneOf, schemaRefRegistry, schema);
  }

  const defs = schema.$defs as Record<string, unknown> | undefined;
  if (defs) showDefs(defs);

  const refs = new Set<string>();
  extractRefs(schema, refs);
  if (refs.size > 0) {
    console.log('\n$refs:');
    for (const ref of [...refs].sort()) {
      console.log(`  ${ref}`);
    }
  }

  showRegistry(schemaPath, schemaRefRegistry, pluginSchemas);
}

export async function typesSchema(
  file: string | undefined,
  options: { space?: string; output?: string; check?: boolean } = {},
): Promise<number> {
  if (options.check && !options.output) {
    throw new SctxError('E_INVALID_OPTIONS', '--check requires --output <path>.');
  }

  const resolved = await resolveSchemaInput(file, options.space);
  const loaded =
    resolved.schema && resolved.schemaRefRegistry
      ? { schema: resolved.schema, schemaRefRegistry: resolved.schemaRefRegistry }
      : loadSchema(resolved.schemaPath, resolved.pluginSchemas);

  const absPath = resolve(resolved.schemaPath);
  const relPath = relative(process.cwd(), absPath).replace(/\\/g, '/');
  const sourceLabel =
    relPath && !relPath.startsWith('..') && !isAbsolute(relPath)
      ? relPath
      : typeof loaded.schema.$id === 'string'
        ? loaded.schema.$id
        : basename(absPath);

  const generated = generateSchemaTypes(loaded, { sourceLabel });

  if (options.check) {
    const outPath = options.output!;
    const existing = existsSync(outPath) ? readFileSync(outPath, 'utf-8') : null;
    if (existing !== generated) {
      console.error(`${outPath} is out of date with ${sourceLabel}.`);
      return 1;
    }
    console.log(`${outPath} is up to date.`);
    return 0;
  }

  if (options.output) {
    mkdirSync(dirname(options.output), { recursive: true });
    writeFileSync(options.output, generated, 'utf-8');
    console.log(`Generated ${options.output} from ${sourceLabel}`);
    return 0;
  }

  process.stdout.write(generated);
  return 0;
}
