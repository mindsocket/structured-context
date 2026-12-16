#!/usr/bin/env bun
import { createRequire } from 'node:module';
import { format } from 'node:util';
import { Command } from 'commander';
import { diagram } from './commands/diagram';
import { docs } from './commands/docs';
import { dump } from './commands/dump';
import { miroSyncCommand } from './commands/miro-sync';
import { listPlugins } from './commands/plugins';
import { render, renderList } from './commands/render';
import { printSchemas, showSchema, typesSchema } from './commands/schemas';
import { show } from './commands/show';
import { addSpaceCommand, listSpaces } from './commands/spaces';
import { templateSync } from './commands/template-sync';
import { validate, watchValidate } from './commands/validate';
import { validateFileCommand } from './commands/validate-file';
import { loadConfig, setConfigPath } from './config';
import { CLI_NAME } from './constants';
import { SctxError } from './errors';
import type { VerdictCacheMode } from './judge/types';
import { createSpaceContext } from './space-context';
import type { SpaceContext } from './types';

// Once node:process is loaded (vfile, via unified, loads it), Bun's console.log drops piped output
// past 64KB when the reader is slow. process.stdout.write delivers all of it before exit.
console.log = (...args: unknown[]) => {
  process.stdout.write(`${format(...args)}\n`);
};

export function buildSpaceContext(spaceName: string): SpaceContext {
  return createSpaceContext(spaceName, loadConfig());
}

const require = createRequire(import.meta.url);
const packageJson = require('../package.json');

const program = new Command();

program
  .name(CLI_NAME)
  .description('Structured context validation and diagram generation tool')
  .version(packageJson.version)
  .option('--config <path>', 'Path to config file (overrides config discovery)');

program.hook('preAction', () => {
  setConfigPath(program.opts().config);
});

function resolveCacheMode(options: { cache?: boolean; rejudge?: boolean; cachedOnly?: boolean }): VerdictCacheMode {
  const chosen: Array<[string, VerdictCacheMode]> = [];
  if (options.cache === false) chosen.push(['--no-cache', 'off']);
  if (options.rejudge) chosen.push(['--rejudge', 'refresh']);
  if (options.cachedOnly) chosen.push(['--cached-only', 'only']);
  if (chosen.length > 1) {
    throw new SctxError(
      'E_INVALID_OPTIONS',
      `Cannot combine ${chosen.map(([flag]) => flag).join(' with ')}; choose one cache mode.`,
    );
  }
  return chosen[0]?.[1] ?? 'use';
}

function addValidationOptions(cmd: Command): Command {
  return cmd
    .option('--json', 'Output results as JSON')
    .option(
      '--include-gated',
      'Evaluate rules even when gated by an upstream schema/hierarchy/rule failure (still reported as gated)',
    )
    .option(
      '--rule-filter <dimension=values>',
      'Evaluate only matching rules; dimensions: category, severity, type, id (repeatable, e.g. severity=error)',
      (v: string, prev: string[] = []) => [...prev, v],
    )
    .option('--semantic [provider]', 'Evaluate semantic rules, with the configured model provider or the one named')
    .option('--no-cache', 'Disable the semantic verdict cache for this run (neither reads nor writes)')
    .option('--rejudge', 'Ignore cached semantic verdicts for this run and write fresh verdicts to the cache')
    .option('--cached-only', 'Read cached semantic verdicts without calling the model provider; report uncached rules');
}

function commonValidateCliOptions(options: {
  json?: boolean;
  includeGated?: boolean;
  semantic?: boolean | string;
  cache?: boolean;
  rejudge?: boolean;
  cachedOnly?: boolean;
  ruleFilter?: string[];
}) {
  return {
    json: options.json,
    includeGated: options.includeGated,
    semantic: options.semantic,
    cacheMode: resolveCacheMode(options),
    ruleFilter: options.ruleFilter,
  };
}

addValidationOptions(
  program
    .command('validate-file')
    .description('Validate a single file within its space')
    .argument('<path>', 'Path to the file to validate'),
).action(async (filePath, options) => {
  process.exitCode = await validateFileCommand(filePath, commonValidateCliOptions(options));
});

addValidationOptions(
  program
    .command('validate')
    .description('Validate space against JSON schema')
    .argument('<space-name>', 'Space name')
    .option('-w, --watch', 'Watch for changes and re-run validation')
    .option(
      '--depth <n>',
      'Evaluate only hierarchy nodes within N breadth-first levels from the top (e.g. 1 = root level only)',
      (v) => parseInt(v, 10),
    )
    .option('--filter <filter>', 'Filter view name or inline filter expression to scope validation')
    .option('--param <key=value>', 'Filter view parameter value (repeat for multiple values)', parseFilterParamOption)
    .option(
      '--changed-since <ref>',
      'Validate only nodes whose files changed since a git ref (including untracked files)',
    ),
).action(async (spaceName, options) => {
  const context = buildSpaceContext(spaceName);
  const validateOptions = {
    ...commonValidateCliOptions(options),
    depth: options.depth,
    filter: options.filter,
    filterParams: options.param,
    changedSince: options.changedSince,
  };
  if (options.watch) {
    await watchValidate(context, validateOptions);
  } else {
    // exitCode rather than process.exit(): exiting straight away can cut off large piped output
    process.exitCode = await validate(context, validateOptions);
  }
});

function parseFilterParamOption(val: string, prev: Record<string, string[]> = {}) {
  const idx = val.indexOf('=');
  if (idx <= 0) {
    throw new SctxError('E_INVALID_OPTIONS', `Invalid --param "${val}". Expected key=value.`);
  }
  const key = val.slice(0, idx).trim();
  if (!key) {
    throw new SctxError('E_INVALID_OPTIONS', `Invalid --param "${val}". Parameter name cannot be empty.`);
  }
  const value = val.slice(idx + 1);
  if (value.length === 0) {
    throw new SctxError('E_INVALID_OPTIONS', `Invalid --param "${val}". Parameter value cannot be empty.`);
  }
  prev[key] = [...(prev[key] ?? []), value];
  return prev;
}

program
  .command('diagram')
  .description('Generate mermaid diagram from space')
  .argument('<space-name>', 'Space name')
  .option('--filter <filter>', 'Filter view name or inline filter expression')
  .option('--param <key=value>', 'Filter view parameter value (repeat for multiple values)', parseFilterParamOption)
  .option('--hierarchy <name>', 'Hierarchy to render (default: the main hierarchy)')
  .option('-o, --output <path>', 'Output file path (default: stdout)')
  .action(async (spaceName, options) => diagram(buildSpaceContext(spaceName), options));

program
  .command('show')
  .description('Print space graph as a bullet list')
  .argument('<space-name>', 'Space name')
  .option('--filter <filter>', 'Filter view name or inline filter expression')
  .option('--param <key=value>', 'Filter view parameter value (repeat for multiple values)', parseFilterParamOption)
  .option('--hierarchy <name>', 'Hierarchy to render (default: the main hierarchy)')
  .action(async (spaceName, options) => show(buildSpaceContext(spaceName), options));

program
  .command('dump')
  .description('Dump parsed space nodes as JSON')
  .argument('<space-name>', 'Space name')
  .option('--filter <filter>', 'Filter view name or inline filter expression')
  .option('--param <key=value>', 'Filter view parameter value (repeat for multiple values)', parseFilterParamOption)
  .option('--hierarchy <name>', 'Hierarchy used to evaluate --filter (default: the main hierarchy)')
  .option('--graph', 'Output the space graph format: nodes, hierarchies, and filter views')
  .action(async (spaceName, options) => dump(buildSpaceContext(spaceName), options));

program
  .command('miro-sync')
  .description('Sync space to a Miro board')
  .argument('<space-name>', 'Space name (must have miroBoardId in config)')
  .option('--new-frame <title>', 'Create a new frame on the board and sync into it')
  .option('--dry-run', 'Show what would change without touching Miro')
  .option('-v, --verbose', 'Detailed output')
  .action(async (spaceName, options) => miroSyncCommand(buildSpaceContext(spaceName), options));

program
  .command('template-sync')
  .description('Sync schema examples to templates')
  .argument('<space-name>', 'Space name')
  .option('--create-missing', 'Create missing template files for schema types')
  .option('--dry-run', 'Preview changes without writing files')
  .action(async (spaceName, options) => {
    const context = buildSpaceContext(spaceName);
    await templateSync(context, options);
  });

program
  .command('plugins')
  .description('List available plugins')
  .action(async () => listPlugins());

const spacesCmd = new Command('spaces').description('List configured spaces');
spacesCmd
  .command('list', { isDefault: true })
  .description('List all configured spaces and their paths')
  .option('--json', 'Output as JSON: config files, and each space with its path and schema')
  .action((options) => listSpaces(options));
spacesCmd
  .command('add')
  .description('Add a space to a config file, creating the file if needed')
  .argument('<name>', 'Space name (lowercase letters, digits, - and _)')
  .argument('<path>', 'Path to the space (a folder or a file); must exist')
  .option('--schema <schema>', 'Schema name or path (required unless the config names a top-level schema)')
  .option('--global', 'Write to the global config file')
  .option('--json', 'Output as JSON')
  .addHelpText(
    'after',
    '\nWrites to the config found by walking up from the working directory, or the one named with --config.\n' +
      'If only the global config (or none) exists, name the target: --config <folder>/.sctx.json or --global.',
  )
  .action((name, path, options) => addSpaceCommand(name, path, options));
program.addCommand(spacesCmd);

const providersCmd = new Command('providers').description(
  'List model providers (bundled and configured) with their effective config',
);
providersCmd
  .command('list', { isDefault: true })
  .description('List bundled and configured model providers; keys are never shown')
  .option('--json', 'Output as JSON')
  .action(async (options) => {
    const { listProviders } = await import('./commands/providers');
    listProviders(options);
  });
program.addCommand(providersCmd);

const schemasCmd = new Command('schemas').alias('schema').description('List and inspect schemas');
schemasCmd
  .command('list', { isDefault: true })
  .description('List available schemas')
  .option('--json', 'Output as JSON')
  .action(async (options) => await printSchemas({ json: options.json ?? false }));
schemasCmd
  .command('show')
  .description('Show schema structure (or raw JSON with --raw, or Mermaid ERD with --mermaid-erd)')
  .argument('[file]', 'Schema filename or path (omit to use --space)')
  .option('--space <name>', 'Resolve schema from space config')
  .option('--raw', 'Output raw JSON file content')
  .option('--mermaid-erd', 'Output Mermaid Entity Relationship Diagram')
  .action(
    async (file, options) =>
      await showSchema(file, {
        space: options.space,
        raw: options.raw ?? false,
        mermaidErd: options.mermaidErd ?? false,
      }),
  );
schemasCmd
  .command('types')
  .description('Generate TypeScript types and a discriminated SpaceNode union from a schema')
  .argument('[file]', 'Schema filename or path (omit to use --space)')
  .option('--space <name>', 'Resolve schema from space config')
  .option('-o, --output <path>', 'Write generated TypeScript to file (default: stdout)')
  .action(async (file, options) => {
    await typesSchema(file, {
      space: options.space,
      output: options.output,
    });
  });
program.addCommand(schemasCmd);

program
  .command('docs [topic]')
  .description('Show documentation (no arg: README; topics: concepts, config, schema, rules, semantic-rules)')
  .action((topic?: string) => docs(topic));

const renderCmd = new Command('render').description('Render a space in a given format');
renderCmd
  .command('list', { isDefault: false })
  .description('List available render formats')
  .argument('[space-name]', 'Space name (optional, to show space-specific formats)')
  .action(async (spaceName?: string) => {
    const context = spaceName ? buildSpaceContext(spaceName) : undefined;
    await renderList(context);
  });
function parseDataOptions(val: string, prev: Record<string, string> = {}): Record<string, string> {
  const eqIdx = val.indexOf('=');
  if (eqIdx >= 0) {
    prev[val.slice(0, eqIdx).trim()] = val.slice(eqIdx + 1).trim();
  } else {
    prev[val.trim()] = 'true';
  }
  return prev;
}

renderCmd
  .argument('<space-name>', 'Space name')
  .argument('<format>', 'Render format (e.g. markdown.bullets, markdown.directory)')
  .option('--filter <filter>', 'Filter view name or inline filter expression')
  .option('--param <key=value>', 'Filter view parameter value (repeat for multiple values)', parseFilterParamOption)
  .option('--hierarchy <name>', 'Hierarchy to render (default: the main hierarchy)')
  .option('-o, --output <path>', 'Output file or directory path (default: stdout)')
  .option('--out <path>', 'Output directory or file path')
  .option('-f, --force', 'Overwrite existing files when writing to disk')
  .option('-d, --data <key=value...>', 'Format-specific key=value options', parseDataOptions)
  .action(async (spaceName: string, format: string, options) => {
    await render(buildSpaceContext(spaceName), format, options);
  });
program.addCommand(renderCmd);

// Expected errors print as one line; anything else keeps its stack trace
program.parseAsync().catch((err: unknown) => {
  if (!(err instanceof SctxError)) throw err;
  console.error(`${err.code}: ${err.message}`);
  process.exitCode = 1;
});
