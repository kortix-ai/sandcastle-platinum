/**
 * Resolving `platinum()`'s options against the environment.
 */

import type { SandboxSpec } from "@platinum-dev/sdk";

/** The hosted Platinum API. */
export const DEFAULT_BASE_URL = "https://api.platinum.dev";

/** Debian with Python, bash and apt-get. It has no git, so `create` installs it. */
export const DEFAULT_TEMPLATE = "pt-base";

/** The hard lifetime of a sandbox, after which Platinum deletes it. */
export const DEFAULT_TTL_SECONDS = 60 * 60;

/** Platinum's bounds on `ttl_seconds`. */
export const MIN_TTL_SECONDS = 60;
export const MAX_TTL_SECONDS = 24 * 60 * 60;

/** What `create` needs, once the options and the environment are merged. */
export interface ResolvedConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly template: string | undefined;
  readonly image: SandboxSpec["image"] | undefined;
  readonly ttlSeconds: number;
}

/** The connection and lifetime options `resolveConfig` reads. */
export interface ConfigOptions {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly template?: string;
  readonly image?: SandboxSpec["image"];
  readonly ttlSeconds?: number;
}

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === "" ? undefined : value.trim();

/** Fails unless `ttl` is a whole number of seconds Platinum accepts. */
export const checkTtl = (ttl: number, source: string): number => {
  if (!Number.isInteger(ttl) || ttl < MIN_TTL_SECONDS || ttl > MAX_TTL_SECONDS) {
    throw new Error(
      `platinum(): ${source} must be a whole number of seconds from ${MIN_TTL_SECONDS} to ${MAX_TTL_SECONDS}, got ${String(ttl)}`,
    );
  }
  return ttl;
};

/** Checks the options that need no environment, when the provider is made. */
export const checkOptions = (options: ConfigOptions | undefined): void => {
  if (options?.ttlSeconds !== undefined) {
    checkTtl(options.ttlSeconds, "ttlSeconds");
  }
  if (nonEmpty(options?.template) !== undefined && options?.image !== undefined) {
    throw new Error("platinum(): pass `template` or `image`, not both");
  }
};

/**
 * Options win over the environment: `PLATINUM_API_KEY`, `PLATINUM_BASE_URL`,
 * `PLATINUM_TEMPLATE` and `PLATINUM_TTL_SECONDS`. Error messages name a
 * missing key, never a value.
 */
export const resolveConfig = (
  options: ConfigOptions | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedConfig => {
  checkOptions(options);
  const apiKey = nonEmpty(options?.apiKey) ?? nonEmpty(env.PLATINUM_API_KEY);
  if (apiKey === undefined) {
    throw new Error(
      "platinum(): no API key. Set PLATINUM_API_KEY in the host environment, or pass `apiKey`",
    );
  }
  const baseUrl = (
    nonEmpty(options?.baseUrl) ??
    nonEmpty(env.PLATINUM_BASE_URL) ??
    DEFAULT_BASE_URL
  ).replace(/\/+$/u, "");
  try {
    new URL(baseUrl);
  } catch {
    throw new Error(`platinum(): the base URL is not a URL: ${baseUrl}`);
  }
  const image = options?.image;
  const template =
    image === undefined
      ? (nonEmpty(options?.template) ??
        nonEmpty(env.PLATINUM_TEMPLATE) ??
        DEFAULT_TEMPLATE)
      : undefined;
  const envTtl = nonEmpty(env.PLATINUM_TTL_SECONDS);
  const ttlSeconds =
    options?.ttlSeconds ??
    (envTtl === undefined
      ? DEFAULT_TTL_SECONDS
      : checkTtl(Number(envTtl), "PLATINUM_TTL_SECONDS"));
  return { apiKey, baseUrl, template, image, ttlSeconds };
};
