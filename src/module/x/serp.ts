import type { JsonlLogger } from '../../lib/log/jsonl-logger.js';
import {
  searchWithGrok,
  type GrokPostCandidate,
  type GrokSearchMode,
  type GrokSearchTool,
} from './grok-search.js';
import {
  readPostsBatch,
  type BatchReadResult,
  type FxTwitterEndpointMode,
  type ReadEndpoints,
  type ReadPost,
  type ReaderProvider,
} from './post-read.js';

export interface SearchQueryStats {
  query: string;
  candidates: number;
  durationMs: number;
  sessionId: string | null;
  requestId: string | null;
  costUsd: number | null;
}

export interface PostsJsonPayload {
  endpointMode: FxTwitterEndpointMode;
  providers: readonly ReaderProvider[];
  summary: {
    requested: number;
    succeeded: number;
    failed: number;
    providerCounts: Partial<Record<ReaderProvider, number>>;
  };
  posts: ReadPost[];
  failed: BatchReadResult['failed'];
}

export interface CollectGrokCandidatesOptions {
  queries: readonly string[];
  grokBinary: string;
  mode: GrokSearchMode;
  tool: GrokSearchTool;
  maxResultsPerQuery: number;
  model: string | null;
  maxTurns: number;
  timeoutMs: number;
  noMemory: boolean;
  customPromptTemplate: string | null;
  stage: string;
  logger: JsonlLogger;
  signal: AbortSignal;
  seenIds?: ReadonlySet<string>;
  searchImpl?: typeof searchWithGrok;
  onRawEnvelope?: (index: number, envelope: Record<string, unknown>) => Promise<void>;
}

export interface ReadAndSanitizeOptions {
  candidates: readonly GrokPostCandidate[];
  providers: readonly ReaderProvider[];
  endpointMode: FxTwitterEndpointMode;
  timeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  concurrency: number;
  endpoints?: ReadEndpoints;
  includeRawPayloads: boolean;
  stage: string;
  logger: JsonlLogger;
  signal: AbortSignal;
  readBatchImpl?: typeof readPostsBatch;
  onRawPayload?: (postId: string, provider: string, ext: 'md' | 'json', payload: string) => Promise<void>;
}

function formatMetrics(post: ReadPost): string {
  const items: string[] = [];
  if (post.metrics.likes !== null) items.push(`likes: ${post.metrics.likes}`);
  if (post.metrics.reposts !== null) items.push(`reposts: ${post.metrics.reposts}`);
  if (post.metrics.replies !== null) items.push(`replies: ${post.metrics.replies}`);
  if (post.metrics.bookmarks !== null) items.push(`bookmarks: ${post.metrics.bookmarks}`);
  if (post.metrics.views !== null) items.push(`views: ${post.metrics.views}`);
  return items.length > 0 ? items.join(' | ') : 'metrics unavailable';
}

/** Formats all fetched posts into a clean Markdown digest artifact. */
export function renderPostsMarkdown(
  posts: readonly ReadPost[],
  failed: BatchReadResult['failed'],
  queries: readonly string[],
  heading = '# xcliserp Results',
): string {
  const lines: string[] = [heading, ''];
  lines.push(`Queries: ${queries.map((query) => `\`${query}\``).join(', ')}`);
  lines.push(`Read: ${posts.length} | Failed: ${failed.length}`, '');

  for (const [index, post] of posts.entries()) {
    const handle = post.author.screenName ? `@${post.author.screenName}` : post.author.name ?? 'unknown';
    lines.push(`## ${index + 1}. ${handle} — ${post.id}`);
    lines.push(`- URL: ${post.url}`);
    lines.push(`- Provider: ${post.providerUsed} (${post.endpointMode})`);
    if (post.createdAt) lines.push(`- Created: ${post.createdAt}`);
    lines.push(`- Engagement: ${formatMetrics(post)}`);
    lines.push('');
    lines.push(post.fullText);
    lines.push('');

    if (post.media.length > 0) {
      lines.push('### Media');
      for (const item of post.media) {
        lines.push(`- [${item.type}] ${item.url}`);
      }
      lines.push('');
    }
    if (post.replies.length > 0) {
      lines.push('### Replies');
      for (const reply of post.replies) {
        const replyHandle = reply.author ? `@${reply.author}` : 'unknown';
        lines.push(`- **${replyHandle}** (${reply.url}): ${reply.text}`);
      }
      lines.push('');
    }
  }

  if (failed.length > 0) {
    lines.push('## Failed Posts', '');
    for (const item of failed) {
      lines.push(`- ${item.url} (${item.errorCode}): ${item.message}`);
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

/** Runs Grok X search across one or more queries and deduplicates post candidates by ID. */
export async function collectGrokCandidates(
  opts: CollectGrokCandidatesOptions,
): Promise<{ candidates: GrokPostCandidate[]; searchStats: SearchQueryStats[] }> {
  const searchFn = opts.searchImpl ?? searchWithGrok;
  const byId = new Map<string, GrokPostCandidate>();
  const searchStats: SearchQueryStats[] = [];

  for (const [index, query] of opts.queries.entries()) {
    const result = await searchFn(query, {
      binary: opts.grokBinary,
      mode: opts.mode,
      tool: opts.tool,
      maxResults: opts.maxResultsPerQuery,
      model: opts.model,
      maxTurns: opts.maxTurns,
      timeoutMs: opts.timeoutMs,
      noMemory: opts.noMemory,
      customPromptTemplate: opts.customPromptTemplate,
      stage: opts.stage,
      logger: opts.logger,
      signal: opts.signal,
    });

    if (opts.onRawEnvelope) {
      await opts.onRawEnvelope(index, result.rawEnvelope);
    }

    searchStats.push({
      query,
      candidates: result.candidates.length,
      durationMs: result.durationMs,
      sessionId: result.sessionId,
      requestId: result.requestId,
      costUsd: result.costUsd,
    });

    for (const candidate of result.candidates) {
      if (opts.seenIds?.has(candidate.id)) continue;
      if (!byId.has(candidate.id)) {
        byId.set(candidate.id, candidate);
      }
    }
  }

  return { candidates: [...byId.values()], searchStats };
}

export function buildPostsPayload(
  posts: ReadPost[],
  failed: BatchReadResult['failed'],
  requested: number,
  endpointMode: FxTwitterEndpointMode,
  providers: readonly ReaderProvider[],
): PostsJsonPayload {
  const providerCounts: Partial<Record<ReaderProvider, number>> = {};
  for (const post of posts) {
    providerCounts[post.providerUsed] = (providerCounts[post.providerUsed] ?? 0) + 1;
  }
  return {
    endpointMode,
    providers,
    summary: {
      requested,
      succeeded: posts.length,
      failed: failed.length,
      providerCounts,
    },
    posts,
    failed,
  };
}

/** Reads full post content for candidates and strips rawPayloads into sanitized posts. */
export async function readAndSanitizePosts(opts: ReadAndSanitizeOptions): Promise<{
  posts: ReadPost[];
  failed: BatchReadResult['failed'];
  payload: PostsJsonPayload;
}> {
  const readFn = opts.readBatchImpl ?? readPostsBatch;
  const batch = await readFn(
    opts.candidates.map((candidate) => ({
      id: candidate.id,
      url: candidate.url,
      author: candidate.author,
    })),
    {
      providers: opts.providers,
      endpointMode: opts.endpointMode,
      timeoutMs: opts.timeoutMs,
      maxRetries: opts.maxRetries,
      retryBaseDelayMs: opts.retryBaseDelayMs,
      concurrency: opts.concurrency,
      endpoints: opts.endpoints,
      includeRawPayloads: opts.includeRawPayloads,
      stage: opts.stage,
      logger: opts.logger,
      signal: opts.signal,
    },
  );

  const sanitizedPosts: ReadPost[] = [];
  for (const post of batch.posts) {
    if (opts.onRawPayload && post.rawPayloads) {
      for (const [provider, payload] of Object.entries(post.rawPayloads)) {
        if (typeof payload !== 'string') continue;
        const ext = provider === 'jina' ? 'md' : 'json';
        await opts.onRawPayload(post.id, provider, ext, payload);
      }
    }
    const { rawPayloads: _omitted, ...cleanPost } = post;
    sanitizedPosts.push(cleanPost);
  }

  return {
    posts: sanitizedPosts,
    failed: batch.failed,
    payload: buildPostsPayload(
      sanitizedPosts,
      batch.failed,
      opts.candidates.length,
      opts.endpointMode,
      opts.providers,
    ),
  };
}
