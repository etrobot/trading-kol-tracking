import { registerPipeline } from '../core/registry.js';
import type { PipelineDefinition } from '../core/types.js';
import { xhotpostsConfigSchema, type XhotpostsConfig } from './config.js';
import type { XhotpostsDeps } from './deps.js';
import { finalizeXhotposts, xhotpostsStages, type XhotpostsState } from './stages.js';

export const xhotpostsPipeline: PipelineDefinition<XhotpostsConfig, XhotpostsDeps, XhotpostsState> = {
  id: 'xhotposts',
  configSchema: xhotpostsConfigSchema,
  stages: xhotpostsStages,
  finalize: finalizeXhotposts,
};

registerPipeline(xhotpostsPipeline);
