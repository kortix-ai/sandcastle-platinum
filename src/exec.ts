/**
 * The handle's `exec`: each command is a Platinum managed process, so its
 * output streams live, it has no request-length limit, its stdin is a real
 * pipe, and an abort can kill its whole process tree.
 */

import { randomUUID } from "node:crypto";
import type { ExecResult, IsolatedSandboxHandle } from "@ai-hero/sandcastle";
import type { ProcessHandle, Sandbox } from "@platinum-dev/sdk";
import { BoundedTail } from "./boundedTail.js";

export type ExecOptions = NonNullable<Parameters<IsolatedSandboxHandle["exec"]>[1]>;

/** The API takes at most 1 MiB of stdin per call; stay under it. */
const STDIN_CHUNK_BYTES = 1024 * 1024 - 4096;

/** The env var that marks every process one exec starts, for the abort sweep. */
export const MARKER = "SANDCASTLE_EXEC_ID";

/** What `exec` needs from the provider. */
export interface ExecContext {
  readonly sandbox: Sandbox;
  readonly worktreePath: string;
  readonly maxTail: number;
}

/** Collects one command's output: line callbacks and bounded tails when streamed, whole strings otherwise. */
const collector = (onLine: ((line: string) => void) | undefined, maxTail: number) => {
  if (onLine === undefined) {
    let stdout = "";
    let stderr = "";
    return {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
      finish: (exitCode: number): ExecResult => ({ stdout, stderr, exitCode }),
    };
  }
  const stdoutTail = new BoundedTail(maxTail, "\n");
  const stderrTail = new BoundedTail(maxTail, "");
  let partial = "";
  return {
    stdout: (text: string) => {
      const lines = (partial + text).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        stdoutTail.push(line);
        onLine(line);
      }
    },
    stderr: (text: string) => {
      stderrTail.push(text);
    },
    finish: (exitCode: number): ExecResult => {
      if (partial !== "") {
        stdoutTail.push(partial);
        onLine(partial);
        partial = "";
      }
      return { stdout: stdoutTail.toString(), stderr: stderrTail.toString(), exitCode };
    },
  };
};

/** True for the answers that mean the process has already exited. */
const isGone = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }
  const { status, code } = error as { status?: number; code?: string };
  return status === 404 || status === 409 || code === "process_not_running";
};

/** Sends `stdin` in chunks the API accepts, then closes it; with no stdin, just closes it. */
const deliverStdin = async (proc: ProcessHandle, stdin: string | undefined): Promise<void> => {
  const bytes = new TextEncoder().encode(stdin ?? "");
  if (bytes.byteLength === 0) {
    await proc.closeStdin();
    return;
  }
  for (let at = 0; at < bytes.byteLength; at += STDIN_CHUNK_BYTES) {
    const end = Math.min(at + STDIN_CHUNK_BYTES, bytes.byteLength);
    await proc.stdin(bytes.subarray(at, end), { close: end === bytes.byteLength });
  }
};

/**
 * Kills every process whose env carries `id`, for those that left the
 * command's process group (a `setsid` daemon, say). Commands run as root, so
 * one pass over /proc sees them all; it repeats while it still finds one.
 */
export const sweepScript = (id: string): string =>
  [
    "cd /proc || exit 0",
    "n=0",
    'while [ "$n" -lt 20 ]; do',
    "  found=",
    "  for p in [0-9]*; do",
    `    if tr '\\0' '\\n' < "$p/environ" 2>/dev/null | grep -qx '${MARKER}=${id}'; then`,
    '      kill -9 "$p" 2>/dev/null && found=1',
    "    fi",
    "  done",
    '  [ -n "$found" ] || break',
    "  n=$((n + 1))",
    "done",
  ].join("\n");

/** SIGKILLs the command's process group, then sweeps up anything that left it. */
const killTree = async (ctx: ExecContext, proc: ProcessHandle, id: string): Promise<void> => {
  await proc.kill().catch(() => undefined);
  await ctx.sandbox.exec(["sh", "-c", sweepScript(id)]).catch(() => undefined);
};

/** Reads the stream to its `exit` event, or to `stop`. */
const readToExit = async (
  proc: ProcessHandle,
  out: ReturnType<typeof collector>,
  stop: AbortSignal,
): Promise<number | undefined> => {
  for await (const event of proc.stream({ signal: stop })) {
    if (event.type === "stdout") {
      out.stdout(event.text);
    } else if (event.type === "stderr") {
      out.stderr(event.text);
    } else if (event.type === "exit") {
      return event.exit_code;
    }
  }
  return undefined;
};

/** Runs one command to its end, or until `signal` aborts. */
const runCommand = async (
  ctx: ExecContext,
  command: string,
  opts: ExecOptions,
): Promise<ExecResult> => {
  const { signal } = opts;
  signal?.throwIfAborted();
  const id = randomUUID();
  const proc = await ctx.sandbox.process.start({
    cmd: ["sh", "-c", command],
    cwd: opts.cwd ?? ctx.worktreePath,
    env: { [MARKER]: id },
  });
  const out = collector(opts.onLine, ctx.maxTail);
  const stopStream = new AbortController();
  let stdinError: unknown;
  const stdinDone = deliverStdin(proc, opts.stdin).catch((error: unknown) => {
    if (!isGone(error)) {
      stdinError = error;
      stopStream.abort();
    }
  });
  const exited = readToExit(proc, out, stopStream.signal);

  const unlisten = new AbortController();
  const aborted =
    signal === undefined
      ? undefined
      : new Promise<"aborted">((resolve) => {
          if (signal.aborted) {
            resolve("aborted");
          } else {
            signal.addEventListener("abort", () => resolve("aborted"), {
              once: true,
              signal: unlisten.signal,
            });
          }
        });
  try {
    const first = await (aborted === undefined ? exited : Promise.race([exited, aborted]));
    if (first === "aborted" || stdinError !== undefined) {
      stopStream.abort();
      exited.catch(() => undefined);
      await killTree(ctx, proc, id);
      if (first === "aborted" && signal !== undefined) {
        signal.throwIfAborted();
      }
      throw stdinError;
    }
    await stdinDone;
    if (first === undefined) {
      throw new Error(`platinum(): the output stream ended before the command exited: ${command}`);
    }
    return out.finish(first);
  } finally {
    unlisten.abort();
    stopStream.abort();
  }
};

/** The handle's `exec`, bound to one sandbox and its worktree. */
export const makeExec =
  (ctx: ExecContext) =>
  async (command: string, opts?: ExecOptions): Promise<ExecResult> =>
    runCommand(ctx, command, opts ?? {});
