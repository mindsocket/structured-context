import { dirname, isAbsolute, relative, resolve } from 'node:path';
import chokidar from 'chokidar';
import { getConfigSourceFiles, loadConfig } from '../config';
import { resolveSpacePluginSchemas } from '../plugins/util';
import { readSpace, refreshReadResult } from '../read/read-space';
import { bundledSchemasDir } from '../schema/schema';
import { createSpaceContext } from '../space-context';
import type { ReadSpaceResult, RuleSeverity, SpaceContext, ValidationIssue } from '../types';
import { formatSource, type ValidateSpaceOptions, type ValidationResult, validateSpace } from '../validate';

/** What `validate --json` prints: the run's `ValidationResult` and a summary. The Claude Code plugin's scripts read it by this type. */
export type ValidateJsonOutput = ReturnType<typeof validateJson>;

function validateJson(context: SpaceContext, result: ValidationResult) {
  const errorCount = result.issues.filter((issue) => issue.severity === 'error').length;
  return { space: context.space.name, valid: errorCount === 0, errorCount, ...result };
}

/** The issues of one kind, narrowed to that kind's fields */
function ofKind<K extends ValidationIssue['kind']>(result: ValidationResult, kind: K) {
  return result.issues.filter((issue): issue is Extract<ValidationIssue, { kind: K }> => issue.kind === kind);
}

type ValidateCommandOptions = { json?: boolean } & ValidateSpaceOptions;

export async function validate(context: SpaceContext, options: ValidateCommandOptions = {}): Promise<number> {
  const result = await validateSpace(context, options);
  const errorCount = result.issues.filter((issue) => issue.severity === 'error').length;

  if (options.json) {
    console.log(JSON.stringify(validateJson(context, result), null, 2));
    return errorCount === 0 ? 0 : 1;
  }

  // Human-readable output
  const reset = '\x1b[0m';
  const green = '\x1b[32m';
  const red = '\x1b[31m';
  const yellow = '\x1b[33m';

  const colorFor = (count: number, isWarning: boolean): string => {
    if (count === 0) return green;
    return isWarning ? yellow : red;
  };

  const fmt = (label: string, count: number, isError = false, isWarning = false): string => {
    let color: string;
    if (isError) {
      color = colorFor(count, isWarning);
    } else {
      color = count > 0 ? green : red;
    }
    const countStr = String(count).padStart(3);
    return `${label.padEnd(40)} ${color}${countStr}${reset}`;
  };

  const where = (issue: ValidationIssue) => (issue.source ? formatSource(issue.source) : (issue.nodeId ?? ''));
  const parseIssues = ofKind(result, 'parse');
  const schemaIssues = ofKind(result, 'schema');
  const brokenLinks = ofKind(result, 'broken-link');
  const duplicates = ofKind(result, 'duplicate');
  const ruleViolations = ofKind(result, 'rule');
  const hierarchyViolations = ofKind(result, 'hierarchy');
  const contentLinks = ofKind(result, 'content-link');
  const ruleCounts: Record<RuleSeverity, number> = { error: 0, warning: 0, info: 0 };
  for (const v of ruleViolations) ruleCounts[v.severity]++;

  if (result.orphans.length > 0) {
    console.log(`\nOrphans (hierarchy nodes - no parent):`);
    for (const { nodeId } of result.orphans) console.log(`   ${nodeId}`);
  }

  if (contentLinks.length > 0) {
    console.log(`\nUnresolved content links (may be outside-space or broken):`);
    const byNode = Map.groupBy(contentLinks, (link) => link.nodeId);
    for (const [nodeId, links] of byNode) {
      console.log(`   ${nodeId}:`);
      for (const { target } of links) console.log(`      ${target}`);
    }
  }

  if (parseIssues.length > 0) {
    console.log(`\nExcluded during parsing:`);
    for (const issue of parseIssues) {
      console.log(`   ${formatSource(issue.source)}: ${issue.severity} - ${issue.type} - ${issue.message}`);
    }
  }

  if (schemaIssues.length > 0) {
    console.log(`\nSchema validation errors:`);
    for (const [, issues] of Map.groupBy(schemaIssues, (issue) => issue.nodeId)) {
      console.log(`\n   ${where(issues[0]!)}:`);
      for (const { message } of issues) console.log(`      ${message}`);
    }
  }

  if (brokenLinks.length > 0) {
    console.log(`\nBroken links:`);
    for (const issue of brokenLinks) console.log(`   ${where(issue)}: ${issue.message}`);
  }

  if (duplicates.length > 0) {
    console.log(`\nDuplicate ids (same id on multiple nodes):`);
    for (const { nodeId, sources } of duplicates) {
      console.log(`   "${nodeId}":`);
      for (const source of sources) console.log(`      ${formatSource(source)}`);
    }
  }

  if (ruleViolations.length > 0) {
    console.log(`\nRule violations:`);

    const severityColor: Record<RuleSeverity, string> = { error: red, warning: yellow, info: reset };
    for (const severity of ['error', 'warning', 'info'] as const) {
      const violations = ruleViolations.filter((v) => v.severity === severity);
      if (violations.length === 0) continue;
      console.log(`  ${severityColor[severity]}${severity.toUpperCase()}${reset} (${violations.length}):`);
      for (const v of violations) {
        console.log(`    ${v.nodeId ? `${v.nodeId}: ` : ''}${v.message} [${v.category}: ${v.ruleId}]`);
        if (v.evidence) {
          console.log(`      Evidence: ${v.evidence}`);
        }
        if (v.guidance) {
          console.log(`      Guidance: ${v.guidance}`);
        }
      }
    }
  }

  if (hierarchyViolations.length > 0) {
    console.log(`\nHierarchy violations:`);
    for (const v of hierarchyViolations) {
      console.log(`   ${v.nodeId}: ${v.message}`);
    }
  }

  const gatedIssues = ofKind(result, 'gated');
  const byGate = Map.groupBy(gatedIssues, (issue) => issue.gatedBy);
  if (byGate.size > 0) {
    console.log(`\nRule checks gated by cascade (use --include-gated to evaluate anyway):`);
    for (const [gateNodeId, issues] of byGate) {
      console.log(`   ${gateNodeId} — gated ${issues.length} node(s):`);
      for (const { nodeId } of issues) console.log(`      ${nodeId}`);
    }
  }

  if (result.skippedByDepth.length > 0) {
    console.log(`\nSkipped by depth limit (--depth ${result.depthLimit}):`);
    for (const { nodeId } of result.skippedByDepth) console.log(`   ${nodeId}`);
  }

  if (result.contextTrimmed.nodeCount > 0) {
    console.log(
      `\nContext trimmed for ${result.contextTrimmed.nodeCount} node(s) across rules ${result.contextTrimmed.ruleIds.join(', ')}.`,
    );
  }

  if (result.uncachedSemantic && result.uncachedSemantic.length > 0) {
    console.log(`\nUncached semantic checks (run --semantic without --cached-only to judge):`);
    for (const [nodeId, entries] of Map.groupBy(result.uncachedSemantic, (e) => e.nodeId)) {
      console.log(`   ${nodeId}: ${entries.map((e) => e.ruleId).join(', ')}`);
    }
  }

  // Last, so a truncated tail (`| tail`) still shows the counts.
  console.log(`\nSpace Validation Results`);
  console.log(`━`.repeat(45));
  if (result.scopedNodes !== undefined) {
    console.log(`Scoped by --filter: ${result.scopedNodes.selected} of ${result.scopedNodes.total} node(s)`);
  }
  console.log('Content and structure');
  console.log(fmt('  Valid', result.validCount));
  console.log(fmt('  Schema validation errors', new Set(schemaIssues.map((issue) => issue.nodeId)).size, true));
  console.log(fmt('  Broken links', brokenLinks.length, true));
  console.log(fmt('  Duplicate ids', duplicates.length, true));
  console.log(fmt('  Rule violations (error)', ruleCounts.error, true));
  console.log(fmt('  Rule violations (warning)', ruleCounts.warning, true, true));
  console.log(fmt('  Rule violations (info)', ruleCounts.info, true, true));
  console.log(fmt('  Hierarchy violations', hierarchyViolations.length, true));
  console.log(fmt('  Orphans (hierarchy nodes - no parent)', result.orphans.length, true, true));
  console.log(fmt('  Unresolved content links (info)', contentLinks.length, true, true));
  const parseErrors = parseIssues.filter((issue) => issue.severity === 'error').length;
  console.log(fmt('  Excluded during parsing', parseIssues.length, true, parseErrors === 0));
  if (result.depthLimit !== undefined) {
    console.log(fmt('  Skipped by depth limit', result.skippedByDepth.length, true, true));
  }
  console.log(fmt('  Rule checks gated (cascade)', gatedIssues.length, true, true));
  if (result.uncachedSemantic !== undefined) {
    console.log(fmt('  Uncached semantic checks', result.uncachedSemantic.length, true, true));
  }

  console.log(`\n`);

  return errorCount === 0 ? 0 : 1;
}

interface WatchSessionDeps {
  read?: (context: SpaceContext) => Promise<ReadSpaceResult>;
  refresh?: (context: SpaceContext, previous: ReadSpaceResult, changedFiles: string[]) => Promise<ReadSpaceResult>;
  runValidate?: typeof validate;
  reloadContext?: (spaceName: string) => SpaceContext;
  onBeforeRevalidate?: (filePath: string, action: string) => void;
}

/**
 * Serialized state machine for `watchValidate`: holds the latest `SpaceContext` and
 * `ReadSpaceResult`, forwards CLI validate options on every run, and queues change events
 * so concurrent filesystem events (e.g. rename = unlink + add) cannot race on `refreshReadResult`.
 */
export function createWatchSession(
  context: SpaceContext,
  options: ValidateCommandOptions = {},
  deps: WatchSessionDeps = {},
) {
  const read = deps.read ?? readSpace;
  const refresh = deps.refresh ?? refreshReadResult;
  const runValidate = deps.runValidate ?? validate;
  const reloadContext = deps.reloadContext ?? ((name) => createSpaceContext(name, loadConfig()));
  const onBeforeRevalidate = deps.onBeforeRevalidate;

  let exitCode = 0;
  let currentContext = context;
  let currentReadResult: ReadSpaceResult | undefined;
  const resolvedSpacePath = resolve(context.space.path);

  const innerValidate = async (changedSpaceFile?: string) => {
    try {
      if (changedSpaceFile && currentReadResult) {
        currentReadResult = await refresh(currentContext, currentReadResult, [changedSpaceFile]);
      } else {
        currentReadResult = await read(currentContext);
      }
      exitCode = await runValidate(currentContext, { ...options, readResult: currentReadResult });
    } catch (error) {
      console.error(`❌ Error during validation: ${error instanceof Error ? error.message : String(error)}`);
      exitCode = 2;
    }
  };

  let queue = Promise.resolve();
  const enqueue = (task: () => Promise<void>): Promise<void> => {
    queue = queue.then(task, task);
    return queue;
  };

  const runInitial = () => enqueue(() => innerValidate());

  const handleChange = (filePath: string, action: string) =>
    enqueue(async () => {
      onBeforeRevalidate?.(filePath, action);
      const absFile = resolve(filePath);
      const relToSpace = relative(resolvedSpacePath, absFile);
      const isInSpace = relToSpace !== '' && !relToSpace.startsWith('..') && !isAbsolute(relToSpace);
      if (isInSpace) {
        await innerValidate(relToSpace.replace(/\\/g, '/'));
      } else if (absFile === resolvedSpacePath) {
        // Single-file space (space_on_a_page): re-read without reloading config/schema.
        await innerValidate();
      } else {
        // Config or schema changed: rebuild context and do a full read.
        try {
          currentContext = reloadContext(context.space.name);
        } catch (error) {
          console.error(`❌ Error reloading config/schema: ${error instanceof Error ? error.message : String(error)}`);
          exitCode = 2;
          return;
        }
        currentReadResult = undefined;
        await innerValidate();
      }
    });

  return {
    runInitial,
    handleChange,
    getExitCode: () => exitCode,
  };
}

export async function watchValidate(context: SpaceContext, options: ValidateCommandOptions = {}): Promise<never> {
  const spacePath = context.space.path;
  const schemaPath = context.resolvedSchemaPath;
  const configFiles = Array.from(getConfigSourceFiles());
  const schemaDir = dirname(schemaPath);
  const schemaDirs = [bundledSchemasDir];
  if (schemaDir !== bundledSchemasDir) {
    schemaDirs.push(schemaDir);
  }
  const pluginSources = resolveSpacePluginSchemas(context.space, context.config, context.configDir);
  for (const ps of pluginSources) {
    if (!schemaDirs.includes(ps.schemasDir)) {
      schemaDirs.push(ps.schemasDir);
    }
  }

  console.log(`👀 Watching for changes...`);
  console.log(`   Config files: ${configFiles.join(', ')}`);
  console.log(`   Schema dirs: ${schemaDirs.join(', ')}`);
  console.log(`   Space:  ${spacePath}`);
  console.log(`   Press Ctrl+C to stop\n`);

  process.stdout.write('\x1b[s');

  const session = createWatchSession(context, options, {
    onBeforeRevalidate: (filePath, action) => {
      process.stdout.write('\x1b[u\x1b[0J');
      console.log(`🔄 ${filePath} ${action}, re-validating...\n`);
    },
  });
  await session.runInitial();

  const watchPaths = [...configFiles, ...schemaDirs, spacePath];

  const watcher = chokidar.watch(watchPaths, {
    ignoreInitial: true,
    awaitWriteFinish: {
      stabilityThreshold: 100,
      pollInterval: 50,
    },
  });

  watcher.on('add', (path) => void session.handleChange(path, 'added'));
  watcher.on('change', (path) => void session.handleChange(path, 'changed'));
  watcher.on('unlink', (path) => void session.handleChange(path, 'removed'));
  watcher.on('error', (error) => {
    console.error(`Watcher error: ${error}`);
  });

  return new Promise((_, reject) => {
    process.on('SIGINT', () => {
      console.log('\n\n👋 Stopping watch mode...');
      void watcher.close();
      process.exit(session.getExitCode());
    });
    process.on('uncaughtException', reject);
  });
}
