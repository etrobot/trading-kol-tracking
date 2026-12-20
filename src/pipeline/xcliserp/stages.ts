import { PipelineTemplateError } from '../../lib/errors.js';
import { redact } from '../../lib/log/jsonl-logger.js';
import type { GrokPostCandidate } from '../../module/x/grok-search.js';
import type { BatchReadResult, ReadPost, ReaderProvider } from '../../module/x/post-read.js';
import {
  collectGrokCandidates,
  readAndSanitizePosts,
  renderPostsMarkdown,
  type SearchQueryStats,
} from '../../module/x/serp.js';
import type { FinalizeOutcome, StageContext, StageDefinition } from '../core/types.js';
import type { XcliserpConfig } from './config.js';
import type { XcliserpDeps } from './deps.js';
import { readSeenPosts, recordSeenPosts } from './history.js';

export { renderPostsMarkdown, type SearchQueryStats };

export interface XcliserpState {
  candidates?: GrokPostCandidate[];
  searchStats?: SearchQueryStats[];
  posts?: ReadPost[];
  failedReads?: BatchReadResult['failed'];
  postsJsonPath?: string;
  postsMarkdownPath?: string;
}

const preflight: StageDefinition<XcliserpConfig, XcliserpDeps, XcliserpState> = {
  id: 'preflight',
  description: 'Validate config and verify the grok CLI binary without network calls',
  async run(ctx) {
    await ctx.deps.preflight();
    const path = await ctx.run.writeArtifact('config.resolved.json', redact(ctx.config) as object);
    ctx.recordOutput(path);
    return {};
  },
};

const grokSearch: StageDefinition<XcliserpConfig, XcliserpDeps, XcliserpState> = {
  id: 'grok-search',
  description: 'Run headless Grok X search to collect post IDs and URLs',
  async run(ctx) {
    const seen = ctx.config.search.excludeSeenPosts ? new Set(await readSeenPosts(ctx.store)) : new Set<string>();
    const { candidates, searchStats } = await collectGrokCandidates({
      queries: ctx.config.search.queries,
      grokBinary: ctx.config.grok.binary,
      mode: ctx.config.search.mode,
      tool: ctx.config.search.tool,
      maxResultsPerQuery: ctx.config.search.maxResultsPerQuery,
      model: ctx.config.grok.model,
      maxTurns: ctx.config.grok.maxTurns,
      timeoutMs: ctx.config.grok.timeoutMs,
      noMemory: ctx.config.grok.noMemory,
      customPromptTemplate: ctx.config.grok.customPromptTemplate,
      stage: ctx.stageId,
      logger: ctx.log,
      signal: ctx.signal,
      seenIds: seen,
      searchImpl: ctx.deps.searchWithGrok,
      ...(ctx.config.logging.saveRawPayloads
        ? {
            onRawEnvelope: async (index: number, envelope: Record<string, unknown>) => {
              const rawPath = await ctx.run.writeArtifact(`raw/grok-search-${index + 1}.json`, envelope);
              ctx.recordOutput(rawPath);
            },
          }
        : {}),
    });

    const resultsPath = await ctx.run.writeArtifact('search-results.json', { candidates });
    const statsPath = await ctx.run.writeArtifact('search-stats.json', {
      queries: searchStats,
      seenExcluded: seen.size,
      candidates: candidates.length,
    });
    ctx.recordOutput(resultsPath);
    ctx.recordOutput(statsPath);

    if (candidates.length === 0) {
      throw new PipelineTemplateError(
        'XCLISERP_NO_CANDIDATES',
        `Grok search returned no new posts for ${ctx.config.search.queries.length} query(s).`,
        { queries: ctx.config.search.queries, seenExcluded: seen.size },
      );
    }

    return { candidates, searchStats };
  },
};

const postRead: StageDefinition<XcliserpConfig, XcliserpDeps, XcliserpState> = {
  id: 'post-read',
  description: 'Read full post content via FxTwitter with vxTwitter, oEmbed and Jina fallbacks',
  async run(ctx, state) {
    const candidates = state.candidates ?? [];
    if (candidates.length === 0) {
      throw new PipelineTemplateError('XCLISERP_NO_CANDIDATES', 'post-read ran with no candidates.', {});
    }

    const { posts: sanitizedPosts, failed, payload } = await readAndSanitizePosts({
      candidates,
      providers: ctx.config.read.providers,
      endpointMode: ctx.config.read.endpointMode,
      timeoutMs: ctx.config.read.timeoutMs,
      maxRetries: ctx.config.read.maxRetries,
      retryBaseDelayMs: ctx.config.read.retryBaseDelayMs,
      concurrency: ctx.config.read.concurrency,
      endpoints: ctx.deps.endpoints,
      includeRawPayloads: ctx.config.logging.saveRawPayloads,
      stage: ctx.stageId,
      logger: ctx.log,
      signal: ctx.signal,
      readBatchImpl: ctx.deps.readPostsBatch,
      ...(ctx.config.logging.saveRawPayloads
        ? {
            onRawPayload: async (postId: string, provider: string, ext: 'md' | 'json', raw: string) => {
              const rawPath = await ctx.run.writeArtifact(`raw/post-${postId}-${provider}.${ext}`, raw);
              ctx.recordOutput(rawPath);
            },
          }
        : {}),
    });

    const postsJsonPath = await ctx.run.writeArtifact('posts.json', payload);
    const postsMarkdownPath = await ctx.run.writeArtifact(
      'posts.md',
      renderPostsMarkdown(sanitizedPosts, failed, ctx.config.search.queries),
    );
    ctx.recordOutput(postsJsonPath);
    ctx.recordOutput(postsMarkdownPath);

    if (sanitizedPosts.length === 0 && ctx.config.read.failOnAllFailed) {
      throw new PipelineTemplateError(
        'XCLISERP_ALL_READS_FAILED',
        `All ${candidates.length} post read(s) failed across providers (${ctx.config.read.providers.join(' -> ')}).`,
        {
          requested: candidates.length,
          providers: ctx.config.read.providers,
          failed: failed.map((item) => ({ id: item.id, errorCode: item.errorCode })),
        },
      );
    }

    if (ctx.config.search.excludeSeenPosts && sanitizedPosts.length > 0) {
      await recordSeenPosts(
        ctx.store,
        sanitizedPosts.map((post) => post.id),
      );
    }

    return {
      posts: sanitizedPosts,
      failedReads: failed,
      postsJsonPath,
      postsMarkdownPath,
    };
  },
};

export const xcliserpStages: readonly StageDefinition<XcliserpConfig, XcliserpDeps, XcliserpState>[] = [
  preflight,
  grokSearch,
  postRead,
];

/** Records final run telemetry in run.json. */
export async function finalizeXcliserp(
  ctx: StageContext<XcliserpConfig, XcliserpDeps>,
  state: XcliserpState,
  outcome: FinalizeOutcome,
): Promise<void> {
  const posts = state.posts ?? [];
  const providerCounts: Partial<Record<ReaderProvider, number>> = {};
  for (const post of posts) {
    providerCounts[post.providerUsed] = (providerCounts[post.providerUsed] ?? 0) + 1;
  }

  await ctx.run.updateManifest({
    result: {
      outcome: outcome.status,
      queries: ctx.config.search.queries,
      candidatesCount: state.candidates?.length ?? 0,
      readCount: posts.length,
      failedCount: state.failedReads?.length ?? 0,
      providerCounts,
      postsJsonPath: state.postsJsonPath ?? null,
      postsMarkdownPath: state.postsMarkdownPath ?? null,
    },
  });
}
