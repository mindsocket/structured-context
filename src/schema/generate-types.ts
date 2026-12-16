import type { AnySchemaObject } from 'ajv';
import { SctxError } from '../errors';
import type { LoadedSchema } from './schema';
import { resolveNodeType } from './schema-refs';

const BASE_NODE_PROPS_REF = 'sctx://core/_sctx_base#/$defs/baseNodeProps';
const BASE_SCHEMA_URI = 'sctx://core/_sctx_base';

export interface GenerateSchemaTypesOptions {
  /** Label for the schema shown in the generated header comment (defaults to `$id` or `title`). */
  sourceLabel?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toPascalCase(raw: string): string {
  return raw
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join('');
}

function toScreamingSnake(raw: string): string {
  return raw
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.toUpperCase())
    .join('_');
}

function formatLiteral(value: unknown): string {
  if (typeof value === 'string') return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  return JSON.stringify(value);
}

function formatJsDoc(description: string | undefined, indent: string): string {
  if (!description) return '';
  const cleaned = description.replace(/\*\//g, '* /').trim();
  if (!cleaned) return '';
  return `${indent}/** ${cleaned} */\n`;
}

function formatPropKey(key: string): string {
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : formatLiteral(key);
}

function formatEnumConst(constName: string, values: string[]): string {
  const formatted = values.map(formatLiteral).join(', ');
  const single = `export const ${constName} = [${formatted}] as const;`;
  return single.length <= 120
    ? single
    : `export const ${constName} = [\n${values.map((v) => `  ${formatLiteral(v)},`).join('\n')}\n] as const;`;
}

function isStringEnum(schema: AnySchemaObject): schema is AnySchemaObject & { enum: string[] } {
  return Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.every((v) => typeof v === 'string');
}

interface RefContext {
  entrySchema: AnySchemaObject;
  rootSchema: AnySchemaObject;
  registry: Map<string, AnySchemaObject>;
  /** Local `$defs` names in `entrySchema` mapped to their emitted TS type name. */
  localDefNames: Map<string, string>;
}

/** Resolve a JSON Pointer fragment (`#/$defs/foo`) against a root schema object. */
function followPointer(root: AnySchemaObject, fragment: string): AnySchemaObject {
  if (!fragment || fragment === '#') return root;
  const parts = fragment
    .replace(/^#\/?/, '')
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: unknown = root;
  for (const part of parts) {
    if (!isRecord(cur) || !(part in cur)) {
      const schemaId = typeof root.$id === 'string' ? root.$id : '(unknown)';
      throw new SctxError('E_SCHEMA_INVALID', `Unresolvable JSON pointer "${fragment}" in schema "${schemaId}".`);
    }
    cur = cur[part];
  }
  if (!isRecord(cur)) {
    throw new SctxError('E_SCHEMA_INVALID', `JSON pointer "${fragment}" did not resolve to a schema object.`);
  }
  return cur;
}

/** Resolve an internal or `sctx://` `$ref` to its target schema and owning root schema. */
function resolveRef(
  ref: string,
  ctx: RefContext,
): { target: AnySchemaObject; rootSchema: AnySchemaObject; localDef: string | null } {
  const hashIdx = ref.indexOf('#');
  const uri = hashIdx === -1 ? ref : ref.slice(0, hashIdx);
  const fragment = hashIdx === -1 ? '' : ref.slice(hashIdx);

  if (!uri) {
    const match = ctx.rootSchema === ctx.entrySchema ? /^#\/\$defs\/([^/]+)$/.exec(fragment) : null;
    return {
      target: followPointer(ctx.rootSchema, fragment),
      rootSchema: ctx.rootSchema,
      localDef: match ? match[1]! : null,
    };
  }

  const externalRoot = ctx.registry.get(uri);
  if (!externalRoot) {
    throw new SctxError(
      'E_SCHEMA_INVALID',
      `Unresolvable external $ref "${ref}" (schema "${uri}" is not in the schema registry).`,
    );
  }
  return {
    target: followPointer(externalRoot, fragment),
    rootSchema: externalRoot,
    localDef: null,
  };
}

function isObjectLikeSchema(schema: AnySchemaObject): boolean {
  return schema.type === 'object' || isRecord(schema.properties) || Array.isArray(schema.allOf);
}

/** Collect properties and required keys from an object schema, flattening `allOf` (optionally skipping `baseNodeProps`). */
function collectObjectMembers(
  schema: AnySchemaObject,
  ctx: RefContext,
  options: { skipBaseNodeProps: boolean },
): {
  properties: Map<string, { propSchema: AnySchemaObject; propCtx: RefContext }>;
  required: Set<string>;
  extendsBaseNodeProps: boolean;
  allowsAdditional: boolean;
} {
  const properties = new Map<string, { propSchema: AnySchemaObject; propCtx: RefContext }>();
  const required = new Set<string>();
  let extendsBaseNodeProps = false;
  let allowsAdditional = true;
  const visitedRefs = new Set<string>();

  const visit = (node: AnySchemaObject, nodeCtx: RefContext): void => {
    if (typeof node.$ref === 'string') {
      if (options.skipBaseNodeProps && node.$ref === BASE_NODE_PROPS_REF) {
        extendsBaseNodeProps = true;
        return;
      }
      const refKey = `${nodeCtx.rootSchema.$id ?? ''}\0${node.$ref}`;
      if (visitedRefs.has(refKey)) return;
      visitedRefs.add(refKey);
      const resolved = resolveRef(node.$ref, nodeCtx);
      visit(resolved.target, { ...nodeCtx, rootSchema: resolved.rootSchema });
      return;
    }

    if (Array.isArray(node.allOf)) {
      for (const entry of node.allOf) {
        if (!isRecord(entry)) continue;
        // Skip conditional `if`/`then`/`else` and `not` subschemas; base properties declare the union of fields.
        if ('if' in entry || 'not' in entry) continue;
        visit(entry, nodeCtx);
      }
    }

    if (isRecord(node.properties)) {
      for (const [key, val] of Object.entries(node.properties)) {
        if (isRecord(val)) properties.set(key, { propSchema: val, propCtx: nodeCtx });
      }
    }
    if (Array.isArray(node.required)) {
      for (const req of node.required) {
        if (typeof req === 'string') required.add(req);
      }
    }
    if (node.additionalProperties === false || node.unevaluatedProperties === false) {
      allowsAdditional = false;
    }
  };

  visit(schema, ctx);
  return { properties, required, extendsBaseNodeProps, allowsAdditional };
}

/** Render a JSON Schema expression as a TypeScript type string. */
function renderType(
  schema: AnySchemaObject,
  ctx: RefContext,
  indent: string,
  visitedRefs: Set<string> = new Set(),
): string {
  if (typeof schema.$ref === 'string') {
    const resolved = resolveRef(schema.$ref, ctx);
    if (resolved.localDef && ctx.localDefNames.has(resolved.localDef)) {
      return ctx.localDefNames.get(resolved.localDef)!;
    }
    const refKey = `${ctx.rootSchema.$id ?? ''}\0${schema.$ref}`;
    if (visitedRefs.has(refKey)) return 'unknown';
    const nextVisited = new Set(visitedRefs);
    nextVisited.add(refKey);
    return renderType(resolved.target, { ...ctx, rootSchema: resolved.rootSchema }, indent, nextVisited);
  }

  if ('const' in schema) return formatLiteral(schema.const);

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map(formatLiteral).join(' | ');
  }

  if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
    const branches = (schema.oneOf ?? schema.anyOf) as unknown[];
    const rendered = branches.filter(isRecord).map((branch) => renderType(branch, ctx, indent, visitedRefs));
    return rendered.length > 0 ? rendered.join(' | ') : 'unknown';
  }

  if (Array.isArray(schema.type)) {
    return schema.type.map((t) => renderType({ ...schema, type: t }, ctx, indent, visitedRefs)).join(' | ');
  }

  if (schema.type === 'object' || (!schema.type && isObjectLikeSchema(schema))) {
    const { properties, required, allowsAdditional } = collectObjectMembers(schema, ctx, {
      skipBaseNodeProps: false,
    });
    if (properties.size === 0) return allowsAdditional ? 'Record<string, unknown>' : 'Record<string, never>';
    const innerIndent = `${indent}  `;
    const lines = ['{'];
    for (const [key, { propSchema, propCtx }] of properties) {
      const doc = formatJsDoc(
        typeof propSchema.description === 'string' ? propSchema.description : undefined,
        innerIndent,
      );
      const opt = required.has(key) ? '' : '?';
      const tsType = renderType(propSchema, propCtx, innerIndent, visitedRefs);
      lines.push(`${doc}${innerIndent}${formatPropKey(key)}${opt}: ${tsType};`);
    }
    if (allowsAdditional) lines.push(`${innerIndent}[key: string]: unknown;`);
    lines.push(`${indent}}`);
    return lines.join('\n');
  }

  switch (schema.type) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array': {
      const itemType = isRecord(schema.items) ? renderType(schema.items, ctx, indent, visitedRefs) : 'unknown';
      if (itemType.includes('\n')) return `Array<${itemType}>`;
      return itemType.includes(' | ') ? `(${itemType})[]` : `${itemType}[]`;
    }
    default:
      return 'unknown';
  }
}

function extractNodeTypeValues(propSchema: AnySchemaObject): string[] | null {
  if (typeof propSchema.const === 'string') return [propSchema.const];
  if (isStringEnum(propSchema)) return propSchema.enum;
  return null;
}

interface EnumConst {
  name: string;
  prop: string | null;
  code: string;
}

function renderObjectType(
  defKey: string,
  name: string,
  schema: AnySchemaObject,
  ctx: RefContext,
  options: { skipBaseNodeProps: boolean; isMixin?: boolean; emitEnumConsts?: boolean; isNode?: boolean },
): { code: string; enumConsts: EnumConst[]; extendsBaseNodeProps: boolean; typeValues: string[] | null } {
  const { properties, required, extendsBaseNodeProps, allowsAdditional } = collectObjectMembers(schema, ctx, options);
  const doc = formatJsDoc(typeof schema.description === 'string' ? schema.description : undefined, '');
  const lines = [`${doc}export type ${name} = {`];
  const enumConsts: EnumConst[] = [];
  let typeValues: string[] | null = null;

  for (const [key, { propSchema, propCtx }] of properties) {
    if (key === 'type') typeValues = extractNodeTypeValues(propSchema);
    const propDoc = formatJsDoc(typeof propSchema.description === 'string' ? propSchema.description : undefined, '  ');
    const opt = required.has(key) ? '' : '?';
    let tsType: string;
    if (options.emitEnumConsts && !(options.isNode && key === 'type') && isStringEnum(propSchema)) {
      const constName = `${toScreamingSnake(defKey)}_${toScreamingSnake(key)}_VALUES`;
      enumConsts.push({ name: constName, prop: key, code: formatEnumConst(constName, propSchema.enum) });
      tsType = `(typeof ${constName})[number]`;
    } else {
      tsType = renderType(propSchema, propCtx, '  ');
    }
    lines.push(`${propDoc}  ${formatPropKey(key)}${opt}: ${tsType};`);
  }
  if (allowsAdditional && !options.isMixin) lines.push('  [key: string]: unknown;');
  lines.push('};');
  return { code: lines.join('\n'), enumConsts, extendsBaseNodeProps, typeValues };
}

interface DiscoveredNodeDef {
  key: string;
  /** Where the node def comes from, for error messages. */
  source: string;
  schema: AnySchemaObject;
  rootSchema: AnySchemaObject;
  isLocalDef: boolean;
}

function discoverNodeDefs(schema: AnySchemaObject, ctx: RefContext): DiscoveredNodeDef[] {
  if (!Array.isArray(schema.oneOf)) return [];
  const discovered: DiscoveredNodeDef[] = [];
  const seenDefs = new Set<AnySchemaObject>();

  for (let i = 0; i < schema.oneOf.length; i++) {
    const branch = schema.oneOf[i];
    if (!isRecord(branch)) continue;

    if (typeof branch.$ref === 'string') {
      const resolved = resolveRef(branch.$ref, ctx);
      if (seenDefs.has(resolved.target)) continue;
      seenDefs.add(resolved.target);
      const defMatch = /#\/\$defs\/([^/]+)$/.exec(branch.$ref);
      discovered.push({
        key: defMatch ? defMatch[1]! : `variant_${i + 1}`,
        source: branch.$ref,
        schema: resolved.target,
        rootSchema: resolved.rootSchema,
        isLocalDef: resolved.localDef !== null,
      });
    } else {
      const { properties } = collectObjectMembers(branch, ctx, { skipBaseNodeProps: false });
      const typeProp = properties.get('type')?.propSchema;
      discovered.push({
        key: typeProp && typeof typeProp.const === 'string' ? typeProp.const : `variant_${i + 1}`,
        source: `oneOf[${i}]`,
        schema: branch,
        rootSchema: schema,
        isLocalDef: false,
      });
    }
  }
  return discovered;
}

/**
 * Generate TypeScript types, `as const` enum tuples, and a discriminated `SpaceNode` union
 * from a loaded JSON Schema and its `$ref` registry.
 */
export function generateSchemaTypes(
  loaded: Pick<LoadedSchema, 'schema' | 'schemaRefRegistry'>,
  options: GenerateSchemaTypesOptions = {},
): string {
  const { schema, schemaRefRegistry } = loaded;
  const typeAliases = schema.metadata.typeAliases;
  const defs = isRecord(schema.$defs) ? schema.$defs : {};
  const sourceLabel =
    options.sourceLabel ??
    (typeof schema.$id === 'string' ? schema.$id : typeof schema.title === 'string' ? schema.title : 'schema');

  const initialCtx: RefContext = {
    entrySchema: schema,
    rootSchema: schema,
    registry: schemaRefRegistry,
    localDefNames: new Map(),
  };

  const discoveredNodes = discoverNodeDefs(schema, initialCtx);
  if (discoveredNodes.length === 0) {
    throw new SctxError(
      'E_SCHEMA_INVALID',
      `Schema "${sourceLabel}" declares no node types: types are generated from the branches of its root oneOf.`,
    );
  }
  const localNodeDefKeys = new Set(discoveredNodes.filter((n) => n.isLocalDef).map((n) => n.key));

  // Map local `$defs` keys to emitted type names: node types get `<Name>Data`, helper defs get `<Name>`.
  const localDefNames = new Map<string, string>();
  for (const key of Object.keys(defs)) {
    const pascal = toPascalCase(key);
    localDefNames.set(key, localNodeDefKeys.has(key) ? `${pascal}Data` : pascal);
  }
  const ctx: RefContext = { ...initialCtx, localDefNames };

  const emittedNames = new Map<string, string>();
  const claimName = (name: string, source: string) => {
    const existing = emittedNames.get(name);
    if (existing !== undefined) {
      throw new SctxError(
        'E_SCHEMA_INVALID',
        `Schema "${sourceLabel}": "${existing}" and "${source}" both generate the TypeScript identifier "${name}".`,
      );
    }
    emittedNames.set(name, source);
  };
  for (const [key, name] of localDefNames) {
    if (!localNodeDefKeys.has(key)) claimName(name, `#/$defs/${key}`);
  }
  for (const nodeDef of discoveredNodes) claimName(`${toPascalCase(nodeDef.key)}Data`, nodeDef.source);
  const claimEnumConsts = (enumConsts: EnumConst[], source: string) => {
    for (const c of enumConsts) claimName(c.name, c.prop === null ? source : `${source}/properties/${c.prop}`);
  };

  const renderedHelpers: Array<{ code: string; enumConsts: EnumConst[] }> = [];
  for (const [key, def] of Object.entries(defs)) {
    if (!isRecord(def) || localNodeDefKeys.has(key)) continue;
    const name = localDefNames.get(key)!;
    if (isObjectLikeSchema(def)) {
      const rendered = renderObjectType(key, name, def, ctx, { skipBaseNodeProps: false, emitEnumConsts: true });
      claimEnumConsts(rendered.enumConsts, `#/$defs/${key}`);
      renderedHelpers.push({ code: rendered.code, enumConsts: rendered.enumConsts });
    } else if (isStringEnum(def)) {
      const constName = `${toScreamingSnake(key)}_VALUES`;
      const enumConsts: EnumConst[] = [{ name: constName, prop: null, code: formatEnumConst(constName, def.enum) }];
      claimEnumConsts(enumConsts, `#/$defs/${key}`);
      const doc = formatJsDoc(typeof def.description === 'string' ? def.description : undefined, '');
      renderedHelpers.push({
        enumConsts,
        code: `${doc}export type ${name} = (typeof ${constName})[number];`,
      });
    } else {
      const doc = formatJsDoc(typeof def.description === 'string' ? def.description : undefined, '');
      renderedHelpers.push({
        enumConsts: [],
        code: `${doc}export type ${name} = ${renderType(def, ctx, '')};`,
      });
    }
  }

  const renderedNodes: Array<{
    key: string;
    name: string;
    code: string;
    enumConsts: EnumConst[];
    extendsBaseNodeProps: boolean;
    typeValues: string[] | null;
  }> = [];
  for (const nodeDef of discoveredNodes) {
    const name = `${toPascalCase(nodeDef.key)}Data`;
    const nodeCtx: RefContext = { ...ctx, rootSchema: nodeDef.rootSchema };
    const rendered = renderObjectType(nodeDef.key, name, nodeDef.schema, nodeCtx, {
      skipBaseNodeProps: true,
      emitEnumConsts: true,
      isNode: true,
    });
    claimEnumConsts(rendered.enumConsts, nodeDef.source);
    renderedNodes.push({ key: nodeDef.key, name, ...rendered });
  }

  const typedNodes = renderedNodes.filter((n) => n.typeValues !== null);
  const untypedNodes = renderedNodes.filter((n) => n.typeValues === null);
  const blocks: string[] = [`// Generated from ${sourceLabel}. Do not edit by hand.`];
  if (untypedNodes.length > 0) {
    blocks.push(
      `// Not in the SpaceNode union (no string const or enum for \`type\`): ${untypedNodes.map((n) => n.name).join(', ')}.`,
    );
  }
  if (typedNodes.length > 0) {
    claimName('SpaceNode', 'structured-context/api import');
    blocks.push('', "import type { SpaceNode } from 'structured-context/api';");
  }

  const baseSchema = schemaRefRegistry.get(BASE_SCHEMA_URI);
  if (renderedNodes.some((n) => n.extendsBaseNodeProps) && baseSchema) {
    const baseDef = followPointer(baseSchema, '#/$defs/baseNodeProps');
    const baseCtx: RefContext = {
      entrySchema: schema,
      rootSchema: baseSchema,
      registry: schemaRefRegistry,
      localDefNames: new Map(),
    };
    claimName('BaseNodeProps', BASE_NODE_PROPS_REF);
    const { code } = renderObjectType('baseNodeProps', 'BaseNodeProps', baseDef, baseCtx, {
      skipBaseNodeProps: false,
      isMixin: true,
    });
    blocks.push('', code);
  }

  for (const h of renderedHelpers) {
    if (h.enumConsts.length > 0) blocks.push('', h.enumConsts.map((c) => c.code).join('\n'));
    blocks.push('', h.code);
  }

  for (const n of renderedNodes) {
    if (n.enumConsts.length > 0) blocks.push('', n.enumConsts.map((c) => c.code).join('\n'));
    blocks.push('', n.code);
  }

  if (typedNodes.length > 0) {
    const schemaPrefix = toPascalCase(typeof schema.title === 'string' ? schema.title : 'Space');
    const unionMembers: string[] = [];
    for (const n of typedNodes) claimName(`${toPascalCase(n.key)}SpaceNode`, `SpaceNode alias for ${n.name}`);
    claimName(`${schemaPrefix}SpaceNode`, 'SpaceNode union (schema title)');
    for (const n of typedNodes) {
      const schemaDataType = n.extendsBaseNodeProps ? `BaseNodeProps & ${n.name}` : n.name;
      const nodeAlias = `${toPascalCase(n.key)}SpaceNode`;
      unionMembers.push(nodeAlias);
      const rawTypes = n.typeValues!;
      const resolvedTypes = [...new Set(rawTypes.map((t) => resolveNodeType(t, typeAliases)))];
      const typeArgs = [resolvedTypes.map(formatLiteral).join(' | ')];
      if (rawTypes.length !== resolvedTypes.length || rawTypes.some((t, i) => t !== resolvedTypes[i])) {
        typeArgs.push(rawTypes.map(formatLiteral).join(' | '));
      }
      blocks.push('', `export type ${nodeAlias} = SpaceNode<${schemaDataType}, ${typeArgs.join(', ')}>;`);
    }

    const unionBody = unionMembers.join(' | ');
    const singleLine = `export type ${schemaPrefix}SpaceNode = ${unionBody};`;
    const indentedLine = `export type ${schemaPrefix}SpaceNode =\n  ${unionBody};`;
    const formattedUnion =
      singleLine.length <= 120
        ? singleLine
        : unionBody.length + 3 <= 120
          ? indentedLine
          : `export type ${schemaPrefix}SpaceNode =\n${unionMembers.map((m) => `  | ${m}`).join('\n')};`;
    blocks.push('', `/** Discriminated union of every node type declared in \`${sourceLabel}\`. */`, formattedUnion);
  }

  return `${blocks.join('\n')}\n`;
}
