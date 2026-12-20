import { XError } from '../../lib/errors.js';
import type { JsonlLogger } from '../../lib/log/jsonl-logger.js';
import { execProcess } from '../../lib/process/exec.js';

export type GrokSearchMode = 'latest' | 'top';
export type GrokSearchTool = 'x_keyword_search' | 'x_search';

export interface GrokPostCandidate {
  id: string;
  url: string;
  rawUrl: string;
  author: string | null;
  authorName: string | null;
  likes: number | null;
  summary: string | null;
  query: string;
}

export interface GrokSearchResult {
  query: string;
  prompt: string;
  candidates: GrokPostCandidate[];
  rawEnvelope: Record<string, unknown>;
  stdout: string;
  sessionId: string | null;
  requestId: string | null;
  costUsd: number | null;
  usage: Record<string, unknown> | null;
  durationMs: number;
}

export interface GrokSearchOptions {
  binary: string;
  mode: GrokSearchMode;
  tool: GrokSearchTool;
  maxResults?: number;
  model?: string | null;
  maxTurns?: number;
  timeoutMs: number;
  noMemory?: boolean;
  customPromptTemplate?: string | null;
  cwd?: string;
  stage: string;
  logger: JsonlLogger;
  signal?: AbortSignal;
  exec?: typeof execProcess;
}

const STATUS_URL_REGEX =
  /https?:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/(i\/web|i|[A-Za-z0-9_]{1,15})\/status\/(\d+)(?:[^\s)\]>,"'*|]*)?/gi;

export function buildGrokSearchPrompt(
  query: string,
  opts: { mode: GrokSearchMode; tool: GrokSearchTool; customPromptTemplate?: string | null },
): string {
  const modeLabel = opts.mode === 'latest' ? 'Latest' : 'Top';
  if (opts.customPromptTemplate) {
    return opts.customPromptTemplate
      .replaceAll('{{query}}', query)
      .replaceAll('{{mode}}', modeLabel)
      .replaceAll('{{tool}}', opts.tool);
  }
  return (
    `Use ${opts.tool} in ${modeLabel} mode with this exact query: ${query}. ` +
    'Return post URLs, authors, like counts, and short summaries. Do not use other tools.'
  );
}

export function buildGrokArgs(
  prompt: string,
  opts: { model?: string | null; maxTurns?: number; noMemory?: boolean },
): string[] {
  const args = ['-p', prompt, '--output-format', 'json'];
  if (opts.noMemory) args.push('--no-memory');
  if (opts.maxTurns !== undefined) args.push('--max-turns', String(opts.maxTurns));
  if (opts.model) args.push('--model', opts.model);
  return args;
}

function parseEnvelopeObject(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  if (trimmed === '') {
    throw new XError('GROK_INVALID_OUTPUT', 'Grok returned empty stdout.', {});
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (directErr) {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch (sliceErr) {
        throw new XError(
          'GROK_INVALID_OUTPUT',
          'Grok stdout was not valid JSON.',
          { stdoutPreview: trimmed.slice(0, 1024) },
          { cause: sliceErr },
        );
      }
    } else {
      throw new XError(
        'GROK_INVALID_OUTPUT',
        'Grok stdout did not contain a JSON object.',
        { stdoutPreview: trimmed.slice(0, 1024) },
        { cause: directErr },
      );
    }
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new XError('GROK_INVALID_OUTPUT', 'Grok JSON output must be an object.', {
      stdoutPreview: trimmed.slice(0, 1024),
    });
  }
  return parsed as Record<string, unknown>;
}

/**
 * Parses the outer JSON envelope from `grok -p ... --output-format json`.
 */
export function parseGrokJsonEnvelope(stdout: string): Record<string, unknown> {
  const envelope = parseEnvelopeObject(stdout);
  if (envelope.is_error === true || envelope.isError === true || envelope.error !== undefined) {
    const msg =
      typeof envelope.error === 'string'
        ? envelope.error
        : typeof envelope.text === 'string' && envelope.text.trim() !== ''
          ? envelope.text.trim()
          : 'Grok reported an error in its JSON output.';
    throw new XError('GROK_SEARCH_FAILED', msg, {
      sessionId: typeof envelope.sessionId === 'string' ? envelope.sessionId : null,
      requestId: typeof envelope.requestId === 'string' ? envelope.requestId : null,
    });
  }
  return envelope;
}

function parseStatusUrl(rawUrl: string): { id: string; author: string | null; canonicalUrl: string } | undefined {
  const regex = new RegExp(STATUS_URL_REGEX.source, 'i');
  const match = regex.exec(rawUrl);
  if (!match?.[2]) return undefined;
  const rawHandle = match[1] ?? 'i';
  const id = match[2];
  const author = rawHandle === 'i' || rawHandle === 'i/web' ? null : rawHandle;
  const canonicalUrl = author ? `https://x.com/${author}/status/${id}` : `https://x.com/i/status/${id}`;
  return { id, author, canonicalUrl };
}

function normalizeHandle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const atMatch = /@([A-Za-z0-9_]{1,15})/.exec(value);
  if (atMatch?.[1]) return atMatch[1];
  const trimmed = value.trim().replace(/^@/, '');
  return /^[A-Za-z0-9_]{1,15}$/.test(trimmed) ? trimmed : null;
}

function parseLikesValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.round(value);
  if (typeof value !== 'string') return null;
  const compact = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(value.replace(/,/g, '').trim());
  if (!compact?.[1]) return null;
  const base = Number(compact[1]);
  const suffix = compact[2]?.toLowerCase();
  if (!Number.isFinite(base)) return null;
  if (suffix === 'k') return Math.round(base * 1_000);
  if (suffix === 'm') return Math.round(base * 1_000_000);
  return Math.round(base);
}

function candidateFromRecord(item: Record<string, unknown>, query: string): GrokPostCandidate | undefined {
  const rawUrl = typeof item.url === 'string' ? item.url.trim() : undefined;
  const directId = typeof item.id === 'string' && /^\d+$/.test(item.id.trim()) ? item.id.trim() : undefined;
  const fromUrl = rawUrl ? parseStatusUrl(rawUrl) : undefined;
  const id = fromUrl?.id ?? directId;
  if (!id) return undefined;

  const author = fromUrl?.author ?? normalizeHandle(item.author) ?? normalizeHandle(item.handle);
  const authorName =
    typeof item.authorName === 'string' && item.authorName.trim() !== ''
      ? item.authorName.trim()
      : typeof item.author === 'string' && item.author.includes('(')
        ? item.author.replace(/\s*\(@[A-Za-z0-9_]{1,15}\)\s*$/, '').trim() || null
        : null;
  const url = fromUrl?.canonicalUrl ?? (author ? `https://x.com/${author}/status/${id}` : `https://x.com/i/status/${id}`);
  const summary =
    typeof item.summary === 'string' && item.summary.trim() !== ''
      ? item.summary.trim()
      : typeof item.text === 'string' && item.text.trim() !== ''
        ? item.text.trim()
        : null;

  return {
    id,
    url,
    rawUrl: rawUrl ?? url,
    author,
    authorName,
    likes: parseLikesValue(item.likes ?? item.likeCount),
    summary,
    query,
  };
}

function candidatesFromStructured(value: unknown, query: string): GrokPostCandidate[] {
  let items: unknown[] = [];
  if (Array.isArray(value)) {
    items = value;
  } else if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.posts)) items = record.posts;
    else if (Array.isArray(record.results)) items = record.results;
    else if (Array.isArray(record.tweets)) items = record.tweets;
  }
  const out: GrokPostCandidate[] = [];
  for (const entry of items) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const candidate = candidateFromRecord(entry as Record<string, unknown>, query);
    if (candidate) out.push(candidate);
  }
  return out;
}

/**
 * Scans prose/JSON text for embedded JSON objects or ```json fenced blocks,
 * handling Grok's occasional multi-block output such as `{"posts":[]}\n\n{"posts":[...]}`.
 */
function extractJsonBlocks(text: string): unknown[] {
  const objects: unknown[] = [];
  const fencedRegex = /```json[ \t]*\r?\n([\s\S]*?)\r?\n```/gi;
  for (const match of text.matchAll(fencedRegex)) {
    const inner = match[1]?.trim();
    if (!inner) continue;
    try {
      objects.push(JSON.parse(inner));
    } catch (err) {
      void err;
    }
  }
  if (objects.length > 0) return objects;

  // Scan top-level balanced JSON objects or arrays.
  let idx = 0;
  while (idx < text.length) {
    const ch = text[idx];
    if (ch !== '{' && ch !== '[') {
      idx += 1;
      continue;
    }
    const open = ch;
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let cursor = idx; cursor < text.length; cursor += 1) {
      const c = text[cursor];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === open) {
        depth += 1;
      } else if (c === close) {
        depth -= 1;
        if (depth === 0) {
          end = cursor;
          break;
        }
      }
    }
    if (end > idx) {
      try {
        objects.push(JSON.parse(text.slice(idx, end + 1)));
      } catch (err) {
        void err;
      }
      idx = end + 1;
    } else {
      idx += 1;
    }
  }
  return objects;
}

function hasStatusUrl(text: string): boolean {
  const regex = new RegExp(STATUS_URL_REGEX.source, 'i');
  return regex.test(text);
}

function splitMarkdownBlocks(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  const itemStart = /^\s*(?:\d+[.)]|[-*])\s+/;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('|') && hasStatusUrl(trimmed)) {
      if (current.length > 0 && current.some((entry) => hasStatusUrl(entry))) {
        blocks.push(current.join('\n').trim());
      }
      current = [];
      blocks.push(trimmed);
    } else if (itemStart.test(line)) {
      if (current.length > 0) blocks.push(current.join('\n').trim());
      current = [line];
    } else if (trimmed === '' && current.length > 0 && current.some((entry) => hasStatusUrl(entry))) {
      blocks.push(current.join('\n').trim());
      current = [];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) blocks.push(current.join('\n').trim());
  return blocks.filter((block) => block !== '');
}

function stripStatusLinks(text: string): string {
  return text
    .replace(/\[[^\]]*\]\((https?:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/[^)]+)\)/gi, '')
    .replace(new RegExp(STATUS_URL_REGEX.source, 'gi'), '')
    .replace(/\*\*\s*\*\*/g, '')
    .trim();
}

function parseTableRowMetadata(block: string, handleFromUrl: string | null): {
  author: string | null;
  authorName: string | null;
  likes: number | null;
  summary: string | null;
} {
  const cells = block
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());

  const atHandle = /@([A-Za-z0-9_]{1,15})/.exec(block)?.[1] ?? null;
  const author = handleFromUrl ?? atHandle;

  let authorName: string | null = null;
  let likes: number | null = null;
  const summaryParts: string[] = [];

  for (const cell of cells) {
    const cleaned = stripStatusLinks(cell).replace(/\*\*/g, '').trim();
    if (cleaned === '') continue;

    const likesOnly = /^(\d[\d,]*(?:\.\d+)?\s*[kKmM]?)\s*(?:likes?)?$/i.exec(cleaned);
    if (likes === null && likesOnly?.[1]) {
      likes = parseLikesValue(likesOnly[1]);
      continue;
    }

    const plainName = /^([^(\n—–-]+?)\s*\(@[A-Za-z0-9_]{1,15}\)$/.exec(cleaned)?.[1]?.trim() ?? null;
    if (plainName || /^@?[A-Za-z0-9_]{1,15}$/.test(cleaned)) {
      if (
        authorName === null &&
        plainName &&
        (!author || plainName.replace(/^@/, '').toLowerCase() !== author.toLowerCase())
      ) {
        authorName = plainName;
      }
      continue;
    }

    summaryParts.push(cleaned);
  }

  return {
    author,
    authorName,
    likes,
    summary: summaryParts.length > 0 ? summaryParts.join(' ') : null,
  };
}

function parseBlockMetadata(block: string, handleFromUrl: string | null): {
  author: string | null;
  authorName: string | null;
  likes: number | null;
  summary: string | null;
} {
  if (block.trimStart().startsWith('|')) {
    return parseTableRowMetadata(block, handleFromUrl);
  }

  const atHandle = /@([A-Za-z0-9_]{1,15})/.exec(block)?.[1] ?? null;
  const author = handleFromUrl ?? atHandle;

  const boldMatch = /^\s*(?:\d+[.)]|[-*])?\s*\*\*([^*]+)\*\*/.exec(block)?.[1]?.trim() ?? null;
  const boldName = boldMatch && !/^https?:\/\//i.test(boldMatch) ? boldMatch : null;
  const plainName =
    /^[\s\S]*?(?:^|\n)\s*(?:\d+[.)]|[-*])?\s*(?:[^\n]*?\s+[—–-]\s+)?([^(\n—–*-]+?)\s*\(@[A-Za-z0-9_]{1,15}\)/.exec(
      stripStatusLinks(block),
    )?.[1]?.trim() ?? null;
  const rawName = boldName ?? plainName;
  const authorName =
    rawName && !/^https?:\/\//i.test(rawName) && (!author || rawName.replace(/^@/, '').toLowerCase() !== author.toLowerCase())
      ? rawName
      : null;

  const blockNoBold = block.replace(/\*\*/g, '');
  const likesMatch =
    /(\d[\d,]*(?:\.\d+)?\s*[kKmM]?)\s+likes?\b/i.exec(blockNoBold) ??
    /\blikes?\s*[:=]\s*(\d[\d,]*(?:\.\d+)?\s*[kKmM]?)/i.exec(blockNoBold);
  const likes = likesMatch?.[1] ? parseLikesValue(likesMatch[1]) : null;

  const summaryLines = block
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => {
      if (line === '') return false;
      const withoutUrls = stripStatusLinks(line).replace(/\*\*/g, '').replace(/^[—–-]\s*/, '').trim();
      if (withoutUrls === '') return false;
      // Drop pure author/likes header lines such as "1. **Name** (@handle) — 584 likes"
      if (
        /^\s*(?:\d+[.)]|[-*])?\s*(?:[^(\n@]*?\s*)?(?:\(?@[A-Za-z0-9_]{1,15}\)?)\s*(?:[—–-]\s*\d[\d,]*(?:\.\d+)?\s*[kKmM]?\s*likes?)?\s*$/i.test(
          withoutUrls,
        )
      ) {
        return false;
      }
      return true;
    })
    .map((line) => {
      return stripStatusLinks(line)
        .replace(/^\s*(?:\d+[.)]|[-*])\s+/, '')
        .replace(/^(?:\*\*|__)+/, '')
        .replace(/^[—–-]\s*/, '')
        .trim();
    })
    .filter((line) => line !== '');

  return {
    author,
    authorName,
    likes,
    summary: summaryLines.length > 0 ? summaryLines.join(' ') : null,
  };
}

function dedupeCandidates(candidates: GrokPostCandidate[], maxResults?: number): GrokPostCandidate[] {
  const byId = new Map<string, GrokPostCandidate>();
  for (const candidate of candidates) {
    const existing = byId.get(candidate.id);
    if (!existing) {
      byId.set(candidate.id, candidate);
      continue;
    }
    byId.set(candidate.id, {
      ...existing,
      author: existing.author ?? candidate.author,
      authorName: existing.authorName ?? candidate.authorName,
      likes: existing.likes ?? candidate.likes,
      summary: existing.summary ?? candidate.summary,
    });
  }
  const unique = [...byId.values()];
  return maxResults !== undefined ? unique.slice(0, maxResults) : unique;
}

/**
 * Extracts post URLs/IDs and optional metadata from Grok text or structured output.
 */
export function parseGrokSearchText(text: string, query: string, maxResults?: number): GrokPostCandidate[] {
  const jsonObjects = extractJsonBlocks(text);
  const structuredCandidates: GrokPostCandidate[] = [];
  for (const obj of jsonObjects) {
    structuredCandidates.push(...candidatesFromStructured(obj, query));
  }
  if (structuredCandidates.length > 0) {
    return dedupeCandidates(structuredCandidates, maxResults);
  }

  const parsed: GrokPostCandidate[] = [];
  for (const block of splitMarkdownBlocks(text)) {
    const urls = [...block.matchAll(new RegExp(STATUS_URL_REGEX.source, 'gi'))];
    for (const match of urls) {
      const rawUrl = match[0];
      const parsedUrl = parseStatusUrl(rawUrl);
      if (!parsedUrl) continue;
      const meta = parseBlockMetadata(block, parsedUrl.author);
      const finalAuthor = meta.author;
      const canonicalUrl =
        finalAuthor && parsedUrl.author === null
          ? `https://x.com/${finalAuthor}/status/${parsedUrl.id}`
          : parsedUrl.canonicalUrl;
      parsed.push({
        id: parsedUrl.id,
        url: canonicalUrl,
        rawUrl,
        author: finalAuthor,
        authorName: meta.authorName,
        likes: meta.likes,
        summary: meta.summary,
        query,
      });
    }
  }

  return dedupeCandidates(parsed, maxResults);
}

export function extractPostCandidatesFromEnvelope(
  envelope: Record<string, unknown>,
  query: string,
  maxResults?: number,
): GrokPostCandidate[] {
  if (envelope.structuredOutput !== undefined && envelope.structuredOutput !== null) {
    const fromStructured = candidatesFromStructured(envelope.structuredOutput, query);
    if (fromStructured.length > 0) {
      return dedupeCandidates(fromStructured, maxResults);
    }
  }
  const text = typeof envelope.text === 'string' ? envelope.text : '';
  return parseGrokSearchText(text, query, maxResults);
}

/**
 * Executes `grok -p ... --output-format json` for one search query and returns
 * parsed post candidates along with envelope telemetry.
 */
export async function searchWithGrok(query: string, opts: GrokSearchOptions): Promise<GrokSearchResult> {
  const prompt = buildGrokSearchPrompt(query, {
    mode: opts.mode,
    tool: opts.tool,
    customPromptTemplate: opts.customPromptTemplate,
  });
  const args = buildGrokArgs(prompt, {
    model: opts.model,
    maxTurns: opts.maxTurns,
    noMemory: opts.noMemory,
  });

  opts.logger.info('grok:search-start', {
    stage: opts.stage,
    data: { query, mode: opts.mode, tool: opts.tool, binary: opts.binary },
  });

  const runner = opts.exec ?? execProcess;
  const result = await runner({
    binary: opts.binary,
    args,
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs,
    label: 'grok',
    stage: opts.stage,
    logger: opts.logger,
    signal: opts.signal,
  });

  const rawEnvelope = parseGrokJsonEnvelope(result.stdout);
  const candidates = extractPostCandidatesFromEnvelope(rawEnvelope, query, opts.maxResults);

  const sessionId = typeof rawEnvelope.sessionId === 'string' ? rawEnvelope.sessionId : null;
  const requestId = typeof rawEnvelope.requestId === 'string' ? rawEnvelope.requestId : null;
  const costUsd = typeof rawEnvelope.total_cost_usd === 'number' ? rawEnvelope.total_cost_usd : null;
  const usage =
    rawEnvelope.usage !== null && typeof rawEnvelope.usage === 'object' && !Array.isArray(rawEnvelope.usage)
      ? (rawEnvelope.usage as Record<string, unknown>)
      : null;

  opts.logger.info('grok:search-end', {
    stage: opts.stage,
    data: {
      query,
      candidates: candidates.length,
      durationMs: result.durationMs,
      sessionId,
      requestId,
      costUsd,
    },
  });

  return {
    query,
    prompt,
    candidates,
    rawEnvelope,
    stdout: result.stdout,
    sessionId,
    requestId,
    costUsd,
    usage,
    durationMs: result.durationMs,
  };
}
