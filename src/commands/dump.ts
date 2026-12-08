import { assembleSpaceGraph } from '../load-space-graph';
import { readSpace } from '../read/read-space';
import type { FilterParams } from '../schema/metadata-contract';
import { exportSpaceGraph } from '../space-graph-data';
import type { ReadSpaceResult, SpaceContext } from '../types';

export interface DumpOptions {
  /** Named filter view (from space config or schema `$metadata.views`) or a raw filter DSL expression. */
  filter?: string;
  /** Parameter values for a named filter view's declared parameters. */
  param?: FilterParams;
  /** Hierarchy used when evaluating the filter (default: the main hierarchy). */
  hierarchy?: string;
  /** Emit SpaceGraphData (nodes, hierarchies, and filter views) instead of nodes, source and diagnostics. */
  graph?: boolean;
}

/**
 * Build the dump payload: every parsed node, or only nodes matched by a filter.
 *
 * Unfiltered dumps include nodes of an unknown type, since dump is a debugging aid.
 * Filtered dumps match show/render: the filter runs over the graph of nodes with a known type.
 */
export async function buildDump(context: SpaceContext, options: DumpOptions = {}): Promise<ReadSpaceResult> {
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

export async function dump(context: SpaceContext, options: DumpOptions = {}) {
  const { nodes, source, diagnostics } = await buildDump(context, options);
  const output = options.graph
    ? exportSpaceGraph(nodes, context.schema.metadata, { views: context.views })
    : { nodes, source, diagnostics };
  console.log(JSON.stringify(output, null, 2));
}
