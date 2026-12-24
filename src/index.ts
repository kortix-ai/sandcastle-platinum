/**
 * A Sandcastle isolated sandbox provider for Platinum: each run gets its own
 * Cloud Hypervisor microVM, made from a template, and deleted on close.
 */

import { randomUUID } from "node:crypto";
import { createIsolatedSandboxProvider } from "@ai-hero/sandcastle";
import type {
  IsolatedSandboxHandle,
  IsolatedSandboxProvider,
} from "@ai-hero/sandcastle";
import { Platinum } from "@platinum-dev/sdk";
import type { Sandbox, SandboxSpec } from "@platinum-dev/sdk";
import { MAX_TAIL_CHARS } from "./boundedTail.js";
import { checkOptions, resolveConfig } from "./config.js";
import { makeExec } from "./exec.js";
import { makeCopyFileOut, makeCopyIn } from "./files.js";

export {
  DEFAULT_BASE_URL,
  DEFAULT_TEMPLATE,
  DEFAULT_TTL_SECONDS,
  resolveConfig,
} from "./config.js";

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

/** Makes the worktree, installs git if asked and missing, and prints the worktree and temp dir. */
const setupScript = (installGit: boolean): string =>
  [
    "set -e",
    'mkdir -p "$HOME/workspace"',
    ...(installGit
      ? [
          "if ! command -v git >/dev/null 2>&1; then",
          "  if command -v apt-get >/dev/null 2>&1; then",
          "    export DEBIAN_FRONTEND=noninteractive",
          "    apt-get update -qq >/dev/null",
          "    apt-get install -y -qq --no-install-recommends git >/dev/null",
          "  elif command -v apk >/dev/null 2>&1; then",
          "    apk add --no-cache -q git >/dev/null",
          "  else",
          '    echo "git is missing and there is no apt-get or apk to install it" >&2',
          "    exit 1",
          "  fi",
          "fi",
        ]
      : []),
    'cd "$HOME/workspace"',
    "pwd",
    'echo "${TMPDIR:-/tmp}"',
  ].join("\n");

/** Deletes a sandbox; one that is already gone counts as deleted. */
const deleteSandbox = async (sandbox: Sandbox): Promise<void> => {
  try {
    await sandbox.delete();
  } catch (error) {
    if ((error as { status?: number }).status !== 404) {
      throw error;
    }
  }
};

/**
 * Returns an isolated sandbox provider that runs the agent in a Platinum
 * microVM. Pass it as `sandbox` to `run()` or `createSandbox()`.
 */
export const platinum = (options: PlatinumOptions = {}): IsolatedSandboxProvider => {
  checkOptions(options);
  const maxTail = options.maxOutputTailChars ?? MAX_TAIL_CHARS;
  return createIsolatedSandboxProvider({
    name: "platinum",
    env: options.env,
    create: async (createOptions): Promise<IsolatedSandboxHandle> => {
      const config = resolveConfig(options);
      const client = new Platinum({ token: config.apiKey, apiUrl: config.baseUrl });
      const spec: SandboxSpec = {
        name: `sandcastle-${randomUUID().slice(0, 13)}`,
        ...(config.image === undefined ? { template: config.template } : { image: config.image }),
        ttl_seconds: config.ttlSeconds,
        env: createOptions.env,
        metadata: { ...options.metadata, created_by: "sandcastle-platinum" },
        ...(options.region === undefined ? {} : { region: options.region }),
        ...(options.cpu === undefined ? {} : { cpu: options.cpu }),
        ...(options.ramMb === undefined ? {} : { ram_mb: options.ramMb }),
        ...(options.diskGb === undefined ? {} : { disk_gb: options.diskGb }),
      };
      const sandbox = await client.sandboxes.create(spec, {
        waitForRunning: true,
        waitTimeoutMs: options.createTimeoutMs ?? 120_000,
      });

      // No handle exists yet, so a failed setup must delete the sandbox itself.
      let worktreePath: string;
      let sandboxTmpdir: string;
      try {
        const setup = await makeExec({ sandbox, worktreePath: "/", maxTail })(
          setupScript(options.installGit ?? true),
        );
        const lines = setup.stdout.trim().split("\n");
        if (setup.exitCode !== 0 || lines.length < 2) {
          throw new Error(
            `platinum(): sandbox setup failed (exit ${setup.exitCode}): ${(setup.stderr || setup.stdout).trim()}`,
          );
        }
        worktreePath = lines[lines.length - 2] ?? "";
        sandboxTmpdir = lines[lines.length - 1] ?? "/tmp";
      } catch (error) {
        await deleteSandbox(sandbox).catch(() => undefined);
        throw error;
      }

      const exec = makeExec({ sandbox, worktreePath, maxTail });
      const files = { sandbox, sandboxTmpdir, run: (command: string) => exec(command) };
      let closing: Promise<void> | undefined;
      return {
        worktreePath,
        sandboxId: sandbox.id,
        exec,
        copyIn: makeCopyIn(files),
        copyFileOut: makeCopyFileOut(files),
        close: async () => {
          closing ??= deleteSandbox(sandbox);
          await closing;
        },
      };
    },
  });
};

export { scriptedAgent } from "./scriptedAgent.js";

/** The SDK's image builder, for the `image` option. */
export { Template } from "@platinum-dev/sdk";
