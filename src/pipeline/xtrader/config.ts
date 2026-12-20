import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { ConfigError } from '../../lib/errors.js';
import { assertSafeKey } from '../../lib/ids.js';
import { envLlmProfileSchema } from '../../lib/llm/config.js';

const positiveInt = z.number().int().positive();
const nonNegativeInt = z.number().int().min(0);

const providerSchema = z.enum(['fxtwitter', 'vxtwitter', 'oembed', 'jina']);

export const xtraderConfigSchema = z
  .object({
    storage: z.object({ root: z.string().min(1) }).strict(),
    reference: z
      .object({
        file: z.string().min(1),
      })
      .strict(),
    search: z
      .object({
        queries: z.array(z.string().min(1)).min(1),
        mode: z.enum(['latest', 'top']),
        tool: z.enum(['x_keyword_search', 'x_search']),
        maxResultsPerQuery: positiveInt,
        minLikes: nonNegativeInt,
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
        enabled: z.boolean(),
        endpointMode: z.enum(['status', 'thread', 'conversation']),
        providers: z.array(providerSchema).min(1),
        timeoutMs: positiveInt,
        maxRetries: nonNegativeInt,
        retryBaseDelayMs: nonNegativeInt,
        fallbackToGrokSummary: z.boolean(),
      })
      .strict(),
    llm: envLlmProfileSchema,
    analysis: z
      .object({
        maxTokens: positiveInt,
      })
      .strict(),
    article: z
      .object({
        language: z.enum(['en', 'zh']),
        minChars: positiveInt,
        maxChars: positiveInt,
        maxTokens: positiveInt,
      })
      .strict(),
    flowchart: z
      .object({
        renderPng: z.boolean(),
        sipsBinary: z.string().min(1),
        timeoutMs: positiveInt,
        theme: z.literal('mission-control'),
      })
      .strict(),
    history: z
      .object({
        pipelineId: z.string().min(1),
      })
      .strict(),
    logging: z
      .object({
        saveRawPayloads: z.boolean(),
        saveLlmTranscripts: z.boolean(),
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

    if (config.article.minChars > config.article.maxChars) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['article', 'minChars'],
        message: 'article.minChars must be <= article.maxChars',
      });
    }

    try {
      assertSafeKey(config.history.pipelineId);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['history', 'pipelineId'],
        message: `history.pipelineId "${config.history.pipelineId}" must be a safe path segment`,
      });
    }
  });

export type XtraderConfig = z.infer<typeof xtraderConfigSchema>;

export interface XtraderCliOverrides {
  queries?: string[];
  mode?: string;
  endpointMode?: string;
  maxResultsPerQuery?: number;
  language?: string;
}

export interface AppliedXtraderOverrides {
  config: XtraderConfig;
  recorded: Record<string, unknown>;
}

/**
 * Applies CLI overrides to the parsed xtrader config, then validates with the
 * same strict schema. Overrides are recorded verbatim in run.json.
 */
export function applyOverrides(
  config: XtraderConfig,
  overrides: XtraderCliOverrides,
): AppliedXtraderOverrides {
  const next = structuredClone(config) as Record<string, unknown>;
  const recorded: Record<string, unknown> = {};
  const search = next.search as Record<string, unknown>;
  const read = next.read as Record<string, unknown>;
  const article = next.article as Record<string, unknown>;

  if (overrides.queries !== undefined) {
    const trimmed = overrides.queries.map((query) => query.trim());
    search.queries = trimmed;
    recorded.queries = trimmed;
  }
  if (overrides.mode !== undefined) {
    search.mode = overrides.mode;
    recorded.mode = overrides.mode;
  }
  if (overrides.endpointMode !== undefined) {
    read.endpointMode = overrides.endpointMode;
    recorded.endpointMode = overrides.endpointMode;
  }
  if (overrides.maxResultsPerQuery !== undefined) {
    search.maxResultsPerQuery = overrides.maxResultsPerQuery;
    recorded.maxResultsPerQuery = overrides.maxResultsPerQuery;
  }
  if (overrides.language !== undefined) {
    article.language = overrides.language;
    recorded.language = overrides.language;
  }

  const result = xtraderConfigSchema.safeParse(next);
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
 * bare command names (like "grok" and "sips") intact for PATH resolution.
 */
export function resolveConfigPaths(config: XtraderConfig, baseDir: string): XtraderConfig {
  return {
    ...config,
    storage: { root: resolvePathIfRelative(config.storage.root, baseDir) },
    reference: { file: resolvePathIfRelative(config.reference.file, baseDir) },
    grok: {
      ...config.grok,
      binary: resolveBinaryPath(config.grok.binary, baseDir),
    },
    flowchart: {
      ...config.flowchart,
      sipsBinary: resolveBinaryPath(config.flowchart.sipsBinary, baseDir),
    },
  };
}
