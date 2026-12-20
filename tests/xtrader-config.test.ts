import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { readJsonConfig } from '../src/lib/config/load.js';
import { ConfigError } from '../src/lib/errors.js';
import { applyOverrides, resolveConfigPaths, xtraderConfigSchema } from '../src/pipeline/xtrader/config.js';

const committedConfigPath = resolve('config/xtrader.json');

describe('xtrader config', () => {
  it('loads the committed config with latest trade bot search (fav > 49) and docs/xtrader.md ref', async () => {
    const config = await readJsonConfig(committedConfigPath, xtraderConfigSchema);
    assert.equal(config.reference.file, '../docs/xtrader.md');
    assert.equal(config.search.mode, 'latest');
    assert.equal(config.search.minLikes, 50);
    assert.ok(config.search.queries[0]?.includes('trade bot'));
    assert.ok(config.search.queries[0]?.includes('min_faves:50'));
    assert.equal(config.read.enabled, true);
    assert.equal(config.read.endpointMode, 'thread');
    assert.deepEqual(config.read.providers, ['fxtwitter', 'vxtwitter', 'oembed', 'jina']);
    assert.equal(config.llm.baseUrlEnv, 'LLM_BASE_URL');
    assert.equal(config.llm.apiKeyEnv, 'LLM_API_KEY');
    assert.equal(config.llm.modelEnv, 'LLM_MODEL');
    assert.equal(config.article.language, 'zh');
    assert.equal(config.flowchart.renderPng, true);
    assert.equal(config.flowchart.theme, 'mission-control');
    assert.equal(config.history.pipelineId, 'xtrader');
  });

  it('applies and records CLI overrides, then revalidates', async () => {
    const base = await readJsonConfig(committedConfigPath, xtraderConfigSchema);
    const { config, recorded } = applyOverrides(base, {
      queries: ['"trade bot" min_faves:100'],
      mode: 'top',
      endpointMode: 'status',
      maxResultsPerQuery: 8,
      language: 'en',
    });

    assert.deepEqual(config.search.queries, ['"trade bot" min_faves:100']);
    assert.equal(config.search.mode, 'top');
    assert.equal(config.read.endpointMode, 'status');
    assert.equal(config.search.maxResultsPerQuery, 8);
    assert.equal(config.article.language, 'en');
    assert.deepEqual(recorded, {
      queries: ['"trade bot" min_faves:100'],
      mode: 'top',
      endpointMode: 'status',
      maxResultsPerQuery: 8,
      language: 'en',
    });
  });

  it('rejects duplicate queries, duplicate providers, inverted article bounds, and unsafe history keys', async () => {
    const base = await readJsonConfig(committedConfigPath, xtraderConfigSchema);

    assert.throws(
      () => applyOverrides(base, { queries: ['"trade bot" min_faves:50', '"trade bot" min_faves:50'] }),
      (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_INVALID',
    );
    assert.throws(
      () => applyOverrides(base, { language: 'fr' }),
      (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_INVALID',
    );

    const dupProvider = xtraderConfigSchema.safeParse({
      ...base,
      read: { ...base.read, providers: ['fxtwitter', 'fxtwitter'] },
    });
    assert.equal(dupProvider.success, false);

    const invertedBounds = xtraderConfigSchema.safeParse({
      ...base,
      article: { ...base.article, minChars: 5000, maxChars: 1000 },
    });
    assert.equal(invertedBounds.success, false);

    const badHistory = xtraderConfigSchema.safeParse({
      ...base,
      history: { pipelineId: '../escape' },
    });
    assert.equal(badHistory.success, false);

    const unknownKey = xtraderConfigSchema.safeParse({
      ...base,
      unexpected: true,
    });
    assert.equal(unknownKey.success, false);
  });

  it('resolves relative paths against config dir while preserving bare command names', async () => {
    const base = await readJsonConfig(committedConfigPath, xtraderConfigSchema);
    const resolved = resolveConfigPaths(base, '/workspace/project/config');

    assert.equal(resolved.storage.root, join('/workspace/project', 'data'));
    assert.equal(resolved.reference.file, join('/workspace/project', 'docs', 'xtrader.md'));
    assert.equal(resolved.grok.binary, 'grok');
    assert.equal(resolved.flowchart.sipsBinary, 'sips');

    const withRelativeBin = resolveConfigPaths(
      { ...base, grok: { ...base.grok, binary: './bin/grok' } },
      '/workspace/project/config',
    );
    assert.equal(withRelativeBin.grok.binary, '/workspace/project/config/bin/grok');
  });
});
