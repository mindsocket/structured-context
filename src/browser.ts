// Public entry point: do not add exports without the maintainer's agreement (AGENTS.md, "Public API surface").
/**
 * Browser-safe API for structured-context: nothing here imports Node built-ins.
 *
 * Rebuild and filter a graph that a server exported with exportSpaceGraph:
 *
 *   import { applyFilter, resolveFilterViewParameters, spaceGraphFrom } from 'structured-context/browser';
 *   const data = await (await fetch('/graph.json')).json();
 *   const graph = spaceGraphFrom(data);
 *   const params = resolveFilterViewParameters(data, 'my-view', graph);
 *   const filtered = await applyFilter(graph, 'my-view', { views: data.views });
 *
 * Everything here is also exported from `structured-context/api`. Derive other types from these, e.g.
 * `Parameters<typeof spaceGraphFrom>[0]` for the exported data or `SpaceNode['id']` for a node id.
 */

export { applyFilter, resolveFilterViewParameters } from './filter/parameters';
export type { SpaceGraph } from './space-graph';
export { spaceGraphFrom } from './space-graph-data';
export type { SpaceNode } from './types';
