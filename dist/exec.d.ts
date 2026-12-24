/**
 * The handle's `exec`: each command is a Platinum managed process, so its
 * output streams live, it has no request-length limit, its stdin is a real
 * pipe, and an abort can kill its whole process tree.
 */
import type { ExecResult, IsolatedSandboxHandle } from "@ai-hero/sandcastle";
import type { Sandbox } from "@platinum-dev/sdk";
export type ExecOptions = NonNullable<Parameters<IsolatedSandboxHandle["exec"]>[1]>;
/** The env var that marks every process one exec starts, for the abort sweep. */
export declare const MARKER = "SANDCASTLE_EXEC_ID";
/** What `exec` needs from the provider. */
export interface ExecContext {
    readonly sandbox: Sandbox;
    readonly worktreePath: string;
    readonly maxTail: number;
}
/**
 * Kills every process whose env carries `id`, for those that left the
 * command's process group (a `setsid` daemon, say). Commands run as root, so
 * one pass over /proc sees them all; it repeats while it still finds one.
 */
export declare const sweepScript: (id: string) => string;
/** The handle's `exec`, bound to one sandbox and its worktree. */
export declare const makeExec: (ctx: ExecContext) => (command: string, opts?: ExecOptions) => Promise<ExecResult>;
