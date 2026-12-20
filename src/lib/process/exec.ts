import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { ProcessError } from '../errors.js';
import type { JsonlLogger } from '../log/jsonl-logger.js';
import { processCleanup } from './cleanup.js';

export interface ExecProcessOptions {
  binary: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  label: string;
  stage?: string;
  logger?: JsonlLogger;
  signal?: AbortSignal;
}

export interface ExecProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

const SIGKILL_GRACE_MS = 2_000;

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch (err) {
    void err;
    return false;
  }
}

/**
 * Verifies an executable path or resolves a bare command name against PATH.
 * Fails loudly with ProcessError if missing or not executable.
 */
export async function resolveExecutable(binary: string, field = 'binary'): Promise<string> {
  if (isAbsolute(binary) || binary.includes('/') || binary.includes('\\')) {
    if (await isExecutable(binary)) return binary;
    throw new ProcessError('PROCESS_BINARY_MISSING', `${field} is missing or not executable: ${binary}`, {
      binary,
      field,
    });
  }

  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binary);
    if (await isExecutable(candidate)) return candidate;
  }

  throw new ProcessError(
    'PROCESS_BINARY_MISSING',
    `Executable "${binary}" (${field}) was not found on PATH.`,
    { binary, field },
  );
}

/**
 * Spawns a child process directly (without a shell), tracks it with
 * processCleanup, enforces timeoutMs/AbortSignal, and returns stdout/stderr.
 */
export async function execProcess(opts: ExecProcessOptions): Promise<ExecProcessResult> {
  if (opts.signal?.aborted) {
    throw new ProcessError('PROCESS_ABORTED', `Process "${opts.label}" aborted before starting.`, {
      binary: opts.binary,
    });
  }

  const startedAt = Date.now();
  const child = spawn(opts.binary, [...opts.args], {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  processCleanup.registerChild(child, opts.label);

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  const MAX_STDERR_BYTES = 256 * 1024;

  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutChunks.push(chunk);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderrBytes < MAX_STDERR_BYTES) {
      stderrChunks.push(chunk);
      stderrBytes += chunk.length;
    }
  });

  let timedOut = false;
  let aborted = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  const terminateChild = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGTERM');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
        opts.logger?.warn('process:kill-error', {
          stage: opts.stage,
          data: { label: opts.label, signal: 'SIGTERM' },
          error: err,
        });
      }
      return;
    }
    killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
            opts.logger?.warn('process:kill-error', {
              stage: opts.stage,
              data: { label: opts.label, signal: 'SIGKILL' },
              error: err,
            });
          }
        }
      }
    }, SIGKILL_GRACE_MS);
  };

  return new Promise<ExecProcessResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, opts.timeoutMs);

    const onAbort = () => {
      aborted = true;
      terminateChild();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      processCleanup.unregisterChild(child);
    };

    child.once('error', (err) => {
      cleanup();
      reject(
        new ProcessError(
          'PROCESS_SPAWN_FAILED',
          `Failed to start "${opts.label}" (${opts.binary}): ${err.message}`,
          { binary: opts.binary, label: opts.label },
          null,
          null,
          { cause: err },
        ),
      );
    });

    child.once('close', (code, signal) => {
      cleanup();
      const durationMs = Date.now() - startedAt;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');

      if (aborted) {
        reject(
          new ProcessError(
            'PROCESS_ABORTED',
            `Process "${opts.label}" was aborted after ${durationMs} ms.`,
            { binary: opts.binary, label: opts.label, durationMs, stderrPreview: stderr.slice(0, 1024) },
            code,
            signal,
          ),
        );
        return;
      }

      if (timedOut) {
        reject(
          new ProcessError(
            'PROCESS_TIMEOUT',
            `Process "${opts.label}" timed out after ${opts.timeoutMs} ms.`,
            {
              binary: opts.binary,
              label: opts.label,
              timeoutMs: opts.timeoutMs,
              durationMs,
              stderrPreview: stderr.slice(0, 1024),
            },
            code,
            signal,
          ),
        );
        return;
      }

      if (code !== 0) {
        reject(
          new ProcessError(
            'PROCESS_EXIT_NONZERO',
            `Process "${opts.label}" exited with code ${code ?? 'null'}${signal ? ` (signal ${signal})` : ''}.`,
            {
              binary: opts.binary,
              label: opts.label,
              exitCode: code,
              signal,
              durationMs,
              stdoutPreview: stdout.slice(0, 1024),
              stderrPreview: stderr.slice(0, 1024),
            },
            code,
            signal,
          ),
        );
        return;
      }

      resolve({ exitCode: code, stdout, stderr, durationMs });
    });
  });
}
