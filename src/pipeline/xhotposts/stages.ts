import { requireEnv } from '../../lib/config/load.js';
import { PipelineTemplateError } from '../../lib/errors.js';
import { redact } from '../../lib/log/jsonl-logger.js';
import { formatTopicPeriod, writeTopicArticle, type WrittenTopicArticle } from '../../module/article/write-topic.js';
import type { TitleImageResult } from '../../module/image/title-image.js';
import {
  extractLinkKey,
  pickViralTopics,
  selectLeastUsedTopic,
  type EvaluatedTopic,
  type ViralTopicCandidate,
} from '../../module/topics/pick.js';
import type { GrokPostCandidate, GrokSearchMode } from '../../module/x/grok-search.js';
import { collectGrokCandidates, type SearchQueryStats } from '../../module/x/serp.js';
import type { FinalizeOutcome, StageContext, StageDefinition } from '../core/types.js';
import type { XhotpostsConfig } from './config.js';
import type { XhotpostsDeps } from './deps.js';
import { openUsedLinksStore, readUsedLinks, recordUsedLinks } from './history.js';

export interface XhotpostsState {
  aaRankingMarkdown?: string;
  aaFetchedAt?: string;
  personalAgentDefinition?: string;
  personalAgentMarkdown?: string;
  personalAgentFetchedAt?: string;
  step1Candidates?: GrokPostCandidate[];
  step1SearchStats?: SearchQueryStats[];
  topics?: ViralTopicCandidate[];
  topicEvaluations?: EvaluatedTopic[];
  selectedTopic?: EvaluatedTopic;
  topicQuery?: string;
  topicSearchUrl?: string;
  step2Candidates?: GrokPostCandidate[];
  step2SearchStats?: SearchQueryStats[];
  article?: WrittenTopicArticle;
  articleJsonPath?: string;
  articleMarkdownPath?: string;
  usedLinksAdded?: string[];
  titleImage?: TitleImageResult;
  titleImageJsonPath?: string;
}

type Ctx = StageContext<XhotpostsConfig, XhotpostsDeps>;

function llmSink(ctx: Ctx, name: string): (raw: string) => Promise<string> {
  let counter = 0;
  return (raw: string) => {
    counter += 1;
    return ctx.run.writeArtifact(`llm-failures/${name}-${counter}.txt`, raw);
  };
}

export function sanitizeTopicKeywords(raw: string): string {
  return raw
    .replace(/["'`]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildTopicSearchQuery(template: string, rawKeywords: string): string {
  const clean = sanitizeTopicKeywords(rawKeywords);
  return template.replaceAll('{{topic}}', clean).replace(/\s+/g, ' ').trim();
}

export function buildXSearchUrl(query: string, mode: GrokSearchMode): string {
  const f = mode === 'latest' ? 'live' : 'top';
  return `https://x.com/search?q=${encodeURIComponent(query)}&src=typed_query&f=${f}`;
}

function mergeCandidates(
  primary: readonly GrokPostCandidate[],
  secondary: readonly GrokPostCandidate[],
): GrokPostCandidate[] {
  const merged: GrokPostCandidate[] = [];
  const seenKeys = new Set<string>();
  for (const candidate of [...primary, ...secondary]) {
    const key = extractLinkKey(candidate.url);
    if (seenKeys.has(key) || seenKeys.has(`status:${candidate.id}`)) continue;
    seenKeys.add(key);
    seenKeys.add(`status:${candidate.id}`);
    merged.push(candidate);
  }
  return merged;
}

const preflight: StageDefinition<XhotpostsConfig, XhotpostsDeps, XhotpostsState> = {
  id: 'preflight',
  description: 'Validate config, binaries, and .env LLM/image/API credentials without network calls',
  async run(ctx) {
    await ctx.deps.preflight();
    ctx.deps.createLlm(ctx.log);
    if (ctx.config.titleImage.enabled) {
      ctx.deps.createImage(ctx.log);
    }
    const path = await ctx.run.writeArtifact('config.resolved.json', redact(ctx.config) as object);
    ctx.recordOutput(path);
    return {};
  },
};

const step1SearchAndPick: StageDefinition<XhotpostsConfig, XhotpostsDeps, XhotpostsState> = {
  id: 'step1-search-and-pick',
  description: 'Search hot articles via Grok, hand search JSON to LLM to pick top viral topics, and select the least-used topic',
  async run(ctx) {
    const usedStore = openUsedLinksStore(ctx.store.root, ctx.config.history.pipelineId);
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
              const rawPath = await ctx.run.writeArtifact(`raw/step1-grok-${index + 1}.json`, envelope);
              ctx.recordOutput(rawPath);
            },
          }
        : {}),
    });

    const searchJson = { candidates };
    const resultsPath = await ctx.run.writeArtifact('step1/search-results.json', searchJson);
    const statsPath = await ctx.run.writeArtifact('step1/search-stats.json', {
      queries: searchStats,
      candidates: candidates.length,
    });
    ctx.recordOutput(resultsPath);
    ctx.recordOutput(statsPath);

    if (candidates.length === 0) {
      throw new PipelineTemplateError(
        'XHOTPOSTS_NO_CANDIDATES',
        `Grok search returned no posts for ${ctx.config.search.queries.length} query(s).`,
        { queries: ctx.config.search.queries },
      );
    }

    let aaRankingMarkdown: string | undefined;
    let aaFetchedAt: string | undefined;
    let personalAgentDefinition: string | undefined;
    let personalAgentMarkdown: string | undefined;
    let personalAgentFetchedAt: string | undefined;

    await Promise.all([
      (async () => {
        if (!ctx.config.aa.enabled) return;
        const aaResult = await ctx.deps.fetchAaRanking({
          apiKey: requireEnv(ctx.config.aa.apiKeyEnv),
          curlBinary: ctx.config.aa.curlBinary,
          endpoint: ctx.config.aa.endpoint,
          freeFallbackEndpoint: ctx.config.aa.freeFallbackEndpoint,
          topModels: ctx.config.aa.topModels,
          timeoutMs: ctx.config.aa.timeoutMs,
          stage: ctx.stageId,
          logger: ctx.log,
          signal: ctx.signal,
        });
        aaRankingMarkdown = aaResult.markdownTable;
        aaFetchedAt = aaResult.fetchedAt;
        const aaMdPath = await ctx.run.writeArtifact('aa-ranking.md', aaResult.markdownTable);
        const aaJsonPath = await ctx.run.writeArtifact('aa-ranking.json', {
          endpointUsed: aaResult.endpointUsed,
          tier: aaResult.tier,
          fetchedAt: aaResult.fetchedAt,
          totalModels: aaResult.totalModels,
          rankedModelsCount: aaResult.rankedModelsCount,
          topModels: aaResult.topModels,
          durationMs: aaResult.durationMs,
        });
        ctx.recordOutput(aaMdPath);
        ctx.recordOutput(aaJsonPath);
      })(),
      (async () => {
        if (!ctx.config.personalAgents.enabled) return;
        const paResult = await ctx.deps.fetchPersonalAgentRanking({
          apiKey: requireEnv(ctx.config.personalAgents.apiKeyEnv),
          curlBinary: ctx.config.personalAgents.curlBinary,
          endpoint: ctx.config.personalAgents.endpoint,
          maxEntries: ctx.config.personalAgents.maxEntries,
          timeoutMs: ctx.config.personalAgents.timeoutMs,
          stage: ctx.stageId,
          logger: ctx.log,
          signal: ctx.signal,
        });
        personalAgentDefinition = ctx.config.personalAgents.definition;
        personalAgentMarkdown = paResult.markdownTable;
        personalAgentFetchedAt = paResult.fetchedAt;
        const csvPath = await ctx.run.writeArtifact('ranking.csv', paResult.rawCsv);
        const paMdPath = await ctx.run.writeArtifact(
          'personal-agent-ranking.md',
          `${personalAgentDefinition}\n\n${paResult.markdownTable}`,
        );
        const paJsonPath = await ctx.run.writeArtifact('personal-agent-ranking.json', {
          endpointUsed: paResult.endpointUsed,
          fetchedAt: paResult.fetchedAt,
          totalEntries: paResult.totalEntries,
          includedEntries: paResult.entries.length,
          entries: paResult.entries,
          durationMs: paResult.durationMs,
        });
        ctx.recordOutput(csvPath);
        ctx.recordOutput(paMdPath);
        ctx.recordOutput(paJsonPath);
      })(),
    ]);

    const llm = ctx.deps.createLlm(ctx.log);
    const topics = await pickViralTopics(llm, {
      searchJson,
      topCount: ctx.config.topics.topCount,
      maxTokens: ctx.config.topics.maxTokens,
      context: { stage: ctx.stageId, task: 'pick-topics' },
      ...(aaRankingMarkdown ? { aaRankingMarkdown } : {}),
      ...(personalAgentDefinition ? { personalAgentDefinition } : {}),
      ...(personalAgentMarkdown ? { personalAgentMarkdown } : {}),
      sink: llmSink(ctx, 'pick-topics'),
    });

    const topicsPath = await ctx.run.writeArtifact('step1/topics-llm.json', { topics });
    ctx.recordOutput(topicsPath);

    const usedLinks = await readUsedLinks(usedStore);
    const selection = selectLeastUsedTopic(topics, usedLinks, {
      minUnusedLinks: ctx.config.topics.minUnusedLinks,
      step1Candidates: candidates,
    });

    const selectionPath = await ctx.run.writeArtifact('step1/topic-selection.json', {
      historyStore: usedStore.pathFor('history', 'used-links'),
      usedLinksCount: usedLinks.length,
      minUnusedLinks: ctx.config.topics.minUnusedLinks,
      evaluations: selection.evaluations,
      selectedTopic: selection.selectedTopic,
    });
    ctx.recordOutput(selectionPath);

    if (!selection.selectedTopic) {
      throw new PipelineTemplateError(
        'XHOTPOSTS_NO_ELIGIBLE_TOPIC',
        `No viral topic had at least ${ctx.config.topics.minUnusedLinks} unused link(s) (found ${selection.evaluations.length} topic(s)).`,
        {
          minUnusedLinks: ctx.config.topics.minUnusedLinks,
          topics: selection.evaluations.map((item) => ({
            topic: item.topic,
            usedCount: item.usedCount,
            unusedCount: item.unusedCount,
          })),
        },
      );
    }

    return {
      ...(aaRankingMarkdown ? { aaRankingMarkdown } : {}),
      ...(aaFetchedAt ? { aaFetchedAt } : {}),
      ...(personalAgentDefinition ? { personalAgentDefinition } : {}),
      ...(personalAgentMarkdown ? { personalAgentMarkdown } : {}),
      ...(personalAgentFetchedAt ? { personalAgentFetchedAt } : {}),
      step1Candidates: candidates,
      step1SearchStats: searchStats,
      topics,
      topicEvaluations: selection.evaluations,
      selectedTopic: selection.selectedTopic,
    };
  },
};

const step2SearchAndWrite: StageDefinition<XhotpostsConfig, XhotpostsDeps, XhotpostsState> = {
  id: 'step2-search-and-write',
  description: 'Search the chosen topic via Grok, curate links with short intros, and store used links',
  async run(ctx, state) {
    const selectedTopic = state.selectedTopic;
    if (!selectedTopic) {
      throw new PipelineTemplateError('XHOTPOSTS_NO_ELIGIBLE_TOPIC', 'Step 2 ran without a selected topic.', {});
    }

    const searchKeywords = sanitizeTopicKeywords(selectedTopic.searchKeywords || selectedTopic.topic) || selectedTopic.topic;
    const topicQuery = buildTopicSearchQuery(ctx.config.topicSearch.queryTemplate, searchKeywords);
    const topicSearchUrl = buildXSearchUrl(topicQuery, ctx.config.topicSearch.mode);

    const { candidates: rawStep2Candidates, searchStats } = await collectGrokCandidates({
      queries: [topicQuery],
      grokBinary: ctx.config.grok.binary,
      mode: ctx.config.topicSearch.mode,
      tool: ctx.config.topicSearch.tool,
      maxResultsPerQuery: ctx.config.topicSearch.maxResultsPerQuery,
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
              const rawPath = await ctx.run.writeArtifact(`raw/step2-grok-${index + 1}.json`, envelope);
              ctx.recordOutput(rawPath);
            },
          }
        : {}),
    });

    const step1UnusedKeys = new Set(selectedTopic.unusedLinks.map(extractLinkKey));
    const step1TopicCandidates = (state.step1Candidates ?? []).filter((candidate) =>
      step1UnusedKeys.has(extractLinkKey(candidate.url)),
    );

    const combinedCandidates =
      rawStep2Candidates.length > 0
        ? mergeCandidates(rawStep2Candidates, step1TopicCandidates)
        : ctx.config.topicSearch.fallbackToStep1Candidates
          ? step1TopicCandidates
          : [];

    const usedStep1Fallback = rawStep2Candidates.length === 0 && combinedCandidates.length > 0;
    const searchJson = {
      topic: selectedTopic.topic,
      searchKeywords,
      query: topicQuery,
      searchUrl: topicSearchUrl,
      candidates: combinedCandidates,
    };

    const resultsPath = await ctx.run.writeArtifact('step2/search-results.json', searchJson);
    const statsPath = await ctx.run.writeArtifact('step2/search-stats.json', {
      topic: selectedTopic.topic,
      searchKeywords,
      query: topicQuery,
      searchUrl: topicSearchUrl,
      queries: searchStats,
      step2Candidates: rawStep2Candidates.length,
      step1TopicCandidates: step1TopicCandidates.length,
      combinedCandidates: combinedCandidates.length,
      usedStep1Fallback,
    });
    ctx.recordOutput(resultsPath);
    ctx.recordOutput(statsPath);

    if (combinedCandidates.length === 0) {
      throw new PipelineTemplateError(
        'XHOTPOSTS_NO_TOPIC_POSTS',
        `Topic search for "${selectedTopic.topic}" (${topicQuery}) returned no candidates.`,
        { topic: selectedTopic.topic, query: topicQuery, searchUrl: topicSearchUrl },
      );
    }

    const period = formatTopicPeriod(ctx.deps.now ? ctx.deps.now() : new Date());
    const llm = ctx.deps.createLlm(ctx.log);
    const written = await writeTopicArticle(llm, {
      topic: selectedTopic.topic,
      searchKeywords,
      period,
      language: ctx.config.article.language,
      searchJson,
      candidates: combinedCandidates,
      maxItems: ctx.config.article.maxItems,
      maxTokens: ctx.config.article.maxTokens,
      context: { stage: ctx.stageId, task: 'write-article' },
      ...(state.aaRankingMarkdown ? { aaRankingMarkdown: state.aaRankingMarkdown } : {}),
      ...(state.personalAgentDefinition ? { personalAgentDefinition: state.personalAgentDefinition } : {}),
      ...(state.personalAgentMarkdown ? { personalAgentMarkdown: state.personalAgentMarkdown } : {}),
      sink: llmSink(ctx, 'write-article'),
    });

    const articleJsonPath = await ctx.run.writeArtifact('article.json', written);
    const articleMarkdownPath = await ctx.run.writeArtifact('article.md', `# ${written.title}\n\n${written.body}\n`);
    ctx.recordOutput(articleJsonPath);
    ctx.recordOutput(articleMarkdownPath);

    const usedStore = openUsedLinksStore(ctx.store.root, ctx.config.history.pipelineId);
    const usedLinksAdded = await recordUsedLinks(usedStore, [...selectedTopic.links, ...written.sourceUrls]);

    return {
      topicQuery,
      topicSearchUrl,
      step2Candidates: combinedCandidates,
      step2SearchStats: searchStats,
      article: written,
      articleJsonPath,
      articleMarkdownPath,
      usedLinksAdded,
    };
  },
};

const titleImageStage: StageDefinition<XhotpostsConfig, XhotpostsDeps, XhotpostsState> = {
  id: 'title-image',
  description: 'Generate 1:1 bilingual title image with Supa-Agent logos footage and split into two 2:1 banners',
  async run(ctx, state) {
    if (!ctx.config.titleImage.enabled) {
      ctx.log.info('image:title-skipped', { stage: ctx.stageId, data: { reason: 'titleImage.enabled=false' } });
      return {};
    }
    if (!state.article || !state.selectedTopic) {
      throw new PipelineTemplateError(
        'XHOTPOSTS_NO_ARTICLE',
        'Title image stage ran without a curated article.',
        {},
      );
    }

    const llm = ctx.deps.createLlm(ctx.log);
    const imageClient = ctx.deps.createImage(ctx.log);
    const result = await ctx.deps.generateTitleImage({
      imageClient,
      llm,
      titleEn: state.article.title,
      topic: state.article.topic,
      period: state.article.period,
      promptContext: [
        state.article.title,
        state.article.topic,
        state.selectedTopic.searchKeywords,
        state.selectedTopic.reason,
      ].join(' '),
      ...(ctx.config.titleImage.aiLogoBaseUrl ? { aiLogoBaseUrl: ctx.config.titleImage.aiLogoBaseUrl } : {}),
      apiKey: requireEnv(ctx.config.titleImage.apiKeyEnv),
      logoEndpoint: ctx.config.titleImage.logoEndpoint,
      maxLogos: ctx.config.titleImage.maxLogos,
      footageOutPath: ctx.run.artifactPath('logos-footage.png'),
      squareOutPath: ctx.run.artifactPath('title-image-square.png'),
      enOutPath: ctx.run.artifactPath('title-image-en.png'),
      zhOutPath: ctx.run.artifactPath('title-image-zh.png'),
      curlBinary: ctx.config.titleImage.curlBinary,
      sipsBinary: ctx.config.titleImage.sipsBinary,
      ffmpegBinary: ctx.config.titleImage.ffmpegBinary,
      timeoutMs: ctx.config.titleImage.timeoutMs,
      maxTokens: 1500,
      stage: ctx.stageId,
      logger: ctx.log,
      signal: ctx.signal,
      sink: llmSink(ctx, 'translate-title'),
    });

    const titleImageJsonPath = await ctx.run.writeArtifact('title-image.json', {
      titleEn: result.titleEn,
      titleZh: result.titleZh,
      logosIncluded: result.footage.logos.length,
      aiLogoRefs: result.footage.aiLogoRefs,
      footagePath: result.footage.collagePath,
      square: result.square,
      enBanner: result.split.top,
      zhBanner: result.split.bottom,
    });
    ctx.recordOutput(result.footage.collagePath);
    ctx.recordOutput(result.square.path);
    ctx.recordOutput(result.split.top.path);
    ctx.recordOutput(result.split.bottom.path);
    ctx.recordOutput(titleImageJsonPath);

    return { titleImage: result, titleImageJsonPath };
  },
};

export const xhotpostsStages: readonly StageDefinition<XhotpostsConfig, XhotpostsDeps, XhotpostsState>[] = [
  preflight,
  step1SearchAndPick,
  step2SearchAndWrite,
  titleImageStage,
];

/** Records final run telemetry in run.json. */
export async function finalizeXhotposts(
  ctx: StageContext<XhotpostsConfig, XhotpostsDeps>,
  state: XhotpostsState,
  outcome: FinalizeOutcome,
): Promise<void> {
  await ctx.run.updateManifest({
    result: {
      outcome: outcome.status,
      queries: ctx.config.search.queries,
      step1CandidatesCount: state.step1Candidates?.length ?? 0,
      topicsEvaluated: state.topicEvaluations?.length ?? 0,
      selectedTopic: state.selectedTopic?.topic ?? null,
      topicQuery: state.topicQuery ?? null,
      topicSearchUrl: state.topicSearchUrl ?? null,
      step2CandidatesCount: state.step2Candidates?.length ?? 0,
      articleTitle: state.article?.title ?? null,
      articleItemsCount: state.article?.items.length ?? 0,
      articleJsonPath: state.articleJsonPath ?? null,
      articleMarkdownPath: state.articleMarkdownPath ?? null,
      usedLinksAddedCount: state.usedLinksAdded?.length ?? 0,
      historyPipelineId: ctx.config.history.pipelineId,
      aaRankingIncluded: Boolean(state.aaRankingMarkdown),
      aaFetchedAt: state.aaFetchedAt ?? null,
      personalAgentIncluded: Boolean(state.personalAgentMarkdown || state.personalAgentDefinition),
      personalAgentFetchedAt: state.personalAgentFetchedAt ?? null,
      titleImageIncluded: Boolean(state.titleImage),
      titleImageSquarePath: state.titleImage?.square.path ?? null,
      titleImageEnPath: state.titleImage?.split.top.path ?? null,
      titleImageZhPath: state.titleImage?.split.bottom.path ?? null,
      titleImageJsonPath: state.titleImageJsonPath ?? null,
    },
  });
}
