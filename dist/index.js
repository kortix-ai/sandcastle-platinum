/**
 * A Sandcastle isolated sandbox provider for Platinum: each run gets its own
 * Cloud Hypervisor microVM, made from a template, and deleted on close.
 */
import { randomUUID } from "node:crypto";
import { createIsolatedSandboxProvider } from "@ai-hero/sandcastle";
import { Platinum } from "@platinum-dev/sdk";
import { MAX_TAIL_CHARS } from "./boundedTail.js";
import { checkOptions, resolveConfig } from "./config.js";
import { makeExec } from "./exec.js";
import { makeCopyFileOut, makeCopyIn } from "./files.js";
export { DEFAULT_BASE_URL, DEFAULT_TEMPLATE, DEFAULT_TTL_SECONDS, resolveConfig, } from "./config.js";
/** Makes the worktree, installs git if asked and missing, and prints the worktree and temp dir. */
const setupScript = (installGit) => [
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
const deleteSandbox = async (sandbox) => {
    try {
        await sandbox.delete();
    }
    catch (error) {
        if (error.status !== 404) {
            throw error;
        }
    }
};
/**
 * Returns an isolated sandbox provider that runs the agent in a Platinum
 * microVM. Pass it as `sandbox` to `run()` or `createSandbox()`.
 */
export const platinum = (options = {}) => {
    checkOptions(options);
    const maxTail = options.maxOutputTailChars ?? MAX_TAIL_CHARS;
    return createIsolatedSandboxProvider({
        name: "platinum",
        env: options.env,
        create: async (createOptions) => {
            const config = resolveConfig(options);
            const client = new Platinum({ token: config.apiKey, apiUrl: config.baseUrl });
            const spec = {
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
            let worktreePath;
            let sandboxTmpdir;
            try {
                const setup = await makeExec({ sandbox, worktreePath: "/", maxTail })(setupScript(options.installGit ?? true));
                const lines = setup.stdout.trim().split("\n");
                if (setup.exitCode !== 0 || lines.length < 2) {
                    throw new Error(`platinum(): sandbox setup failed (exit ${setup.exitCode}): ${(setup.stderr || setup.stdout).trim()}`);
                }
                worktreePath = lines[lines.length - 2] ?? "";
                sandboxTmpdir = lines[lines.length - 1] ?? "/tmp";
            }
            catch (error) {
                await deleteSandbox(sandbox).catch(() => undefined);
                throw error;
            }
            const exec = makeExec({ sandbox, worktreePath, maxTail });
            const files = { sandbox, sandboxTmpdir, run: (command) => exec(command) };
            let closing;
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
