/**
 * Session state shared by the hooks, and the CLI calls that fill it.
 *
 * Each space gets a baseline when a prompt is submitted (or at the first edit to a space the
 * prompt hook didn't cover). The Stop hook validates the space again, reports issues missing
 * from the baseline, and clears it. `latest` keeps each space's most recent issue keys, which
 * are reused without validating while the space's content hash still matches.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ValidateJsonOutput } from '../../src/commands/validate';

export interface HookOptions {
  /** Overrides SCTX_STATE_DIR env var */
  stateDir?: string;
  /** Path to structured-context entry point. When set, uses `bun run <path>` instead of `bunx structured-context`. */
  sctxBin?: string;
  /** Path to config file. When set, passed as SCTX_CONFIG to the CLI subprocess. */
  configPath?: string;
  /** Directory the CLI runs in, which is where config discovery starts. Defaults to the hook's own. */
  cwd?: string;
  /** The Claude Code project directory, which holds the local settings file. Without it, the settings are off. */
  projectDir?: string;
  /** Overrides CLI execution (for tests). */
  run?: (args: string[], options?: HookOptions) => Promise<SctxRun>;
}

export interface ValidationIssue {
  key?: string;
  kind: string;
  message: string;
  severity?: 'error' | 'warning' | 'info';
}

interface FileIssues {
  errors: Record<string, ValidationIssue>;
  warnings: Record<string, ValidationIssue>;
}

/** A space's issue keys at a point in time */
interface SpaceIssueKeys {
  path: string;
  hash: string;
  /** Issue keys by file label; files without issues are omitted. Space-level issues use the label ''. */
  issues: Record<string, string[]>;
  /** Absent from state written by an older plugin */
  counts?: IssueCounts;
}

export interface IssueCounts {
  errors: number;
  warnings: number;
}

/** An issue the last Stop found that its baseline lacked */
export interface ReportedIssue {
  /** File label within the space; '' for space-level issues */
  file: string;
  severity: 'error' | 'warning';
  message: string;
}

/** What the last Stop found in one space, compared with the space before the turn */
export interface SpaceReport extends IssueCounts {
  name: string;
  path: string;
  added: ReportedIssue[];
  /** Issues the baseline had that are gone */
  fixed: number;
}

/** The last Stop's findings, read by the Claude Code mod (`hooks/register.tsx`) to draw them */
export interface TurnReport {
  /** Milliseconds since the epoch */
  at: number;
  spaces: SpaceReport[];
}

export interface SessionState {
  /** Hook failure codes already shown to the user this session, so each is reported once. */
  reported?: string[];
  /** Per space: issue keys before this turn's changes. Cleared by the Stop hook. */
  baseline: Record<string, SpaceIssueKeys>;
  /** Per space: the most recent issue keys, reused while the hash still matches */
  latest: Record<string, SpaceIssueKeys>;
  /** The last Stop's findings for the spaces that changed */
  report?: TurnReport;
}

interface SpaceInfo {
  name: string;
  path: string;
  schema?: string;
}

interface ConfigProblem {
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  fix: string;
  space?: string;
}

export interface SpacesOutput {
  configFiles: string[];
  spaces: SpaceInfo[];
  /** Absent from an sctx that predates config health reporting */
  config?: { path: string; source: string; exists: boolean };
  problems?: ConfigProblem[];
}

/** The parts of `validate --json` the hooks read */
type ValidateOutput = Partial<Pick<ValidateJsonOutput, 'issues'>>;

export function stateFilePath(sessionId: string | undefined, options?: HookOptions): string {
  const dir = options?.stateDir ?? process.env.SCTX_STATE_DIR ?? '/tmp';
  return join(dir, `sctx-hook-${sessionId ?? 'unknown'}.json`);
}

/**
 * Where the raw `validate --json` output of each space is kept for the session, beside its state file,
 * one file per space so spaces validated in parallel don't overwrite each other. The mod's map pane
 * reads it (`mod-bridge.ts pane`), so a space the hooks just validated isn't validated again.
 */
export function resultsDirPath(stateFile: string): string {
  return stateFile.replace(/\.json$/, '-results');
}

/** A space's raw `validate --json` output, and the content hash it was made at */
interface SpaceResult {
  hash: string;
  output: unknown;
}

/** Where `validateSpace` keeps the output it parses */
interface ResultTarget {
  dir: string;
  hash: string;
}

const resultFile = (dir: string, space: string) => join(dir, `${encodeURIComponent(space)}.json`);

export function loadResult(dir: string, space: string): SpaceResult | undefined {
  const file = resultFile(dir, space);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf-8')) as SpaceResult) : undefined;
}

export function saveResult(target: ResultTarget, space: string, output: unknown): void {
  mkdirSync(target.dir, { recursive: true });
  writeFileSync(resultFile(target.dir, space), JSON.stringify({ hash: target.hash, output } satisfies SpaceResult));
}

export function loadState(file: string): SessionState {
  if (!existsSync(file)) return { baseline: {}, latest: {} };
  const state = JSON.parse(readFileSync(file, 'utf-8')) as Partial<SessionState>;
  return { baseline: state.baseline ?? {}, latest: state.latest ?? {}, reported: state.reported, report: state.report };
}

export function saveState(file: string, state: SessionState): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state));
}

export function contains(dir: string, path: string): boolean {
  return path === dir || path.startsWith(dir.endsWith('/') ? dir : `${dir}/`);
}

export interface SctxRun {
  stdout: string;
  stderr: string;
  /** Null when the process could not be started */
  exitCode: number | null;
  /** What was run, for messages */
  command: string;
}

/**
 * The structured-context release line this plugin was built with (`major.minor`). The plugin's patch
 * number is its own, so only major.minor identifies the matching CLI.
 */
function pluginReleaseLine(): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(import.meta.dir, '..', '.claude-plugin', 'plugin.json'), 'utf-8'));
    const [major, minor] = String(manifest.version).split('.');
    return major && minor ? `${major}.${minor}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How to run sctx: an explicit entry point (`sctxBin` or SCTX_BIN), else an installed `sctx` on the
 * path, else `bunx` pinned to this plugin's release line so the CLI matches the hooks.
 */
export function sctxCommand(options?: HookOptions, which: (cmd: string) => string | null = Bun.which): string[] {
  const bin = options?.sctxBin ?? process.env.SCTX_BIN;
  if (bin) return ['bun', 'run', bin];
  const installed = which('sctx');
  if (installed) return [installed];
  const line = pluginReleaseLine();
  return ['bunx', line ? `structured-context@${line}` : 'structured-context'];
}

/** Run an sctx command from `cwd`. Never throws: a failure to start comes back as `exitCode: null`. */
export async function runSctx(args: string[], options?: HookOptions): Promise<SctxRun> {
  if (options?.run) return options.run(args, options);
  const argv = [...sctxCommand(options), ...args];
  const env: Record<string, string | undefined> = { ...process.env };
  if (options?.configPath) {
    env.SCTX_CONFIG = options.configPath;
  }
  // A missing directory would make the spawn fail with a misleading error about the executable
  const cwd = options?.cwd && existsSync(options.cwd) ? options.cwd : undefined;
  try {
    const proc = Bun.spawn(argv, { env, cwd, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode, command: argv.join(' ') };
  } catch (err) {
    return { stdout: '', stderr: (err as Error).message, exitCode: null, command: argv.join(' ') };
  }
}

/** Parse `sctx spaces --json` output, or undefined when it isn't usable. */
export function parseSpacesOutput(text: string): SpacesOutput | undefined {
  try {
    const output = JSON.parse(text) as SpacesOutput;
    return Array.isArray(output.spaces) && Array.isArray(output.configFiles) ? output : undefined;
  } catch {
    return undefined;
  }
}

/** Configured spaces whose path exists, the files their validation reads, and the local semantic opt-in */
interface SpaceListing extends SpacesOutput {
  semantic: Semantic;
}

/**
 * Any failure to get a usable answer from the CLI returns no spaces: the SessionStart hook is what
 * tells the user about those.
 */
export async function listSpaces(options?: HookOptions): Promise<SpaceListing> {
  const { semantic, settingsFile } = readPluginSettings(options?.projectDir);
  const output = parseSpacesOutput((await runSctx(['spaces', '--json'], options)).stdout);
  if (!output) return { configFiles: [], spaces: [], semantic };
  return {
    ...output,
    // The settings file decides how a space is validated, so changing it invalidates cached results
    configFiles: settingsFile ? [...output.configFiles, settingsFile] : output.configFiles,
    spaces: output.spaces.filter((space) => existsSync(space.path)),
    semantic,
  };
}

/** Whether validation hooks pass `--semantic`: `true` for the default provider, or a provider name */
type Semantic = boolean | string;

interface PluginSettings {
  semantic: Semantic;
  settingsFile?: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/**
 * Read the semantic opt-in from the frontmatter of `<projectDir>/.claude/structured-context.local.md`.
 * Throws on invalid frontmatter or values, so a misconfigured opt-in fails before any validation runs.
 */
export function readPluginSettings(projectDir?: string): PluginSettings {
  if (!projectDir) return { semantic: false };
  const settingsFile = join(projectDir, '.claude', 'structured-context.local.md');
  if (!existsSync(settingsFile)) return { semantic: false };

  const text = readFileSync(settingsFile, 'utf-8');
  const match = FRONTMATTER_RE.exec(text);
  if (!match) return { semantic: false, settingsFile };

  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(match[1]!);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid YAML frontmatter in ${settingsFile}: ${msg}`);
  }
  if (parsed === null || parsed === undefined) return { semantic: false, settingsFile };
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid frontmatter in ${settingsFile}: expected a YAML mapping.`);
  }
  const semantic = (parsed as Record<string, unknown>).semantic;
  if (semantic === undefined || semantic === false) return { semantic: false, settingsFile };
  if (semantic === true) return { semantic: true, settingsFile };
  if (typeof semantic === 'string' && semantic.trim() !== '') return { semantic: semantic.trim(), settingsFile };
  throw new Error(`Invalid "semantic" setting in ${settingsFile}: expected true, false, or a provider name.`);
}

/**
 * Hash the paths, sizes and modification times of every input to a space's validation:
 * its markdown files, the files in its schema's directory, and the config files.
 */
export function hashSpace(space: SpaceInfo, configFiles: string[]): string {
  const markdown = statSync(space.path).isDirectory()
    ? [...new Bun.Glob('**/*.md').scanSync({ cwd: space.path, absolute: true, followSymlinks: true })]
    : [space.path];
  // The schema's directory holds the partials it can reference
  const schemaDir = space.schema && existsSync(space.schema) ? dirname(space.schema) : undefined;
  const schemaFiles = schemaDir ? [...new Bun.Glob('*.json').scanSync({ cwd: schemaDir, absolute: true })] : [];

  const hasher = new Bun.CryptoHasher('sha1');
  for (const file of [...markdown, ...schemaFiles, ...configFiles].sort()) {
    try {
      const { size, mtimeMs } = statSync(file);
      hasher.update(`${file}\t${size}\t${mtimeMs}\n`);
    } catch {
      hasher.update(`${file}\tmissing\n`);
    }
  }
  return hasher.digest('hex');
}

/**
 * Validate a whole space and group its errors and warnings by file label.
 * Info-level results are left out, by the severity validate gives each: they are not worth another
 * turn from Claude. With `keep`, the raw output is also saved for the map pane.
 * Throws when validation could not run (for example a schema that fails to load), so the hook reports
 * that once instead of treating the space as clean.
 */
export async function validateSpace(
  name: string,
  semantic: Semantic,
  options?: HookOptions,
  keep?: ResultTarget,
): Promise<Record<string, FileIssues>> {
  const semanticArgs =
    semantic === true ? ['--semantic'] : typeof semantic === 'string' ? ['--semantic', semantic] : [];
  const run = await runSctx(['validate', name, '--json', ...semanticArgs], options);
  if (!run.stdout.trim()) {
    const detail = run.stderr.trim().split('\n')[0] || `exit code ${run.exitCode}`;
    throw new Error(`validating space "${name}" produced no result: ${detail}`);
  }
  const output = JSON.parse(run.stdout) as ValidateOutput;
  if (keep) saveResult(keep, name, output);

  const byFile: Record<string, FileIssues> = {};
  const issuesFor = (label: string): FileIssues => {
    byFile[label] ??= { errors: {}, warnings: {} };
    return byFile[label];
  };

  for (const issue of output.issues ?? []) {
    // A file excluded from the space without a parse failure (such as a note with no type) is not worth a turn
    if (issue.kind === 'parse' && issue.severity !== 'error') continue;
    const label = issue.nodeId ?? (issue.kind === 'parse' ? issue.source.file : '');
    const { kind, message, severity } = issue;
    const stored = { key: issue.key, kind, message, severity };
    if (severity === 'error') issuesFor(label).errors[issue.key] = stored;
    else if (severity === 'warning') issuesFor(label).warnings[issue.key] = stored;
  }
  return byFile;
}

function issueKeys(byFile: Record<string, FileIssues>): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(byFile).map(([label, { errors, warnings }]) => [
      label,
      [...Object.keys(errors), ...Object.keys(warnings)],
    ]),
  );
}

export function issueCounts(byFile: Record<string, FileIssues>): IssueCounts {
  const counts = { errors: 0, warnings: 0 };
  for (const { errors, warnings } of Object.values(byFile)) {
    counts.errors += Object.keys(errors).length;
    counts.warnings += Object.keys(warnings).length;
  }
  return counts;
}

export function spaceKeys(space: SpaceInfo, hash: string, byFile: Record<string, FileIssues>): SpaceIssueKeys {
  return { path: space.path, hash, issues: issueKeys(byFile), counts: issueCounts(byFile) };
}

/**
 * Record a baseline for each space that doesn't have one yet, reusing the latest issue keys
 * when the space's hash still matches them. Returns whether anything was recorded.
 */
export async function recordBaselines(
  state: SessionState,
  spaces: SpaceInfo[],
  { configFiles, semantic }: Pick<SpaceListing, 'configFiles' | 'semantic'>,
  options?: HookOptions,
  resultsDir?: string,
): Promise<boolean> {
  const pending = spaces.filter((space) => !state.baseline[space.name]);
  await Promise.all(
    pending.map(async (space) => {
      const hash = hashSpace(space, configFiles);
      const latest = state.latest[space.name];
      const keep = resultsDir ? { dir: resultsDir, hash } : undefined;
      const keys =
        latest?.hash === hash
          ? latest
          : spaceKeys(space, hash, await validateSpace(space.name, semantic, options, keep));
      state.latest[space.name] = keys;
      state.baseline[space.name] = keys;
    }),
  );
  return pending.length > 0;
}
