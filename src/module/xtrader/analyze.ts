import { z } from 'zod';
import { chatJson } from '../../lib/llm/json.js';
import type { ChatContext, LlmClient } from '../../lib/llm/types.js';
import type { GrokPostCandidate } from '../x/grok-search.js';
import type { PostMetrics, ReadPost, ReaderProvider } from '../x/post-read.js';

export interface SelectedTradeBotPost {
  id: string;
  url: string;
  author: string | null;
  authorName: string | null;
  likes: number | null;
  createdAt: string | null;
  fullText: string;
  sourceMode: 'post-read' | 'grok-summary';
  providerUsed: ReaderProvider | null;
  metrics: PostMetrics | null;
  threadLength: number;
  mediaCount: number;
  query: string;
}

export const rivalPostAnalysisSchema = z
  .object({
    targetSummary: z.string().trim().min(20).max(1200),
    viralHooks: z.array(z.string().trim().min(4).max(300)).min(2).max(6),
    positioningGaps: z.array(z.string().trim().min(4).max(360)).min(2).max(6),
    complianceRisks: z.array(z.string().trim().min(4).max(360)).min(1).max(6),
    counterAngle: z.string().trim().min(20).max(1000),
    recommendedTitle: z.string().trim().min(8).max(160),
    recommendedModules: z.array(z.string().trim().min(2).max(120)).min(2).max(6),
    evidencePlan: z
      .object({
        timeSavedExample: z.string().trim().min(8).max(400),
        redTeamFailureCase: z.string().trim().min(8).max(400),
        pointInTimeComparison: z.string().trim().min(8).max(400),
      })
      .strict(),
    flowchartConcept: z
      .object({
        title: z.string().trim().min(4).max(72),
        coreFlowSummary: z.string().trim().min(10).max(500),
        redTeamLoopDescription: z.string().trim().min(10).max(360),
        humanGateDescription: z.string().trim().min(10).max(360),
      })
      .strict(),
  })
  .strict();

export type RivalPostAnalysis = z.infer<typeof rivalPostAnalysisSchema>;

export interface AnalyzeRivalPostOptions {
  post: SelectedTradeBotPost;
  referenceMarkdown: string;
  language: 'en' | 'zh';
  maxTokens: number;
  context: ChatContext;
  sink?: (raw: string) => Promise<string>;
}

/** Converts a fully fetched ReadPost + its search candidate into a SelectedTradeBotPost. */
export function buildSelectedPostFromRead(candidate: GrokPostCandidate, post: ReadPost): SelectedTradeBotPost {
  return {
    id: post.id,
    url: post.url,
    author: post.author.screenName ?? candidate.author,
    authorName: post.author.name ?? candidate.authorName,
    likes: post.metrics.likes ?? candidate.likes,
    createdAt: post.createdAt,
    fullText: post.fullText,
    sourceMode: 'post-read',
    providerUsed: post.providerUsed,
    metrics: post.metrics,
    threadLength: post.thread.length,
    mediaCount: post.media.length,
    query: candidate.query,
  };
}

/** Converts a Grok search candidate into a SelectedTradeBotPost when full post reading is skipped or unavailable. */
export function buildSelectedPostFromCandidate(candidate: GrokPostCandidate): SelectedTradeBotPost {
  return {
    id: candidate.id,
    url: candidate.url,
    author: candidate.author,
    authorName: candidate.authorName,
    likes: candidate.likes,
    createdAt: null,
    fullText: candidate.summary?.trim() || `Trade bot post by ${candidate.author ?? 'unknown'} (${candidate.url})`,
    sourceMode: 'grok-summary',
    providerUsed: null,
    metrics: null,
    threadLength: 0,
    mediaCount: 0,
    query: candidate.query,
  };
}

/**
 * Analyzes a picked unused "trade bot" X post against the reference guide
 * (`docs/xtrader.md`) and outputs a structured counter-positioning blueprint.
 */
export async function analyzeRivalPost(
  llm: LlmClient,
  opts: AnalyzeRivalPostOptions,
): Promise<RivalPostAnalysis> {
  const payload = {
    language: opts.language,
    referenceGuide: opts.referenceMarkdown,
    targetPost: {
      id: opts.post.id,
      url: opts.post.url,
      author: opts.post.author,
      authorName: opts.post.authorName,
      likes: opts.post.likes,
      createdAt: opts.post.createdAt,
      sourceMode: opts.post.sourceMode,
      metrics: opts.post.metrics,
      fullText: opts.post.fullText,
    },
  };

  return chatJson(
    llm,
    {
      messages: [
        {
          role: 'system',
          content:
            'You are a Chief Investment Officer (CIO) quant-research strategist and viral X content director. ' +
            'Analyze the provided viral "trade bot" X post strictly against the provided referenceGuide (xtrader.md). ' +
            'Identify why the rival post gained traction (viralHooks), where it falls short of the CIO Command Center Research Pipeline positioning (positioningGaps), ' +
            'and what compliance/overfitting red lines it risks crossing (complianceRisks). ' +
            'Then craft a sharp dimensionality-reduction counter-angle (counterAngle), a high-contrast title following the guide formulas (recommendedTitle), ' +
            'concrete evidence elements required by the guide (timeSavedExample, redTeamFailureCase, pointInTimeComparison), and a mission-control flowchart concept (flowchartConcept) ' +
            'featuring a red-team rejection loop and an explicit human CIO trigger gate. ' +
            'Do not invent metrics or claims about the target post that are not present in targetPost. ' +
            `Write all analysis strings in ${opts.language === 'zh' ? 'Simplified Chinese (zh)' : 'English (en)'}. ` +
            'Reply with JSON only matching the exact schema: ' +
            '{"targetSummary","viralHooks","positioningGaps","complianceRisks","counterAngle","recommendedTitle","recommendedModules","evidencePlan":{"timeSavedExample","redTeamFailureCase","pointInTimeComparison"},"flowchartConcept":{"title","coreFlowSummary","redTeamLoopDescription","humanGateDescription"}}.',
        },
        { role: 'user', content: JSON.stringify(payload) },
      ],
      maxTokens: opts.maxTokens,
      context: opts.context,
    },
    rivalPostAnalysisSchema,
    opts.sink,
  );
}

/** Renders a human-readable Markdown breakdown of the rival post analysis. */
export function renderAnalysisMarkdown(post: SelectedTradeBotPost, analysis: RivalPostAnalysis): string {
  const authorLabel = post.author ? `@${post.author}` : post.authorName ?? 'unknown';
  const likesLabel = post.likes !== null ? `${post.likes}` : 'unknown';

  const lines: string[] = [
    `# Rival Post Analysis — ${authorLabel} (${post.id})`,
    '',
    `- **Target URL**: ${post.url}`,
    `- **Author**: ${authorLabel}`,
    `- **Likes**: ${likesLabel}`,
    `- **Source Mode**: ${post.sourceMode}${post.providerUsed ? ` (${post.providerUsed})` : ''}`,
    '',
    '## Target Post Summary',
    '',
    analysis.targetSummary,
    '',
    '## Why It Got Traction (Viral Hooks)',
    '',
    ...analysis.viralHooks.map((item) => `- ${item}`),
    '',
    '## Positioning Gaps vs. Reference Guide',
    '',
    ...analysis.positioningGaps.map((item) => `- ${item}`),
    '',
    '## Compliance & Verification Risks',
    '',
    ...analysis.complianceRisks.map((item) => `- ${item}`),
    '',
    '## Counter-Positioning Angle',
    '',
    analysis.counterAngle,
    '',
    `- **Recommended Title**: ${analysis.recommendedTitle}`,
    `- **Recommended Modules**: ${analysis.recommendedModules.join(' / ')}`,
    '',
    '## Evidence Plan',
    '',
    `- **Time-Saved Counter**: ${analysis.evidencePlan.timeSavedExample}`,
    `- **Red-Team Failure Case**: ${analysis.evidencePlan.redTeamFailureCase}`,
    `- **Point-in-Time Comparison**: ${analysis.evidencePlan.pointInTimeComparison}`,
    '',
    '## Flowchart Concept',
    '',
    `- **Title**: ${analysis.flowchartConcept.title}`,
    `- **Core Flow**: ${analysis.flowchartConcept.coreFlowSummary}`,
    `- **Red-Team Rejection Loop**: ${analysis.flowchartConcept.redTeamLoopDescription}`,
    `- **Human Sovereignty Gate**: ${analysis.flowchartConcept.humanGateDescription}`,
    '',
  ];

  return lines.join('\n');
}
