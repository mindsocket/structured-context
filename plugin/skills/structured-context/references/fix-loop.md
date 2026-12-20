# Bulk fix loop

Use this loop when one run reports many issues at once. This happens after setting up a space over existing notes, after a schema change, when importing or migrating content, when combining content written against several schemas, and in a periodic review of a space that has drifted.

## Before editing

- **Agency:** the project's instructions (`CLAUDE.md`, `AGENTS.md`, memory) can say what you may change without asking, and whether to commit. Follow them. Without such instructions, fix only mechanical issues and bring the rest to the user.
- **Undo:** if the space is in git and has uncommitted changes, suggest a commit before bulk edits. If it is not under version control, say that the edits cannot be rolled back, and confirm before making them.
- **No user present:** leave the issues your agency does not cover untouched, and report them as decisions (below) for the user to answer later.

## The loop

1. Run `sctx validate <space> --json` and group the `issues` by `kind`, and rule issues by `ruleId`. A large group usually has one cause.
2. Work from the top of the hierarchy down. `--depth 1` validates only the root level. Fix it, then raise the depth. Fix gates before the nodes they gate.
3. Re-validate after each group of edits.
4. Stop when no `error` issues remain, or only issues that need a decision.
5. Semantic rules come last, once deterministic checks pass. `--cached-only` lists the rules with no cached verdict under `uncachedSemantic`, without calling a model. Run `--semantic` once if the project opted in or the user asks.

## Fix the cause, not each file

- **Other field or type names:** when many files fail because they use another field name or type name, map the names before rewriting files. Use `fieldMap` or `typeInference` in the space config (`sctx docs config`), or type `aliases` in the schema. Rewrite the files only when the user wants the content itself to change.
- **Broad class of issues or strict rule:** when a check (such as `no-type` or `invalid-type` in a mixed knowledge base) or a rule fires across many nodes and the user agrees to relax it temporarily or permanently, lower its severity by one or two levels (or set it to `ignore`) under `validation.severity` in space config (`sctx docs config`).
- **A schema that does not fit:** when a constraint or rule fails on most nodes of a type, the schema may be wrong rather than the content. Check what the rule sees with `sctx query <space> --format json`, then propose a schema change. Change a local schema (in `.sctx/schemas/`), not a bundled one.

## Presenting decisions

Group decisions by cause, such as one rule or one missing field, not by file. For each group, give:

- What fails, how many nodes, and two or three examples.
- The remedies that fit: edit the content (say how), lower or ignore the check/rule in space config (`validation.severity`), change the schema (say what), or leave it.
- A recommended remedy.

The user can then answer each group in one line, for example "fix group 1 as recommended, change the schema for group 2, leave group 3".
