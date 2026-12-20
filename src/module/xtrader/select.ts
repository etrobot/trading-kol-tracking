import { extractLinkKey, normalizePostLink } from '../topics/pick.js';
import type { GrokPostCandidate } from '../x/grok-search.js';

export interface CandidateFilterResult {
  unused: GrokPostCandidate[];
  skippedUsed: GrokPostCandidate[];
  skippedLowLikes: GrokPostCandidate[];
}

/** Converts a post ID or X URL into a stable deduplication key. */
export function toUsedPostKey(idOrUrl: string): string {
  const trimmed = idOrUrl.trim();
  if (/^\d+$/.test(trimmed)) return `status:${trimmed}`;
  return extractLinkKey(trimmed);
}

/**
 * Filters Grok search candidates to keep only unused posts meeting the minimum
 * likes threshold (candidates with unknown `likes: null` are retained so
 * post-read can verify exact metrics when available).
 */
export function filterUnusedTradeBotCandidates(
  candidates: readonly GrokPostCandidate[],
  usedEntries: readonly string[],
  minLikes: number,
): CandidateFilterResult {
  const usedKeys = new Set(usedEntries.map(toUsedPostKey));
  const seenKeys = new Set<string>();
  const unused: GrokPostCandidate[] = [];
  const skippedUsed: GrokPostCandidate[] = [];
  const skippedLowLikes: GrokPostCandidate[] = [];

  for (const candidate of candidates) {
    const idKey = `status:${candidate.id}`;
    const urlKey = extractLinkKey(normalizePostLink(candidate.url));
    if (seenKeys.has(idKey) || seenKeys.has(urlKey)) continue;
    seenKeys.add(idKey);
    seenKeys.add(urlKey);

    if (usedKeys.has(idKey) || usedKeys.has(urlKey)) {
      skippedUsed.push(candidate);
      continue;
    }

    if (candidate.likes !== null && candidate.likes < minLikes) {
      skippedLowLikes.push(candidate);
      continue;
    }

    unused.push(candidate);
  }

  return { unused, skippedUsed, skippedLowLikes };
}
