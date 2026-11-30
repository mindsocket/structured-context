import { loadConfig } from '../config';
import { createSpaceContext } from '../space-context';
import type { FileValidationResult, ValidateFileOutput, ValidationIssue } from '../types';
import { fileNotInSpace, resolveFileSpace, type ValidateFileOptions, validateResolvedFile } from '../validate';

export { validateFile } from '../validate';

/**
 * CLI command: validate a file and print results to stdout.
 * Loads config automatically from the environment, outputs human-readable or JSON,
 * and returns an exit code (0 = valid, 1 = errors found).
 */
export async function validateFileCommand(
  filePath: string,
  options: { json?: boolean } & Omit<ValidateFileOptions, 'configDir'> = {},
): Promise<number> {
  const config = loadConfig();
  const resolved = resolveFileSpace(filePath, config);
  let result: ValidateFileOutput;
  if (resolved) {
    result = await validateResolvedFile(
      filePath,
      resolved.label,
      createSpaceContext(resolved.space.name, config),
      options,
    );
  } else {
    result = fileNotInSpace(filePath);
  }

  if (!result.inSpace) {
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    }
    return 0;
  }

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printHumanReadable(result);
  }

  return result.errorCount > 0 ? 1 : 0;
}

function printHumanReadable(result: FileValidationResult): void {
  const reset = '\x1b[0m';
  const green = '\x1b[32m';
  const red = '\x1b[31m';
  const yellow = '\x1b[33m';

  const uncachedCount = result.uncachedSemantic?.length ?? 0;

  if (result.errorCount === 0 && result.warningCount === 0 && uncachedCount === 0) {
    console.log(`${green}✓${reset} ${result.label} (space: ${result.space})`);
    return;
  }

  if (result.errorCount > 0) {
    console.log(`\n${red}✗${reset} ${result.label} (space: ${result.space}) — ${result.errorCount} error(s)\n`);
    for (const issue of result.issues.filter((i) => i.severity === 'error')) {
      console.log(`  [${issueLabel(issue)}] ${formatNodePrefix(issue, result.label)}${issue.message}`);
    }
  } else {
    console.log(`\n${green}✓${reset} ${result.label} (space: ${result.space})`);
  }

  if (result.warningCount > 0) {
    console.log(`\n  ${yellow}${result.warningCount} warning(s):${reset}`);
    for (const issue of result.issues.filter((i) => i.severity !== 'error')) {
      console.log(`  ${yellow}[${issueLabel(issue)}]${reset} ${formatNodePrefix(issue, result.label)}${issue.message}`);
    }
  }

  if (uncachedCount > 0) {
    const rules = result.uncachedSemantic!.map((u) => u.ruleId).join(', ');
    console.log(`\n  ${yellow}${uncachedCount} uncached semantic check(s):${reset} ${rules}`);
  }

  console.log('');
}

// A structural error (schema, hierarchy, broken link) is always an error, so its label leaves the severity out
function issueLabel({ kind, severity }: ValidationIssue): string {
  return severity === 'error' && kind !== 'rule' ? kind : `${kind}:${severity}`;
}

function formatNodePrefix(issue: ValidationIssue, fileLabel: string): string {
  if (!issue.nodeId || issue.nodeId === fileLabel) return '';
  const suffix = issue.nodeId.startsWith(`${fileLabel}#`) ? issue.nodeId.slice(fileLabel.length + 1) : issue.nodeId;
  return `(${suffix}) `;
}
