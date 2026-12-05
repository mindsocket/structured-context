import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AnySchemaObject, ValidateFunction } from 'ajv';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import JSON5 from 'json5';
import { SCHEMA_URI_SCHEME } from '../constants';
import { shortenPluginName } from '../plugins/util';
import type { Hierarchy, HierarchyLevel, SchemaMetadata, SchemaWithMetadata } from '../types';
import { loadMetaSchemas } from './meta-schemas';
import {
  type DeclaredRule,
  type FilterViewConfig,
  isSelectOnlyExpression,
  METADATA_SCHEMA,
  type MetadataContract,
  type MetadataContractHierarchy,
  type MetadataContractRelationship,
  type MetadataRef,
  type Rule,
} from './metadata-contract';
import { resolveRuleTemplates } from './rule-templates';
import { isObject, mergeVariantProperties, resolveJsonPointer } from './schema-refs';

const packageDir = import.meta.url ? dirname(fileURLToPath(import.meta.url)) : '';
export let bundledSchemasDir = packageDir ? join(packageDir, '..', '..', 'schemas') : '';

/** Override the bundled schemas directory (e.g. when running in a bundled context). */
export function setBundledSchemasDir(dir: string): void {
  bundledSchemasDir = dir;
}

const validateMetadataContract = new Ajv2020().compile(METADATA_SCHEMA);

/** File stem of each schema read from disk — the default name of the hierarchy it declares. */
const schemaFileStems = new WeakMap<AnySchemaObject, string>();

export function readRawSchema(schemaPath: string): AnySchemaObject {
  const schema = JSON5.parse(readFileSync(resolve(schemaPath), 'utf-8')) as AnySchemaObject;
  rewriteLegacyCoreRefs(schema, schemaPath);
  schemaFileStems.set(schema, basename(schemaPath, extname(schemaPath)));
  return schema;
}

/**
 * Schema `$id` namespaces. Every `$id` uses the `sctx://` scheme, and its shape says where the schema comes from:
 * - `sctx://core/<name>` — bundled with structured-context
 * - `sctx://<plugin>/<name>` — contributed by a plugin, prefixed with the plugin's short name
 * - `sctx://<name>` — local to a space's schema directory (a single segment, no path)
 */
const SCTX_SCHEME = `${SCHEMA_URI_SCHEME}://`;
export const CORE_SCHEMA_PREFIX = `${SCTX_SCHEME}core/`;

/**
 * Bundled schema `$id`s from before the `sctx://core/` namespace. References to them keep resolving
 * (with a deprecation warning) until 1.0, and local schemas may not claim them.
 */
const LEGACY_CORE_IDS = new Set(
  [
    '_sctx_base',
    '_ost_strict',
    '_strategy_general',
    '_knowledge_wiki',
    'strict_ost',
    'strategy_general',
    'knowledge_wiki',
  ].map((name) => `${SCTX_SCHEME}${name}`),
);
const warnedLegacyIds = new Set<string>();

function upgradeLegacyCoreRef(ref: string, schemaPath: string): string {
  const hashIndex = ref.indexOf('#');
  const id = hashIndex === -1 ? ref : ref.slice(0, hashIndex);
  if (!LEGACY_CORE_IDS.has(id)) return ref;
  const upgraded = `${CORE_SCHEMA_PREFIX}${id.slice(SCTX_SCHEME.length)}`;
  if (!warnedLegacyIds.has(id)) {
    warnedLegacyIds.add(id);
    console.warn(
      `Warning: "${id}" is deprecated and will stop resolving in 1.0; use "${upgraded}" instead (referenced in ${schemaPath}).`,
    );
  }
  return hashIndex === -1 ? upgraded : `${upgraded}${ref.slice(hashIndex)}`;
}

/** Rewrite references to legacy bundled `$id`s (in `$ref` and `$metadata.imports`) to their `sctx://core/` form. */
function rewriteLegacyCoreRefs(node: unknown, schemaPath: string): void {
  if (Array.isArray(node)) {
    for (const item of node) rewriteLegacyCoreRefs(item, schemaPath);
    return;
  }
  if (!isObject(node)) return;
  if (typeof node.$ref === 'string') node.$ref = upgradeLegacyCoreRef(node.$ref, schemaPath);
  if (isObject(node.$metadata) && Array.isArray(node.$metadata.imports)) {
    node.$metadata.imports = node.$metadata.imports.map((entry: unknown) =>
      typeof entry === 'string' ? upgradeLegacyCoreRef(entry, schemaPath) : entry,
    );
  }
  for (const value of Object.values(node)) rewriteLegacyCoreRefs(value, schemaPath);
}

type SchemaSource =
  | { kind: 'core' }
  | { kind: 'plugin'; pluginName: string; shortName: string }
  | { kind: 'local'; dir: string };

/** Throw if `id` doesn't belong to the namespace of the source it was loaded from. */
function assertIdNamespace(id: string, source: SchemaSource): void {
  if (source.kind === 'core') {
    if (!id.startsWith(CORE_SCHEMA_PREFIX)) {
      throw new Error(`Bundled schema $id "${id}" must start with "${CORE_SCHEMA_PREFIX}".`);
    }
    return;
  }
  const where =
    source.kind === 'plugin' ? `schema in plugin "${source.pluginName}"` : `local schema in "${source.dir}"`;
  const expected = source.kind === 'plugin' ? `"${SCTX_SCHEME}${source.shortName}/<name>"` : `"${SCTX_SCHEME}<name>"`;
  if (!id.startsWith(SCTX_SCHEME)) {
    throw new Error(`Schema namespace violation: ${where} uses $id "${id}". Use the form ${expected}.`);
  }
  const segments = id.slice(SCTX_SCHEME.length).split('/');
  if (source.kind === 'plugin') {
    if (source.shortName === 'core') {
      throw new Error(
        `Schema namespace violation: plugin "${source.pluginName}" can't contribute schemas; "core" is reserved for bundled schemas.`,
      );
    }
    if (segments.length < 2 || segments[0] !== source.shortName) {
      throw new Error(`Schema namespace violation: ${where} uses $id "${id}". Use the form ${expected}.`);
    }
    return;
  }
  if (segments.length !== 1) {
    throw new Error(
      `Schema namespace violation: ${where} uses $id "${id}". Local schema $ids are a single name, ${expected}; "${SCTX_SCHEME}<prefix>/..." is reserved for bundled ("core") and plugin schemas.`,
    );
  }
  if (LEGACY_CORE_IDS.has(id)) {
    throw new Error(
      `Schema namespace violation: ${where} uses $id "${id}", which is reserved as an alias for "${CORE_SCHEMA_PREFIX}${segments[0]}" until 1.0. Choose another name.`,
    );
  }
}

/**
 * Build a registry of all schemas in the given directory, keyed by $id.
 * Only loads "partial" schemas (starting with _) and an optional target file.
 */
function buildSchemaRegistry(dir: string, targetFile?: string): Map<string, AnySchemaObject> {
  const schemaRefRegistry = new Map<string, AnySchemaObject>();
  if (!existsSync(dir)) return schemaRefRegistry;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    const isPartial = file.startsWith('_');
    const isTarget = targetFile !== undefined && file === targetFile;
    if (!isPartial && !isTarget) continue;

    const schema = readRawSchema(join(dir, file));
    if (typeof schema.$id === 'string') schemaRefRegistry.set(schema.$id, schema);
  }
  return schemaRefRegistry;
}

export type PluginSchemaSource = {
  pluginName: string;
  schemasDir: string;
};

/**
 * Build the full multi-layer registry for a schema path:
 * - Layer 1: bundled schemas/ dir (partials only, as fallback)
 * - Layer 2: plugin schema dirs (partials + target file if schemaPath is in this plugin's schemasDir)
 * - Layer 3: schema's own dir (partials + target file)
 * Throws if a lower-precedence schema collides with a reserved $id or violates namespace rules.
 */
export function buildFullRegistry(
  schemaPath: string,
  pluginSchemas?: PluginSchemaSource[],
): Map<string, AnySchemaObject> {
  const absPath = resolve(schemaPath);
  const targetFile = basename(absPath);
  const targetDir = dirname(absPath);

  const schemaRefRegistry = new Map<string, AnySchemaObject>();

  // Layer 1: bundled schemas/ dir (partials only)
  for (const [id, schema] of buildSchemaRegistry(bundledSchemasDir)) {
    assertIdNamespace(id, { kind: 'core' });
    schemaRefRegistry.set(id, schema);
  }

  const bundledIds = new Set(schemaRefRegistry.keys());
  for (const id of loadMetaSchemas(bundledSchemasDir).keys()) bundledIds.add(id);

  // Layer 2: plugin schema dirs
  const pluginIds = new Map<string, string>(); // id -> pluginName
  if (pluginSchemas) {
    for (const { schemasDir, pluginName } of pluginSchemas) {
      if (!existsSync(schemasDir)) continue;
      const isTargetDir = resolve(schemasDir) === targetDir;
      const shortName = shortenPluginName(pluginName);

      for (const [id, schema] of buildSchemaRegistry(schemasDir, isTargetDir ? targetFile : undefined)) {
        if (bundledIds.has(id)) {
          throw new Error(
            `Schema collision: schema in plugin "${pluginName}" (${schemasDir}) uses $id "${id}" which is reserved by a default schema. Please use a unique $id for plugin schemas.`,
          );
        }
        const existingPlugin = pluginIds.get(id);
        if (existingPlugin) {
          throw new Error(
            `Schema collision: schema in plugin "${pluginName}" (${schemasDir}) uses $id "${id}" which is already defined by plugin "${existingPlugin}".`,
          );
        }
        assertIdNamespace(id, { kind: 'plugin', pluginName, shortName });
        schemaRefRegistry.set(id, schema);
        pluginIds.set(id, pluginName);
      }
    }
  }

  // Layer 3: schema's own dir (partials + target file)
  const isPluginDir = pluginSchemas?.some((p) => resolve(p.schemasDir) === targetDir);
  if (targetDir !== bundledSchemasDir && !isPluginDir) {
    const reservedIds = new Set(schemaRefRegistry.keys());
    for (const id of loadMetaSchemas(bundledSchemasDir).keys()) reservedIds.add(id);
    for (const [id, schema] of buildSchemaRegistry(targetDir, targetFile)) {
      if (reservedIds.has(id)) {
        throw new Error(
          `Schema collision: local schema in ${targetDir} uses $id "${id}", which is already defined by a bundled or plugin schema. Choose another name.`,
        );
      }
      assertIdNamespace(id, { kind: 'local', dir: targetDir });
      schemaRefRegistry.set(id, schema);
    }
  }

  return schemaRefRegistry;
}

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-](\d{2}):(\d{2}))?$/;

function isCalendarDate(year: string, month: string, day: string): boolean {
  const d = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return d.getUTCMonth() === Number(month) - 1 && d.getUTCDate() === Number(day);
}

/** ISO 8601 date, e.g. 2026-03-31. */
function isDate(value: string): boolean {
  const m = DATE_PATTERN.exec(value);
  return m !== null && isCalendarDate(m[1]!, m[2]!, m[3]!);
}

/**
 * ISO 8601 datetime. `strict` requires seconds and a UTC offset (e.g. 2026-03-31T09:15:00+10:00);
 * otherwise both are optional, as in the local datetimes Obsidian writes (e.g. 2026-03-31T09:15).
 */
function isDateTime(value: string, strict: boolean): boolean {
  const m = DATE_TIME_PATTERN.exec(value);
  if (!m || !isCalendarDate(m[1]!, m[2]!, m[3]!)) return false;
  const [, , , , hour, minute, second, , offset, offsetHour, offsetMinute] = m;
  if (strict && (second === undefined || offset === undefined)) return false;
  return (
    Number(hour) < 24 &&
    Number(minute) < 60 &&
    Number(second ?? 0) < 60 &&
    Number(offsetHour ?? 0) < 24 &&
    Number(offsetMinute ?? 0) < 60
  );
}

function compileValidator(
  targetSchema: AnySchemaObject,
  schemaRefRegistry: Map<string, AnySchemaObject>,
): ValidateFunction {
  const ajv = new Ajv2020();
  // ajv-formats ships its own nested ajv type declaration; runtime instance is compatible.
  addFormats(ajv as unknown as Parameters<typeof addFormats>[0]);
  // Custom format overrides take precedence over ajv-formats defaults (e.g. strict ISO date-time).
  ajv.addFormat('path', (value: string) => value.length > 0 && !value.includes('\0'));
  ajv.addFormat('date', isDate);
  ajv.addFormat('date-time', (value: string) => isDateTime(value, true));
  ajv.addFormat('date-or-date-time', (value: string) => isDate(value) || isDateTime(value, false));
  ajv.addFormat('wikilink', (value: string) => /^\[\[.+\]\]$/.test(value));
  ajv.addKeyword({
    keyword: '$metadata',
    schemaType: 'object',
    metaSchema: METADATA_SCHEMA as unknown as AnySchemaObject,
    valid: true,
    errors: false,
  });
  const metaSchemas = loadMetaSchemas(bundledSchemasDir);
  for (const schema of metaSchemas.values()) ajv.addSchema(schema);

  // Register all except target schema (AJV compiles targetSchema explicitly)
  for (const [id, schema] of schemaRefRegistry) {
    if (id === targetSchema.$id || metaSchemas.has(id)) continue;
    ajv.addSchema(schema);
  }

  const validator = ajv.compile(targetSchema);
  typeValidators.set(validator, createTypeValidatorLookup(ajv, targetSchema, schemaRefRegistry));
  return validator;
}

/** Root keywords that do not constrain a node: a root with any other keyword cannot be split into per-type checks. */
const NON_CONSTRAINING_ROOT_KEYWORDS = new Set([
  '$schema',
  '$id',
  '$metadata',
  '$defs',
  'title',
  'description',
  'allOf',
  'oneOf',
]);

type TypeValidatorLookup = (type: string) => ValidateFunction | undefined;

/** Per-type lookups, keyed by the full-schema validator they were compiled alongside. */
const typeValidators = new WeakMap<ValidateFunction, TypeValidatorLookup>();

/**
 * Validator for one node type: the schema's shared `allOf` plus only that type's `oneOf` branch.
 * Errors then come only from the node's own type, not from every branch that did not match.
 * Returns undefined when the schema has no such branch, so callers fall back to the full validator.
 */
export function typeValidatorFor(fullValidator: ValidateFunction, type: string): ValidateFunction | undefined {
  return typeValidators.get(fullValidator)?.(type);
}

/**
 * Compiled on first use. The wrapper references the branches inside the already-compiled root,
 * so a branch's relative `$ref`s still resolve against the root.
 */
function createTypeValidatorLookup(
  ajv: Ajv2020,
  rootSchema: AnySchemaObject,
  schemaRefRegistry: Map<string, AnySchemaObject>,
): TypeValidatorLookup {
  const rootId = rootSchema.$id;
  if (
    typeof rootId !== 'string' ||
    !Array.isArray(rootSchema.oneOf) ||
    !Object.keys(rootSchema).every((k) => NON_CONSTRAINING_ROOT_KEYWORDS.has(k))
  ) {
    return () => undefined;
  }

  const branchByType = new Map<string, number>();
  (rootSchema.oneOf as AnySchemaObject[]).forEach((branch, index) => {
    const typeDef = mergeVariantProperties(branch, rootSchema, schemaRefRegistry).properties.type as
      | AnySchemaObject
      | undefined;
    const types: unknown[] =
      typeDef?.const !== undefined ? [typeDef.const] : Array.isArray(typeDef?.enum) ? typeDef.enum : [];
    for (const t of types) if (!branchByType.has(String(t))) branchByType.set(String(t), index);
  });

  const shared: AnySchemaObject[] = Array.isArray(rootSchema.allOf)
    ? rootSchema.allOf.map((_, i) => ({ $ref: `${rootId}#/allOf/${i}` }))
    : [];
  const compiled = new Map<number, ValidateFunction>();
  return (type) => {
    const index = branchByType.get(type);
    if (index === undefined) return undefined;
    let validator = compiled.get(index);
    if (!validator) {
      validator = ajv.compile({
        $id: `${rootId}/__type/${index}`,
        allOf: [...shared, { $ref: `${rootId}#/oneOf/${index}` }],
      });
      compiled.set(index, validator);
    }
    return validator;
  };
}

export function createValidator(schemaPath: string, pluginSchemas?: PluginSchemaSource[]): ValidateFunction {
  return compileValidator(readRawSchema(schemaPath), buildFullRegistry(schemaPath, pluginSchemas));
}

export function resolveNodeType(type: string, typeAliases: Record<string, string> | undefined): string {
  return typeAliases?.[type] ?? type;
}

interface MetadataProvider {
  schemaId: string;
  schema: AnySchemaObject;
  metadata: MetadataContract;
}

function readTopLevelMetadata(schema: AnySchemaObject): MetadataContract | undefined {
  const metadata = schema.$metadata;
  if (!isObject(metadata)) return undefined;
  const schemaId = typeof schema.$id === 'string' ? schema.$id : '(unknown schema)';
  if (isObject(metadata.hierarchy) && '$ref' in metadata.hierarchy && Object.keys(metadata.hierarchy).length > 1) {
    throw new Error(
      `Invalid $metadata in schema "${schemaId}": hierarchy both declares levels and selects a hierarchy with "$ref". Use one or the other.`,
    );
  }
  if (!validateMetadataContract(metadata)) {
    const errors =
      validateMetadataContract.errors?.map((e) => `${e.instancePath || '(root)'} ${e.message}`).join('; ') ??
      'unknown error';
    throw new Error(`Invalid $metadata in schema "${schemaId}": ${errors}`);
  }
  return metadata as MetadataContract;
}

function resolveMetadataRef(
  ref: string,
  currentRootSchema: AnySchemaObject,
  schemaRefRegistry: Map<string, AnySchemaObject>,
): { value: unknown; rootSchema: AnySchemaObject; refKey: string } {
  if (ref.startsWith('#')) {
    const pointer = ref.slice(1);
    const rootId = typeof currentRootSchema.$id === 'string' ? currentRootSchema.$id : '(root schema)';
    return {
      value: resolveJsonPointer(currentRootSchema, pointer, ref),
      rootSchema: currentRootSchema,
      refKey: `${rootId}#${pointer}`,
    };
  }

  const hashIndex = ref.indexOf('#');
  const baseId = hashIndex >= 0 ? ref.slice(0, hashIndex) : ref;
  const pointer = hashIndex >= 0 ? ref.slice(hashIndex + 1) : '';
  const externalSchema = schemaRefRegistry.get(baseId);
  if (!externalSchema) {
    throw new Error(`Cannot resolve external $ref: ${ref}`);
  }

  return {
    value: resolveJsonPointer(externalSchema, pointer, ref),
    rootSchema: externalSchema,
    refKey: `${baseId}#${pointer}`,
  };
}

/**
 * Collect metadata providers in merge order: each schema's `$metadata.imports` depth-first, in
 * order, then the schema's own metadata. Each schema contributes at most once. `$ref` does not
 * import metadata.
 */
function collectMetadataProviders(
  rootSchema: AnySchemaObject,
  schemaRefRegistry: Map<string, AnySchemaObject>,
): MetadataProvider[] {
  const providers: MetadataProvider[] = [];
  const rootSchemaId = typeof rootSchema.$id === 'string' ? rootSchema.$id : '(root schema)';
  const visitedSchemaIds = new Set<string>([rootSchemaId]);

  const walk = (schema: AnySchemaObject, schemaId: string): void => {
    const metadata = readTopLevelMetadata(schema);
    if (!metadata) return;
    for (const importId of metadata.imports ?? []) {
      if (visitedSchemaIds.has(importId)) continue;
      visitedSchemaIds.add(importId);
      const importedSchema = schemaRefRegistry.get(importId);
      if (!importedSchema) {
        throw new Error(`Cannot resolve import "${importId}" in schema "${schemaId}".`);
      }
      walk(importedSchema, importId);
    }
    providers.push({ schemaId, schema, metadata });
  };

  walk(rootSchema, rootSchemaId);
  return providers;
}

function isRefEntry(value: unknown): value is MetadataRef {
  if (!isObject(value)) return false;
  return typeof value.$ref === 'string' && value.$ref.length > 0 && Object.keys(value).length === 1;
}

type Merged<T> = Map<string, { providerId: string; value: T }>;

/**
 * The single metadata merge rule: a duplicate key is an error unless the later entry sets
 * `override: true`, in which case it replaces the earlier one (keeping its position).
 */
function mergeEntry<T>(
  merged: Merged<T>,
  key: string,
  label: string,
  value: T,
  override: boolean | undefined,
  providerId: string,
): void {
  const existing = merged.get(key);
  if (existing && override !== true) {
    throw new Error(
      `Duplicate ${label} found in "${existing.providerId}" and "${providerId}". Set "override": true on the later one to replace it.`,
    );
  }
  merged.set(key, { providerId, value });
}

function values<T>(merged: Merged<T>): T[] {
  return [...merged.values()].map(({ value }) => value);
}

function extractMetadata(schema: AnySchemaObject, schemaRefRegistry: Map<string, AnySchemaObject>): SchemaMetadata {
  const metadataProviders = collectMetadataProviders(schema, schemaRefRegistry);

  // Hierarchies are merged by name; the declaring object is kept so a root `hierarchy: { $ref }`
  // selection can be matched to it.
  const mergedHierarchies: Merged<{ declared: MetadataContractHierarchy; hierarchy: Hierarchy }> = new Map();
  let rootHierarchy: MetadataContractHierarchy | undefined;
  let mainSelection: MetadataRef | undefined;
  const mergedAliases: Merged<string> = new Map();
  const mergedRules: Merged<DeclaredRule> = new Map();
  const mergedRelationships: Merged<MetadataContractRelationship> = new Map();
  const mergedViews: Merged<FilterViewConfig & { override?: boolean }> = new Map();

  for (const provider of metadataProviders) {
    const { schemaId, metadata } = provider;
    const declaredHierarchy = metadata.hierarchy;
    const isRoot = provider.schema === schema;
    if (isRefEntry(declaredHierarchy)) {
      // A hierarchy selection only applies when its schema is the root; imported schemas contribute
      // their declared hierarchies, not their selections.
      if (isRoot) mainSelection = declaredHierarchy;
    } else if (declaredHierarchy) {
      const hierarchy = normalizeHierarchy(declaredHierarchy, provider);
      const label = `hierarchy "${hierarchy.name}"`;
      mergeEntry(
        mergedHierarchies,
        hierarchy.name,
        label,
        { declared: declaredHierarchy, hierarchy },
        declaredHierarchy.override,
        schemaId,
      );
      if (isRoot) rootHierarchy = declaredHierarchy;
    }

    for (const [alias, target] of Object.entries(metadata.aliases ?? {})) {
      const [type, override] = typeof target === 'string' ? [target, false] : [target.type, target.override];
      mergeEntry(mergedAliases, alias, `alias "${alias}"`, type, override, schemaId);
    }

    for (const rel of metadata.relationships ?? []) {
      const field = rel.field ?? 'parent';
      const label = `relationship "${rel.parent} → ${rel.type}" (field "${field}")`;
      mergeEntry(mergedRelationships, `${rel.parent}\0${rel.type}\0${field}`, label, rel, rel.override, schemaId);
    }

    for (const rule of metadata.rules ?? []) {
      mergeEntry(mergedRules, rule.id, `rule "${rule.id}"`, rule, rule.override, schemaId);
    }

    for (const [name, view] of Object.entries(metadata.views ?? {})) {
      const typedView = view as FilterViewConfig & { override?: boolean };
      mergeEntry(mergedViews, name, `filter view "${name}"`, typedView, typedView.override, schemaId);
    }
  }

  const merged = values(mergedHierarchies);
  const allHierarchies = merged.map(({ hierarchy }) => hierarchy);
  validateHierarchyTypes(allHierarchies);
  const findDeclared = (declared: unknown) => merged.find((entry) => entry.declared === declared)?.hierarchy;

  let mainHierarchy = rootHierarchy ? findDeclared(rootHierarchy) : undefined;
  if (mainSelection) {
    const target = resolveMetadataRef(mainSelection.$ref, schema, schemaRefRegistry);
    mainHierarchy = findDeclared(target.value);
    if (!mainHierarchy) {
      throw new Error(
        `Hierarchy $ref "${mainSelection.$ref}" does not point to a hierarchy declared by an imported schema. Expected a ref like "<schema $id>#/$metadata/hierarchy".`,
      );
    }
  } else if (!mainHierarchy && allHierarchies.length === 1) {
    mainHierarchy = allHierarchies[0];
  } else if (!mainHierarchy && allHierarchies.length > 1) {
    const rootSchemaId = typeof schema.$id === 'string' ? schema.$id : '(root schema)';
    throw new Error(
      `Schema "${rootSchemaId}" imports multiple hierarchies (${allHierarchies.map((h) => `"${h.name}"`).join(', ')}) but selects none as its main hierarchy. Declare one, or select one with "hierarchy": { "$ref": "<schema $id>#/$metadata/hierarchy" }.`,
    );
  }

  const typeAliases = Object.fromEntries([...mergedAliases].map(([alias, { value }]) => [alias, value]));
  const rules = resolveRuleTemplates(values(mergedRules).map(({ override, ...rule }) => rule));
  const relationships = values(mergedRelationships);
  const views = Object.fromEntries(
    [...mergedViews].map(([name, { value }]) => {
      const { override: _override, ...view } = value;
      return [name, view];
    }),
  );

  // Collect valid type names from the schema's oneOf list for validation
  const validTypeNames = extractSchemaTypeNames(schema as SchemaWithMetadata, schemaRefRegistry);

  // Validate metadata references against valid type names
  validateMetadataReferences({ allHierarchies, typeAliases, rules, views }, validTypeNames);

  // Filter relationships to only include those where both parent and child types are valid
  const filteredRelationships = relationships.filter((rel) => {
    return validTypeNames.has(rel.parent) && validTypeNames.has(rel.type);
  });

  return {
    hierarchy: mainHierarchy,
    hierarchies: allHierarchies.length > 0 ? allHierarchies : undefined,
    typeAliases: Object.keys(typeAliases).length > 0 ? typeAliases : undefined,
    rules: rules.length > 0 ? rules : undefined,
    relationships:
      filteredRelationships.length > 0
        ? filteredRelationships.map(({ override, ...rel }) => ({
            ...rel,
            field: rel.field ?? 'parent',
            fieldOn: rel.fieldOn === 'parent' ? 'parent' : ('child' as const),
            multiple: rel.multiple ?? false,
          }))
        : undefined,
    views: Object.keys(views).length > 0 ? views : undefined,
  };
}

function normalizeHierarchy(declared: MetadataContractHierarchy, provider: MetadataProvider): Hierarchy {
  const levels: HierarchyLevel[] = declared.levels.map((entry) => {
    if (typeof entry === 'string') {
      return { type: entry, field: 'parent', fieldOn: 'child', multiple: false, selfRef: false };
    }
    // If selfRefField is set, imply selfRef: true
    const selfRef = entry.selfRefField !== undefined ? true : (entry.selfRef ?? false);
    return {
      type: entry.type,
      field: entry.field ?? 'parent',
      fieldOn: entry.fieldOn === 'parent' ? 'parent' : 'child',
      multiple: entry.multiple ?? false,
      selfRef,
      selfRefField: entry.selfRefField,
      templateFormat: entry.templateFormat,
      matchers: entry.matchers,
      embeddedTemplateFields: entry.embeddedTemplateFields,
    };
  });
  return {
    name: declared.name ?? schemaFileStems.get(provider.schema) ?? provider.schemaId,
    levels,
    allowSkipLevels: declared.allowSkipLevels,
  };
}

/** Each type may belong to at most one hierarchy. */
function validateHierarchyTypes(hierarchies: Hierarchy[]): void {
  const typeOwners = new Map<string, string>();
  for (const hierarchy of hierarchies) {
    for (const { type } of hierarchy.levels) {
      const owner = typeOwners.get(type);
      if (owner !== undefined && owner !== hierarchy.name) {
        throw new Error(
          `Type "${type}" belongs to both hierarchy "${owner}" and hierarchy "${hierarchy.name}". Each type may belong to at most one hierarchy.`,
        );
      }
      typeOwners.set(type, hierarchy.name);
    }
  }
}

interface MetadataForValidation {
  allHierarchies: Hierarchy[];
  typeAliases: Record<string, string>;
  rules: Rule[];
  views: Record<string, FilterViewConfig>;
}

function validateMetadataReferences(metadata: MetadataForValidation, validTypes: Set<string>): void {
  // Skip validation if no types are defined (e.g., schemas without oneOf or placeholder schemas)
  if (validTypes.size === 0) {
    return;
  }

  const errors: string[] = [];

  // Validate hierarchy level types
  for (const hierarchy of metadata.allHierarchies) {
    for (const { type } of hierarchy.levels) {
      if (!validTypes.has(type)) {
        errors.push(`Hierarchy "${hierarchy.name}" level "${type}" is not a valid type in the schema's oneOf list`);
      }
    }
  }

  // Validate alias targets (the values)
  for (const [alias, target] of Object.entries(metadata.typeAliases)) {
    if (!validTypes.has(target)) {
      errors.push(`Alias "${alias}" → "${target}" references type "${target}" which is not in the schema's oneOf list`);
    }
  }

  // Note: relationships are filtered (not validated) - see extractMetadata

  // Validate rule types
  for (const rule of metadata.rules) {
    if (rule.type && !validTypes.has(rule.type)) {
      errors.push(`Rule "${rule.id}" has type "${rule.type}" which is not in the schema's oneOf list`);
    }
  }

  // Validate filter view parameter types and expressions
  for (const [viewName, view] of Object.entries(metadata.views)) {
    const paramEntries = Object.entries(view.parameters ?? {});
    if (paramEntries.length > 0 && isSelectOnlyExpression(view.expression)) {
      errors.push(`Filter view "${viewName}" declares parameters but its expression has no WHERE clause`);
    }
    for (const [paramName, spec] of paramEntries) {
      const rawType = 'nodeOf' in spec ? spec.nodeOf : spec.type;
      if (!rawType) continue;
      const canonical = resolveNodeType(rawType, metadata.typeAliases);
      if (!validTypes.has(canonical)) {
        errors.push(
          `Filter view "${viewName}" parameter "${paramName}" references type "${rawType}" which is not in the schema's oneOf list`,
        );
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Schema metadata validation failed:\n  - ${errors.join('\n  - ')}`);
  }
}

export interface EntityInfo {
  type: string;
  properties: string[];
  required: string[];
}

export function extractEntityInfo(
  schema: SchemaWithMetadata,
  schemaRefRegistry: Map<string, AnySchemaObject>,
): EntityInfo[] {
  if (!Array.isArray(schema.oneOf)) return [];
  const result: EntityInfo[] = [];
  for (const entry of schema.oneOf as AnySchemaObject[]) {
    const { properties, required } = mergeVariantProperties(entry, schema, schemaRefRegistry);
    const typeDef = properties.type as AnySchemaObject | undefined;
    if (typeDef?.const !== undefined) {
      result.push({
        type: String(typeDef.const),
        properties: Object.keys(properties).filter((k) => k !== 'type'),
        required: required.filter((r) => r !== 'type'),
      });
    } else if (Array.isArray(typeDef?.enum)) {
      for (const t of typeDef.enum as unknown[]) {
        result.push({
          type: String(t),
          properties: Object.keys(properties).filter((k) => k !== 'type'),
          required: required.filter((r) => r !== 'type'),
        });
      }
    }
  }
  return result;
}

export function extractSchemaTypeNames(
  schema: SchemaWithMetadata,
  schemaRefRegistry: Map<string, AnySchemaObject>,
): Set<string> {
  return new Set(extractEntityInfo(schema, schemaRefRegistry).map((e) => e.type));
}

export function loadMetadata(schemaPath: string, pluginSchemas?: PluginSchemaSource[]): SchemaMetadata {
  return extractMetadata(readRawSchema(schemaPath), buildFullRegistry(schemaPath, pluginSchemas));
}

export interface LoadedSchema {
  schema: SchemaWithMetadata;
  schemaRefRegistry: Map<string, AnySchemaObject>;
  schemaValidator: ValidateFunction;
}

export function loadSchema(schemaPath: string, pluginSchemas?: PluginSchemaSource[]): LoadedSchema {
  const rawSchema = readRawSchema(schemaPath);
  const schemaRefRegistry = buildFullRegistry(schemaPath, pluginSchemas);
  const schema = {
    ...rawSchema,
    metadata: extractMetadata(rawSchema, schemaRefRegistry),
  } as unknown as SchemaWithMetadata;
  return {
    schema,
    schemaRefRegistry,
    schemaValidator: compileValidator(rawSchema, schemaRefRegistry),
  };
}
