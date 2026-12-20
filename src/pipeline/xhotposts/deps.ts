import { requireEnv } from '../../lib/config/load.js';
import { ConfigError, ProcessError } from '../../lib/errors.js';
import { createOpenAiImageClient, type ImageClient } from '../../lib/image/openai-images.js';
import { resolveEnvImageProfile, resolveEnvProfile } from '../../lib/llm/config.js';
import { createOpenAiCompatibleClient } from '../../lib/llm/openai-compatible.js';
import type { LlmClient } from '../../lib/llm/types.js';
import type { JsonlLogger } from '../../lib/log/jsonl-logger.js';
import { resolveExecutable } from '../../lib/process/exec.js';
import { generateAndSplitTitleImage } from '../../module/image/title-image.js';
import { fetchAaRankingBoard } from '../../module/models/aa-ranking.js';
import { fetchPersonalAgentRankingBoard } from '../../module/models/personal-agent-ranking.js';
import { searchWithGrok } from '../../module/x/grok-search.js';
import type { XhotpostsConfig } from './config.js';

/**
 * External capabilities required by the xhotposts pipeline, injectable for tests.
 */
export interface XhotpostsDeps {
  /** Network-free checks: verifies grok/curl/ffmpeg/sips binaries and env credentials. */
  preflight(): Promise<void>;
  searchWithGrok: typeof searchWithGrok;
  fetchAaRanking: typeof fetchAaRankingBoard;
  fetchPersonalAgentRanking: typeof fetchPersonalAgentRankingBoard;
  createLlm(logger: JsonlLogger): LlmClient;
  createImage(logger: JsonlLogger): ImageClient;
  generateTitleImage: typeof generateAndSplitTitleImage;
  now?: () => Date;
}

export function createRealDeps(config: XhotpostsConfig): XhotpostsDeps {
  return {
    async preflight() {
      try {
        await resolveExecutable(config.grok.binary, 'grok.binary');
        if (config.aa.enabled) {
          await resolveExecutable(config.aa.curlBinary, 'aa.curlBinary');
        }
        if (config.personalAgents.enabled) {
          await resolveExecutable(config.personalAgents.curlBinary, 'personalAgents.curlBinary');
        }
        if (config.titleImage.enabled) {
          await resolveExecutable(config.titleImage.curlBinary, 'titleImage.curlBinary');
          await resolveExecutable(config.titleImage.sipsBinary, 'titleImage.sipsBinary');
          await resolveExecutable(config.titleImage.ffmpegBinary, 'titleImage.ffmpegBinary');
        }
      } catch (err) {
        if (err instanceof ProcessError) {
          throw new ConfigError('CONFIG_INVALID', err.message, err.context, { cause: err });
        }
        throw err;
      }
      resolveEnvProfile(config.llm, 'xhotposts');
      if (config.aa.enabled) {
        requireEnv(config.aa.apiKeyEnv);
      }
      if (config.personalAgents.enabled) {
        requireEnv(config.personalAgents.apiKeyEnv);
      }
      if (config.titleImage.enabled) {
        requireEnv(config.titleImage.apiKeyEnv);
        resolveEnvImageProfile(config.titleImage.image, 'xhotposts titleImage');
      }
    },
    searchWithGrok,
    fetchAaRanking: fetchAaRankingBoard,
    fetchPersonalAgentRanking: fetchPersonalAgentRankingBoard,
    createLlm: (logger) => createOpenAiCompatibleClient(resolveEnvProfile(config.llm, 'xhotposts'), logger),
    createImage: (logger) =>
      createOpenAiImageClient(resolveEnvImageProfile(config.titleImage.image, 'xhotposts titleImage'), logger),
    generateTitleImage: generateAndSplitTitleImage,
  };
}
