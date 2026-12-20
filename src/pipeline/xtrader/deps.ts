import { readFile } from 'node:fs/promises';
import { ConfigError, PipelineTemplateError, ProcessError } from '../../lib/errors.js';
import { resolveEnvProfile } from '../../lib/llm/config.js';
import { createOpenAiCompatibleClient } from '../../lib/llm/openai-compatible.js';
import type { LlmClient } from '../../lib/llm/types.js';
import type { JsonlLogger } from '../../lib/log/jsonl-logger.js';
import { resolveExecutable } from '../../lib/process/exec.js';
import { searchWithGrok } from '../../module/x/grok-search.js';
import { readPostWithFallback, type ReadEndpoints } from '../../module/x/post-read.js';
import { renderFlowchartArtifacts } from '../../module/xtrader/flowchart.js';
import type { XtraderConfig } from './config.js';

/**
 * External capabilities required by the xtrader pipeline, injectable for tests.
 */
export interface XtraderDeps {
  /** Network-free checks: verifies grok/sips binaries, reference file, and .env LLM credentials. */
  preflight(): Promise<void>;
  readReference(filePath: string): Promise<string>;
  searchWithGrok: typeof searchWithGrok;
  readPostWithFallback: typeof readPostWithFallback;
  createLlm(logger: JsonlLogger): LlmClient;
  renderFlowchart: typeof renderFlowchartArtifacts;
  endpoints?: ReadEndpoints;
  now?: () => Date;
}

export async function readReferenceDocument(filePath: string): Promise<string> {
  let content: string;
  try {
    content = await readFile(filePath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'CONFIG_NOT_FOUND' : 'CONFIG_READ_FAILED';
    throw new ConfigError(code, `Cannot read xtrader reference document at ${filePath}.`, { path: filePath }, { cause: err });
  }
  const trimmed = content.trim();
  if (trimmed === '') {
    throw new PipelineTemplateError(
      'XTRADER_REFERENCE_EMPTY',
      `Reference document at ${filePath} is empty. Populate docs/xtrader.md before running xtrader.`,
      { path: filePath },
    );
  }
  return trimmed;
}

export function createRealDeps(config: XtraderConfig): XtraderDeps {
  return {
    async preflight() {
      try {
        await resolveExecutable(config.grok.binary, 'grok.binary');
        if (config.flowchart.renderPng) {
          await resolveExecutable(config.flowchart.sipsBinary, 'flowchart.sipsBinary');
        }
      } catch (err) {
        if (err instanceof ProcessError) {
          throw new ConfigError('CONFIG_INVALID', err.message, err.context, { cause: err });
        }
        throw err;
      }
      await readReferenceDocument(config.reference.file);
      resolveEnvProfile(config.llm, 'xtrader');
    },
    readReference: readReferenceDocument,
    searchWithGrok,
    readPostWithFallback,
    createLlm: (logger) => createOpenAiCompatibleClient(resolveEnvProfile(config.llm, 'xtrader'), logger),
    renderFlowchart: renderFlowchartArtifacts,
  };
}
