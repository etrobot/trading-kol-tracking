import { PipelineTemplateError } from '../../lib/errors.js';
import { redact } from '../../lib/log/jsonl-logger.js';
import type { GrokPostCandidate } from '../../module/x/grok-search.js';
import { collectGrokCandidates, type SearchQueryStats } from '../../module/x/serp.js';
import {
  analyzeRivalPost,
  buildSelectedPostFromCandidate,
  buildSelectedPostFromRead,
  renderAnalysisMarkdown,
  type RivalPostAnalysis,
  type SelectedTradeBotPost,
} from '../../module/xtrader/analyze.js';
import type { RenderedFlowchart } from '../../module/xtrader/flowchart.js';
import { filterUnusedTradeBotCandidates } from '../../module/xtrader/select.js';
import {
  renderRivalArticleMarkdown,
  writeRivalArticle,
  type WrittenRivalArticle,
} from '../../module/xtrader/write-rival.js';
import type { FinalizeOutcome, StageContext, StageDefinition } from '../core/types.js';
import type { XtraderConfig } from './config.js';
import type { XtraderDeps } from './deps.js';
import { openUsedPostsStore, readUsedPosts, recordUsedPosts, type UsedPostRecord } from './history.js';

export interface XtraderState {
  referenceMarkdown?: string;
  candidates?: GrokPostCandidate[];
  searchStats?: SearchQueryStats[];
  unusedCandidatesCount?: number;
  selectedPost?: SelectedTradeBotPost;
  selectedPostJsonPath?: string;
  selectedPostMarkdownPath?: string;
  analysis?: RivalPostAnalysis;
  analysisJsonPath?: string;
  analysisMarkdownPath?: string;
  article?: WrittenRivalArticle;
  articleJsonPath?: string;
  articleMarkdownPath?: string;
  flowchart?: RenderedFlowchart;
  usedPostsAdded?: UsedPostRecord[];
}

type Ctx = StageContext<XtraderConfig, XtraderDeps>;

function llmSink(ctx: Ctx, name: string): (raw: string) => Promise<string> {
  let counter = 0;
  return (raw: string) => {
    counter += 1;
    return ctx.run.writeArtifact(`llm-failures/${name}-${counter}.txt`, raw);
  };
}

function renderSelectedPostMarkdown(post: SelectedTradeBotPost): string {
  const authorLabel = post.author ? `@${post.author}` : post.authorName ?? 'unknown';
  const lines = [
    `# Selected Trade Bot Post — ${authorLabel} (${post.id})`,
    '',
    `- **URL**: ${post.url}`,
    `- **Author**: ${authorLabel}`,
    `- **Likes**: ${post.likes !== null ? post.likes : 'unknown'}`,
    `- **Source Mode**: ${post.sourceMode}${post.providerUsed ? ` (${post.providerUsed})` : ''}`,
    ...(post.createdAt ? [`- **Created**: ${post.createdAt}`] : []),
    '',
    '## Content',
    '',
    post.fullText,
    '',
  ];
  return lines.join('\n');
}

const preflight: StageDefinition<XtraderConfig, XtraderDeps, XtraderState> = {
  id: 'preflight',
  description: 'Validate config, binaries, reference guide, and .env LLM credentials without network calls',
  async run(ctx) {
    await ctx.deps.preflight();
    ctx.deps.createLlm(ctx.log);
    const referenceMarkdown = await ctx.deps.readReference(ctx.config.reference.file);
    const configPath = await ctx.run.writeArtifact('config.resolved.json', redact(ctx.config) as object);
    ctx.recordOutput(configPath);
    return { referenceMarkdown };
  },
};

const searchAndPick: StageDefinition<XtraderConfig, XtraderDeps, XtraderState> = {
  id: 'search-and-pick',
  description: 'Search latest "trade bot" posts (fav > 49) via Grok and pick the first unused qualifying post',
  async run(ctx) {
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
      candidates: candidates.length,
      minLikes: ctx.config.search.minLikes,
    });
    ctx.recordOutput(resultsPath);
    ctx.recordOutput(statsPath);

    if (candidates.length === 0) {
      throw new PipelineTemplateError(
        'XTRADER_NO_CANDIDATES',
        `Grok search returned no posts for ${ctx.config.search.queries.length} query(s).`,
        { queries: ctx.config.search.queries },
      );
    }

    const usedStore = openUsedPostsStore(ctx.store.root, ctx.config.history.pipelineId);
    const usedRecords = await readUsedPosts(usedStore);
    const usedEntries = usedRecords.flatMap((record) => [record.id, record.url]);

    const filtered = filterUnusedTradeBotCandidates(candidates, usedEntries, ctx.config.search.minLikes);
    const filterPath = await ctx.run.writeArtifact('candidate-filter.json', {
      historyStore: usedStore.pathFor('history', 'used-posts'),
      usedHistoryCount: usedRecords.length,
      minLikes: ctx.config.search.minLikes,
      totalCandidates: candidates.length,
      unusedCount: filtered.unused.length,
      skippedUsedCount: filtered.skippedUsed.length,
      skippedLowLikesCount: filtered.skippedLowLikes.length,
    });
    ctx.recordOutput(filterPath);

    if (filtered.unused.length === 0) {
      throw new PipelineTemplateError(
        'XTRADER_NO_UNUSED_CANDIDATES',
        `No unused "trade bot" post with at least ${ctx.config.search.minLikes} likes found ` +
          `(total=${candidates.length}, used=${filtered.skippedUsed.length}, lowLikes=${filtered.skippedLowLikes.length}).`,
        {
          minLikes: ctx.config.search.minLikes,
          totalCandidates: candidates.length,
          skippedUsedCount: filtered.skippedUsed.length,
          skippedLowLikesCount: filtered.skippedLowLikes.length,
        },
      );
    }

    let selectedPost: SelectedTradeBotPost | undefined;
    const readFailures: Array<{ id: string; url: string; reason: string }> = [];
    const readLowLikesSkipped: Array<{ id: string; url: string; likes: number }> = [];
    let firstReadFailedCandidate: GrokPostCandidate | undefined;

    if (!ctx.config.read.enabled) {
      selectedPost = buildSelectedPostFromCandidate(filtered.unused[0]!);
    } else {
      for (const candidate of filtered.unused) {
        try {
          const readPost = await ctx.deps.readPostWithFallback(
            { id: candidate.id, url: candidate.url, author: candidate.author },
            {
              providers: ctx.config.read.providers,
              endpointMode: ctx.config.read.endpointMode,
              timeoutMs: ctx.config.read.timeoutMs,
              maxRetries: ctx.config.read.maxRetries,
              retryBaseDelayMs: ctx.config.read.retryBaseDelayMs,
              endpoints: ctx.deps.endpoints,
              includeRawPayloads: ctx.config.logging.saveRawPayloads,
              stage: ctx.stageId,
              logger: ctx.log,
              signal: ctx.signal,
            },
          );

          if (ctx.config.logging.saveRawPayloads && readPost.rawPayloads) {
            for (const [provider, payload] of Object.entries(readPost.rawPayloads)) {
              if (typeof payload !== 'string') continue;
              const ext = provider === 'jina' ? 'md' : 'json';
              const rawPath = await ctx.run.writeArtifact(`raw/post-${readPost.id}-${provider}.${ext}`, payload);
              ctx.recordOutput(rawPath);
            }
          }

          if (readPost.metrics.likes !== null && readPost.metrics.likes < ctx.config.search.minLikes) {
            readLowLikesSkipped.push({
              id: readPost.id,
              url: readPost.url,
              likes: readPost.metrics.likes,
            });
            ctx.log.info('xtrader:candidate-below-min-likes', {
              stage: ctx.stageId,
              data: { id: readPost.id, likes: readPost.metrics.likes, minLikes: ctx.config.search.minLikes },
            });
            continue;
          }

          selectedPost = buildSelectedPostFromRead(candidate, readPost);
          break;
        } catch (err) {
          if (!firstReadFailedCandidate) firstReadFailedCandidate = candidate;
          const reason = err instanceof Error ? err.message : String(err);
          readFailures.push({ id: candidate.id, url: candidate.url, reason });
          ctx.log.warn('xtrader:candidate-read-failed', {
            stage: ctx.stageId,
            data: { id: candidate.id, url: candidate.url, reason },
          });
        }
      }

      if (!selectedPost) {
        if (firstReadFailedCandidate && ctx.config.read.fallbackToGrokSummary) {
          ctx.log.warn('xtrader:fallback-to-grok-summary', {
            stage: ctx.stageId,
            data: { id: firstReadFailedCandidate.id, url: firstReadFailedCandidate.url },
          });
          selectedPost = buildSelectedPostFromCandidate(firstReadFailedCandidate);
        } else if (readFailures.length === 0 && readLowLikesSkipped.length > 0) {
          throw new PipelineTemplateError(
            'XTRADER_NO_UNUSED_CANDIDATES',
            `All ${readLowLikesSkipped.length} unused candidate(s) had verified likes below ${ctx.config.search.minLikes}.`,
            { minLikes: ctx.config.search.minLikes, readLowLikesSkipped },
          );
        } else {
          throw new PipelineTemplateError(
            'XTRADER_POST_READ_FAILED',
            `Failed to read any unused qualifying post across providers (${ctx.config.read.providers.join(' -> ')}).`,
            { providers: ctx.config.read.providers, readFailures, readLowLikesSkipped },
          );
        }
      }
    }

    const selectedPostJsonPath = await ctx.run.writeArtifact('selected-post.json', {
      post: selectedPost,
      readFailures,
      readLowLikesSkipped,
    });
    const selectedPostMarkdownPath = await ctx.run.writeArtifact(
      'selected-post.md',
      renderSelectedPostMarkdown(selectedPost),
    );
    ctx.recordOutput(selectedPostJsonPath);
    ctx.recordOutput(selectedPostMarkdownPath);

    return {
      candidates,
      searchStats,
      unusedCandidatesCount: filtered.unused.length,
      selectedPost,
      selectedPostJsonPath,
      selectedPostMarkdownPath,
    };
  },
};

const analyzeRival: StageDefinition<XtraderConfig, XtraderDeps, XtraderState> = {
  id: 'analyze-rival',
  description: 'Analyze the picked unused trade-bot post against docs/xtrader.md',
  async run(ctx, state) {
    if (!state.selectedPost) {
      throw new PipelineTemplateError('XTRADER_NO_UNUSED_CANDIDATES', 'analyze-rival ran without a selected post.', {});
    }
    const referenceMarkdown = state.referenceMarkdown ?? (await ctx.deps.readReference(ctx.config.reference.file));
    const llm = ctx.deps.createLlm(ctx.log);

    const analysis = await analyzeRivalPost(llm, {
      post: state.selectedPost,
      referenceMarkdown,
      language: ctx.config.article.language,
      maxTokens: ctx.config.analysis.maxTokens,
      context: { stage: ctx.stageId, task: 'analyze-rival' },
      sink: llmSink(ctx, 'analyze-rival'),
    });

    const analysisJsonPath = await ctx.run.writeArtifact('analysis.json', analysis);
    const analysisMarkdownPath = await ctx.run.writeArtifact(
      'analysis.md',
      renderAnalysisMarkdown(state.selectedPost, analysis),
    );
    ctx.recordOutput(analysisJsonPath);
    ctx.recordOutput(analysisMarkdownPath);

    return {
      referenceMarkdown,
      analysis,
      analysisJsonPath,
      analysisMarkdownPath,
    };
  },
};

const writeRival: StageDefinition<XtraderConfig, XtraderDeps, XtraderState> = {
  id: 'write-rival-article',
  description: 'Write the CIO Command Center rival article and flowchart DAG specification',
  async run(ctx, state) {
    if (!state.selectedPost || !state.analysis) {
      throw new PipelineTemplateError(
        'XTRADER_MISSING_ANALYSIS',
        'write-rival-article ran without a selected post and analysis.',
        {},
      );
    }
    const referenceMarkdown = state.referenceMarkdown ?? (await ctx.deps.readReference(ctx.config.reference.file));
    const llm = ctx.deps.createLlm(ctx.log);

    const article = await writeRivalArticle(llm, {
      post: state.selectedPost,
      referenceMarkdown,
      analysis: state.analysis,
      language: ctx.config.article.language,
      minChars: ctx.config.article.minChars,
      maxChars: ctx.config.article.maxChars,
      maxTokens: ctx.config.article.maxTokens,
      context: { stage: ctx.stageId, task: 'write-rival-article' },
      sink: llmSink(ctx, 'write-rival-article'),
    });

    const articleJsonPath = await ctx.run.writeArtifact('article.json', article);
    const flowchartSpecPath = await ctx.run.writeArtifact('flowchart-spec.json', article.flowchart);
    ctx.recordOutput(articleJsonPath);
    ctx.recordOutput(flowchartSpecPath);

    return {
      article,
      articleJsonPath,
    };
  },
};

const renderFlowchartStage: StageDefinition<XtraderConfig, XtraderDeps, XtraderState> = {
  id: 'render-flowchart',
  description: 'Render fancy Mission-Control SVG/PNG and Mermaid flowcharts, write final article.md, and record used post',
  async run(ctx, state) {
    if (!state.article || !state.selectedPost) {
      throw new PipelineTemplateError(
        'XTRADER_NO_ARTICLE',
        'render-flowchart ran without a generated rival article.',
        {},
      );
    }

    const rendered = await ctx.deps.renderFlowchart({
      spec: state.article.flowchart,
      mermaidOutPath: ctx.run.artifactPath('flowchart.mmd'),
      svgOutPath: ctx.run.artifactPath('flowchart.svg'),
      ...(ctx.config.flowchart.renderPng ? { pngOutPath: ctx.run.artifactPath('flowchart.png') } : {}),
      renderPng: ctx.config.flowchart.renderPng,
      sipsBinary: ctx.config.flowchart.sipsBinary,
      timeoutMs: ctx.config.flowchart.timeoutMs,
      stage: ctx.stageId,
      logger: ctx.log,
      signal: ctx.signal,
    });

    ctx.recordOutput(rendered.mermaidPath);
    ctx.recordOutput(rendered.svgPath);
    if (rendered.png) ctx.recordOutput(rendered.png.path);

    const articleMarkdown = renderRivalArticleMarkdown(state.article, state.selectedPost, rendered);
    const articleMarkdownPath = await ctx.run.writeArtifact('article.md', articleMarkdown);
    ctx.recordOutput(articleMarkdownPath);

    const usedStore = openUsedPostsStore(ctx.store.root, ctx.config.history.pipelineId);
    const nowIso = (ctx.deps.now ? ctx.deps.now() : new Date()).toISOString();
    const usedPostsAdded = await recordUsedPosts(usedStore, [
      {
        id: state.selectedPost.id,
        url: state.selectedPost.url,
        usedAt: nowIso,
      },
    ]);

    return {
      flowchart: rendered,
      articleMarkdownPath,
      usedPostsAdded,
    };
  },
};

export const xtraderStages: readonly StageDefinition<XtraderConfig, XtraderDeps, XtraderState>[] = [
  preflight,
  searchAndPick,
  analyzeRival,
  writeRival,
  renderFlowchartStage,
];

/** Records final run telemetry in run.json. */
export async function finalizeXtrader(
  ctx: StageContext<XtraderConfig, XtraderDeps>,
  state: XtraderState,
  outcome: FinalizeOutcome,
): Promise<void> {
  await ctx.run.updateManifest({
    result: {
      outcome: outcome.status,
      queries: ctx.config.search.queries,
      minLikes: ctx.config.search.minLikes,
      referenceFile: ctx.config.reference.file,
      candidatesCount: state.candidates?.length ?? 0,
      unusedCandidatesCount: state.unusedCandidatesCount ?? 0,
      selectedPostId: state.selectedPost?.id ?? null,
      selectedPostUrl: state.selectedPost?.url ?? null,
      selectedPostAuthor: state.selectedPost?.author ?? null,
      selectedPostLikes: state.selectedPost?.likes ?? null,
      readSourceMode: state.selectedPost?.sourceMode ?? null,
      analysisJsonPath: state.analysisJsonPath ?? null,
      analysisMarkdownPath: state.analysisMarkdownPath ?? null,
      articleTitle: state.article?.title ?? null,
      articleJsonPath: state.articleJsonPath ?? null,
      articleMarkdownPath: state.articleMarkdownPath ?? null,
      flowchartMermaidPath: state.flowchart?.mermaidPath ?? null,
      flowchartSvgPath: state.flowchart?.svgPath ?? null,
      flowchartPngPath: state.flowchart?.png?.path ?? null,
      usedPostsAddedCount: state.usedPostsAdded?.length ?? 0,
      historyPipelineId: ctx.config.history.pipelineId,
    },
  });
}
