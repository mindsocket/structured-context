import { SctxError } from '../errors';
import { assembleSpaceGraph } from '../load-space-graph';
import { readSpace } from '../read/read-space';
import type { FilterParams } from '../schema/metadata-contract';
import { extractEntityInfo, resolveNodeType } from '../schema/schema';
import { exportSpaceGraph } from '../space-graph-data';
import type { ReadSpaceResult, SpaceContext, SpaceNode } from '../types';

export const QUERY_FORMATS = ['jsonl', 'json', 'graph'] as const;
type QueryFormat = (typeof QUERY_FORMATS)[number];

export interface QueryOptions {
  /** Named filter view (from space config or schema `$metadata.views`) or a raw filter DSL expression. */
  filter?: string;
  /** Parameter values for a named filter view's declared parameters. */
  param?: FilterParams;
  /** Hierarchy used when evaluating the filter (default: the main hierarchy). */
  hierarchy?: string;
  /** Output format (default: jsonl). */
  format?: string;
  /** Field selectors for jsonl rows; overrides the filter view's `fields`. */
  fields?: string[];
}

/**
 * Read the space and keep the nodes matched by the filter, or every parsed node when there is none.
 *
 * Unfiltered results include nodes of an unknown type. A filter runs over the graph of nodes with a known type.
 */
export async function queryNodes(context: SpaceContext, options: QueryOptions = {}): Promise<ReadSpaceResult> {
  const readResult = await readSpace(context);
  if (!options.filter && (!options.param || Object.keys(options.param).length === 0)) return readResult;

  const graph = await assembleSpaceGraph(context, {
    filter: options.filter,
    filterParams: options.param,
    hierarchy: options.hierarchy,
    readResult,
  });
  const nodes = readResult.nodes.filter((node) => graph.nodes.get(node.id) === node);
  return { ...readResult, nodes };
}

/** The fields each row gets: all of the node's fields, or the named ones. */
type RowFieldSelection = { all: boolean; names: string[] };

/**
 * Parse field selectors into a selection per resolved type. A bare `field` (or `*`) applies to every row;
 * `type.field` (or `type.*`) to rows of that resolved type only. Unknown types and fields fail before any output.
 */
function parseFieldSelectors(context: SpaceContext, selectors: string[]): (resolvedType: string) => RowFieldSelection {
  const fieldsByType = new Map(
    extractEntityInfo(context.schema, context.schemaRefRegistry).map((e) => [e.type, new Set(e.properties)]),
  );
  const allFields = new Set([...fieldsByType.values()].flatMap((fields) => [...fields]));
  const everyRow: RowFieldSelection = { all: false, names: [] };
  const byType = new Map<string, RowFieldSelection>();

  for (const selector of selectors) {
    const dot = selector.indexOf('.');
    let selection = everyRow;
    let field = selector;
    if (dot >= 0) {
      const type = resolveNodeType(selector.slice(0, dot), context.schema.metadata.typeAliases);
      field = selector.slice(dot + 1);
      const typeFields = fieldsByType.get(type);
      if (!typeFields) {
        throw new SctxError(
          'E_INVALID_OPTIONS',
          `Unknown type "${selector.slice(0, dot)}" in field "${selector}". Types: ${[...fieldsByType.keys()].join(', ')}.`,
        );
      }
      if (field !== '*' && !typeFields.has(field)) {
        throw new SctxError(
          'E_INVALID_OPTIONS',
          `Type "${type}" has no field "${field}" (in "${selector}"). Its fields: ${[...typeFields].join(', ')}.`,
        );
      }
      selection = byType.get(type) ?? { all: false, names: [] };
      byType.set(type, selection);
    } else if (field !== '*' && fieldsByType.size > 0 && !allFields.has(field)) {
      // A schema without node types (no `oneOf`) gives no field list to check a bare field against.
      throw new SctxError(
        'E_INVALID_OPTIONS',
        `No type in the schema has a field "${field}". Fields: ${[...allFields].sort().join(', ')}.`,
      );
    }
    if (field === '*') selection.all = true;
    else if (!selection.names.includes(field)) selection.names.push(field);
  }

  return (resolvedType) => {
    const scoped = byType.get(resolvedType);
    return {
      all: everyRow.all || Boolean(scoped?.all),
      names: [...everyRow.names, ...(scoped?.names.filter((n) => !everyRow.names.includes(n)) ?? [])],
    };
  };
}

/** A row: the node's identity and parent ids, then its selected fields. */
function toRow(node: SpaceNode, selection: RowFieldSelection): Record<string, unknown> {
  const { type: _rawType, ...data }: Record<string, unknown> = { ...node.schemaData, title: node.title };
  const parentIds = [...new Set(node.resolvedParents.map((r) => r.id))];
  const row: Record<string, unknown> = {
    id: node.id,
    resolvedType: node.resolvedType,
    ...(parentIds.length > 0 ? { resolvedParentIds: parentIds } : {}),
  };
  const names = selection.all ? Object.keys(data) : selection.names;
  for (const name of names) {
    if (name !== 'id' && data[name] !== undefined) row[name] = data[name];
  }
  return row;
}

function resolveFormat(format: string | undefined): QueryFormat {
  const chosen = format ?? 'jsonl';
  if (!(QUERY_FORMATS as readonly string[]).includes(chosen)) {
    throw new SctxError('E_INVALID_OPTIONS', `Unknown format "${chosen}". Choose one of: ${QUERY_FORMATS.join(', ')}.`);
  }
  return chosen as QueryFormat;
}

/** The field selectors for jsonl rows: the given ones, else the named filter view's `fields`, else all fields. */
function resolveFieldSelectors(context: SpaceContext, options: QueryOptions): string[] {
  if (options.fields) return options.fields;
  const view =
    options.filter && Object.hasOwn(context.views, options.filter) ? context.views[options.filter] : undefined;
  return view?.fields ?? ['*'];
}

export async function query(context: SpaceContext, options: QueryOptions = {}): Promise<void> {
  const format = resolveFormat(options.format);
  if (options.fields && format !== 'jsonl') {
    throw new SctxError('E_INVALID_OPTIONS', `Fields apply to jsonl rows only, not to the ${format} format.`);
  }
  const rowSelection =
    format === 'jsonl' ? parseFieldSelectors(context, resolveFieldSelectors(context, options)) : undefined;

  const { nodes, source, diagnostics } = await queryNodes(context, options);

  if (rowSelection) {
    for (const node of nodes) console.log(JSON.stringify(toRow(node, rowSelection(node.resolvedType))));
    return;
  }
  const output =
    format === 'graph'
      ? exportSpaceGraph(nodes, context.schema.metadata, { views: context.views })
      : { nodes, source, diagnostics };
  console.log(JSON.stringify(output, null, 2));
}
