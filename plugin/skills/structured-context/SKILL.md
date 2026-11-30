---
name: structured-context
description: >
  Use when working with structured-context (sctx): validating markdown content after edits and fixing what validation reports, authoring or
  debugging schemas and rules, running sctx commands, or troubleshooting validation and setup errors.
---

# structured-context

`structured-context` validates Obsidian markdown frontmatter against JSON schemas. Content lives in
**spaces** (directories of `.md` files or a single "on-a-page" format); schemas define entity types, properties, and rules.
Rules are JSONata expressions, semantic rules evaluated by a model provider (only with `--semantic`), or both.

## Version compatibility

Before starting work, verify `sctx` is installed and check the version:

!`sctx --version`

The plugin version is listed in `plugin/.claude-plugin/plugin.json`. A match on **minor version** (e.g. both `0.9.*`) indicates compatibility. If the installed `sctx` minor version differs from the plugin minor version, warn the user — behaviour may differ from what the skill describes.

If not installed, run `bun install -g structured-context`

## Config

**Always read the config first** with `sctx spaces`: it shows the config in use, its spaces and any problems, each with a
code (see `references/troubleshooting.md`). Config files are JSON5 (comments and trailing commas allowed), so strict
JSON tools (`jq`, `json.load`) will fail on them; verify edits with `sctx spaces`. `sctx docs config` covers
config discovery and `sctx spaces add`. If there is no config yet, use the setup-space skill.

## Orientation

Before working with a space, use these to understand what's configured:

```bash
sctx spaces --config <cfg>                        # per-space: path, schema, fieldMap, templates, miro
sctx schemas list --config <cfg>                  # list available schemas by name
sctx schemas show --space <name> --config <cfg>  # entity types, properties, rules, enums + registry
sctx schemas show <filename>                      # inspect a bundled partial (e.g. _sctx_base.json)
sctx docs                                         # full README
sctx docs config                                  # plugin config reference (fieldMap, typeInference, etc.)
sctx docs concepts                                # terminology reference
sctx docs semantic-rules                          # semantic rule reference
sctx providers --config <cfg>                     # model providers for --semantic
```

`spaces` is the starting point — it shows each space as a block with its schema name, `fieldMap`
mappings (if any), template config, and whether Miro is configured.

`schemas list` shows all available schema names — use this first to discover what schemas exist before inspecting one.

`schemas show --space` is the primary schema tool — it lists entity types and their properties (required marked with `*`), the hierarchy, **adjacent relationships**, all rules with descriptions, definitions with enum values, and the loaded schema registry. **Run this before authoring content or writing rules** to ensure you use the correct field names and types. The registry section
at the bottom shows which bundled and local partials are in scope for `$ref` targets.

`schemas show <filename>` (e.g. `_sctx_base.json`) reveals available definitions in bundled
partials.

## Commands for working with spaces

```
validate <space>       Validate space content against schema (--watch for live)
validate-file <path>   Validate one file within its space (after a single-file edit)
show <space>           Output the node hierarchy
dump <space>           Output parsed node data as JSON
diagram <space>        Generate Mermaid diagram (--output <file>)
render <space> <fmt>   Render a space in a given format
miro-sync <space>      Sync to Miro board (requires MIRO_TOKEN env var + miro plugin config with boardId)
template-sync <space>  Sync Obsidian templates from schema examples
plugins                List available plugins
```

All commands except `validate-file` require a registered space name. Run `sctx --help` or `sctx <command> --help` for flags.

### When to run `--semantic`

Verdicts are cached on disk per space, so repeat runs only judge changed inputs. Run `validate-file <path> --semantic` (after targeted edits) or `validate <space> --semantic` (for broader reviews) when:

- The work warrants it — for example, substantive content edits, content quality reviews, or authoring and testing semantic rules.
- The user asks, or project instructions specify it.

`.claude/structured-context.local.md` opts this project's validation hooks into semantic checks: set `semantic: true`, or a provider name, in its frontmatter. The opt-in is the user's own, so keep the file out of git (`.claude/*.local.md` in `.gitignore`). While it is on, the hooks run semantic checks on each turn's edits, so skip manual `--semantic` runs after routine edits. Still run `--semantic` for read-only reviews (including pre-existing issues), for authoring or testing semantic rules, or when the user asks.

Do not run `--semantic` on every routine edit. If a provider is configured and it is unclear whether a semantic check is wanted, offer to run it.

**`dump` is the key debugging tool.** Use it to verify `fieldMap` remapping is working or to
inspect exactly what JSONata rules see when a rule fires unexpectedly.

To show a space's map views as a shareable Claude artifact, use the publish-map-view skill.

## Acting on validation issues

These defaults apply unless the project's instructions say what you may change without asking.

- **Fix gates first.** A `gated` issue names the node whose failure suppressed its rules (`gatedBy`). Fix that node and re-validate, rather than working on the nodes it gated.
- **Fix mechanical issues** (`parse`, `schema`, `duplicate`, `broken-link`, `hierarchy`) when the schema and the content make the correct value clear. Ask when they don't, for example when a node could take more than one parent or enum value.
- **Bring rule violations to the user.** Read the rule's category and description in `schemas show --space <name>`. Offer the remedies that fit: edit the content, change the schema, or leave it.
- **Re-validate** after each change.

When one run reports many issues, follow `references/fix-loop.md`.

## Embedded nodes and Relationships

Embedded nodes live inside another node's markdown file (as matched headings, or opt-in lists/tables) rather than as separate files.

**Adjacent Relationships** determine how these are parsed:
- **Heading matching:** A heading matching a relationship `matcher` (case-insensitive or `/regex/`) becomes an embedded node of that child type owning its section. When `plugins.markdown.embedded` enables `lists` or `tables` for the enclosing type, a following list or table under the matched heading is parsed as child nodes instead.
- **Agnostic parsing:** The parser uses the semantic grandparent as the parent for items matched via a relationship heading.
- **Node content:** an embedded node's `content` is the markdown it owns; the containing page's `content` is the body outside its embedded nodes. Run `sctx docs concepts` (Node content) for the exact rules.
- **`fieldOn` direction:** Relationships support two link directions. `fieldOn: "child"` (default) writes the parent wikilink into the relationship's `field` on each child node (not hardcoded to `parent`). `fieldOn: "parent"` instead populates the parent node's array field with `[[Child]]` wikilinks — use this when the content model lists children on the parent (e.g. `activity.tasks`). When `fieldOn: "parent"`, child nodes do not get a `parent` field from the relationship.

**When to use sub-entities:**
- For fine-grained items like `Assumption`, `Risk`, or `Requirement` that would clutter the filesystem if separate.
- When you want to group related child nodes under a stable heading in a parent's body.
- For developing a template page with structured headings and lists or tables to fill in.

## Authoring content frontmatter

When writing or editing Obsidian markdown frontmatter:

- **Do not include `title`** — Obsidian derives the page title from the filename.
- **Tags use plain strings** — In Obsidian frontmatter, tags are listed as plain strings without a `#` prefix (e.g. `tags: [productivity, reading]`). The `#` prefix is only used for inline tags in the document body.
- **Check entity descriptions before assigning a type to an existing document** — Run `schemas show --space <name>`. The description for each entity type, as well as any rules, should be carefully considered as part of determining that a type is appropriate for an existing document.
- **Link to folder-index pages by path suffix** — When `folderIndex` is configured (e.g. `Overview`), the derived folder title is display-only, not a link target. Link as `[[Folder/Overview]]`.

## Non-obvious issues

**Files missing from results (low `Valid` count)** — files without a `type` field are not nodes and are skipped silently. The space may use a different field name for the entity discriminator
(e.g., `record_type`): configure `fieldMap` in the space config to remap it to `type`, or `typeInference` to infer types from folders.

**Rule violations on every node of a type** — the rule may be too strict or misconfigured. Use `dump` to verify
what the rule actually sees in the `current` object, then adjust the rule in the schema.

**`show`/`diagram` show only orphans and non-hierarchy types** — relationship-only children appearing under `Other (not in hierarchy)` in `show` is expected; check `resolvedParents` in `dump` to verify relationship links. If hierarchy nodes are missing, the schema's `$metadata.hierarchy` may lack edge configuration for the space's relationship fields, or the nodes may belong to another hierarchy (pass `--hierarchy <name>`). Use `schemas show --space <name>` to check the hierarchy definition. Each non-root level can define a `field` entry (overriding default `parent:` field, and optionally `fieldOn: "parent"` / `multiple: true`) to wire up the correct relationship field.

**A frontmatter wikilink field is not wired as a parent/child edge** — structured-context only resolves graph edges declared in `$metadata.hierarchy.levels` or `$metadata.relationships`. Other frontmatter wikilinks are treated as informational content links (broken targets emit `info`, not errors, and never populate `resolvedParents`).

## Troubleshooting Common Errors

| Error Message | Likely Cause | Solution |
|---------------|--------------|----------|
| `Invalid type "X". Valid types are: ...` | Type not defined in the schema (or a typo) | Check `schemas show --space`; fix the type or add an alias |
| `must have required property 'X'` | Required schema property missing | Check `schemas show --space` to see required properties |
| `Link target "X" in field "parent" not found` | Broken wikilink | Fix the link, or ensure the target file exists and has that name |
| `Link target "X" in field "parent" is ambiguous (matches multiple nodes)` | Several nodes share that name, for example `Overview.md` in different folders | Link with enough of the path to be unique, such as `[[alpha/Overview]]` |
| `[rule-id] ... (Rule error: ...)` | A rule's `expression` failed to evaluate (syntax or runtime error) | Verify the expression with `dump` and a JSONata tester |
| `Rule "X" extends "Y", but no rule template ... has that id` | `extends` names a rule that is missing or lacks `"abstract": true` | Import the partial that holds the template (bundled ones are in `sctx://core/_semantic_patterns`), or fix the id |
| `[rule-id] ... (Semantic evaluation error: ...)` | The model provider call failed, or input is still over the per-node input cap after trimming | Check `sctx providers` and the API key; narrow `semantic.scope` or drop `includeContent` |

## Plugins

structured-context supports **plugins** for extending capabilities. Currently, parse plugins allow reading spaces from sources other than markdown (which is a built-in plugin).

For full plugin and markdown plugin config reference (fieldMap, typeInference, folderIndex, templateDir, filter views), run:

```bash
sctx docs config
```

## References

- **`references/schema-authoring.md`** — schema file structure, `$metadata`, rules (expression and semantic) (run `sctx docs schema` for schema dialect reference)
- **`references/schema-design.md`** — process for designing a schema from existing content
- **`references/fix-loop.md`** — working through many validation issues at once, such as after setup, a schema change or an import
- **`references/troubleshooting.md`** — error codes from `sctx spaces` and the hooks, with the fix for each

For CLI and config reference, use `sctx docs <topic>` (topics: `concepts`, `config`, `schema`, `rules`, `semantic-rules`).
