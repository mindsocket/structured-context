# Semantic evals

Semantic evals measure how well model providers judge semantic rules. A case is a node, a rule, and the verdict the node should get. An eval holds the cases on the nodes of one space. That space is a fixture, which keeps its nodes in the suite, or a configured space.

## Run the evals

The run calls real providers, so it costs money. Name each provider to run. Config `modelProviders` entries work as well as bundled providers.

```bash
bun run eval:semantic --provider openrouter-jev --provider anthropic
```

From outside this repo, run `bun run <path to structured-context>/evals/run.ts` with the same flags.

| Flag | Purpose |
|---|---|
| `--provider <name>` | The provider to judge with. Repeat it, or give a comma-separated list, to compare providers |
| `--from <suite>` | The suite to run. Repeatable. Default: `core`. See [Suites](#suites) |
| `--eval <name>` | Run only this eval, as `core/opportunity-not-in-customer-voice` or `opportunity-not-in-customer-voice`. Repeatable |
| `--runs <n>` | Judge each eval this many times, to measure stability. Default: 3 |
| `--per-node` | Send one request per node, even to a provider that packs several nodes into one request |
| `--check` | Check the evals and stop, with no provider calls |
| `--json` | Print every judgement and score as JSON instead of the report |

The report has one row per eval, provider and rule:

| Column | Meaning |
|---|---|
| Agreement | Share of judgements, over every case and run, that match the label |
| Stable | Share of cases that got the same verdict on every run |
| p(expected) | Mean probability the provider gave the labelled verdicts. Only decision models report it |
| Reserved | Judgements with a reserved verdict, such as `missing-context` |
| Errors | Cases that got an evaluation error, or no judgement, on some run |

Below the table, the report lists each miss, and the agreeing cases with the lowest p(expected). Those are the cases nearest to a miss.

Each run validates through the same pipeline as `sctx validate --semantic`, with only the labelled rules, and evaluates gated nodes too. Only labelled nodes are judged. Other nodes still reach the model as related nodes, when a rule's `scope` includes them.

## Suites

A suite is a directory of evals and the fixtures they use:

```
evals/semantic/
  opportunity-not-in-customer-voice.json5   an eval
  fixtures.json5                            the fixtures, as space configs
  fixtures/strict-ost.jsonl                 a fixture's nodes
```

| `--from` | Directory | Schema names resolve from |
|---|---|---|
| `core` | `evals/semantic/` in this repo | the bundled schemas |
| `<plugin name>` | `evals/semantic/` in the plugin, found as the config finds plugins | the config that finds the plugin |
| a path | that directory | that directory |

## Add an eval

An eval is a `.json5` file in the suite. It names a `space`: one of the suite's fixtures, or else a space in the config. `expected` maps a rule id to node ids and their verdicts:

```json5
{
  space: 'strict-ost',
  expected: {
    'opportunity-not-in-customer-voice': {
      'Build a Slack integration.md': 'fail',
      // A solution in disguise.
      'Add a progress bar to workspace setup.md': 'fail',
    },
  },
}
```

A list of verdicts accepts any of them. Write a comment on a case whose label is not obvious. We recommend one eval per rule, so each rule's cases are easy to find and to run alone.

## Add a fixture

A fixture is a space whose nodes are in a JSONL file in the suite. `fixtures.json5` lists the fixtures as a config lists spaces: a `name`, the `path` to the nodes file, a `schema`, and optional `plugins`. Several fixtures can share a schema, and several evals can share a fixture.

The nodes file holds one parsed node per line, as `sctx query --format json` prints them. To make one from markdown notes, configure them as a space and run `sctx query <space> --format json | jq -c '.nodes[]'`.

For a rule whose `scope` sends related nodes, such as siblings, give each scenario its own small tree, so that one case's related nodes do not change another's.

Give every node a body that shows the boundary its case tests, and write one comment per case that names that boundary. A case for a rule that judges related nodes uses only related nodes with enough detail to judge. When a label is disputed, make the body clearer before changing the label.

## Checks

`--check` finds the problems that would make scores meaningless: a label on a node the rule does not judge, an unknown rule or verdict, a label that accepts every verdict, and a labelled node that fails validation. Every run checks first. `bun run test` checks core's evals.
