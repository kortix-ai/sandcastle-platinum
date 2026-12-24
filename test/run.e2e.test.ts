import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSandbox, run } from "@ai-hero/sandcastle";
import { platinum, scriptedAgent } from "../src/index.js";
import { startFakeApi } from "./fakePlatinumApi.js";
import type { FakeApi } from "./fakePlatinumApi.js";

// Sandcastle's own run() and createSandbox() drive platinum() end to end on
// the fake API: sync-in by git bundle (copyIn + exec), the agent's exec with
// stdin and streamed lines, sync-out (exec + copyFileOut), and close().

const KEY = `pt_test_${randomBytes(6).toString("hex")}`;
let api: FakeApi;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const makeRepo = async () => {
  const dir = await mkdtemp(join(tmpdir(), "platinum-repo-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test User");
  git(dir, "config", "user.email", "test@example.com");
  await writeFile(join(dir, "README.md"), "# demo\n");
  git(dir, "add", "README.md");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
};

const AGENT = [
  "set -e",
  'prompt=$(cat)',
  'printf "%s\\n" "$prompt" > TASK.md',
  'echo "ran in $(pwd)" >> TASK.md',
  "git add TASK.md",
  'git commit -q -m "agent: write TASK.md"',
  'echo "wrote TASK.md"',
  'echo "<promise>COMPLETE</promise>"',
].join("\n");

beforeAll(async () => {
  api = await startFakeApi({ apiKey: KEY });
});

afterAll(async () => {
  await api.close();
});

describe("sandcastle run() with platinum()", () => {
  it("lands the agent's commit on the host branch and deletes the sandbox", async () => {
    const repo = await makeRepo();
    const lines: string[] = [];

    const result = await run({
      agent: scriptedAgent(AGENT),
      sandbox: platinum({ apiKey: KEY, baseUrl: api.url }),
      cwd: repo,
      prompt: "Write the prompt to TASK.md and commit it.",
      logging: { type: "file", path: join(repo, "..", `run-${randomBytes(4).toString("hex")}.log`), onAgentStreamEvent: (e) => {
        if (e.type === "text") lines.push(e.message);
      } },
    });

    expect(result.completionSignal).toBe("<promise>COMPLETE</promise>");
    expect(result.commits).toHaveLength(1);
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("agent: write TASK.md");
    const task = git(repo, "show", "main:TASK.md");
    expect(task.split("\n")[0]).toBe("Write the prompt to TASK.md and commit it.");
    expect(task).toMatch(/ran in .*\/home\/workspace$/u);
    expect(lines.join("")).toContain("wrote TASK.md");

    const created = api.calls.filter((c) => c.method === "POST" && c.path === "/v1/sandboxes");
    expect(created).toHaveLength(1);
    expect([...api.sandboxes.values()].every((s) => s.deleted)).toBe(true);
    // The repo went in as one bundle through the files API.
    expect(api.calls.some((c) => c.method === "PUT" && String(c.query.path).endsWith("repo.bundle"))).toBe(true);
  });

  it("brings back an uncommitted new file through copyFileOut", async () => {
    const repo = await makeRepo();
    const result = await run({
      agent: scriptedAgent('cat >/dev/null; echo hello > NEW.txt; git add NEW.txt; git commit -q -m new; echo "<promise>COMPLETE</promise>"'),
      sandbox: platinum({ apiKey: KEY, baseUrl: api.url }),
      cwd: repo,
      prompt: "add NEW.txt",
      branchStrategy: { type: "branch", branch: "agent/new" },
      logging: { type: "file", path: join(repo, "..", `run-${randomBytes(4).toString("hex")}.log`) },
    });
    expect(result.branch).toBe("agent/new");
    expect(git(repo, "show", "agent/new:NEW.txt")).toBe("hello");
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  });

  it("createSandbox() gives a reusable sandbox whose close() deletes it", async () => {
    const repo = await makeRepo();
    const sandbox = await createSandbox({
      sandbox: platinum({ apiKey: KEY, baseUrl: api.url }),
      cwd: repo,
      branch: "agent/reuse",
    });
    try {
      const r = await sandbox.exec("git log -1 --format=%s");
      expect(r.stdout.trim()).toBe("init");
      expect(sandbox.sandboxId).toMatch(/^sbx_/u);
    } finally {
      await sandbox.close();
    }
    expect(api.sandboxes.get(sandbox.sandboxId ?? "")?.deleted).toBe(true);
  });
});
