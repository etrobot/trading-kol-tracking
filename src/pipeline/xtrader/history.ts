import { z } from 'zod';
import { PipelineStore } from '../../lib/storage/pipeline-store.js';
import { normalizePostLink } from '../../module/topics/pick.js';
import { toUsedPostKey } from '../../module/xtrader/select.js';

export const usedPostRecordSchema = z
  .object({
    id: z.string().min(1),
    url: z.string().min(1),
    usedAt: z.string().min(1),
  })
  .strict();

export const usedPostsSchema = z
  .object({
    posts: z.array(usedPostRecordSchema),
  })
  .strict();

export type UsedPostRecord = z.infer<typeof usedPostRecordSchema>;
export type UsedPostsStoreData = z.infer<typeof usedPostsSchema>;

const NAMESPACE = 'history';
const KEY = 'used-posts';

export function openUsedPostsStore(storageRoot: string, pipelineId: string): PipelineStore {
  return new PipelineStore(storageRoot, pipelineId);
}

export async function readUsedPosts(store: PipelineStore): Promise<UsedPostRecord[]> {
  const value = await store.readJson(NAMESPACE, KEY, usedPostsSchema);
  return value?.posts ?? [];
}

/**
 * Persists a newly used trade-bot post only after the rival article and
 * flowchart succeed, deduplicated by normalized post ID/URL key.
 */
export async function recordUsedPosts(
  store: PipelineStore,
  entries: readonly { id: string; url: string; usedAt: string }[],
): Promise<UsedPostRecord[]> {
  const existing = await readUsedPosts(store);
  const seenKeys = new Set<string>();
  for (const item of existing) {
    seenKeys.add(toUsedPostKey(item.id));
    seenKeys.add(toUsedPostKey(item.url));
  }

  const combined = [...existing];
  const added: UsedPostRecord[] = [];

  for (const entry of entries) {
    const normalizedUrl = normalizePostLink(entry.url);
    const idKey = toUsedPostKey(entry.id);
    const urlKey = toUsedPostKey(normalizedUrl);
    if (seenKeys.has(idKey) || seenKeys.has(urlKey)) continue;
    seenKeys.add(idKey);
    seenKeys.add(urlKey);
    const record: UsedPostRecord = {
      id: entry.id.trim(),
      url: normalizedUrl || entry.url.trim(),
      usedAt: entry.usedAt,
    };
    combined.push(record);
    added.push(record);
  }

  await store.writeJson(NAMESPACE, KEY, { posts: combined } satisfies UsedPostsStoreData);
  return added;
}
