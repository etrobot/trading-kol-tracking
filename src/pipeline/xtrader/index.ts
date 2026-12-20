import { registerPipeline } from '../core/registry.js';
import type { PipelineDefinition } from '../core/types.js';
import { xtraderConfigSchema, type XtraderConfig } from './config.js';
import type { XtraderDeps } from './deps.js';
import { finalizeXtrader, xtraderStages, type XtraderState } from './stages.js';

export const xtraderPipeline: PipelineDefinition<XtraderConfig, XtraderDeps, XtraderState> = {
  id: 'xtrader',
  configSchema: xtraderConfigSchema,
  stages: xtraderStages,
  finalize: finalizeXtrader,
};

registerPipeline(xtraderPipeline);
