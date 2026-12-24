import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { IsolatedSandboxHandle } from "@ai-hero/sandcastle";
import { platinum } from "../src/index.js";
import type { PlatinumOptions } from "../src/index.js";
import { startFakeApi } from "./fakePlatinumApi.js";
import type { FakeApi } from "./fakePlatinumApi.js";
import { describeExecAbort } from "./vendor/execAbortSpec.js";
import { runtime } from "./handle.js";

// platinum() runs the published @platinum-dev/sdk against a fake Platinum API
// on localhost (test/fakePlatinumApi.ts). The fake runs each command as a real
// local process whose HOME and TMPDIR sit in a temp folder, so the paths the
// provider reports are real paths on this machine.

const KEY = `pt_test_${randomBytes(6).toString("hex")}`;
let api: FakeApi;
const open: IsolatedSandboxHandle[] = [];

const provider = (options: PlatinumOptions = {}) =>
  platinum({ apiKey: KEY, baseUrl: api.url, ...options });

const create = async (options: PlatinumOptions = {}, env: Record<string, string> = {}) => {
  const handle = await runtime(provider(options)).create({ env });
  open.push(handle);
  return handle;
};

beforeAll(async () => {
  api = await startFakeApi({ apiKey: KEY });
});

afterEach(async () => {
  await Promise.all(open.splice(0).map(async (h) => h.close().catch(() => undefined)));
  api.calls.length = 0;
});

afterAll(async () => {
  await api.close();
});

describe("platinum() on a fake Platinum API", () => {
  it("creates a sandbox from pt-base with a TTL, the env and a bearer key, and deletes it on close()", async () => {
    const handle = await create({}, { FOO: "bar" });

    const creates = api.calls.filter((c) => c.method === "POST" && c.path === "/v1/sandboxes");
    expect(creates).toHaveLength(1);
    expect(creates[0]?.query).toMatchObject({ wait_for_state: "running" });
    expect(creates[0]?.body).toMatchObject({
      template: "pt-base",
      ttl_seconds: 3600,
      env: { FOO: "bar" },
      metadata: { created_by: "sandcastle-platinum" },
    });
    expect(handle.sandboxId).toMatch(/^sbx_/u);
    const root = api.rootOf(handle.sandboxId ?? "");
    expect(handle.worktreePath).toBe(join(root ?? "", "home", "workspace"));
    expect((await stat(handle.worktreePath)).isDirectory()).toBe(true);

    await handle.close();
    await handle.close();
    const deletes = api.calls.filter((c) => c.method === "DELETE" && c.path === `/v1/sandboxes/${handle.sandboxId}`);
    expect(deletes).toHaveLength(1);
    expect(api.sandboxes.get(handle.sandboxId ?? "")?.deleted).toBe(true);
  });

  it("passes template, TTL, size and region from options", async () => {
    await create({ template: "node-git", ttlSeconds: 600, cpu: 2, ramMb: 2048, diskGb: 8, region: "eu-west", metadata: { run: "r1" } });
    const body = api.calls.find((c) => c.path === "/v1/sandboxes")?.body;
    expect(body).toMatchObject({
      template: "node-git",
      ttl_seconds: 600,
      cpu: 2,
      ram_mb: 2048,
      disk_gb: 8,
      region: "eu-west",
      metadata: { run: "r1", created_by: "sandcastle-platinum" },
    });
  });

  it("treats a sandbox that is already gone as closed", async () => {
    const handle = await create();
    await fetch(`${api.url}/v1/sandboxes/${handle.sandboxId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${KEY}` },
    });
    await expect(handle.close()).resolves.toBeUndefined();
  });

  it("deletes the sandbox when setup fails, and quotes the error", async () => {
    const failing = await startFakeApi({ apiKey: KEY, failCommands: /workspace/u });
    try {
      await expect(
        runtime(platinum({ apiKey: KEY, baseUrl: failing.url })).create({ env: {} }),
      ).rejects.toThrow("platinum(): sandbox setup failed (exit 1): forced failure");
      const deletes = failing.calls.filter((c) => c.method === "DELETE");
      expect(deletes).toHaveLength(1);
      expect([...failing.sandboxes.values()].every((s) => s.deleted)).toBe(true);
    } finally {
      await failing.close();
    }
  });

  it("fails with the API's answer on a wrong key, without the key in the message", async () => {
    const error = await runtime(platinum({ apiKey: "pt_wrong_key", baseUrl: api.url }))
      .create({ env: {} })
      .catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/401|unauthorized|invalid api key/iu);
    expect(String(error)).not.toContain("pt_wrong_key");
  });

  it("streams stdout lines live, including a last line with no newline", async () => {
    const handle = await create();
    const lines: { line: string; at: number }[] = [];
    const t0 = Date.now();

    const result = await handle.exec(String.raw`printf 'one\ntwo\n'; sleep 0.4; printf tail`, {
      onLine: (line) => lines.push({ line, at: Date.now() - t0 }),
    });

    expect(lines.map((l) => l.line)).toStrictEqual(["one", "two", "tail"]);
    // "two" arrived before the command slept, not when it exited.
    expect((lines[2]?.at ?? 0) - (lines[1]?.at ?? 0)).toBeGreaterThanOrEqual(250);
    expect(result).toStrictEqual({ stdout: "one\ntwo\ntail", stderr: "", exitCode: 0 });
    const start = api.calls.filter((c) => c.path.endsWith("/processes")).at(-1);
    expect(start?.body).toMatchObject({ cwd: handle.worktreePath });
  });

  it("keeps only a bounded tail of streamed output", async () => {
    const handle = await create({ maxOutputTailChars: 100 });
    let count = 0;
    const result = await handle.exec("i=0; while [ $i -lt 500 ]; do echo line-$i; i=$((i+1)); done", {
      onLine: () => {
        count += 1;
      },
    });
    expect(count).toBe(500);
    expect(result.stdout.length).toBeLessThanOrEqual(100);
    expect(result.stdout.endsWith("line-499")).toBe(true);
  });

  it("pipes stdin and closes it; with no stdin the command reads EOF", async () => {
    const handle = await create();

    const result = await handle.exec("cat; echo done", { stdin: "prompt\n" });
    const empty = await handle.exec("cat | wc -c", { stdin: "" });
    const none = await handle.exec("cat; echo eof");

    expect(result.stdout).toBe("prompt\ndone\n");
    expect(empty.stdout.trim()).toBe("0");
    expect(none.stdout).toBe("eof\n");
  });

  it("sends stdin over 1 MiB in chunks, byte for byte", async () => {
    const handle = await create();
    const big = "x".repeat(3 * 1024 * 1024 + 17);
    api.calls.length = 0;

    const result = await handle.exec("wc -c", { stdin: big });

    expect(result.stdout.trim()).toBe(String(big.length));
    const writes = api.calls.filter((c) => c.path.endsWith("/stdin"));
    expect(writes).toHaveLength(4);
  });

  it("returns a command that never reads its stdin", async () => {
    const handle = await create();
    const result = await handle.exec("echo unread-stdin&& exit 3", { stdin: "y".repeat(300_000) });
    expect(result).toStrictEqual({ stdout: "unread-stdin\n", stderr: "", exitCode: 3 });
  });

  it("returns a non-zero exit with its output", async () => {
    const handle = await create();

    const buffered = await handle.exec("echo out; echo err >&2; exit 3");
    const streamed = await handle.exec("echo err >&2; exit 4", { onLine: () => undefined });

    expect(buffered).toStrictEqual({ stdout: "out\n", stderr: "err\n", exitCode: 3 });
    expect(streamed).toStrictEqual({ stdout: "", stderr: "err\n", exitCode: 4 });
  });

  it("reports a non-zero exit for a command killed by a signal", async () => {
    const handle = await create();
    const result = await handle.exec("kill -9 $$");
    expect(result.exitCode).toBe(137);
  });

  it("runs sudo commands in the given cwd, with the sandbox env", async () => {
    const handle = await create({}, { FOO: "bar" });

    const result = await handle.exec("pwd; echo $FOO", { sudo: true, cwd: "/" });

    expect(result.stdout).toBe("/\nbar\n");
  });

  it("copies a directory and a file in, keeping modes, and a file out byte for byte", async () => {
    const handle = await create();
    const root = api.rootOf(handle.sandboxId ?? "") ?? "";
    const host = await mkdtemp(join(tmpdir(), "platinum-host-"));
    await mkdir(join(host, "dir", "sub"), { recursive: true });
    await writeFile(join(host, "dir", "sub", "a.txt"), "a");
    await writeFile(join(host, "dir", "sub", "x.sh"), "#!/bin/sh\n");
    await chmod(join(host, "dir", "sub", "x.sh"), 0o755);
    await writeFile(join(host, "run.sh"), "#!/bin/sh\n");
    await chmod(join(host, "run.sh"), 0o755);
    const binary = randomBytes(70_000);
    await writeFile(join(host, "blob.bin"), binary);

    await handle.copyIn(join(host, "dir"), join(handle.worktreePath, "copy"));
    await handle.copyIn(join(host, "run.sh"), join(root, "home", "deep", "run.sh"));
    await handle.copyIn(join(host, "blob.bin"), join(handle.worktreePath, "blob.bin"));
    await handle.copyFileOut(join(handle.worktreePath, "copy", "sub", "a.txt"), join(host, "out", "a.txt"));
    await handle.copyFileOut(join(handle.worktreePath, "blob.bin"), join(host, "out", "blob.bin"));

    expect((await stat(join(root, "home", "deep", "run.sh"))).mode & 0o777).toBe(0o755);
    expect((await stat(join(handle.worktreePath, "copy", "sub", "x.sh"))).mode & 0o777).toBe(0o755);
    await expect(readFile(join(host, "out", "a.txt"), "utf8")).resolves.toBe("a");
    expect(Buffer.compare(await readFile(join(host, "out", "blob.bin")), binary)).toBe(0);
    // The tarball in flight is removed from the sandbox's TMPDIR.
    const leftovers = await handle.exec(`ls "${join(root, "tmp")}" | grep -c copyin || true`);
    expect(leftovers.stdout.trim()).toBe("0");
  });

  it("fails copyFileOut for a missing file", async () => {
    const handle = await create();
    const host = await mkdtemp(join(tmpdir(), "platinum-host-"));
    await expect(
      handle.copyFileOut(join(handle.worktreePath, "missing.txt"), join(host, "m.txt")),
    ).rejects.toThrow(/not found|404/iu);
  });

  it.skipIf(process.getuid?.() === 0)("names the host error when a file can't be read", async () => {
    const handle = await create();
    const host = await mkdtemp(join(tmpdir(), "platinum-host-"));
    await writeFile(join(host, "secret.local"), "s");
    await chmod(join(host, "secret.local"), 0o000);
    await expect(handle.copyIn(join(host, "secret.local"), join(handle.worktreePath, "s"))).rejects.toThrow("EACCES");
  });

  // Sandcastle's own spec for a provider's exec signal, vendored unchanged.
  describe.runIf(process.platform === "linux")("exec with a signal (sandcastle's execAbortSpec)", () => {
    describeExecAbort(async () => {
      const handle = await create();
      return {
        exec: async (command, options) => handle.exec(command, options),
        hostDir: handle.worktreePath,
      };
    });
  });

  it.runIf(process.platform === "linux")("kills a process that left the command's process group on abort", async () => {
    const handle = await create();
    const controller = new AbortController();
    const reason = new Error("stop");
    const running = handle.exec(
      "(setsid sh -c 'while true; do echo y >> esc.txt; sleep 0.05; done' &); echo started; sleep 30",
      {
        signal: controller.signal,
        onLine: (line) => {
          if (line === "started") {
            controller.abort(reason);
          }
        },
      },
    );
    await expect(running).rejects.toBe(reason);
    const size = async () => (await stat(join(handle.worktreePath, "esc.txt")).catch(() => ({ size: 0 }))).size;
    const atAbort = await size();
    await new Promise((r) => setTimeout(r, 500));
    expect(await size()).toBe(atAbort);
  });
});
