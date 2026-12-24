/**
 * Live proof against a real Platinum API, with no model calls.
 *
 *   PLATINUM_API_KEY=... [PLATINUM_BASE_URL=...] npx tsx examples/live-proof.ts [report.json]
 *
 * With PROOF_IMAGE=node-git it uses a Node 22 + git image (built on first
 * use, then cached) instead of the default template, pt-base.
 *
 * 1. Sandcastle's run() with platinum() and a scripted agent: the repo goes
 *    in, the agent's exec streams lines and reads the prompt on stdin, its
 *    commit comes back to the host branch, and the sandbox is deleted.
 * 2. The handle on its own: exec (streamed), copyIn (a directory and a
 *    file), copyFileOut (bytes checked by SHA-256) and close(), then a GET
 *    for the sandbox, which must answer 404.
 *
 * It times each step and prints no secret: the key is read from the
 * environment and never logged.
 */

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIsolatedSandboxProvider, run } from "@ai-hero/sandcastle";
import type { IsolatedCreateOptions, IsolatedSandboxHandle, IsolatedSandboxProvider } from "@ai-hero/sandcastle";
import { Platinum, Template } from "@platinum-dev/sdk";
import { platinum, resolveConfig, scriptedAgent } from "../src/index.js";
import type { PlatinumOptions } from "../src/index.js";

type RuntimeProvider = IsolatedSandboxProvider & {
  create(options: IsolatedCreateOptions): Promise<IsolatedSandboxHandle>;
};

const now = () => performance.now();
const ms = (from: number) => Math.round(now() - from);
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;

/** Wraps a provider so every handle call is timed into `log`. */
const timed = (inner: IsolatedSandboxProvider, log: { op: string; ms: number; detail?: string }[], ids: string[]) =>
  createIsolatedSandboxProvider({
    name: inner.name,
    env: inner.env,
    create: async (options) => {
      let t = now();
      const handle = await (inner as RuntimeProvider).create(options);
      log.push({ op: "create", ms: ms(t) });
      if (handle.sandboxId !== undefined) {
        ids.push(handle.sandboxId);
      }
      return {
        worktreePath: handle.worktreePath,
        sandboxId: handle.sandboxId,
        exec: async (command, opts) => {
          t = now();
          const r = await handle.exec(command, opts);
          log.push({ op: "exec", ms: ms(t), detail: command.split("\n")[0]?.slice(0, 60) });
          return r;
        },
        copyIn: async (from, to) => {
          t = now();
          await handle.copyIn(from, to);
          log.push({ op: "copyIn", ms: ms(t) });
        },
        copyFileOut: async (from, to) => {
          t = now();
          await handle.copyFileOut(from, to);
          log.push({ op: "copyFileOut", ms: ms(t) });
        },
        close: async () => {
          t = now();
          await handle.close();
          log.push({ op: "close", ms: ms(t) });
        },
      };
    },
  });

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** GETs the sandbox; Platinum answers 404 once it is deleted. */
const sandboxStatus = async (id: string): Promise<string> => {
  const config = resolveConfig({});
  const client = new Platinum({ token: config.apiKey, apiUrl: config.baseUrl });
  try {
    const state = await client.sandboxes.get(id);
    return `still listed (state ${state.state})`;
  } catch (error) {
    const { status, code } = error as { status?: number; code?: string };
    return `${status} ${code}`;
  }
};

const AGENT = [
  "set -e",
  "prompt=$(cat)",
  'echo "agent: got ${#prompt} bytes of prompt on stdin"',
  "sleep 1",
  'echo "agent: writing PLATINUM.md"',
  'printf "%s\\n" "$prompt" > PLATINUM.md',
  'echo "kernel: $(uname -r), vcpus: $(nproc)" >> PLATINUM.md',
  "sleep 1",
  "git add PLATINUM.md",
  'git commit -q -m "agent: add PLATINUM.md"',
  'echo "agent: committed $(git rev-parse --short HEAD)"',
  'echo "<promise>COMPLETE</promise>"',
].join("\n");

const main = async () => {
  const nodeGit = process.env.PROOF_IMAGE === "node-git";
  const options: PlatinumOptions = nodeGit
    ? { ttlSeconds: 900, image: Template.fromNodeImage("22-bookworm-slim").aptInstall(["git"]), createTimeoutMs: 900_000 }
    : { ttlSeconds: 900 };
  const report: Record<string, unknown> = {
    sandbox: nodeGit ? "image node:22-bookworm-slim + git" : `template ${resolveConfig(options).template}`,
  };
  const work = await mkdtemp(join(tmpdir(), "sandcastle-platinum-proof-"));
  try {
    // 1. run()
    const repo = join(work, "repo");
    await mkdir(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "Proof Bot");
    git(repo, "config", "user.email", "proof@example.com");
    await writeFile(join(repo, "README.md"), "# proof\n");
    git(repo, "add", "README.md");
    git(repo, "commit", "-q", "-m", "init");

    const log: { op: string; ms: number; detail?: string }[] = [];
    const ids: string[] = [];
    const lines: { at: number; text: string }[] = [];
    let agentStart = 0;
    const t0 = now();
    const result = await run({
      agent: scriptedAgent(AGENT),
      sandbox: timed(platinum(options), log, ids),
      cwd: repo,
      prompt: "Write this prompt into PLATINUM.md and commit it.",
      logging: {
        type: "file",
        path: join(work, "run.log"),
        onAgentStreamEvent: (event) => {
          if (event.type === "text") {
            if (agentStart === 0) {
              agentStart = now();
            }
            for (const text of event.message.split("\n").filter(Boolean)) {
              lines.push({ at: ms(agentStart), text });
            }
          }
        },
      },
    });
    const runMs = ms(t0);
    const agentExec = log.find((e) => e.detail?.startsWith("sh -c"));
    report.run = {
      totalMs: runMs,
      completionSignal: result.completionSignal,
      commits: result.commits.length,
      hostBranchHead: git(repo, "log", "-1", "--format=%s", "main"),
      platinumMd: git(repo, "show", "main:PLATINUM.md").split("\n"),
      streamedLines: lines,
      createMs: log.find((e) => e.op === "create")?.ms,
      agentExecMs: agentExec?.ms,
      execCalls: log.filter((e) => e.op === "exec").length,
      execMedianMs: median(log.filter((e) => e.op === "exec" && e !== agentExec).map((e) => e.ms)),
      copyInCalls: log.filter((e) => e.op === "copyIn").map((e) => e.ms),
      copyFileOutCalls: log.filter((e) => e.op === "copyFileOut").map((e) => e.ms),
      closeMs: log.find((e) => e.op === "close")?.ms,
      afterClose: ids[0] === undefined ? "no id" : await sandboxStatus(ids[0]),
    };

    // 2. The handle on its own.
    let t = now();
    const handle = await (platinum(options) as RuntimeProvider).create({ env: { GREETING: "hello" } });
    const createMs = ms(t);
    const direct: Record<string, unknown> = { createMs, worktreePath: handle.worktreePath };
    try {
      const streamed: { at: number; line: string }[] = [];
      t = now();
      const r = await handle.exec('for i in 1 2 3; do echo "tick $i $GREETING"; sleep 0.5; done; echo oops >&2; exit 3', {
        onLine: (line) => streamed.push({ at: ms(t), line }),
      });
      direct.exec = { ms: ms(t), streamed, exitCode: r.exitCode, stderr: r.stderr };

      const rtts: number[] = [];
      for (let i = 0; i < 10; i += 1) {
        t = now();
        await handle.exec("true");
        rtts.push(ms(t));
      }
      direct.execTrueMedianMs = median(rtts);

      const host = join(work, "host");
      await mkdir(join(host, "dir", "nested"), { recursive: true });
      for (let i = 0; i < 50; i += 1) {
        await writeFile(join(host, "dir", "nested", `f${i}.txt`), `file ${i}\n`);
      }
      await writeFile(join(host, "dir", "run.sh"), "#!/bin/sh\necho script-ran\n");
      await chmod(join(host, "dir", "run.sh"), 0o755);
      const blob = randomBytes(8 * 1024 * 1024);
      await writeFile(join(host, "blob.bin"), blob);

      t = now();
      await handle.copyIn(join(host, "dir"), `${handle.worktreePath}/dir`);
      const copyInDirMs = ms(t);
      t = now();
      await handle.copyIn(join(host, "blob.bin"), `${handle.worktreePath}/blob.bin`);
      const copyInFileMs = ms(t);
      const check = await handle.exec("ls dir/nested | wc -l; ./dir/run.sh; sha256sum blob.bin | cut -c1-64; head -c 4194304 /dev/urandom > made.bin");
      t = now();
      await handle.copyFileOut(`${handle.worktreePath}/blob.bin`, join(host, "back", "blob.bin"));
      const copyFileOutMs = ms(t);
      await handle.copyFileOut(`${handle.worktreePath}/made.bin`, join(host, "back", "made.bin"));
      const remoteMade = (await handle.exec("sha256sum made.bin | cut -c1-64")).stdout.trim();
      const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
      const [files, ran, remoteBlob] = check.stdout.trim().split("\n");
      direct.copyIn = {
        dirMs: copyInDirMs,
        dirFiles: Number(files),
        scriptRan: ran === "script-ran",
        fileMs: copyInFileMs,
        fileBytes: blob.length,
        fileShaMatches: remoteBlob === sha(blob),
      };
      direct.copyFileOut = {
        ms: copyFileOutMs,
        bytes: blob.length,
        roundTripShaMatches: sha(await readFile(join(host, "back", "blob.bin"))) === sha(blob),
        sandboxMadeFileShaMatches: sha(await readFile(join(host, "back", "made.bin"))) === remoteMade,
      };
    } finally {
      t = now();
      await handle.close();
      direct.closeMs = ms(t);
      direct.afterClose = handle.sandboxId === undefined ? "no id" : await sandboxStatus(handle.sandboxId);
    }
    report.handle = direct;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  const out = process.argv[2];
  if (out !== undefined) {
    await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
  }
  console.log(JSON.stringify(report, null, 2));
};

await main();
