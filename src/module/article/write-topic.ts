import { z } from 'zod';
import { PipelineTemplateError } from '../../lib/errors.js';
import { chatJson } from '../../lib/llm/json.js';
import type { ChatContext, LlmClient } from '../../lib/llm/types.js';
import { formatBackgroundKnowledge } from '../models/markdown-table.js';
import { extractLinkKey } from '../topics/pick.js';
import type { GrokPostCandidate } from '../x/grok-search.js';
import { assertLanguage } from './write.js';

const SHORT_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'] as const;

export interface CuratedPostItem {
  url: string;
  author: string | null;
  likes: number | null;
  intro: string;
}

export interface WriteTopicArticleOptions {
  topic: string;
  searchKeywords: string;
  period: string;
  language: 'en' | 'zh';
  searchJson: unknown;
  candidates: readonly GrokPostCandidate[];
  maxItems: number;
  maxTokens: number;
  context: ChatContext;
  aaRankingMarkdown?: string;
  personalAgentDefinition?: string;
  personalAgentMarkdown?: string;
  sink?: (raw: string) => Promise<string>;
}

export interface WrittenTopicArticle {
  title: string;
  overview: string;
  items: CuratedPostItem[];
  conclusion: string;
  body: string;
  topic: string;
  searchKeywords: string;
  period: string;
  language: 'en' | 'zh';
  sourceIds: string[];
  sourceUrls: string[];
}

/** Formats a date into "<mon> <yy>", e.g. "nov 26" for November 2026. */
export function formatTopicPeriod(date: Date = new Date()): string {
  const month = SHORT_MONTHS[date.getMonth()] ?? 'jan';
  const year = String(date.getFullYear()).slice(-2);
  return `${month} ${year}`;
}

export function renderCuratedCollectionBody(
  overview: string,
  items: readonly CuratedPostItem[],
  conclusion: string,
): string {
  const lines: string[] = [overview.trim(), ''];
  items.forEach((item, index) => {
    const handle = item.author ? (item.author.startsWith('@') ? item.author : `@${item.author}`) : null;
    const likesTag = item.likes !== null ? ` (${item.likes} likes)` : '';
    const header = handle
      ? `${index + 1}. **${handle}**${likesTag} — ${item.url}`
      : `${index + 1}. ${item.url}${likesTag}`;
    lines.push(header);
    lines.push(`   ${item.intro.trim()}`);
    lines.push('');
  });
  lines.push(conclusion.trim());
  return lines.join('\n').trimEnd();
}

/**
 * Hands Step 2 Grok search JSON to the LLM and builds a curated collection of
 * X post links with short intros (e.g. "Top posts of Gemini 4 Neon in nov 26").
 */
export async function writeTopicArticle(
  llm: LlmClient,
  opts: WriteTopicArticleOptions,
): Promise<WrittenTopicArticle> {
  if (opts.candidates.length === 0) {
    throw new PipelineTemplateError('ARTICLE_NO_SOURCES', 'writeTopicArticle requires at least one candidate.', {
      ...opts.context,
    });
  }

  const targetTitle = `Top posts of ${opts.topic} in ${opts.period}`;
  const schema = z
    .object({
      title: z.string().trim().min(8).max(160),
      overview: z.string().trim().min(10).max(500),
      items: z
        .array(
          z
            .object({
              url: z.string().trim().min(1),
              author: z.string().trim().min(1).nullable().optional(),
              likes: z.number().int().nonnegative().nullable().optional(),
              intro: z.string().trim().min(10).max(400),
            })
            .strict(),
        )
        .min(1)
        .max(opts.maxItems),
      conclusion: z.string().trim().min(10).max(500),
    })
    .strict();

  const payload = {
    topic: opts.topic,
    searchKeywords: opts.searchKeywords,
    period: opts.period,
    targetTitle,
    language: opts.language,
    maxItems: opts.maxItems,
    searchResults: opts.searchJson,
  };

  const refSection = formatBackgroundKnowledge({
    aaRankingMarkdown: opts.aaRankingMarkdown,
    personalAgentDefinition: opts.personalAgentDefinition,
    personalAgentMarkdown: opts.personalAgentMarkdown,
  });

  const response = await chatJson(
    llm,
    {
      messages: [
        {
          role: 'system',
          content:
            'You curate a concise collection of X (Twitter) links with short intros for a trending topic. ' +
            'Reply with JSON only: {"title":"...","overview":"...","items":[{"url":"...","author":"...","likes":123,"intro":"..."}],"conclusion":"..."}. ' +
            `The title must follow the pattern "${targetTitle}". ` +
            'Keep "overview" to 1-2 short sentences. ' +
            `Select up to ${opts.maxItems} relevant posts from searchResults.candidates, keeping only posts genuinely related to "${opts.topic}". ` +
            'For each item, use the exact post "url" from searchResults.candidates and write a crisp 1-2 sentence "intro" describing what the post is about. ' +
            'End with a required "conclusion" (1-2 concise sentences summarizing the main takeaway across the selected posts). ' +
            `Do not invent URLs, handles, or facts not in the input. Write in ${opts.language}.` +
            refSection,
        },
        { role: 'user', content: JSON.stringify(payload) },
      ],
      maxTokens: opts.maxTokens,
      context: opts.context,
    },
    schema,
    opts.sink,
  );

  const byKey = new Map<string, GrokPostCandidate>();
  for (const candidate of opts.candidates) {
    byKey.set(`status:${candidate.id}`, candidate);
    byKey.set(extractLinkKey(candidate.url), candidate);
  }

  const seenKeys = new Set<string>();
  const unknownUrls: string[] = [];
  const items: CuratedPostItem[] = [];
  const sourceIds: string[] = [];

  for (const rawItem of response.items) {
    const key = extractLinkKey(rawItem.url);
    const matched = byKey.get(key);
    if (!matched) {
      unknownUrls.push(rawItem.url);
      continue;
    }
    if (seenKeys.has(matched.id)) continue;
    seenKeys.add(matched.id);
    sourceIds.push(matched.id);
    items.push({
      url: matched.url,
      author: rawItem.author ?? matched.author ?? null,
      likes: rawItem.likes ?? matched.likes ?? null,
      intro: rawItem.intro,
    });
  }

  if (unknownUrls.length > 0 || items.length === 0) {
    throw new PipelineTemplateError(
      'ARTICLE_SOURCE_IDS_INVALID',
      'Curated items must reference valid post URLs from the search results.',
      { ...opts.context, unknownUrls },
    );
  }

  const body = renderCuratedCollectionBody(response.overview, items, response.conclusion);
  assertLanguage(`${response.title}\n${body}`, opts.language, opts.context);

  return {
    title: response.title,
    overview: response.overview,
    items,
    conclusion: response.conclusion,
    body,
    topic: opts.topic,
    searchKeywords: opts.searchKeywords,
    period: opts.period,
    language: opts.language,
    sourceIds,
    sourceUrls: items.map((item) => item.url),
  };
}
