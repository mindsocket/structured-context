---
title: "Programmatic API"
---

# Programmatic API

The package exposes a library entry point at `structured-context/api` for embedding the
tooling in other applications. It runs the same Read → Validate → Graph pipeline the CLI uses;
see [architecture.md](architecture.md#information-flow) for that flow.

## Main building blocks

| Export | Purpose |
| --- | --- |
| `loadConfig()` | Load the resolved config (spaces, schemas) from the standard config locations. |
| `createSpaceContext(spaceName, config, options?)` | Build a `SpaceContext` for a named space (resolves schemas and merges schema and space filter views). |
| `readSpace<TNode>(context)` | Read a space into a flat `ReadSpaceResult<TNode>` (`nodes`, `parseIssues`, `diagnostics`, `source`). |
| `refreshReadResult<TNode>(context, previous, changedFiles)` | Incrementally update a `ReadSpaceResult<TNode>` for changed space-relative files and re-resolve graph edges. |
| `loadSpaceGraph(spaceName, config, options?)` | Read, assemble, and optionally filter a space into a navigable `SpaceGraph`. |
| `assembleSpaceGraph(context, options?)` | Assemble (and optionally filter) a graph from a context you already hold. |
| `applyFilter(graph, filter, options?)` | Evaluate a named filter view (or inline filter expression) with optional parameters against a `SpaceGraph`. |
| `resolveFilterViewParameters(source, viewName, graph)` | Resolve a named filter view's parameters and choices for a `SpaceGraph` from a `SpaceContext` or exported space graph data. |
| `buildSpaceGraph(nodes, hierarchy?)` | Build a navigable `SpaceGraph` directly from an array of `SpaceNode`s and a `Hierarchy` definition. |
| `exportSpaceGraph(nodes, metadata, options?)` | Turn nodes, the schema's hierarchies, and optional filter views into plain JSON for another process. See [Space graph format](#space-graph-format). |
| `spaceGraphFrom(data, options?)` | Build a `SpaceGraph` from that JSON. |
| `validateSpace(context, options?)` | Run full validation (schema, references, rules, duplicates) over a space. |
| `validateFile(filePath, config)` | Validate a single file within its space. |
| `listSchemas(options?)` | List the schemas available to a config: bundled, plugin-contributed and configured. |
| `generateSchemaTypes(loaded, options?)` | Generate TypeScript types, `as const` enum tuples, and a discriminated `SpaceNode` union from a loaded schema and its `$ref` registry. |
| `formatWikilink(target, alias?)` | Format a target into an Obsidian wikilink (`[[target]]` or `[[target|alias]]`). |
| `parseWikilink(link)` | Parse a wikilink or target string into `{ target, anchor?, displayText? }`. |
| `wikilinkToTarget(link)` | Extract the plain target lookup key from a wikilink string. |
| `buildTargetIndex(nodes)` | Build a fast lookup index mapping link target strings to nodes (marking ambiguous targets as `null`). |

Read each [validation issue](concepts.md#validation-results-and-nodes)'s `severity` rather than deriving it from `kind`.

## Space graph format

`exportSpaceGraph` returns the [space graph format](concepts.md#space-graph-format):

```jsonc
{
  "formatVersion": 2,
  "hierarchies": [/* Hierarchy */],
  "mainHierarchy": "…",
  "nodes": [/* SpaceNode */],
  "views": { /* optional filter views */ }
}
```

Edges are each node's `resolvedParents`. An exported subset keeps its edges to nodes outside the subset. The
receiver picks the hierarchy when it builds the graph.

`structured-context/browser` holds what a browser needs to load and filter the data, and imports no Node built-ins.
Everything in it is also exported from `structured-context/api`. Derive other types from its exports, such as
`Parameters<typeof spaceGraphFrom>[0]` for the data.

```ts
// Server
const { nodes } = await readSpace(context);
const data = exportSpaceGraph(nodes, context.schema.metadata, { views: context.views });

// Browser
import { applyFilter, resolveFilterViewParameters, spaceGraphFrom } from 'structured-context/browser';
const graph = spaceGraphFrom(data, { hierarchy: 'work' });
const params = resolveFilterViewParameters(data, 'my-view', graph);
const filtered = await applyFilter(graph, 'my-view', { views: data.views, params: { goal: ['g1.md'] } });
```

`sctx dump <space> --graph` prints the same data. The JSON Schema for each released
`formatVersion` ships in `schemas/generated/space-graph/`, named by version, and `latest.json` is the newest.

## Usage

```ts
import {
  loadConfig,
  loadSpaceGraph,
  assembleSpaceGraph,
  createSpaceContext,
  readSpace,
  validateSpace,
} from 'structured-context/api';

const config = loadConfig();

const graph = await loadSpaceGraph('my-space', config, { filter: 'my-view' });

// Read once; assemble and validate from the same read.
const context = createSpaceContext('my-space', config);
const readResult = await readSpace(context);
const sharedGraph = await assembleSpaceGraph(context, { readResult });
const validation = await validateSpace(context, { readResult });
```

## Schema-derived TypeScript types

`generateSchemaTypes` turns a loaded schema (from `loadSchema` or `createSpaceContext`) into TypeScript object types, `as const` enum tuples, and a discriminated `SpaceNode` union. `sctx schemas types` runs the same generator from the CLI, with `--check` to verify a generated file is up to date.

Pass the generated union to `readSpace<MySpaceNode>(context)` to narrow `node.schemaData` by `node.resolvedType` without casts:

```ts
import { createSpaceContext, loadConfig, readSpace } from 'structured-context/api';
import type { MySpaceNode } from './generated/schema-types';

const context = createSpaceContext('my-space', loadConfig());
const { nodes } = await readSpace<MySpaceNode>(context);
for (const node of nodes) {
  if (node.resolvedType === 'goal') {
    console.log(node.schemaData.title);
  }
}
```

The type argument is a TypeScript assertion, not a runtime check: `readSpace` returns every parsed node. Run `validateSpace` to confirm that the nodes match the schema.

## Hand-assembled config

A `Config` can be built in memory. Pass `configDir` with it, since relative paths in plugin config resolve from the
[config root](config.md#config-file-location) and an in-memory config has none:

```ts
import { loadSpaceGraph, type Config } from 'structured-context/api';

const config: Config = {
  spaces: [{ name: 'my-space', path: '/abs/path/to/space', schema: '/abs/path/to/schema.json' }],
};
const graph = await loadSpaceGraph('my-space', config, { configDir: process.cwd() });
```

## Resources

`resourceDir(root, name)` finds one kind of resource (such as `plugins` or `map-views`) for a config root, by
the [resources folder](config.md#resources-folder) layout. A tool that adds its own kind of resource uses it too.

A plugin ships its own resources in `<pluginRoot>/<kind>/`, or in the folder its `package.json` names under
`"sctx": { "<kind>": "…" }`. Plugin schemas use the `schemas` kind.

## Plugin render hooks

A plugin adds formats to `sctx render` with a `render` hook (`RenderHook`).
