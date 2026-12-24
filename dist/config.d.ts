/**
 * Resolving `platinum()`'s options against the environment.
 */
import type { SandboxSpec } from "@platinum-dev/sdk";
/** The hosted Platinum API. */
export declare const DEFAULT_BASE_URL = "https://api.platinum.dev";
/** Debian with Python, bash and apt-get. It has no git, so `create` installs it. */
export declare const DEFAULT_TEMPLATE = "pt-base";
/** The hard lifetime of a sandbox, after which Platinum deletes it. */
export declare const DEFAULT_TTL_SECONDS: number;
/** Platinum's bounds on `ttl_seconds`. */
export declare const MIN_TTL_SECONDS = 60;
export declare const MAX_TTL_SECONDS: number;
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
/** Fails unless `ttl` is a whole number of seconds Platinum accepts. */
export declare const checkTtl: (ttl: number, source: string) => number;
/** Checks the options that need no environment, when the provider is made. */
export declare const checkOptions: (options: ConfigOptions | undefined) => void;
/**
 * Options win over the environment: `PLATINUM_API_KEY`, `PLATINUM_BASE_URL`,
 * `PLATINUM_TEMPLATE` and `PLATINUM_TTL_SECONDS`. Error messages name a
 * missing key, never a value.
 */
export declare const resolveConfig: (options: ConfigOptions | undefined, env?: NodeJS.ProcessEnv) => ResolvedConfig;
