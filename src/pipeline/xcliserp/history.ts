import { z } from 'zod';
import type { PipelineStore } from '../../lib/storage/pipeline-store.js';

export const seenPostsSchema = z.object({ ids: z.array(z.string().min(1)) }).strict();
export type SeenPosts = z.infer<typeof seenPostsSchema>;

const NAMESPACE = 'history';
const KEY = 'seen-posts';

export async function readSeenPosts(store: PipelineStore): Promise<string[]> {
  const value = await store.readJson(NAMESPACE, KEY, seenPostsSchema);
  return value?.ids ?? [];
}

/**
 * Records read post IDs only after the post-read stage succeeds, so failed runs
 * never consume discovered candidates.
 */
export async function recordSeenPosts(store: PipelineStore, postIds: readonly string[]): Promise<void> {
  const seen = new Set(await readSeenPosts(store));
  for (const id of postIds) {
    seen.add(id);
  }
  await store.writeJson(NAMESPACE, KEY, { ids: [...seen] } satisfies SeenPosts);
}
