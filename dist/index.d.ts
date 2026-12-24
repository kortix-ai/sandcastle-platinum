/**
 * A Sandcastle isolated sandbox provider for Platinum: each run gets its own
 * Cloud Hypervisor microVM, made from a template, and deleted on close.
 */
import type { IsolatedSandboxProvider } from "@ai-hero/sandcastle";
import type { SandboxSpec } from "@platinum-dev/sdk";
export { DEFAULT_BASE_URL, DEFAULT_TEMPLATE, DEFAULT_TTL_SECONDS, resolveConfig, } from "./config.js";
/** The options of `platinum()`. Every one is optional. */
export interface PlatinumOptions {
    /** API key. Default: `PLATINUM_API_KEY` from the host environment. Never logged. */
    readonly apiKey?: string;
    /** API base URL. Default: `PLATINUM_BASE_URL`, else `https://api.platinum.dev`. */
    readonly baseUrl?: string;
    /** Template name or id. Default: `PLATINUM_TEMPLATE`, else `pt-base`. */
    readonly template?: string;
    /** An inline image (a `Template` builder or an image spec) instead of `template`. Built once, then cached. */
    readonly image?: SandboxSpec["image"];
    /** Hard lifetime in seconds (60 to 86400), after which Platinum deletes the sandbox even if `close()` never ran. Default: `PLATINUM_TTL_SECONDS`, else 3600. */
    readonly ttlSeconds?: number;
    /** Region to place the sandbox in. Default: the template's. */
    readonly region?: string;
    /** vCPUs, memory and disk. Default: the template's. */
    readonly cpu?: number;
    readonly ramMb?: number;
    readonly diskGb?: number;
    /** Env vars for the sandbox, merged at launch with the agent provider's env. */
    readonly env?: Record<string, string>;
    /** Tags stored on the sandbox, for your own listing. `created_by: "sandcastle-platinum"` is always added. */
    readonly metadata?: Record<string, string>;
    /** Install git with apt-get or apk when the image has none. Sandcastle needs git in the sandbox. Default: true. */
    readonly installGit?: boolean;
    /** How long to wait for the sandbox to be running, in ms. Default: 120000. */
    readonly createTimeoutMs?: number;
    /** How many characters of each output stream a streamed `exec` keeps for its result. Default: 64 KiB. */
    readonly maxOutputTailChars?: number;
}
/**
 * Returns an isolated sandbox provider that runs the agent in a Platinum
 * microVM. Pass it as `sandbox` to `run()` or `createSandbox()`.
 */
export declare const platinum: (options?: PlatinumOptions) => IsolatedSandboxProvider;
export { scriptedAgent } from "./scriptedAgent.js";
/** The SDK's image builder, for the `image` option. */
export { Template } from "@platinum-dev/sdk";
