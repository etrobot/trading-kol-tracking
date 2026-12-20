import { PipelineTemplateError } from '../errors.js';
import type { JsonlLogger } from '../log/jsonl-logger.js';
import { execProcess } from '../process/exec.js';

export interface CurlGetOptions {
  url: string;
  headers?: Record<string, string>;
  curlBinary: string;
  timeoutMs: number;
  label: string;
  stage: string;
  logger: JsonlLogger;
  signal?: AbortSignal;
  errorCode?: string;
  exec?: typeof execProcess;
}

export interface CurlResponse {
  status: number;
  body: string;
}

const HTTP_STATUS_MARKER = '__HTTP_STATUS__:';

/** Splits an appended HTTP status marker emitted by `curl -w` from the response body. */
export function splitCurlStatus(stdout: string, errorCode = 'HTTP_INVALID_RESPONSE'): CurlResponse {
  const idx = stdout.lastIndexOf(HTTP_STATUS_MARKER);
  if (idx < 0) {
    throw new PipelineTemplateError(errorCode, 'curl output was missing HTTP status marker.', {});
  }
  const body = stdout.slice(0, idx).trim();
  const statusStr = stdout.slice(idx + HTTP_STATUS_MARKER.length).trim();
  const status = Number(statusStr);
  if (!Number.isInteger(status) || status <= 0) {
    throw new PipelineTemplateError(errorCode, `Invalid HTTP status from curl: ${statusStr}`, {});
  }
  return { status, body };
}

/**
 * Performs an HTTP GET request via the system `curl` binary so ambient proxy
 * settings are respected, sending no-cache headers by default so every fetch
 * bypasses intermediary caches and retrieves fresh upstream data.
 */
export async function curlGetWithStatus(opts: CurlGetOptions): Promise<CurlResponse> {
  const runner = opts.exec ?? execProcess;
  const maxTimeSec = Math.max(1, Math.ceil(opts.timeoutMs / 1000));
  const args = ['-sS', '--max-time', String(maxTimeSec), '-w', `\n${HTTP_STATUS_MARKER}%{http_code}`];
  const headers: Record<string, string> = {
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    ...opts.headers,
  };
  for (const [key, value] of Object.entries(headers)) {
    args.push('-H', `${key}: ${value}`);
  }
  args.push(opts.url);

  const result = await runner({
    binary: opts.curlBinary,
    args,
    timeoutMs: opts.timeoutMs + 2000,
    label: opts.label,
    stage: opts.stage,
    logger: opts.logger,
    signal: opts.signal,
  });
  return splitCurlStatus(result.stdout, opts.errorCode);
}
