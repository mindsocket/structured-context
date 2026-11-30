#!/usr/bin/env bun
/**
 * Stop hook: validate each space baselined this turn and report issues missing from its baseline,
 * in any file of the space. New errors block the stop; new warnings are passed back as context.
 * The Stop that follows such feedback only updates the report the mod shows.
 */

import { join } from 'node:path';
import { warnOnce } from './safe';
import {
  type HookOptions,
  hashSpace,
  issueCounts,
  listSpaces,
  loadState,
  type ReportedIssue,
  readPluginSettings,
  resultsDirPath,
  type SessionState,
  type SpaceReport,
  saveState,
  spaceKeys,
  stateFilePath,
  type ValidationIssue,
  validateSpace,
} from './state';

export interface OnStopInput {
  session_id?: string;
  stop_hook_active?: boolean;
  cwd?: string;
}

export interface OnStopResult {
  hasNewErrors: boolean;
  /** Present when hasNewErrors is true */
  errorMessage?: string;
  /** Present when new warnings were introduced. Reported to Claude without blocking as an error. */
  warningMessage?: string;
}

function formatIssues(header: string, issues: ValidationIssue[], noun: string): string {
  const lines = issues.map((issue) => `    [${issue.key ?? issue.kind}] ${issue.message}`).join('\n');
  return `  ${header} — ${issues.length} new ${noun}(s):\n${lines}`;
}

/** Keep only the report's new issues that validation still finds, and refresh each space's counts */
async function settleReport(state: SessionState, options: HookOptions, resultsDir: string): Promise<void> {
  const spaces = state.report?.spaces.filter((space) => space.added.length > 0) ?? [];
  if (spaces.length === 0) return;
  const { configFiles, spaces: configured } = await listSpaces(options);
  const { settingsFile } = readPluginSettings(options.cwd);
  const extraFiles = settingsFile ? [settingsFile] : [];
  await Promise.all(
    spaces.map(async (report) => {
      const space = configured.find(({ name }) => name === report.name);
      if (!space) return;
      const hash = hashSpace(space, configFiles, extraFiles);
      if (state.latest[space.name]?.hash === hash) return;
      const byFile = await validateSpace(space.name, options, { dir: resultsDir, hash });
      const found = new Set(
        Object.entries(byFile).flatMap(([label, { errors, warnings }]) => [
          ...Object.values(errors).map(({ message }) => `${label}\0error\0${message}`),
          ...Object.values(warnings).map(({ message }) => `${label}\0warning\0${message}`),
        ]),
      );
      report.added = report.added.filter(({ file, severity, message }) =>
        found.has(`${file}\0${severity}\0${message}`),
      );
      Object.assign(report, issueCounts(byFile));
      state.latest[space.name] = spaceKeys(space, hash, byFile);
    }),
  );
  state.report!.at = Date.now();
}

export async function runOnStop(input: OnStopInput, options?: HookOptions): Promise<OnStopResult> {
  const STATE_FILE = stateFilePath(input.session_id, options);
  const state = loadState(STATE_FILE);

  // This Stop follows one that sent issues back to Claude. Never block or report again (that could
  // loop), but drop the reported issues Claude has since fixed, so the mod stops showing them.
  if (input.stop_hook_active === true) {
    await settleReport(state, { ...options, cwd: input.cwd ?? options?.cwd }, resultsDirPath(STATE_FILE));
    saveState(STATE_FILE, state);
    return { hasNewErrors: false };
  }

  if (Object.keys(state.baseline).length === 0) {
    return { hasNewErrors: false };
  }

  options = { ...options, cwd: input.cwd ?? options?.cwd };
  const { configFiles, spaces } = await listSpaces(options);

  const newErrors: string[] = [];
  const newWarnings: string[] = [];
  // Spaces can overlap, so report each issue in a file once
  const reported = new Set<string>();
  const unreported = (file: string, key: string) => {
    const id = `${file}\0${key}`;
    if (reported.has(id)) return false;
    reported.add(id);
    return true;
  };

  // A space whose hash still matches its baseline hasn't changed, so it needs no validation
  const { settingsFile } = readPluginSettings(options.cwd);
  const extraFiles = settingsFile ? [settingsFile] : [];
  const hashes = new Map(
    spaces
      .filter((space) => state.baseline[space.name])
      .map((space) => [space.name, hashSpace(space, configFiles, extraFiles)]),
  );
  const changed = spaces.filter(
    (space) => hashes.has(space.name) && hashes.get(space.name) !== state.baseline[space.name]!.hash,
  );
  const resultsDir = resultsDirPath(STATE_FILE);
  const results = await Promise.all(
    changed.map((space) => validateSpace(space.name, options, { dir: resultsDir, hash: hashes.get(space.name)! })),
  );

  const reports: SpaceReport[] = [];
  changed.forEach((space, i) => {
    const byFile = results[i]!;
    const before = state.baseline[space.name]!.issues;
    const added: ReportedIssue[] = [];
    const now = new Set(
      Object.entries(byFile).flatMap(([label, { errors, warnings }]) =>
        [...Object.keys(errors), ...Object.keys(warnings)].map((key) => `${label}\0${key}`),
      ),
    );
    const fixed = Object.entries(before).flatMap(([label, keys]) => keys.filter((key) => !now.has(`${label}\0${key}`)));

    for (const [label, issues] of Object.entries(byFile)) {
      const file = join(space.path, label);
      const HEADER = label ? `${label} (space: ${space.name})` : `space ${space.name}`;
      const known = new Set(before[label] ?? []);

      const fileErrors = Object.entries(issues.errors)
        .filter(([key]) => !known.has(key) && unreported(file, key))
        .map(([, issue]) => issue);
      if (fileErrors.length > 0) {
        newErrors.push(formatIssues(HEADER, fileErrors, 'error'));
      }
      added.push(...fileErrors.map(({ message }) => ({ file: label, severity: 'error' as const, message })));

      const fileWarnings = Object.entries(issues.warnings)
        .filter(([key]) => !known.has(key) && unreported(file, key))
        .map(([, issue]) => issue);
      if (fileWarnings.length > 0) {
        newWarnings.push(formatIssues(HEADER, fileWarnings, 'warning'));
      }
      added.push(...fileWarnings.map(({ message }) => ({ file: label, severity: 'warning' as const, message })));
    }

    state.latest[space.name] = spaceKeys(space, hashes.get(space.name)!, byFile);
    reports.push({ name: space.name, path: space.path, ...issueCounts(byFile), added, fixed: fixed.length });
  });

  state.baseline = {};
  if (reports.length > 0) state.report = { at: Date.now(), spaces: reports };
  saveState(STATE_FILE, state);

  const warningMessage =
    newWarnings.length > 0
      ? `structured-context: new validation warnings introduced this turn - fix them with the structured-context skill if appropriate, otherwise mention them to the user:\n${newWarnings.join('\n')}`
      : undefined;

  if (newErrors.length > 0) {
    const errorMessage = `structured-context: new validation errors introduced this turn - use structured-context skill to resolve:\n${newErrors.join('\n')}`;
    return { hasNewErrors: true, errorMessage, ...(warningMessage && { warningMessage }) };
  }

  return { hasNewErrors: false, ...(warningMessage && { warningMessage }) };
}

async function main() {
  let input: OnStopInput = {};
  let result: OnStopResult;
  try {
    input = JSON.parse(await Bun.stdin.text()) as OnStopInput;
    result = await runOnStop(input);
  } catch (err) {
    // An infrastructure failure never blocks the stop
    const detail = (err as Error).message?.split('\n')[0] ?? String(err);
    warnOnce(
      input.session_id,
      'E_HOOK_FAILED:on-stop',
      `structured-context: the on-stop hook failed (E_HOOK_FAILED): ${detail}. Validation for this turn was skipped. The structured-context skill has troubleshooting steps; set SCTX_DEBUG=1 for details.`,
    );
    if (process.env.SCTX_DEBUG) console.error(err);
    return;
  }

  if (result.hasNewErrors) {
    // Exit 2 blocks the stop; stderr is fed back to Claude as the reason
    console.error([result.errorMessage, result.warningMessage].filter(Boolean).join('\n\n'));
    process.exit(2);
  }

  if (result.warningMessage) {
    // Non-error feedback: Claude gets another turn, but it isn't flagged as a hook error
    console.log(
      JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: result.warningMessage } }),
    );
  }
}

if (import.meta.main) {
  await main();
}
