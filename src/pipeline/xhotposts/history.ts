import { z } from 'zod';
import { PipelineStore } from '../../lib/storage/pipeline-store.js';
import { extractLinkKey, normalizePostLink } from '../../module/topics/pick.js';

export const usedLinksSchema = z
  .object({
    links: z.array(z.string().min(1)),
  })
  .strict();

export type UsedLinks = z.infer<typeof usedLinksSchema>;

const NAMESPACE = 'history';
const KEY = 'used-links';

export function openUsedLinksStore(storageRoot: string, pipelineId: string): PipelineStore {
  return new PipelineStore(storageRoot, pipelineId);
}

export async function readUsedLinks(store: PipelineStore): Promise<string[]> {
  const value = await store.readJson(NAMESPACE, KEY, usedLinksSchema);
  return value?.links ?? [];
}

/**
 * Persists newly used links only after the final article succeeds, deduplicated
 * by normalized status/URL key. Returns the newly added canonical links.
 */
export async function recordUsedLinks(store: PipelineStore, rawLinks: readonly string[]): Promise<string[]> {
  const existing = await readUsedLinks(store);
  const seenKeys = new Set(existing.map(extractLinkKey));
  const combined = [...existing];
  const added: string[] = [];

  for (const rawLink of rawLinks) {
    const normalized = normalizePostLink(rawLink);
    if (normalized === '') continue;
    const key = extractLinkKey(normalized);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    combined.push(normalized);
    added.push(normalized);
  }

  await store.writeJson(NAMESPACE, KEY, { links: combined } satisfies UsedLinks);
  return added;
}
