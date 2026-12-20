import { HttpError, PipelineTemplateError } from '../errors.js';
import type { JsonlLogger } from '../log/jsonl-logger.js';

export interface HttpGetOptions {
  url: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  maxRetries: number;
  baseDelayMs: number;
  context: { stage: string; task: string };
  logger: JsonlLogger;
  retryEvent?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface HttpTextResult {
  status: number;
  text: string;
  contentType: string | null;
}

const RETRY_AFTER_CAP_MS = 30_000;
const TRANSIENT_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED']);

function codeOf(err: unknown): string | undefined {
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const cause = (err as { cause?: { code?: unknown } }).cause;
  if (cause && typeof cause.code === 'string') return cause.code;
  return undefined;
}

function isTransientTransportError(err: unknown): boolean {
  const code = codeOf(err);
  if (code && (TRANSIENT_CODES.has(code) || code.startsWith('UND_ERR_'))) return true;
  const message = err instanceof Error ? err.message : '';
  return message.includes('UND_ERR_');
}

function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.min(seconds * 1000, RETRY_AFTER_CAP_MS));
  const date = Date.parse(value);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.min(date - Date.now(), RETRY_AFTER_CAP_MS));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(new PipelineTemplateError('REQUEST_ABORTED', 'Request aborted while waiting to retry.', {}));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * GETs text over HTTP and retries only transport errors, timeouts, HTTP 429 and
 * 5xx. Non-retryable 4xx responses fail immediately without retrying.
 */
export async function httpGetWithRetry(opts: HttpGetOptions): Promise<HttpTextResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const attempts = opts.maxRetries + 1;
  const retryEvent = opts.retryEvent ?? 'http:retry';
  let lastStatus: number | undefined;
  let lastCause: string | undefined;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (opts.signal?.aborted) {
      throw new HttpError(
        'HTTP_ABORTED',
        'GET request aborted before it was sent.',
        { ...opts.context, url: opts.url, attempts: attempt - 1 },
        false,
      );
    }

    const timeoutController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, opts.timeoutMs);
    const signal = opts.signal
      ? AbortSignal.any([timeoutController.signal, opts.signal])
      : timeoutController.signal;

    let status: number;
    let text: string;
    let contentType: string | null = null;
    let retryAfter: string | null = null;
    try {
      const response = await fetchImpl(opts.url, {
        method: 'GET',
        headers: { ...opts.headers },
        signal,
      });
      status = response.status;
      contentType = response.headers.get('content-type');
      retryAfter = response.headers.get('retry-after');
      text = await response.text();
    } catch (err) {
      if (opts.signal?.aborted) {
        throw new HttpError(
          'HTTP_ABORTED',
          'GET request aborted by the caller.',
          { ...opts.context, url: opts.url, attempts: attempt },
          false,
          undefined,
          { cause: err },
        );
      }
      if (timedOut) {
        lastCause = 'timeout';
        lastStatus = undefined;
      } else if (isTransientTransportError(err)) {
        lastCause = codeOf(err) ?? 'transport';
      } else {
        throw new HttpError(
          'HTTP_REQUEST_FAILED',
          `GET ${opts.url} failed with a non-retryable transport error.`,
          { ...opts.context, url: opts.url, attempts: attempt },
          false,
          undefined,
          { cause: err },
        );
      }
      if (attempt === attempts) break;
      const delay = Math.min(opts.baseDelayMs * 2 ** (attempt - 1), RETRY_AFTER_CAP_MS);
      opts.logger.warn(retryEvent, {
        stage: opts.context.stage,
        data: { attempt, delayMs: delay, cause: lastCause, task: opts.context.task, url: opts.url },
      });
      await sleep(delay, opts.signal);
      continue;
    } finally {
      clearTimeout(timer);
    }

    if (status >= 200 && status < 300) {
      return { status, text, contentType };
    }

    if (status === 429 || status >= 500) {
      lastStatus = status;
      lastCause = `http_${status}`;
      if (attempt === attempts) break;
      const delay = retryAfterMs(retryAfter) ?? Math.min(opts.baseDelayMs * 2 ** (attempt - 1), RETRY_AFTER_CAP_MS);
      opts.logger.warn(retryEvent, {
        stage: opts.context.stage,
        data: { attempt, delayMs: delay, cause: lastCause, status, task: opts.context.task, url: opts.url },
      });
      await sleep(delay, opts.signal);
      continue;
    }

    throw new HttpError(
      'HTTP_ERROR',
      `GET ${opts.url} failed with HTTP ${status}: ${text.slice(0, 1024)}`,
      { ...opts.context, url: opts.url, status, bodyPreview: text.slice(0, 2048) },
      false,
      status,
    );
  }

  throw new HttpError(
    'HTTP_REQUEST_FAILED',
    `GET ${opts.url} failed after ${attempts} attempt(s) (last status ${lastStatus ?? 'none'}, last cause ${lastCause ?? 'unknown'}).`,
    { ...opts.context, url: opts.url, attempts, lastStatus, lastCause },
    true,
    lastStatus,
  );
}
