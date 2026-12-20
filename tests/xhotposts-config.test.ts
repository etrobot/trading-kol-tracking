import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { readJsonConfig } from '../src/lib/config/load.js';
import { ConfigError } from '../src/lib/errors.js';
import { applyOverrides, resolveConfigPaths, xhotpostsConfigSchema } from '../src/pipeline/xhotposts/config.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/tmp.js';

after(async () => {
  await cleanupTmpDirs();
});

async function loadCommittedConfig() {
  return readJsonConfig(join(process.cwd(), 'config', 'xhotposts.json'), xhotpostsConfigSchema);
}

describe('xhotposts config', () => {
  it('loads the committed config with expected defaults and no FxTwitter read config', async () => {
    const config = await loadCommittedConfig();
    assert.equal(config.storage.root, '../data');
    assert.equal(config.search.mode, 'latest');
    assert.equal(config.search.tool, 'x_keyword_search');
    assert.equal(config.search.maxResultsPerQuery, 10);
    assert.equal(config.topicSearch.queryTemplate, 'url:x.com/i/article {{topic}} lang:en min_faves:100');
    assert.equal(config.topicSearch.mode, 'latest');
    assert.equal(config.topicSearch.fallbackToStep1Candidates, true);
    assert.equal(config.llm.baseUrlEnv, 'LLM_BASE_URL');
    assert.equal(config.llm.apiKeyEnv, 'LLM_API_KEY');
    assert.equal(config.llm.modelEnv, 'LLM_MODEL');
    assert.equal(config.aa.enabled, true);
    assert.equal(config.aa.apiKeyEnv, 'AA_KEY');
    assert.equal(config.aa.curlBinary, 'curl');
    assert.equal(config.aa.endpoint, 'https://artificialanalysis.ai/api/v2/language/models');
    assert.equal(config.aa.freeFallbackEndpoint, 'https://artificialanalysis.ai/api/v2/language/models/free');
    assert.equal(config.aa.topModels, 40);
    assert.equal(config.personalAgents.enabled, true);
    assert.equal(config.personalAgents.apiKeyEnv, 'SUPA_AGENT_KEY');
    assert.equal(config.personalAgents.curlBinary, 'curl');
    assert.equal(
      config.personalAgents.endpoint,
      'https://supa-agent.xyz/api/ranking?format=csv&fields=name,company,x_product,x_authors,source_code,runtime_architecture,llm_models',
    );
    assert.equal(config.personalAgents.maxEntries, 500);
    assert.ok(config.personalAgents.definition.includes('persistent cloud VM'));
    assert.equal(config.topics.topCount, 3);
    assert.equal(config.topics.minUnusedLinks, 2);
    assert.equal(config.article.language, 'en');
    assert.equal(config.article.maxItems, 10);
    assert.equal(config.titleImage.enabled, true);
    assert.equal(config.titleImage.image.modelEnv, 'IMAGE_MODEL');
    assert.equal(config.titleImage.image.size, '1024x1024');
    assert.equal(
      config.titleImage.logoEndpoint,
      'https://supa-agent.xyz/api/ranking?fields=name,company,logo_url&format=csv',
    );
    assert.equal(config.titleImage.aiLogoBaseUrl, 'https://ailogo.yldm.ai/png/light');
    assert.equal(config.titleImage.apiKeyEnv, 'SUPA_AGENT_KEY');
    assert.equal(config.titleImage.ffmpegBinary, 'ffmpeg');
    assert.equal(config.titleImage.sipsBinary, 'sips');
    assert.equal(config.history.pipelineId, 'xcliserp');
    assert.equal('read' in config, false);
  });

  it('applies and records CLI overrides, then revalidates', async () => {
    const config = await loadCommittedConfig();
    const { config: applied, recorded } = applyOverrides(config, {
      queries: [' url:x.com/i/article min_faves:1000 ', 'lang:en agentic'],
      mode: 'top',
      maxResultsPerQuery: 5,
      language: 'zh',
    });
    assert.deepEqual(applied.search.queries, ['url:x.com/i/article min_faves:1000', 'lang:en agentic']);
    assert.equal(applied.search.mode, 'top');
    assert.equal(applied.search.maxResultsPerQuery, 5);
    assert.equal(applied.article.language, 'zh');
    assert.deepEqual(recorded, {
      queries: ['url:x.com/i/article min_faves:1000', 'lang:en agentic'],
      mode: 'top',
      maxResultsPerQuery: 5,
      language: 'zh',
    });
  });

  it('rejects invalid overrides, placeholders, and unsafe keys', async () => {
    const config = await loadCommittedConfig();
    assert.throws(
      () => applyOverrides(config, { mode: 'recent' }),
      (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_INVALID',
    );
    assert.throws(
      () => applyOverrides(config, { language: 'fr' }),
      (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_INVALID',
    );
    assert.throws(() => applyOverrides(config, { queries: ['a', 'a'] }), /duplicate query/);
    assert.throws(() => applyOverrides(config, { queries: ['   '] }), /query must not be empty/);

    const missingPlaceholder = structuredClone(config);
    missingPlaceholder.topicSearch.queryTemplate = 'url:x.com/i/article lang:en';
    assert.throws(() => xhotpostsConfigSchema.parse(missingPlaceholder), /\{\{topic\}\}/);

    const unsafeHistory = structuredClone(config);
    unsafeHistory.history.pipelineId = '../escape';
    assert.throws(() => xhotpostsConfigSchema.parse(unsafeHistory), /safe path segment/);

    const withExtra = { ...structuredClone(config), read: { endpointMode: 'status' } };
    assert.throws(() => xhotpostsConfigSchema.parse(withExtra), /Unrecognized key/);
  });

  it('resolves relative paths while preserving bare command names', async () => {
    const config = await loadCommittedConfig();
    const dir = await makeTmpDir('xhotposts-config');

    const resolvedBare = resolveConfigPaths(config, dir);
    assert.equal(resolvedBare.storage.root, resolve(dir, '..', 'data'));
    assert.equal(resolvedBare.grok.binary, 'grok');
    assert.equal(resolvedBare.aa.curlBinary, 'curl');
    assert.equal(resolvedBare.personalAgents.curlBinary, 'curl');
    assert.equal(resolvedBare.titleImage.curlBinary, 'curl');
    assert.equal(resolvedBare.titleImage.sipsBinary, 'sips');
    assert.equal(resolvedBare.titleImage.ffmpegBinary, 'ffmpeg');

    const withRelativeBin = {
      ...config,
      grok: { ...config.grok, binary: './bin/grok' },
      aa: { ...config.aa, curlBinary: './bin/curl' },
      personalAgents: { ...config.personalAgents, curlBinary: './bin/curl-pa' },
      titleImage: {
        ...config.titleImage,
        curlBinary: './bin/curl-ti',
        sipsBinary: './bin/sips-ti',
        ffmpegBinary: './bin/ffmpeg-ti',
      },
    };
    const resolvedRel = resolveConfigPaths(withRelativeBin, dir);
    assert.equal(resolvedRel.grok.binary, resolve(dir, './bin/grok'));
    assert.equal(resolvedRel.aa.curlBinary, resolve(dir, './bin/curl'));
    assert.equal(resolvedRel.personalAgents.curlBinary, resolve(dir, './bin/curl-pa'));
    assert.equal(resolvedRel.titleImage.curlBinary, resolve(dir, './bin/curl-ti'));
    assert.equal(resolvedRel.titleImage.sipsBinary, resolve(dir, './bin/sips-ti'));
    assert.equal(resolvedRel.titleImage.ffmpegBinary, resolve(dir, './bin/ffmpeg-ti'));
  });
});
