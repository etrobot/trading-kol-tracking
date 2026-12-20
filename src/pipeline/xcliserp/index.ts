import { registerPipeline } from '../core/registry.js';
import type { PipelineDefinition } from '../core/types.js';
import { xcliserpConfigSchema, type XcliserpConfig } from './config.js';
import type { XcliserpDeps } from './deps.js';
import { finalizeXcliserp, xcliserpStages, type XcliserpState } from './stages.js';

export const xcliserpPipeline: PipelineDefinition<XcliserpConfig, XcliserpDeps, XcliserpState> = {
  id: 'xcliserp',
  configSchema: xcliserpConfigSchema,
  stages: xcliserpStages,
  finalize: finalizeXcliserp,
};

registerPipeline(xcliserpPipeline);
