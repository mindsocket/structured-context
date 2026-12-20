/**
 * In-process CLI runner for hook unit tests.
 *
 * Calls the real structured-context command functions directly without spawning a fresh `bun`
 * subprocess for every hook invocation, keeping full real-core fidelity while cutting suite time.
 */

import { existsSync } from 'node:fs';
import { format } from 'node:util';
import type { HookOptions, SctxRun } from '../plugin/scripts/state';
import { query } from '../src/commands/query';
import { showSchema } from '../src/commands/schemas';
import { listSpaces } from '../src/commands/spaces';
import { validate } from '../src/commands/validate';
import { loadConfig, setConfigPath } from '../src/config';
import { SctxError } from '../src/errors';
import { createSpaceContext } from '../src/space-context';

let queue: Promise<unknown> = Promise.resolve();

export function inProcessRunSctx(args: string[], options?: HookOptions): Promise<SctxRun> {
  // Serialize calls: hooks may run spaces in parallel via Promise.all, and in-process execution
  // swaps process-wide console/stdout/cwd/env.
  const next = queue.then(() => executeInProcess(args, options));
  queue = next.catch(() => {});
  return next;
}

async function executeInProcess(args: string[], options?: HookOptions): Promise<SctxRun> {
  const command = ['sctx', ...args].join(' ');
  const out: string[] = [];
  const err: string[] = [];

  const savedCwd = process.cwd();
  const savedConfigEnv = process.env.SCTX_CONFIG;
  const savedExitCode = process.exitCode;
  const savedLog = console.log;
  const savedError = console.error;
  const savedStdoutWrite = process.stdout.write.bind(process.stdout);
  const savedStderrWrite = process.stderr.write.bind(process.stderr);

  console.log = (...a: unknown[]) => {
    out.push(`${format(...a)}\n`);
  };
  console.error = (...a: unknown[]) => {
    err.push(`${format(...a)}\n`);
  };
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    err.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stderr.write;

  try {
    setConfigPath(undefined);
    if (options?.configPath) {
      process.env.SCTX_CONFIG = options.configPath;
    } else {
      delete process.env.SCTX_CONFIG;
    }
    if (options?.cwd && existsSync(options.cwd)) {
      process.chdir(options.cwd);
    }

    const [cmd, ...rest] = args;
    let exitCode = 0;

    if (cmd === 'spaces') {
      listSpaces({ json: rest.includes('--json') });
    } else if (cmd === 'validate') {
      const spaceName = rest[0]!;
      const json = rest.includes('--json');
      const semIdx = rest.indexOf('--semantic');
      let semantic: boolean | string | undefined;
      if (semIdx !== -1) {
        const next = rest[semIdx + 1];
        semantic = next && !next.startsWith('-') ? next : true;
      }
      const context = createSpaceContext(spaceName, loadConfig());
      exitCode = await validate(context, { json, semantic });
    } else if (cmd === 'schemas' && rest[0] === 'show') {
      const spaceIdx = rest.indexOf('--space');
      const space = spaceIdx !== -1 ? rest[spaceIdx + 1] : undefined;
      await showSchema(undefined, { space, raw: rest.includes('--raw'), mermaidErd: false });
    } else if (cmd === 'query') {
      const spaceName = rest[0]!;
      const formatIdx = rest.indexOf('--format');
      const context = createSpaceContext(spaceName, loadConfig());
      await query(context, { format: formatIdx !== -1 ? rest[formatIdx + 1] : undefined });
    } else {
      throw new Error(`inProcessRunSctx: unsupported command "${command}"`);
    }

    return { stdout: out.join(''), stderr: err.join(''), exitCode, command };
  } catch (e) {
    const msg = e instanceof SctxError ? `Error [${e.code}]: ${e.message}` : e instanceof Error ? e.message : String(e);
    err.push(`${msg}\n`);
    return { stdout: out.join(''), stderr: err.join(''), exitCode: 1, command };
  } finally {
    console.log = savedLog;
    console.error = savedError;
    process.stdout.write = savedStdoutWrite;
    process.stderr.write = savedStderrWrite;
    setConfigPath(undefined);
    process.exitCode = savedExitCode ?? 0;
    if (savedConfigEnv !== undefined) process.env.SCTX_CONFIG = savedConfigEnv;
    else delete process.env.SCTX_CONFIG;
    if (existsSync(savedCwd)) process.chdir(savedCwd);
  }
}
