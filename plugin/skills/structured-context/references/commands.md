# structured-context Command Reference

Install the CLI globally:

```bash
bun install -g structured-context
```

Then use the `sctx` command for all operations. Always pass `--config <path>` when the config is not in the default location.

## validate

```bash
sctx validate <space> [--watch] [--config <path>] [--depth <n>] [--filter <view-or-expression>] [--param <key=value>] [--include-gated] [--semantic [provider]] [--no-cache] [--rejudge] [--cached-only] [--rule-filter <dim=values>]
```

Validates all `.md` files in the space against the JSON schema. For each file:
- Extracts YAML frontmatter
- Skips files with no frontmatter or no `type` field (after `fieldMap` remapping)
- Runs JSON schema validation
- Runs reference checks (wikilinks → known node titles)
- Runs rules from `$metadata.rules` (each rule's `expression`; its `semantic` part only with
  `--semantic`), with cascade gating: a
  schema or hierarchy failure, or a gating violation, on a node stops rule evaluation for the
  nodes below it. Each gated node gets a `gated` issue at `info` severity naming the gate and
  its cause, so you know what wasn't checked and why.
- Checks hierarchy ordering

`--depth <n>` restricts evaluation to hierarchy nodes within `n` breadth-first levels from
the top — useful for fixing a space level by level (fix the top, re-run with a deeper
`--depth`, repeat). `--filter <view-or-expression>` (with `--param <key=value>`) scopes rule
evaluation and reporting to a subset of nodes while keeping full-space link, hierarchy and
gating context. `--include-gated` evaluates rules on gated nodes anyway, still reporting
them as gated — use it to surface cheap bottom-up checks even below a gate.
`--semantic` also evaluates the `semantic` part of rules through the configured model provider
(costly; off by default; `--semantic <provider>` uses that configured provider instead; `sctx providers`
lists them). Verdicts are cached by default (`--rejudge` refreshes; `--cached-only` reads cached verdicts and reports uncached checks without calling the provider; `--no-cache` bypasses). When input for a node exceeds the per-node input cap, node bodies are trimmed and the run
summary says which rules were affected. `--rule-filter <dimension>=<values>` (repeatable; category,
severity, type, id) narrows which rules run. `--json` prints machine-readable results.

Exit codes: `0` = clean (warning and info rule violations don't fail), `1` = validation errors found.

**Scenarios:**

```bash
# Validate after editing content
sctx validate <space>

# Watch mode — re-validates on file changes
sctx validate <space> --watch
```

## validate-file

```bash
sctx validate-file <path> [--json] [--include-gated] [--semantic [provider]] [--no-cache] [--rejudge] [--cached-only] [--rule-filter <dim=values>]
```

Validates one file within its space: the space is found from the configured space paths, and
the whole space is read so links, hierarchy and gating resolve as in `validate`. Reports only
that file's issues; with `--semantic`, only that file's nodes are sent to the model provider.
Takes a file path, not a space name. A file outside every space reports nothing and exits `0`.
Use it after editing a single file.

## query

```bash
sctx query <space> [--filter <view-or-expression>] [--param <key=value>] [--hierarchy <name>] [--fields <fields>] [--format jsonl|json|graph]
```

Reads nodes as data. The default `jsonl` format prints one JSON row per node, with `id`,
`resolvedType`, `resolvedParentIds` (when the node has parents) and its fields. Use it to read
the nodes a task needs instead of the full record.

**`--fields`** takes comma-separated selectors. `field` applies to every row; `type.field` and
`type.*` apply to rows of that type only. They never join: related nodes are their own rows,
brought in by `SELECT`, and linked by `resolvedParentIds`.
A filter view's `fields` key sets the default selection, and `--fields` overrides it.
`sctx schema show --space <space>` lists each type's fields.

**`--filter`** accepts either a named view (defined in schema or space config) or an inline
filter expression. Pass repeatable `--param <key=value>` flags for a parameterised filter view's
declared parameters (`render` and `validate` accept `--param` too). Unfiltered output includes
nodes of an unknown type; a filter runs over the graph of nodes with a known type.

**`--format json`** outputs `{ nodes, source, diagnostics }`, the full parsed record. Each node
carries `resolvedParents` (parent refs with the edge field and kind) and `resolvedLinks`. Use it
to debug rule violations ("why is this rule firing?"), verify `fieldMap` remapping, or inspect
what JSONata expressions see. **`--format graph`** outputs the space graph format, for a program
to load (see "Space graph format" in `sctx docs concepts`).

```bash
# Active solutions, with the title of each opportunity above them
sctx query <space> --filter "SELECT ancestors(opportunity) WHERE resolvedType='solution' and status='active'" --fields solution.status,opportunity.title

# Ancestor attribute filter (solutions under an active opportunity)
sctx query <space> --filter "WHERE resolvedType='solution' and \$exists(ancestors[resolvedType='opportunity' and status='active'])"

# Named view from config
sctx query <space> --filter my-view-name

# Inspect one node's full record
sctx query <space> --format json | jq '.nodes[] | select(.title == "My Node Title")'

# Join nodes with their validation errors
sctx validate <space> --json > v.json
sctx query <space> --format json | jq --slurpfile v v.json '.nodes[] | .id as $id | {id, resolvedType, issues: [$v[0].issues[] | select(.nodeId == $id)]}'
```

**Filter expression syntax:** `WHERE {jsonata}` | `SELECT {spec} WHERE {jsonata}` | `SELECT {spec}` | bare JSONata.
Within the WHERE predicate, node fields (e.g. `resolvedType`, `status`) are directly accessible. Two
traversal arrays are also available per node:
- `ancestors[]` — ancestor nodes nearest-first, each with `_field`, `_kind`, `_hierarchy` (hierarchy edges only), `_selfRef` edge metadata
- `descendants[]` — descendant nodes, same structure

The SELECT spec is a comma-separated list of directives that expand the result set:
`ancestors[(type)]`, `descendants[(type)]`, `siblings`,
`relationships[(childType | parentType:childType | parentType:field:childType)]`

**Named views** are defined in the space config:
```json5
{
  views: {
    "active-solutions": {
      expression: "SELECT ancestors(opportunity) WHERE resolvedType='solution' and status='active'",
      fields: ["solution.status", "opportunity.title"]
    }
  }
}
```

## render

```bash
sctx render <space> <format> [--filter <view-or-expression>] [--param <key=value>] [--hierarchy <name>] [--out <path>] [--force] [--data <key=value>]
```

Renders a space as a presentation. `sctx render list [space]` lists the formats.

- `markdown.bullets` prints the hierarchy as an indented tree. Use it to browse structure, check
  parent links and spot orphans. It uses the hierarchy edge config in `$metadata.hierarchy.levels`
  (`field`, `fieldOn`, `multiple`); if that is misconfigured, the tree looks flatter than expected.
- `mermaid.graph` prints a Mermaid `graph TD` diagram, colour-coded by type, with orphans
  clustered separately.

**`--hierarchy`** names the hierarchy to render when the schema imports several (default: the main
hierarchy). `schemas show --space <name>` lists the hierarchy names. On `query`, it names the hierarchy
`--filter` runs over.

```bash
sctx render <space> markdown.bullets --filter my-view-name
sctx render <space> mermaid.graph --out /tmp/tree.mmd
```

## miro-sync

```bash
sctx miro-sync <space> [--new-frame <title>] [--dry-run] [--verbose] [--config <path>]
```

Syncs space nodes to a Miro board. Requires:
- `MIRO_TOKEN` environment variable
- `boardId` set in `plugins.miro` for the space

First sync: use `--new-frame "Frame Title"` to create a new frame; the resulting `frameId`
is auto-saved to the miro plugin config. Subsequent syncs reuse the cached frame ID.

Sync is one-way (structured-context → Miro). Manual edits to managed cards in Miro are overwritten.

```bash
# First sync to a new frame
MIRO_TOKEN=xxx sctx miro-sync <space> --new-frame "My Frame"

# Dry run to preview changes
MIRO_TOKEN=xxx sctx miro-sync <space> --dry-run
```

## template-sync

```bash
sctx template-sync <space> [--create-missing] [--dry-run] [--config <path>]
```

Keeps Obsidian template files in sync with schema `examples`. For each node type:
- Finds the template file (using `templatePrefix` + type name)
- Rewrites frontmatter from schema `examples` and property `description` fields
- `--create-missing` creates template files for types that don't have one yet
- `--dry-run` previews changes without writing

Requires `templateDir` (and optionally `templatePrefix`) set in the space's `plugins.markdown` config.

```bash
# Preview template updates
sctx template-sync <space> --dry-run

# Create missing templates
sctx template-sync <space> --create-missing
```

## schemas types

```bash
sctx schemas types [file] [--space <name>] [-o <path>]
```

Generates TypeScript types, `as const` enum tuples, and a discriminated `SpaceNode` union from a schema (stdout by default, or written to `-o <path>`).

## Config structure

```json5
{
  spaces: [
    {
      name: 'my-space',         // used in all CLI commands
      path: '../content',        // relative to the config root, or absolute
      schema: 'my-schema.json',  // file name (.sctx/schemas/, plugins, bundled), relative path, or absolute
      plugins: {
        markdown: {
          fieldMap: {              // optional: remap frontmatter field names
            record_type: 'type',   //   read record_type as type (entity discriminator)
          },
          templateDir: '../templates',
          templatePrefix: '',
        },
        miro: {
          boardId: 'xxx',
          frameId: 'xxx',  // auto-populated by --new-frame
        },
      },
      views: {
        'active-solutions': { expression: "WHERE resolvedType='solution' and status='active'" },
      },
    }
  ]
}
```

All commands except `validate-file` require a registered space name (not an arbitrary path).

A top-level `schema` is the default for spaces that don't set one.
