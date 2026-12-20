import { PipelineTemplateError, XError } from '../../lib/errors.js';
import { httpGetWithRetry } from '../../lib/http/get.js';
import type { JsonlLogger } from '../../lib/log/jsonl-logger.js';

export const FXTWITTER_BASE_URL = 'https://api.fxtwitter.com';
export const VXTWITTER_BASE_URL = 'https://api.vxtwitter.com';
export const OEMBED_ENDPOINT = 'https://publish.x.com/oembed';
export const JINA_BASE_URL = 'https://r.jina.ai';

export type ReaderProvider = 'fxtwitter' | 'vxtwitter' | 'oembed' | 'jina';
export type FxTwitterEndpointMode = 'status' | 'thread' | 'conversation';

export interface ReadEndpoints {
  fxtwitterBaseUrl?: string;
  vxtwitterBaseUrl?: string;
  oembedUrl?: string;
  jinaBaseUrl?: string;
}

export interface PostTarget {
  id: string;
  url?: string | null;
  author?: string | null;
}

export interface PostMedia {
  type: 'photo' | 'video' | 'gif' | 'other';
  url: string;
  thumbnailUrl?: string;
  width?: number;
  height?: number;
  altText?: string;
}

export interface PostArticle {
  id: string | null;
  title: string;
  previewText: string | null;
  createdAt: string | null;
  modifiedAt: string | null;
  coverImageUrl: string | null;
  text: string;
}

export interface PostMetrics {
  likes: number | null;
  reposts: number | null;
  replies: number | null;
  bookmarks: number | null;
  quotes: number | null;
  views: number | null;
}

export interface ThreadPost {
  id: string;
  url: string;
  author: string | null;
  createdAt: string | null;
  text: string;
  likes: number | null;
}

export interface ProviderAttempt {
  provider: ReaderProvider;
  url: string;
  ok: boolean;
  status?: number;
  errorCode?: string;
  message?: string;
  durationMs: number;
}

export interface ReadPost {
  id: string;
  url: string;
  providerUsed: ReaderProvider;
  endpointMode: FxTwitterEndpointMode;
  author: {
    screenName: string | null;
    name: string | null;
    id: string | null;
    url: string | null;
    verified: boolean | null;
  };
  createdAt: string | null;
  lang: string | null;
  text: string;
  fullText: string;
  isNoteTweet: boolean | null;
  article: PostArticle | null;
  media: PostMedia[];
  metrics: PostMetrics;
  thread: ThreadPost[];
  replies: ThreadPost[];
  quotedPost: ThreadPost | null;
  attempts: ProviderAttempt[];
  rawPayloads?: Partial<Record<ReaderProvider, string>>;
}

export interface ReadPostOptions {
  providers: readonly ReaderProvider[];
  endpointMode: FxTwitterEndpointMode;
  timeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  endpoints?: ReadEndpoints;
  includeRawPayloads?: boolean;
  stage: string;
  logger: JsonlLogger;
  signal?: AbortSignal;
  httpGet?: typeof httpGetWithRetry;
}

export interface BatchReadResult {
  posts: ReadPost[];
  failed: Array<{
    target: PostTarget;
    id: string;
    url: string;
    errorCode: string;
    message: string;
    attempts: ProviderAttempt[];
  }>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function asRawString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeIsoDate(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? value.trim() : new Date(parsed).toISOString();
  }
  return null;
}

/** Extracts a numeric post ID from a status URL or direct numeric string. */
export function extractPostId(urlOrId: string): string | undefined {
  const trimmed = urlOrId.trim();
  if (/^\d+$/.test(trimmed)) return trimmed;
  const match = /\/status\/(\d+)/.exec(trimmed);
  return match?.[1];
}

export function canonicalPostUrl(id: string, author?: string | null): string {
  const cleanAuthor = author?.trim().replace(/^@/, '');
  if (cleanAuthor && /^[A-Za-z0-9_]{1,15}$/.test(cleanAuthor)) {
    return `https://x.com/${cleanAuthor}/status/${id}`;
  }
  return `https://x.com/i/status/${id}`;
}

/** Replaces x.com / twitter.com in any post URL with api.fxtwitter.com. */
export function toFxTwitterUrl(postUrl: string, fxtwitterBaseUrl = FXTWITTER_BASE_URL): string {
  const base = new URL(fxtwitterBaseUrl);
  const parsed = new URL(postUrl);
  parsed.protocol = base.protocol;
  parsed.host = base.host;
  return parsed.toString();
}

export function buildFxTwitterApiUrl(
  id: string,
  mode: FxTwitterEndpointMode,
  fxtwitterBaseUrl = FXTWITTER_BASE_URL,
): string {
  const base = fxtwitterBaseUrl.replace(/\/+$/, '');
  return `${base}/2/${mode}/${id}`;
}

/** Converts FxTwitter article Draft.js content blocks into clean Markdown text. */
export function renderArticleBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  const parts: string[] = [];
  let orderedCounter = 0;
  let lastPushedType: string | null = null;

  for (const rawBlock of blocks) {
    const block = asRecord(rawBlock);
    if (!block) continue;
    const type = typeof block.type === 'string' ? block.type : 'unstyled';
    const text = typeof block.text === 'string' ? block.text.trimEnd() : '';

    if (type !== 'ordered-list-item') {
      orderedCounter = 0;
    }

    if (type === 'atomic' || text.trim() === '') {
      continue;
    }

    let formatted: string;
    switch (type) {
      case 'header-one':
        formatted = `# ${text.trim()}`;
        break;
      case 'header-two':
        formatted = `## ${text.trim()}`;
        break;
      case 'header-three':
        formatted = `### ${text.trim()}`;
        break;
      case 'unordered-list-item':
        formatted = `- ${text.trim()}`;
        break;
      case 'ordered-list-item':
        orderedCounter += 1;
        formatted = `${orderedCounter}. ${text.trim()}`;
        break;
      case 'blockquote':
        formatted = `> ${text.trim()}`;
        break;
      case 'code-block':
        formatted = `\`\`\`\n${text}\n\`\`\``;
        break;
      default:
        formatted = text.trim();
        break;
    }

    const isList = type === 'unordered-list-item' || type === 'ordered-list-item';
    if (isList && lastPushedType === type && parts.length > 0) {
      parts[parts.length - 1] = `${parts[parts.length - 1]}\n${formatted}`;
    } else {
      parts.push(formatted);
    }
    lastPushedType = type;
  }

  return parts.join('\n\n').trim();
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[entity] ?? full;
  });
}

export function extractOEmbedText(html: string): string {
  const paragraphMatch = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(html);
  const raw = paragraphMatch?.[1] ?? html;
  const withNewlines = raw.replace(/<br\s*\/?>/gi, '\n');
  const stripped = withNewlines.replace(/<[^>]+>/g, '');
  return decodeHtmlEntities(stripped).replace(/\n{3,}/g, '\n\n').trim();
}

function parseFxMedia(mediaObj: unknown): PostMedia[] {
  const media = asRecord(mediaObj);
  if (!media) return [];
  const items: PostMedia[] = [];
  const pushEntry = (raw: unknown, defaultType: PostMedia['type']) => {
    const entry = asRecord(raw);
    if (!entry) return;
    const url = asString(entry.url);
    if (!url) return;
    const rawType = asString(entry.type)?.toLowerCase();
    const type: PostMedia['type'] =
      rawType === 'photo' || rawType === 'image'
        ? 'photo'
        : rawType === 'video'
          ? 'video'
          : rawType === 'gif'
            ? 'gif'
            : defaultType;
    const thumbnailUrl = asString(entry.thumbnail_url) ?? undefined;
    const width = asNumber(entry.width) ?? undefined;
    const height = asNumber(entry.height) ?? undefined;
    const altText = asString(entry.altText) ?? undefined;
    items.push({
      type,
      url,
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(altText ? { altText } : {}),
    });
  };

  if (Array.isArray(media.all)) {
    for (const entry of media.all) pushEntry(entry, 'other');
    return items;
  }
  if (Array.isArray(media.photos)) {
    for (const entry of media.photos) pushEntry(entry, 'photo');
  }
  if (Array.isArray(media.videos)) {
    for (const entry of media.videos) pushEntry(entry, 'video');
  }
  return items;
}

function parseFxArticle(rawArticle: unknown): PostArticle | null {
  const article = asRecord(rawArticle);
  if (!article) return null;
  const title = asString(article.title) ?? '';
  const previewText = asString(article.preview_text);
  const content = asRecord(article.content);
  const blockText = content ? renderArticleBlocks(content.blocks) : '';
  const text = blockText || previewText || '';
  if (!title && !text) return null;

  const cover = asRecord(article.cover_media);
  const coverInfo = cover ? asRecord(cover.media_info) : undefined;
  const coverImageUrl =
    asString(coverInfo?.original_img_url) ?? asString(cover?.url) ?? asString(article.image);

  return {
    id: asString(article.id),
    title,
    previewText,
    createdAt: normalizeIsoDate(article.created_at),
    modifiedAt: normalizeIsoDate(article.modified_at),
    coverImageUrl,
    text,
  };
}

function toThreadPost(raw: unknown): ThreadPost | undefined {
  const item = asRecord(raw);
  if (!item) return undefined;
  const id = asString(item.id);
  const text = asRawString(item.text)?.trim() ?? '';
  if (!id || text === '') return undefined;
  const authorObj = asRecord(item.author);
  const author = asString(authorObj?.screen_name);
  return {
    id,
    url: asString(item.url) ?? canonicalPostUrl(id, author),
    author,
    createdAt: normalizeIsoDate(item.created_timestamp ?? item.created_at),
    text,
    likes: asNumber(item.likes),
  };
}

function buildFullText(params: {
  text: string;
  article: PostArticle | null;
  thread: ThreadPost[];
  mainId: string;
}): string {
  const sections: string[] = [];
  if (params.text.trim() !== '') {
    sections.push(params.text.trim());
  }
  if (params.article) {
    const articleParts: string[] = [];
    if (params.article.title) articleParts.push(`# ${params.article.title}`);
    if (params.article.text) articleParts.push(params.article.text);
    const combinedArticle = articleParts.join('\n\n').trim();
    if (combinedArticle !== '') sections.push(combinedArticle);
  }
  const continuations = params.thread.filter((item) => item.id !== params.mainId);
  if (continuations.length > 0) {
    for (const post of continuations) {
      const prefix = post.author ? `@${post.author}: ` : '';
      sections.push(`${prefix}${post.text}`);
    }
  }
  return sections.join('\n\n---\n\n').trim();
}

function parseFxTwitterResponse(
  rawText: string,
  targetId: string,
  endpointMode: FxTwitterEndpointMode,
): Omit<ReadPost, 'attempts' | 'rawPayloads'> {
  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawText) as unknown;
    const obj = asRecord(parsed);
    if (!obj) throw new Error('not an object');
    payload = obj;
  } catch (err) {
    throw new XError('X_PROVIDER_INVALID_RESPONSE', 'FxTwitter returned invalid JSON.', { id: targetId }, { cause: err });
  }

  const apiCode = asNumber(payload.code);
  if (apiCode !== null && apiCode !== 200) {
    throw new XError('X_PROVIDER_ERROR', `FxTwitter returned code ${apiCode}: ${asString(payload.message) ?? 'error'}.`, {
      id: targetId,
      code: apiCode,
    });
  }

  const statusObj = asRecord(payload.status) ?? asRecord(payload.tweet);
  if (!statusObj) {
    throw new XError('X_PROVIDER_INVALID_RESPONSE', 'FxTwitter response had no status or tweet field.', {
      id: targetId,
      keys: Object.keys(payload),
    });
  }

  const id = asString(statusObj.id) ?? targetId;
  const authorObj = asRecord(statusObj.author) ?? asRecord(payload.author);
  const screenName = asString(authorObj?.screen_name);
  const verification = asRecord(authorObj?.verification);
  const text = asRawString(statusObj.text)?.trim() ?? '';
  const article = parseFxArticle(statusObj.article);

  const thread: ThreadPost[] = [];
  if (Array.isArray(payload.thread)) {
    for (const item of payload.thread) {
      const parsedItem = toThreadPost(item);
      if (parsedItem) thread.push(parsedItem);
    }
  }

  const replies: ThreadPost[] = [];
  if (Array.isArray(payload.replies)) {
    for (const item of payload.replies) {
      const parsedItem = toThreadPost(item);
      if (parsedItem) replies.push(parsedItem);
    }
  }

  const quotedPost = toThreadPost(statusObj.quote) ?? null;
  const fullText = buildFullText({ text, article, thread, mainId: id });
  if (fullText === '') {
    throw new XError('X_PROVIDER_EMPTY', 'FxTwitter returned a post with empty text and no article body.', { id });
  }

  return {
    id,
    url: asString(statusObj.url) ?? canonicalPostUrl(id, screenName),
    providerUsed: 'fxtwitter',
    endpointMode,
    author: {
      screenName,
      name: asString(authorObj?.name),
      id: asString(authorObj?.id),
      url: asString(authorObj?.url) ?? (screenName ? `https://x.com/${screenName}` : null),
      verified: typeof verification?.verified === 'boolean' ? verification.verified : null,
    },
    createdAt: normalizeIsoDate(statusObj.created_timestamp ?? statusObj.created_at),
    lang: asString(statusObj.lang),
    text,
    fullText,
    isNoteTweet: typeof statusObj.is_note_tweet === 'boolean' ? statusObj.is_note_tweet : null,
    article,
    media: parseFxMedia(statusObj.media),
    metrics: {
      likes: asNumber(statusObj.likes),
      reposts: asNumber(statusObj.reposts ?? statusObj.retweets),
      replies: asNumber(statusObj.replies),
      bookmarks: asNumber(statusObj.bookmarks),
      quotes: asNumber(statusObj.quotes),
      views: asNumber(statusObj.views),
    },
    thread,
    replies,
    quotedPost,
  };
}

function parseVxTwitterResponse(
  rawText: string,
  targetId: string,
  endpointMode: FxTwitterEndpointMode,
): Omit<ReadPost, 'attempts' | 'rawPayloads'> {
  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawText) as unknown;
    const obj = asRecord(parsed);
    if (!obj) throw new Error('not an object');
    payload = obj;
  } catch (err) {
    throw new XError('X_PROVIDER_INVALID_RESPONSE', 'vxTwitter returned invalid JSON.', { id: targetId }, { cause: err });
  }

  if (payload.error !== undefined) {
    throw new XError('X_PROVIDER_ERROR', `vxTwitter returned an error: ${String(payload.error)}.`, { id: targetId });
  }

  const id = asString(payload.tweetID) ?? targetId;
  const screenName = asString(payload.user_screen_name);
  const text = asRawString(payload.text)?.trim() ?? '';
  const article = parseFxArticle(payload.article);
  const fullText = buildFullText({ text, article, thread: [], mainId: id });
  if (fullText === '') {
    throw new XError('X_PROVIDER_EMPTY', 'vxTwitter returned an empty post.', { id });
  }

  const media: PostMedia[] = [];
  if (Array.isArray(payload.media_extended)) {
    for (const rawEntry of payload.media_extended) {
      const entry = asRecord(rawEntry);
      if (!entry) continue;
      const url = asString(entry.url);
      if (!url) continue;
      const rawType = asString(entry.type)?.toLowerCase();
      const type: PostMedia['type'] =
        rawType === 'image' || rawType === 'photo'
          ? 'photo'
          : rawType === 'video'
            ? 'video'
            : rawType === 'gif'
              ? 'gif'
              : 'other';
      const size = asRecord(entry.size);
      const thumbnailUrl = asString(entry.thumbnail_url) ?? undefined;
      const width = asNumber(size?.width) ?? undefined;
      const height = asNumber(size?.height) ?? undefined;
      const altText = asString(entry.altText) ?? undefined;
      media.push({
        type,
        url,
        ...(thumbnailUrl ? { thumbnailUrl } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(altText ? { altText } : {}),
      });
    }
  } else if (Array.isArray(payload.mediaURLs)) {
    for (const rawUrl of payload.mediaURLs) {
      const url = asString(rawUrl);
      if (url) media.push({ type: 'other', url });
    }
  }

  const qrt = toThreadPost(payload.qrt) ?? null;

  return {
    id,
    url: canonicalPostUrl(id, screenName),
    providerUsed: 'vxtwitter',
    endpointMode,
    author: {
      screenName,
      name: asString(payload.user_name),
      id: null,
      url: screenName ? `https://x.com/${screenName}` : null,
      verified: null,
    },
    createdAt: normalizeIsoDate(payload.date_epoch ?? payload.date),
    lang: asString(payload.lang),
    text,
    fullText,
    isNoteTweet: null,
    article,
    media,
    metrics: {
      likes: asNumber(payload.likes),
      reposts: asNumber(payload.retweets),
      replies: asNumber(payload.replies),
      bookmarks: null,
      quotes: null,
      views: null,
    },
    thread: [],
    replies: [],
    quotedPost: qrt,
  };
}

function parseOEmbedResponse(
  rawText: string,
  targetId: string,
  canonicalUrl: string,
  endpointMode: FxTwitterEndpointMode,
): Omit<ReadPost, 'attempts' | 'rawPayloads'> {
  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawText) as unknown;
    const obj = asRecord(parsed);
    if (!obj) throw new Error('not an object');
    payload = obj;
  } catch (err) {
    throw new XError('X_PROVIDER_INVALID_RESPONSE', 'oEmbed returned invalid JSON.', { id: targetId }, { cause: err });
  }

  const html = asString(payload.html);
  if (!html) {
    throw new XError('X_PROVIDER_INVALID_RESPONSE', 'oEmbed response did not contain html.', { id: targetId });
  }
  const text = extractOEmbedText(html);
  if (text === '') {
    throw new XError('X_PROVIDER_EMPTY', 'oEmbed HTML contained no readable post text.', { id: targetId });
  }

  const authorUrl = asString(payload.author_url);
  const authorMatch = authorUrl ? /\/([A-Za-z0-9_]{1,15})\/?$/.exec(authorUrl) : null;
  const screenName = authorMatch?.[1] ?? null;

  return {
    id: targetId,
    url: asString(payload.url) ?? canonicalUrl,
    providerUsed: 'oembed',
    endpointMode,
    author: {
      screenName,
      name: asString(payload.author_name),
      id: null,
      url: authorUrl,
      verified: null,
    },
    createdAt: null,
    lang: null,
    text,
    fullText: text,
    isNoteTweet: null,
    article: null,
    media: [],
    metrics: { likes: null, reposts: null, replies: null, bookmarks: null, quotes: null, views: null },
    thread: [],
    replies: [],
    quotedPost: null,
  };
}

function parseJinaResponse(
  rawText: string,
  targetId: string,
  canonicalUrl: string,
  authorHint: string | null,
  endpointMode: FxTwitterEndpointMode,
): Omit<ReadPost, 'attempts' | 'rawPayloads'> {
  const trimmed = rawText.trim();
  if (trimmed === '') {
    throw new XError('X_PROVIDER_EMPTY', 'Jina Reader returned an empty response.', { id: targetId });
  }
  if (trimmed.startsWith('{')) {
    try {
      const json = JSON.parse(trimmed) as Record<string, unknown>;
      if (
        (typeof json.code === 'number' && json.code >= 400) ||
        (typeof json.status === 'number' && json.status >= 400) ||
        typeof json.name === 'string'
      ) {
        throw new XError(
          'X_PROVIDER_ERROR',
          `Jina Reader returned an error payload: ${asString(json.message) ?? asString(json.name) ?? 'error'}.`,
          { id: targetId, status: json.code ?? json.status },
        );
      }
    } catch (err) {
      if (err instanceof XError) throw err;
    }
  }

  const marker = 'Markdown Content:';
  const markerIndex = trimmed.indexOf(marker);
  const body = (markerIndex >= 0 ? trimmed.slice(markerIndex + marker.length) : trimmed).trim();
  if (body === '') {
    throw new XError('X_PROVIDER_EMPTY', 'Jina Reader markdown content was empty.', { id: targetId });
  }

  return {
    id: targetId,
    url: canonicalUrl,
    providerUsed: 'jina',
    endpointMode,
    author: {
      screenName: authorHint,
      name: null,
      id: null,
      url: authorHint ? `https://x.com/${authorHint}` : null,
      verified: null,
    },
    createdAt: null,
    lang: null,
    text: body,
    fullText: body,
    isNoteTweet: null,
    article: null,
    media: [],
    metrics: { likes: null, reposts: null, replies: null, bookmarks: null, quotes: null, views: null },
    thread: [],
    replies: [],
    quotedPost: null,
  };
}

function providerUrl(
  provider: ReaderProvider,
  target: { id: string; author: string | null; canonicalUrl: string },
  endpointMode: FxTwitterEndpointMode,
  endpoints: ReadEndpoints,
): string {
  switch (provider) {
    case 'fxtwitter':
      return buildFxTwitterApiUrl(target.id, endpointMode, endpoints.fxtwitterBaseUrl ?? FXTWITTER_BASE_URL);
    case 'vxtwitter': {
      const base = (endpoints.vxtwitterBaseUrl ?? VXTWITTER_BASE_URL).replace(/\/+$/, '');
      const handle = target.author ?? 'i';
      return `${base}/${handle}/status/${target.id}`;
    }
    case 'oembed': {
      const base = (endpoints.oembedUrl ?? OEMBED_ENDPOINT).replace(/\/+$/, '');
      return `${base}?url=${encodeURIComponent(target.canonicalUrl)}`;
    }
    case 'jina': {
      const base = (endpoints.jinaBaseUrl ?? JINA_BASE_URL).replace(/\/+$/, '');
      return `${base}/${target.canonicalUrl}`;
    }
  }
}

function parseProviderPayload(
  provider: ReaderProvider,
  rawText: string,
  target: { id: string; author: string | null; canonicalUrl: string },
  endpointMode: FxTwitterEndpointMode,
): Omit<ReadPost, 'attempts' | 'rawPayloads'> {
  switch (provider) {
    case 'fxtwitter':
      return parseFxTwitterResponse(rawText, target.id, endpointMode);
    case 'vxtwitter':
      return parseVxTwitterResponse(rawText, target.id, endpointMode);
    case 'oembed':
      return parseOEmbedResponse(rawText, target.id, target.canonicalUrl, endpointMode);
    case 'jina':
      return parseJinaResponse(rawText, target.id, target.canonicalUrl, target.author, endpointMode);
  }
}

function errorMetadata(err: unknown): { code: string; status?: number; message: string } {
  if (err instanceof PipelineTemplateError) {
    const status = typeof err.context.status === 'number' ? err.context.status : undefined;
    return { code: err.code, ...(status !== undefined ? { status } : {}), message: err.message };
  }
  return { code: 'UNEXPECTED_ERROR', message: err instanceof Error ? err.message : String(err) };
}

/**
 * Reads full post content using FxTwitter primary + configured fallback chain
 * (vxTwitter -> Official oEmbed -> Jina Reader).
 */
export async function readPostWithFallback(target: PostTarget, opts: ReadPostOptions): Promise<ReadPost> {
  const id = extractPostId(target.id) ?? (target.url ? extractPostId(target.url) : undefined);
  if (!id) {
    throw new XError('X_POST_ID_INVALID', `Cannot determine numeric post ID from target.`, {
      target,
    });
  }
  const authorFromUrl = target.url ? /\/([A-Za-z0-9_]{1,15})\/status\//.exec(target.url)?.[1] ?? null : null;
  const cleanAuthor = target.author?.trim().replace(/^@/, '') || authorFromUrl;
  const author = cleanAuthor && cleanAuthor !== 'i' ? cleanAuthor : null;
  const canonicalUrl = canonicalPostUrl(id, author);
  const endpoints = opts.endpoints ?? {};
  const httpGet = opts.httpGet ?? httpGetWithRetry;

  const attempts: ProviderAttempt[] = [];
  const rawPayloads: Partial<Record<ReaderProvider, string>> = {};

  for (const provider of opts.providers) {
    const url = providerUrl(provider, { id, author, canonicalUrl }, opts.endpointMode, endpoints);
    const startedMs = Date.now();
    try {
      const response = await httpGet({
        url,
        headers: {
          accept: provider === 'jina' ? 'text/markdown, text/plain, */*' : 'application/json',
          'user-agent': 'xcliserp/1.0',
        },
        timeoutMs: opts.timeoutMs,
        maxRetries: opts.maxRetries,
        baseDelayMs: opts.retryBaseDelayMs,
        context: { stage: opts.stage, task: `read-${provider}-${id}` },
        logger: opts.logger,
        retryEvent: 'x:post-read-retry',
        signal: opts.signal,
      });
      if (opts.includeRawPayloads) {
        rawPayloads[provider] = response.text;
      }
      const parsed = parseProviderPayload(provider, response.text, { id, author, canonicalUrl }, opts.endpointMode);
      attempts.push({
        provider,
        url,
        ok: true,
        status: response.status,
        durationMs: Date.now() - startedMs,
      });
      opts.logger.info('x:post-read-ok', {
        stage: opts.stage,
        data: { id, provider, attemptCount: attempts.length },
      });
      return {
        ...parsed,
        attempts,
        ...(opts.includeRawPayloads ? { rawPayloads } : {}),
      };
    } catch (err) {
      if (opts.signal?.aborted) {
        throw err;
      }
      const meta = errorMetadata(err);
      attempts.push({
        provider,
        url,
        ok: false,
        ...(meta.status !== undefined ? { status: meta.status } : {}),
        errorCode: meta.code,
        message: meta.message,
        durationMs: Date.now() - startedMs,
      });
      opts.logger.warn('x:post-read-fallback', {
        stage: opts.stage,
        data: { id, provider, url, errorCode: meta.code, status: meta.status ?? null },
      });
    }
  }

  throw new XError(
    'X_POST_READ_FAILED',
    `All ${opts.providers.length} reader provider(s) failed for post ${id}.`,
    { id, url: canonicalUrl, attempts },
  );
}

/**
 * Reads a list of posts with bounded concurrency, preserving input order and
 * capturing per-post failures cleanly.
 */
export async function readPostsBatch(
  targets: readonly PostTarget[],
  opts: ReadPostOptions & { concurrency: number },
): Promise<BatchReadResult> {
  const results = new Array<
    | { ok: true; post: ReadPost }
    | {
        ok: false;
        failure: BatchReadResult['failed'][number];
      }
  >(targets.length);

  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(opts.concurrency, targets.length || 1));

  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= targets.length) break;
      const target = targets[index];
      if (!target) continue;
      try {
        const post = await readPostWithFallback(target, opts);
        results[index] = { ok: true, post };
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        const meta = errorMetadata(err);
        const attempts =
          err instanceof PipelineTemplateError && Array.isArray(err.context.attempts)
            ? (err.context.attempts as ProviderAttempt[])
            : [];
        const id = extractPostId(target.id) ?? target.id;
        results[index] = {
          ok: false,
          failure: {
            target,
            id,
            url: target.url ?? canonicalPostUrl(id, target.author),
            errorCode: meta.code,
            message: meta.message,
            attempts,
          },
        };
      }
    }
  });

  await Promise.all(workers);

  const posts: ReadPost[] = [];
  const failed: BatchReadResult['failed'] = [];
  for (const item of results) {
    if (!item) continue;
    if (item.ok) posts.push(item.post);
    else failed.push(item.failure);
  }
  return { posts, failed };
}
