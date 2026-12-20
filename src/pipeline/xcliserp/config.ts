import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { ConfigError } from '../../lib/errors.js';

const positiveInt = z.number().int().positive();

export const xcliserpConfigSchema = z
  .object({
    storage: z.object({ root: z.string().min(1) }).strict(),
    search: z
      .object({
        queries: z.array(z.string().min(1)).min(1),
        mode: z.enum(['latest', 'top']),
        tool: z.enum(['x_keyword_search', 'x_search']),
        maxResultsPerQuery: positiveInt,
        excludeSeenPosts: z.boolean(),
      })
      .strict(),
    grok: z
      .object({
        binary: z.string().min(1),
        model: z.string().min(1).nullable(),
        maxTurns: positiveInt,
        timeoutMs: positiveInt,
        noMemory: z.boolean(),
        customPromptTemplate: z.string().min(1).nullable(),
      })
      .strict(),
    read: z
      .object({
        endpointMode: z.enum(['status', 'thread', 'conversation']),
        providers: z.array(z.enum(['fxtwitter', 'vxtwitter', 'oembed', 'jina'])).min(1),
        timeoutMs: positiveInt,
        maxRetries: z.number().int().min(0),
        retryBaseDelayMs: z.number().int().min(0),
        concurrency: positiveInt,
        failOnAllFailed: z.boolean(),
      })
      .strict(),
    logging: z
      .object({
        saveRawPayloads: z.boolean(),
      })
      .strict(),
  })
  .strict()
  .superRefine((config, ctx) => {
    const trimmedQueries = config.search.queries.map((query) => query.trim());
    trimmedQueries.forEach((query, index) => {
      if (query === '') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['search', 'queries', index],
          message: 'query must not be empty',
        });
      }
    });

    const seenQueries = new Set<string>();
    trimmedQueries.forEach((query, index) => {
      if (seenQueries.has(query)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['search', 'queries', index],
          message: `duplicate query "${query}"`,
        });
      }
      seenQueries.add(query);
    });

    const seenProviders = new Set<string>();
    config.read.providers.forEach((provider, index) => {
      if (seenProviders.has(provider)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['read', 'providers', index],
          message: `duplicate provider "${provider}"`,
        });
      }
      seenProviders.add(provider);
    });
  });

export type XcliserpConfig = z.infer<typeof xcliserpConfigSchema>;

export interface XcliserpCliOverrides {
  queries?: string[];
  mode?: string;
  endpointMode?: string;
  maxResultsPerQuery?: number;
}

export interface AppliedXcliserpOverrides {
  config: XcliserpConfig;
  recorded: Record<string, unknown>;
}

/**
 * Applies CLI overrides to the parsed xcliserp config, then validates with the
 * same strict schema. Overrides are recorded verbatim in run.json.
 */
export function applyOverrides(config: XcliserpConfig, overrides: XcliserpCliOverrides): AppliedXcliserpOverrides {
  const next = structuredClone(config) as Record<string, unknown>;
  const recorded: Record<string, unknown> = {};
  const search = next.search as Record<string, unknown>;
  const read = next.read as Record<string, unknown>;

  if (overrides.queries !== undefined) {
    const trimmed = overrides.queries.map((query) => query.trim());
    search.queries = trimmed;
    recorded.queries = trimmed;
  }
  if (overrides.mode !== undefined) {
    search.mode = overrides.mode;
    recorded.mode = overrides.mode;
  }
  if (overrides.maxResultsPerQuery !== undefined) {
    search.maxResultsPerQuery = overrides.maxResultsPerQuery;
    recorded.maxResultsPerQuery = overrides.maxResultsPerQuery;
  }
  if (overrides.endpointMode !== undefined) {
    read.endpointMode = overrides.endpointMode;
    recorded.endpointMode = overrides.endpointMode;
  }

  const result = xcliserpConfigSchema.safeParse(next);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    throw new ConfigError(
      'CONFIG_INVALID',
      `Invalid overrides: ${issues.map((issue) => `${issue.path || '<root>'}: ${issue.message}`).join('; ')}`,
      { issues, overrides: recorded },
    );
  }
  return { config: result.data, recorded };
}

function resolvePathIfRelative(value: string, baseDir: string): string {
  return isAbsolute(value) ? value : resolve(baseDir, value);
}

function resolveBinaryPath(value: string, baseDir: string): string {
  if (isAbsolute(value)) return value;
  if (value.includes('/') || value.includes('\\')) return resolve(baseDir, value);
  return value;
}

/**
 * Resolves configured paths against the config file's directory while keeping
 * bare command names (like "grok") intact for PATH resolution.
 */
export function resolveConfigPaths(config: XcliserpConfig, baseDir: string): XcliserpConfig {
  return {
    ...config,
    storage: { root: resolvePathIfRelative(config.storage.root, baseDir) },
    grok: {
      ...config.grok,
      binary: resolveBinaryPath(config.grok.binary, baseDir),
    },
  };
}
