import { PipelineTemplateError } from '../../lib/errors.js';
import { curlGetWithStatus } from '../../lib/http/curl.js';
import type { JsonlLogger } from '../../lib/log/jsonl-logger.js';
import type { execProcess } from '../../lib/process/exec.js';
import { formatBackgroundKnowledge, renderMarkdownTable } from './markdown-table.js';

export interface AaModelEntry {
  id: string;
  name: string;
  slug: string | null;
  creator: string | null;
  releaseDate: string | null;
  intelligenceIndex: number | null;
  codingIndex: number | null;
  agenticIndex: number | null;
  priceInPer1m: number | null;
  priceOutPer1m: number | null;
  outputTokensPerSec: number | null;
}

export interface AaRankingResult {
  endpointUsed: string;
  tier: string | null;
  fetchedAt: string;
  totalModels: number;
  rankedModelsCount: number;
  topModels: AaModelEntry[];
  markdownTable: string;
  durationMs: number;
}

export interface FetchAaRankingOptions {
  apiKey: string;
  curlBinary: string;
  endpoint: string;
  freeFallbackEndpoint?: string | null;
  topModels: number;
  timeoutMs: number;
  stage: string;
  logger: JsonlLogger;
  signal?: AbortSignal;
  exec?: typeof execProcess;
}

const MAX_PAGES = 50;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeModelEntry(raw: Record<string, unknown>): AaModelEntry | undefined {
  const name = asString(raw.name);
  const id = asString(raw.id) ?? asString(raw.slug) ?? name;
  if (!id || !name) return undefined;

  const creatorObj = asRecord(raw.model_creator);
  const evals = asRecord(raw.evaluations);
  const pricing = asRecord(raw.pricing);
  const perf = asRecord(raw.performance);
  const perfV3 = asRecord(raw.performance_v3);

  return {
    id,
    name,
    slug: asString(raw.slug),
    creator: asString(creatorObj?.name) ?? asString(raw.creator),
    releaseDate: asString(raw.release_date),
    intelligenceIndex: asNumber(evals?.artificial_analysis_intelligence_index),
    codingIndex: asNumber(evals?.artificial_analysis_coding_index),
    agenticIndex: asNumber(evals?.artificial_analysis_agentic_index),
    priceInPer1m: asNumber(pricing?.price_1m_input_tokens),
    priceOutPer1m: asNumber(pricing?.price_1m_output_tokens),
    outputTokensPerSec:
      asNumber(perf?.median_output_tokens_per_second) ?? asNumber(perfV3?.mean_output_tokens_per_second),
  };
}

export interface ParsedAaPage {
  tier: string | null;
  models: AaModelEntry[];
  hasMore: boolean;
  errorMessage: string | null;
}

/** Parses one JSON page from the Artificial Analysis v2 language models API. */
export function parseAaPagePayload(rawBody: string): ParsedAaPage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch (err) {
    throw new PipelineTemplateError(
      'AA_INVALID_RESPONSE',
      'Artificial Analysis API did not return valid JSON.',
      { preview: rawBody.slice(0, 500) },
      { cause: err },
    );
  }

  const root = asRecord(parsed);
  if (!root) {
    throw new PipelineTemplateError('AA_INVALID_RESPONSE', 'Artificial Analysis response must be a JSON object.', {});
  }

  const errorMessage = asString(root.error);
  const rawList = Array.isArray(root.data) ? root.data : Array.isArray(root.models) ? root.models : [];
  const models: AaModelEntry[] = [];
  for (const item of rawList) {
    const rec = asRecord(item);
    if (!rec) continue;
    const entry = normalizeModelEntry(rec);
    if (entry) models.push(entry);
  }

  const pagination = asRecord(root.pagination);
  const hasMore = pagination?.has_more === true;
  return {
    tier: asString(root.tier),
    models,
    hasMore,
    errorMessage,
  };
}

function formatPrice(value: number | null): string {
  if (value === null) return '-';
  return Number.isInteger(value) ? `$${value}` : `$${Number(value.toFixed(2))}`;
}

function formatNumber(value: number | null, decimals = 1): string {
  if (value === null) return '-';
  return Number(value.toFixed(decimals)).toString();
}

/**
 * Sorts Artificial Analysis models by Intelligence Index descending and formats
 * the top N models as a tidy Markdown table.
 */
export function tidyAaRankingBoard(
  models: readonly AaModelEntry[],
  opts: { topModels: number; tier?: string | null },
): { rankedCount: number; topModels: AaModelEntry[]; markdownTable: string } {
  const scored = models.filter((entry) => entry.intelligenceIndex !== null);
  const sorted = [...scored].sort((a, b) => {
    const diff = (b.intelligenceIndex ?? -Infinity) - (a.intelligenceIndex ?? -Infinity);
    if (diff !== 0) return diff;
    const relDiff = (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '');
    if (relDiff !== 0) return relDiff;
    return a.name.localeCompare(b.name);
  });

  const top = sorted.slice(0, opts.topModels);
  const hasCoding = top.some((entry) => entry.codingIndex !== null);
  const hasAgentic = top.some((entry) => entry.agenticIndex !== null);

  const headers = ['Rank', 'Model', 'Creator', 'Release', 'Intelligence'];
  if (hasCoding) headers.push('Coding');
  if (hasAgentic) headers.push('Agentic');
  headers.push('$/1M In', '$/1M Out', 'Speed (tok/s)');

  const tierLabel = opts.tier ? ` (${opts.tier} tier)` : '';
  const heading = `### Artificial Analysis Language Models Ranking${tierLabel} — Top ${top.length}`;
  const rows = top.map((entry, index) => {
    const cols = [
      String(index + 1),
      entry.name,
      entry.creator ?? '-',
      entry.releaseDate ?? '-',
      formatNumber(entry.intelligenceIndex, 1),
    ];
    if (hasCoding) cols.push(formatNumber(entry.codingIndex, 1));
    if (hasAgentic) cols.push(formatNumber(entry.agenticIndex, 1));
    cols.push(
      formatPrice(entry.priceInPer1m),
      formatPrice(entry.priceOutPer1m),
      formatNumber(entry.outputTokensPerSec, 1),
    );
    return cols;
  });

  return {
    rankedCount: scored.length,
    topModels: top,
    markdownTable: renderMarkdownTable(heading, headers, rows),
  };
}

/** Formats the tidied AA ranking table as a background-only prompt reference section. */
export function formatAaBackgroundReference(aaRankingMarkdown?: string): string {
  return formatBackgroundKnowledge({ aaRankingMarkdown });
}

function buildPageUrl(baseUrl: string, page: number): string {
  if (page <= 1) return baseUrl;
  const parsed = new URL(baseUrl);
  parsed.searchParams.set('page', String(page));
  return parsed.toString();
}

async function curlGetPage(
  url: string,
  opts: FetchAaRankingOptions,
): Promise<{ status: number; body: string }> {
  return curlGetWithStatus({
    url,
    headers: { 'x-api-key': opts.apiKey },
    curlBinary: opts.curlBinary,
    timeoutMs: opts.timeoutMs,
    label: 'aa-curl',
    stage: opts.stage,
    logger: opts.logger,
    signal: opts.signal,
    errorCode: 'AA_INVALID_RESPONSE',
    exec: opts.exec,
  });
}

/**
 * Fetches the Artificial Analysis language models ranking board via curl using
 * env.AA_KEY (automatically falling back from /models to /models/free on 403
 * Pro-subscription errors) and formats the top N models as a Markdown table.
 */
export async function fetchAaRankingBoard(opts: FetchAaRankingOptions): Promise<AaRankingResult> {
  const startedAt = Date.now();
  opts.logger.info('aa:fetch-start', {
    stage: opts.stage,
    data: { endpoint: opts.endpoint, topModels: opts.topModels },
  });

  let activeEndpoint = opts.endpoint;
  let firstResponse = await curlGetPage(activeEndpoint, opts);

  if (firstResponse.status === 403 && opts.freeFallbackEndpoint && opts.freeFallbackEndpoint !== activeEndpoint) {
    opts.logger.info('aa:free-fallback', {
      stage: opts.stage,
      data: { from: activeEndpoint, to: opts.freeFallbackEndpoint, status: 403 },
    });
    activeEndpoint = opts.freeFallbackEndpoint;
    firstResponse = await curlGetPage(activeEndpoint, opts);
  }

  if (firstResponse.status < 200 || firstResponse.status >= 300) {
    const parsedErr = (() => {
      try {
        return parseAaPagePayload(firstResponse.body).errorMessage;
      } catch {
        return null;
      }
    })();
    throw new PipelineTemplateError(
      'AA_FETCH_FAILED',
      `Artificial Analysis API ${activeEndpoint} returned HTTP ${firstResponse.status}${parsedErr ? `: ${parsedErr}` : ''}.`,
      { endpoint: activeEndpoint, status: firstResponse.status },
    );
  }

  const allModels: AaModelEntry[] = [];
  const firstPage = parseAaPagePayload(firstResponse.body);
  allModels.push(...firstPage.models);
  let tier = firstPage.tier;
  let hasMore = firstPage.hasMore;
  let page = 1;

  while (hasMore && page < MAX_PAGES) {
    page += 1;
    const pageUrl = buildPageUrl(activeEndpoint, page);
    const res = await curlGetPage(pageUrl, opts);
    if (res.status < 200 || res.status >= 300) {
      throw new PipelineTemplateError(
        'AA_FETCH_FAILED',
        `Artificial Analysis API ${pageUrl} returned HTTP ${res.status} on page ${page}.`,
        { endpoint: pageUrl, page, status: res.status },
      );
    }
    const parsed = parseAaPagePayload(res.body);
    allModels.push(...parsed.models);
    tier = tier ?? parsed.tier;
    hasMore = parsed.hasMore;
  }

  if (hasMore) {
    opts.logger.warn('aa:pagination-truncated', {
      stage: opts.stage,
      data: { endpointUsed: activeEndpoint, maxPages: MAX_PAGES, totalModels: allModels.length },
    });
  }

  const tidied = tidyAaRankingBoard(allModels, { topModels: opts.topModels, tier });
  if (tidied.topModels.length === 0) {
    throw new PipelineTemplateError(
      'AA_INVALID_RESPONSE',
      'Artificial Analysis API returned no models with an intelligence index score.',
      { endpoint: activeEndpoint, totalModels: allModels.length },
    );
  }

  const fetchedAt = new Date().toISOString();
  const durationMs = Date.now() - startedAt;
  opts.logger.info('aa:fetch-end', {
    stage: opts.stage,
    data: {
      endpointUsed: activeEndpoint,
      tier,
      fetchedAt,
      pages: page,
      totalModels: allModels.length,
      rankedModelsCount: tidied.rankedCount,
      includedModels: tidied.topModels.length,
      durationMs,
    },
  });

  return {
    endpointUsed: activeEndpoint,
    tier,
    fetchedAt,
    totalModels: allModels.length,
    rankedModelsCount: tidied.rankedCount,
    topModels: tidied.topModels,
    markdownTable: tidied.markdownTable,
    durationMs,
  };
}
