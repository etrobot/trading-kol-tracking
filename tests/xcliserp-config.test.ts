import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { readJsonConfig } from '../src/lib/config/load.js';
import { ConfigError } from '../src/lib/errors.js';
import { applyOverrides, resolveConfigPaths, xcliserpConfigSchema } from '../src/pipeline/xcliserp/config.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/tmp.js';

after(async () => {
  await cleanupTmpDirs();
});

async function loadCommittedConfig() {
  return readJsonConfig(join(process.cwd(), 'config', 'xcliserp.json'), xcliserpConfigSchema);
}

describe('xcliserp config', () => {
  it('loads the committed config with expected defaults', async () => {
    const config = await loadCommittedConfig();
    assert.equal(config.storage.root, '../data');
    assert.equal(config.search.mode, 'latest');
    assert.equal(config.search.tool, 'x_keyword_search');
    assert.equal(config.search.maxResultsPerQuery, 10);
    assert.equal(config.search.excludeSeenPosts, false);
    assert.equal(config.grok.binary, 'grok');
    assert.equal(config.read.endpointMode, 'status');
    assert.deepEqual(config.read.providers, ['fxtwitter', 'vxtwitter', 'oembed', 'jina']);
  });

  it('applies and records CLI overrides, then revalidates', async () => {
    const config = await loadCommittedConfig();
    const { config: applied, recorded } = applyOverrides(config, {
      queries: [' url:x.com/i/article min_faves:1000 ', 'lang:en agentic'],
      mode: 'top',
      endpointMode: 'thread',
      maxResultsPerQuery: 5,
    });
    assert.deepEqual(applied.search.queries, ['url:x.com/i/article min_faves:1000', 'lang:en agentic']);
    assert.equal(applied.search.mode, 'top');
    assert.equal(applied.read.endpointMode, 'thread');
    assert.equal(applied.search.maxResultsPerQuery, 5);
    assert.deepEqual(recorded, {
      queries: ['url:x.com/i/article min_faves:1000', 'lang:en agentic'],
      mode: 'top',
      maxResultsPerQuery: 5,
      endpointMode: 'thread',
    });
  });

  it('rejects invalid overrides and duplicate queries or providers', async () => {
    const config = await loadCommittedConfig();
    assert.throws(
      () => applyOverrides(config, { mode: 'recent' }),
      (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_INVALID',
    );
    assert.throws(
      () => applyOverrides(config, { endpointMode: 'replies' }),
      (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_INVALID',
    );
    assert.throws(() => applyOverrides(config, { queries: ['a', 'a'] }), /duplicate query/);
    assert.throws(() => applyOverrides(config, { queries: ['   '] }), /query must not be empty/);

    const duplicateProviders = structuredClone(config) as Record<string, unknown>;
    (duplicateProviders.read as Record<string, unknown>).providers = ['fxtwitter', 'fxtwitter'];
    assert.throws(() => xcliserpConfigSchema.parse(duplicateProviders), /duplicate provider/);
  });

  it('rejects unknown keys', async () => {
    const config = await loadCommittedConfig();
    const withTypo = { ...structuredClone(config), extraKey: true } as Record<string, unknown>;
    assert.throws(() => xcliserpConfigSchema.parse(withTypo), /Unrecognized key/);
  });

  it('resolves relative paths while preserving bare command names', async () => {
    const config = await loadCommittedConfig();
    const dir = await makeTmpDir('xcliserp-config');

    const resolvedBare = resolveConfigPaths(config, dir);
    assert.equal(resolvedBare.storage.root, resolve(dir, '..', 'data'));
    assert.equal(resolvedBare.grok.binary, 'grok');

    const withRelativeBin = { ...config, grok: { ...config.grok, binary: './bin/grok' } };
    const resolvedRel = resolveConfigPaths(withRelativeBin, dir);
    assert.equal(resolvedRel.grok.binary, resolve(dir, './bin/grok'));
  });
});
