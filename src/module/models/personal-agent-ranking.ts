import { PipelineTemplateError } from '../../lib/errors.js';
import { curlGetWithStatus } from '../../lib/http/curl.js';
import type { JsonlLogger } from '../../lib/log/jsonl-logger.js';
import type { execProcess } from '../../lib/process/exec.js';
import { renderMarkdownTable } from './markdown-table.js';

export const PERSONAL_AGENT_DEFINITION =
  'A personal agent is an autonomous AI system built around a persistent cloud VM, its own browser and workspace, ' +
  'and an agent orchestrator that coordinates models, tools, sub-agents, memory, and workflows to execute tasks independently on behalf of its user.';

export interface PersonalAgentEntry {
  name: string;
  company: string | null;
  xProduct: string | null;
  xAuthors: string | null;
  sourceCode: string | null;
  runtimeArchitecture: string | null;
  llmModels: string | null;
}

export interface PersonalAgentRankingResult {
  endpointUsed: string;
  fetchedAt: string;
  totalEntries: number;
  entries: PersonalAgentEntry[];
  rawCsv: string;
  markdownTable: string;
  durationMs: number;
}

export interface FetchPersonalAgentRankingOptions {
  apiKey: string;
  curlBinary: string;
  endpoint: string;
  maxEntries: number;
  timeoutMs: number;
  stage: string;
  logger: JsonlLogger;
  signal?: AbortSignal;
  exec?: typeof execProcess;
}

function asCell(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

/**
 * Parses RFC-4180 CSV text (supporting quoted commas, escaped double quotes, and
 * CRLF/LF newlines) into string rows.
 */
export function parseCsv(rawCsv: string): string[][] {
  const text = rawCsv.startsWith('\uFEFF') ? rawCsv.slice(1) : rawCsv;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }

    if (ch === ',') {
      row.push(field);
      field = '';
      fieldStarted = false;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      field = '';
      fieldStarted = false;
      continue;
    }

    field += ch;
    fieldStarted = true;
  }

  if (inQuotes) {
    throw new PipelineTemplateError(
      'SUPA_AGENT_INVALID_RESPONSE',
      'Supa-Agent CSV response ended with an unterminated quoted field.',
      { preview: text.slice(0, 500) },
    );
  }

  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  }

  return rows;
}

/** Parses CSV returned by Supa-Agent ranking endpoint into typed entries. */
export function parsePersonalAgentCsv(rawCsv: string): PersonalAgentEntry[] {
  const rows = parseCsv(rawCsv);
  if (rows.length < 2) {
    throw new PipelineTemplateError(
      'SUPA_AGENT_INVALID_RESPONSE',
      'Supa-Agent CSV response contained no data rows.',
      { preview: rawCsv.slice(0, 500) },
    );
  }

  const headerIndex = new Map<string, number>();
  (rows[0] ?? []).forEach((col, index) => {
    headerIndex.set(col.trim().toLowerCase(), index);
  });

  if (!headerIndex.has('name')) {
    throw new PipelineTemplateError(
      'SUPA_AGENT_INVALID_RESPONSE',
      'Supa-Agent CSV response is missing required "name" header column.',
      { headers: rows[0] ?? [] },
    );
  }

  const col = (cells: readonly string[], key: string): string | undefined => {
    const idx = headerIndex.get(key);
    return idx === undefined ? undefined : cells[idx];
  };

  const entries: PersonalAgentEntry[] = [];
  for (let i = 1; i < rows.length; i += 1) {
    const cells = rows[i] ?? [];
    const name = asCell(col(cells, 'name'));
    if (!name) continue;
    entries.push({
      name,
      company: asCell(col(cells, 'company')),
      xProduct: asCell(col(cells, 'x_product')),
      xAuthors: asCell(col(cells, 'x_authors')),
      sourceCode: asCell(col(cells, 'source_code')),
      runtimeArchitecture: asCell(col(cells, 'runtime_architecture')),
      llmModels: asCell(col(cells, 'llm_models')),
    });
  }

  if (entries.length === 0) {
    throw new PipelineTemplateError(
      'SUPA_AGENT_INVALID_RESPONSE',
      'Supa-Agent CSV response produced zero valid agent entries.',
      { preview: rawCsv.slice(0, 500) },
    );
  }

  return entries;
}

/** Formats Personal Agent directory entries into a clean Markdown ranking table. */
export function tidyPersonalAgentBoard(
  entries: readonly PersonalAgentEntry[],
  opts: { maxEntries: number },
): { totalEntries: number; entries: PersonalAgentEntry[]; markdownTable: string } {
  const included = entries.slice(0, opts.maxEntries);
  const headers = ['Rank', 'Name', 'Company', 'X Product', 'X Authors', 'Source Code', 'Architecture', 'LLM Models'];
  const rows = included.map((entry, index) => [
    String(index + 1),
    entry.name,
    entry.company ?? '-',
    entry.xProduct ?? '-',
    entry.xAuthors ?? '-',
    entry.sourceCode ?? '-',
    entry.runtimeArchitecture ?? '-',
    entry.llmModels ?? '-',
  ]);

  const heading = `### Personal Agents Ranking (Supa-Agent) — ${included.length} entries`;
  return {
    totalEntries: entries.length,
    entries: included,
    markdownTable: renderMarkdownTable(heading, headers, rows),
  };
}

function tryJsonErrorMessage(rawBody: string): string | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (typeof parsed.error === 'string' && parsed.error.trim() !== '') return parsed.error.trim();
    if (typeof parsed.message === 'string' && parsed.message.trim() !== '') return parsed.message.trim();
    return null;
  } catch {
    return null;
  }
}

/** Fetches Personal Agent ranking CSV via curl with `x-api-key` and renders it as Markdown. */
export async function fetchPersonalAgentRankingBoard(
  opts: FetchPersonalAgentRankingOptions,
): Promise<PersonalAgentRankingResult> {
  const startedAt = Date.now();
  opts.logger.info('supa-agent:fetch-start', {
    stage: opts.stage,
    data: { endpoint: opts.endpoint, maxEntries: opts.maxEntries },
  });

  const response = await curlGetWithStatus({
    url: opts.endpoint,
    headers: { 'x-api-key': opts.apiKey },
    curlBinary: opts.curlBinary,
    timeoutMs: opts.timeoutMs,
    label: 'supa-agent-curl',
    stage: opts.stage,
    logger: opts.logger,
    signal: opts.signal,
    errorCode: 'SUPA_AGENT_INVALID_RESPONSE',
    exec: opts.exec,
  });

  if (response.status < 200 || response.status >= 300) {
    const detail = tryJsonErrorMessage(response.body);
    throw new PipelineTemplateError(
      'SUPA_AGENT_FETCH_FAILED',
      `Supa-Agent API ${opts.endpoint} returned HTTP ${response.status}${detail ? `: ${detail}` : ''}.`,
      { endpoint: opts.endpoint, status: response.status },
    );
  }

  const parsedEntries = parsePersonalAgentCsv(response.body);
  const tidied = tidyPersonalAgentBoard(parsedEntries, { maxEntries: opts.maxEntries });
  const fetchedAt = new Date().toISOString();
  const durationMs = Date.now() - startedAt;

  opts.logger.info('supa-agent:fetch-end', {
    stage: opts.stage,
    data: {
      endpointUsed: opts.endpoint,
      fetchedAt,
      totalEntries: tidied.totalEntries,
      includedEntries: tidied.entries.length,
      durationMs,
    },
  });

  return {
    endpointUsed: opts.endpoint,
    fetchedAt,
    totalEntries: tidied.totalEntries,
    entries: tidied.entries,
    rawCsv: `${response.body}\n`,
    markdownTable: tidied.markdownTable,
    durationMs,
  };
}
