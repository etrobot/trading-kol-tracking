import { z } from 'zod';
import { chatJson } from '../../lib/llm/json.js';
import type { ChatContext, LlmClient } from '../../lib/llm/types.js';
import { formatBackgroundKnowledge } from '../models/markdown-table.js';
import type { GrokPostCandidate } from '../x/grok-search.js';

export interface ViralTopicCandidate {
  topic: string;
  searchKeywords: string;
  reason: string;
  links: string[];
}

export interface PickViralTopicsOptions {
  searchJson: unknown;
  topCount: number;
  maxTokens: number;
  context: ChatContext;
  aaRankingMarkdown?: string;
  personalAgentDefinition?: string;
  personalAgentMarkdown?: string;
  sink?: (raw: string) => Promise<string>;
}

export interface EvaluatedTopic {
  rank: number;
  topic: string;
  searchKeywords: string;
  reason: string;
  links: string[];
  usedLinks: string[];
  unusedLinks: string[];
  ignoredLinks: string[];
  usedCount: number;
  unusedCount: number;
  eligible: boolean;
}

export interface TopicSelectionResult {
  evaluations: EvaluatedTopic[];
  selectedTopic: EvaluatedTopic | null;
}

const STATUS_PATH_REGEX = /\/(i\/web|i|[A-Za-z0-9_]{1,15})\/status\/(\d+)/i;
const ARTICLE_PATH_REGEX = /\/i\/article\/(\d+)/i;

/**
 * Normalizes X/Twitter post URLs to canonical https://x.com/... form without
 * query parameters, fragments, or trailing slashes.
 */
export function normalizePostLink(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed === '') return '';
  try {
    const parsed = new URL(trimmed);
    let host = parsed.hostname.toLowerCase();
    if (
      host === 'twitter.com' ||
      host === 'www.twitter.com' ||
      host === 'mobile.twitter.com' ||
      host === 'www.x.com' ||
      host === 'mobile.x.com'
    ) {
      host = 'x.com';
    }
    const statusMatch = STATUS_PATH_REGEX.exec(parsed.pathname);
    if (host === 'x.com' && statusMatch?.[2]) {
      const rawHandle = statusMatch[1] ?? 'i';
      const handle = rawHandle.toLowerCase() === 'i/web' || rawHandle.toLowerCase() === 'i' ? 'i' : rawHandle;
      return `https://x.com/${handle}/status/${statusMatch[2]}`;
    }
    const articleMatch = ARTICLE_PATH_REGEX.exec(parsed.pathname);
    if (host === 'x.com' && articleMatch?.[1]) {
      return `https://x.com/i/article/${articleMatch[1]}`;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol.toLowerCase()}//${host}${cleanPath}`;
  } catch {
    return trimmed;
  }
}

/**
 * Produces a stable deduplication key so twitter.com, x.com/i/status, and
 * x.com/<user>/status URLs for the same post compare equal.
 */
export function extractLinkKey(rawUrl: string): string {
  const normalized = normalizePostLink(rawUrl);
  const statusMatch = STATUS_PATH_REGEX.exec(normalized);
  if (statusMatch?.[2]) return `status:${statusMatch[2]}`;
  const articleMatch = ARTICLE_PATH_REGEX.exec(normalized);
  if (articleMatch?.[1]) return `article:${articleMatch[1]}`;
  return normalized.toLowerCase();
}

/**
 * Hands the Step 1 Grok search JSON directly to the LLM and validates the top N
 * viral topics along with their associated post links.
 */
export async function pickViralTopics(
  llm: LlmClient,
  opts: PickViralTopicsOptions,
): Promise<ViralTopicCandidate[]> {
  const schema = z
    .object({
      topics: z
        .array(
          z
            .object({
              topic: z.string().trim().min(1).max(120),
              searchKeywords: z.string().trim().min(1).max(120),
              reason: z.string().trim().min(1).max(600),
              links: z.array(z.string().trim().min(1)).min(1),
            })
            .strict(),
        )
        .min(1)
        .max(opts.topCount),
    })
    .strict();

  const payloadText = typeof opts.searchJson === 'string' ? opts.searchJson : JSON.stringify(opts.searchJson);
  const refSection = formatBackgroundKnowledge({
    aaRankingMarkdown: opts.aaRankingMarkdown,
    personalAgentDefinition: opts.personalAgentDefinition,
    personalAgentMarkdown: opts.personalAgentMarkdown,
  });

  const parsed = await chatJson(
    llm,
    {
      messages: [
        {
          role: 'system',
          content:
            'You analyze a JSON payload of hot X (Twitter) search results (URLs, authors, likes, summaries). ' +
            `Pick the top ${opts.topCount} viral topics (or fewer if fewer distinct topics exist), ranked from most viral to least. ` +
            'Prefer viral themes or topics covered by multiple posts (2 or more posts) whenever related posts exist in the dataset, rather than single-post topics. ' +
            'Group related posts under concise, clear topic names (2-5 words, e.g. "Gemini 4 Neon", "AI Coding Agents") and provide ' +
            'clean "searchKeywords" (2-4 plain words suitable for X search without quotes or search operators like lang: or min_faves:). ' +
            'For each topic, list all matching post URLs verbatim from the input JSON in "links". ' +
            'Reply with JSON only matching {"topics":[{"topic":"...","searchKeywords":"...","reason":"...","links":["https://x.com/.../status/..."]}]}.' +
            refSection,
        },
        { role: 'user', content: payloadText },
      ],
      maxTokens: opts.maxTokens,
      context: opts.context,
    },
    schema,
    opts.sink,
  );

  return parsed.topics;
}

/**
 * Compares each topic's links against previously used links, counts used/unused
 * links per topic, and picks the least-used eligible topic (requiring unusedCount >= minUnusedLinks).
 */
export function selectLeastUsedTopic(
  topics: readonly ViralTopicCandidate[],
  usedLinks: readonly string[],
  opts: { minUnusedLinks: number; step1Candidates?: readonly GrokPostCandidate[] },
): TopicSelectionResult {
  const usedKeys = new Set(usedLinks.map(extractLinkKey));

  const candidateByKey = new Map<string, string>();
  if (opts.step1Candidates) {
    for (const candidate of opts.step1Candidates) {
      const canonical = normalizePostLink(candidate.url);
      candidateByKey.set(`status:${candidate.id}`, canonical);
      candidateByKey.set(extractLinkKey(canonical), canonical);
    }
  }

  const evaluations: EvaluatedTopic[] = topics.map((topic, index) => {
    const seenTopicKeys = new Set<string>();
    const validLinks: string[] = [];
    const ignoredLinks: string[] = [];

    for (const rawLink of topic.links) {
      const key = extractLinkKey(rawLink);
      let canonical = normalizePostLink(rawLink);
      if (opts.step1Candidates && opts.step1Candidates.length > 0) {
        const resolved = candidateByKey.get(key);
        if (!resolved) {
          ignoredLinks.push(rawLink);
          continue;
        }
        canonical = resolved;
      }
      const canonicalKey = extractLinkKey(canonical);
      if (seenTopicKeys.has(canonicalKey)) continue;
      seenTopicKeys.add(canonicalKey);
      validLinks.push(canonical);
    }

    const topicUsed: string[] = [];
    const topicUnused: string[] = [];
    for (const link of validLinks) {
      if (usedKeys.has(extractLinkKey(link))) {
        topicUsed.push(link);
      } else {
        topicUnused.push(link);
      }
    }

    return {
      rank: index + 1,
      topic: topic.topic,
      searchKeywords: topic.searchKeywords,
      reason: topic.reason,
      links: validLinks,
      usedLinks: topicUsed,
      unusedLinks: topicUnused,
      ignoredLinks,
      usedCount: topicUsed.length,
      unusedCount: topicUnused.length,
      eligible: topicUnused.length >= opts.minUnusedLinks,
    };
  });

  const eligible = evaluations.filter((entry) => entry.eligible);
  if (eligible.length === 0) {
    return { evaluations, selectedTopic: null };
  }

  const sorted = [...eligible].sort((a, b) => {
    if (a.usedCount !== b.usedCount) return a.usedCount - b.usedCount;
    if (b.unusedCount !== a.unusedCount) return b.unusedCount - a.unusedCount;
    return a.rank - b.rank;
  });

  return { evaluations, selectedTopic: sorted[0] ?? null };
}
