import { ConfigError, ProcessError } from '../../lib/errors.js';
import { resolveExecutable } from '../../lib/process/exec.js';
import { searchWithGrok } from '../../module/x/grok-search.js';
import { readPostsBatch, type ReadEndpoints } from '../../module/x/post-read.js';
import type { XcliserpConfig } from './config.js';

/**
 * External capabilities required by the xcliserp pipeline, injectable for tests.
 */
export interface XcliserpDeps {
  /** Network-free checks: verifies grok binary availability. */
  preflight(): Promise<void>;
  searchWithGrok: typeof searchWithGrok;
  readPostsBatch: typeof readPostsBatch;
  endpoints?: ReadEndpoints;
}

export function createRealDeps(config: XcliserpConfig): XcliserpDeps {
  return {
    async preflight() {
      try {
        await resolveExecutable(config.grok.binary, 'grok.binary');
      } catch (err) {
        if (err instanceof ProcessError) {
          throw new ConfigError('CONFIG_INVALID', err.message, err.context, { cause: err });
        }
        throw err;
      }
    },
    searchWithGrok,
    readPostsBatch,
  };
}
