import { z } from 'zod';
import { PipelineTemplateError } from '../../lib/errors.js';
import { chatJson } from '../../lib/llm/json.js';
import type { ChatContext, LlmClient } from '../../lib/llm/types.js';
import { assertLanguage } from '../article/write.js';
import type { RivalPostAnalysis, SelectedTradeBotPost } from './analyze.js';
import {
  FLOWCHART_NODE_CATEGORIES,
  flowchartSpecSchema,
  validateFlowchartSpec,
  type FlowchartSpec,
  type RenderedFlowchart,
} from './flowchart.js';

export const complianceChecklistSchema = z
  .object({
    humanTriggerExplicit: z.boolean(),
    noGuaranteedReturns: z.boolean(),
    noAutoOrderExecution: z.boolean(),
    researchPipelineFocus: z.boolean(),
  })
  .strict();

export type ComplianceChecklist = z.infer<typeof complianceChecklistSchema>;

export interface WriteRivalArticleOptions {
  post: SelectedTradeBotPost;
  referenceMarkdown: string;
  analysis: RivalPostAnalysis;
  language: 'en' | 'zh';
  minChars: number;
  maxChars: number;
  maxTokens: number;
  context: ChatContext;
  sink?: (raw: string) => Promise<string>;
}

export interface WrittenRivalArticle {
  title: string;
  hook: string;
  body: string;
  flowchart: FlowchartSpec;
  complianceChecklist: ComplianceChecklist;
  targetPostId: string;
  targetPostUrl: string;
  language: 'en' | 'zh';
}

/**
 * Writes a rival article grounded in `docs/xtrader.md` and the analyzed target
 * X post, along with a validated Mission-Control flowchart DAG specification.
 */
export async function writeRivalArticle(
  llm: LlmClient,
  opts: WriteRivalArticleOptions,
): Promise<WrittenRivalArticle> {
  const schema = z
    .object({
      title: z.string().trim().min(8).max(160),
      hook: z.string().trim().min(10).max(260),
      body: z.string().trim().min(opts.minChars).max(opts.maxChars),
      flowchart: flowchartSpecSchema,
      complianceChecklist: complianceChecklistSchema,
    })
    .strict();

  const payload = {
    language: opts.language,
    length: { minChars: opts.minChars, maxChars: opts.maxChars },
    referenceGuide: opts.referenceMarkdown,
    targetPost: {
      id: opts.post.id,
      url: opts.post.url,
      author: opts.post.author,
      likes: opts.post.likes,
      fullText: opts.post.fullText,
    },
    analysis: opts.analysis,
  };

  const response = await chatJson(
    llm,
    {
      messages: [
        {
          role: 'system',
          content:
            'You are a Chief Investment Officer (CIO) quant-research educator writing a high-impact rival X article ' +
            'that upgrades and counter-positions a viral "trade bot" post using the provided referenceGuide (xtrader.md) and analysis. ' +
            'Strictly obey every rule in referenceGuide:\n' +
            '1. FORBIDDEN: no-code auto money-printing promises, passive income hype, AI auto-placing live orders, or guaranteed high backtest returns.\n' +
            '2. REQUIRED POSITIONING: frame the reader as CIO commanding a 6-agent AI research pipeline (Data Hygiene -> Intel Mining -> Hypothesis Factory -> Red-Team Autopsy -> Human-in-the-Loop Review), compressing 2 weeks of grunt work into 2 hours.\n' +
            '3. COMPLIANCE RED LINE: explicitly state that AI only produces research reports and deviation diagnostics while the final trading trigger is ALWAYS pulled by a human.\n' +
            '4. STRUCTURE: follow the 7-part viral template (sharp contrast hook, identity statement, pain point resonance, 4-piece Command Cockpit UI showcase spotlighting Module 1 Data Hygiene & Module 4 Red-Team Autopsy, hardcore reproducible toolchain such as MCP / VectorBT / NautilusTrader / Point-in-Time as-of / Monte Carlo, human sovereignty closed loop, low-friction CTA).\n' +
            '5. EVIDENCE DENSITY: include at least 1 concrete time-saved counter breakdown, 1 red-team autopsy failure case, and 1 Point-in-Time before/after comparison.\n' +
            '6. FLOWCHART SPEC: produce a rich, accurate "flowchart" object with 5 to 9 nodes using categories from ' +
            `${FLOWCHART_NODE_CATEGORIES.join(', ')} (MUST include at least one "redteam" node and one "human" gate node), ` +
            'directed edges (MUST include at least one "reject" loopback edge from redteam and one "gate" edge to/from human), ' +
            '2 to 4 telemetry KPIs (tone in cyan|emerald|rose|amber), and a clear complianceFooter. Keep node titles concise (<= 24 chars) and subtitles crisp.\n' +
            '7. Do NOT include a mermaid code block inside "body" — the pipeline renders and injects the fancy flowchart automatically.\n' +
            `Write the title, hook, body, and flowchart text in ${opts.language === 'zh' ? 'Simplified Chinese (zh)' : 'English (en)'}. ` +
            'Reply with JSON only matching {"title","hook","body","flowchart":{...},"complianceChecklist":{"humanTriggerExplicit":true,"noGuaranteedReturns":true,"noAutoOrderExecution":true,"researchPipelineFocus":true}}.',
        },
        { role: 'user', content: JSON.stringify(payload) },
      ],
      maxTokens: opts.maxTokens,
      context: opts.context,
    },
    schema,
    opts.sink,
  );

  const failedChecks = Object.entries(response.complianceChecklist)
    .filter(([, ok]) => !ok)
    .map(([key]) => key);
  if (failedChecks.length > 0) {
    throw new PipelineTemplateError(
      'XTRADER_COMPLIANCE_VIOLATION',
      `Generated rival article failed compliance checklist items: ${failedChecks.join(', ')}.`,
      { ...opts.context, failedChecks },
    );
  }

  validateFlowchartSpec(response.flowchart, { ...opts.context });
  assertLanguage(`${response.title}\n${response.hook}\n${response.body}`, opts.language, opts.context);

  return {
    title: response.title,
    hook: response.hook,
    body: response.body,
    flowchart: response.flowchart,
    complianceChecklist: response.complianceChecklist,
    targetPostId: opts.post.id,
    targetPostUrl: opts.post.url,
    language: opts.language,
  };
}

/**
 * Renders the final Markdown deliverable combining the rival article, target
 * post reference metadata, and both visual & Mermaid flowchart embeds.
 */
export function renderRivalArticleMarkdown(
  article: WrittenRivalArticle,
  post: SelectedTradeBotPost,
  renderedFlowchart: RenderedFlowchart,
): string {
  const authorLabel = post.author ? `@${post.author}` : post.authorName ?? 'unknown';
  const likesTag = post.likes !== null ? ` (${post.likes} likes)` : '';
  const isZh = article.language === 'zh';

  const flowchartHeading = isZh ? '## 指挥舱作战流程图' : '## Command Cockpit Pipeline Flowchart';
  const refLine = isZh
    ? `> 对标拆解原帖：${authorLabel}${likesTag} — ${post.url}`
    : `> Rival Benchmark Post: ${authorLabel}${likesTag} — ${post.url}`;

  const sections: string[] = [
    `# ${article.title}`,
    '',
    refLine,
    '',
    article.body.trim(),
    '',
    flowchartHeading,
    '',
  ];

  if (renderedFlowchart.png) {
    sections.push(`![${article.flowchart.title}](./flowchart.png)`, '');
  } else {
    sections.push(`![${article.flowchart.title}](./flowchart.svg)`, '');
  }

  sections.push('```mermaid', renderedFlowchart.mermaid.trimEnd(), '```', '');

  return sections.join('\n');
}
