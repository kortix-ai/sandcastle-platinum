/**
 * A fake Platinum API on a loopback port, for tests. It speaks the wire
 * format the published `@platinum-dev/sdk` uses (create, exec, managed
 * processes with SSE streams and stdin, files, delete), and runs each
 * sandbox's commands as real local processes in a temp directory that
 * stands in for the VM: HOME and TMPDIR point inside it.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface RecordedCall {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly body: unknown;
}

interface FakeProcess {
  readonly handle: string;
  readonly child: ChildProcess;
  readonly cmd: string[];
  stdout: Buffer;
  stderr: Buffer;
  running: boolean;
  exitCode: number;
  signal: number | undefined;
  drained: boolean;
  readonly listeners: Set<() => void>;
}

interface FakeSandbox {
  readonly id: string;
  readonly root: string;
  readonly env: Record<string, string>;
  readonly spec: Record<string, unknown>;
  readonly processes: Map<string, FakeProcess>;
  deleted: boolean;
}

export interface FakeApiOptions {
  /** The bearer token the fake accepts. */
  readonly apiKey: string;
  /** Commands matching this exit 1 without running, to test setup failures. */
  readonly failCommands?: RegExp;
}

const SIGNALS: Record<string, number> = { SIGKILL: 9, SIGTERM: 15, SIGINT: 2, SIGHUP: 1 };

const readBody = async (req: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
};

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

export const startFakeApi = async (options: FakeApiOptions) => {
  const calls: RecordedCall[] = [];
  const sandboxes = new Map<string, FakeSandbox>();
  let url = "";

  const childEnv = (sbx: FakeSandbox, extra: Record<string, string> = {}) => ({
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(sbx.root, "home"),
    TMPDIR: join(sbx.root, "tmp"),
    LANG: "C.UTF-8",
    ...sbx.env,
    ...extra,
  });

  const spawnIn = (sbx: FakeSandbox, cmd: string[], cwd: string | undefined, env?: Record<string, string>) => {
    const failing = options.failCommands !== undefined && cmd.some((part) => options.failCommands?.test(part));
    const argv = failing ? ["sh", "-c", "echo 'forced failure' >&2; exit 1"] : cmd;
    return spawn(argv[0] ?? "sh", argv.slice(1), {
      cwd: cwd ?? sbx.root,
      env: childEnv(sbx, env),
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  };

  const notify = (proc: FakeProcess) => {
    for (const listener of proc.listeners) {
      listener();
    }
  };

  const killGroup = (proc: FakeProcess, signal: NodeJS.Signals = "SIGKILL") => {
    if (proc.child.pid !== undefined) {
      try {
        process.kill(-proc.child.pid, signal);
      } catch {
        // already gone
      }
    }
  };

  const startProcess = (sbx: FakeSandbox, cmd: string[], cwd: string | undefined, env: Record<string, string>) => {
    const child = spawnIn(sbx, cmd, cwd, env);
    const proc: FakeProcess = {
      handle: `p_${randomBytes(8).toString("hex")}`,
      child,
      cmd,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      running: true,
      exitCode: 0,
      signal: undefined,
      drained: false,
      listeners: new Set(),
    };
    child.stdin?.on("error", () => undefined);
    child.stdout?.on("data", (chunk: Buffer) => {
      proc.stdout = Buffer.concat([proc.stdout, chunk]);
      notify(proc);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      proc.stderr = Buffer.concat([proc.stderr, chunk]);
      notify(proc);
    });
    child.on("close", (code, signal) => {
      proc.running = false;
      proc.signal = signal === null ? undefined : SIGNALS[signal];
      proc.exitCode = code ?? 128 + (proc.signal ?? 9);
      proc.drained = true;
      notify(proc);
    });
    sbx.processes.set(proc.handle, proc);
    return proc;
  };

  const record = (proc: FakeProcess) => ({
    handle: proc.handle,
    pid: proc.child.pid ?? 0,
    cmd: proc.cmd,
    started_at: Math.floor(Date.now() / 1000),
    running: proc.running,
    exit_code: proc.running ? 0 : proc.exitCode,
    ...(proc.signal === undefined ? {} : { signal: proc.signal }),
    exited_at: 0,
    pty: false,
    timed_out: false,
    stdout_len: proc.stdout.length,
    stderr_len: proc.stderr.length,
  });

  const stream = (req: IncomingMessage, res: ServerResponse, proc: FakeProcess, query: Record<string, string>) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    let outAt = Number(query.stdout_offset ?? 0);
    let errAt = Number(query.stderr_offset ?? 0);
    const frame = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const pump = () => {
      if (proc.stdout.length > outAt) {
        const data = proc.stdout.subarray(outAt);
        outAt = proc.stdout.length;
        frame("stdout", { data: data.toString("base64"), offset: outAt, dropped: 0 });
      }
      if (proc.stderr.length > errAt) {
        const data = proc.stderr.subarray(errAt);
        errAt = proc.stderr.length;
        frame("stderr", { data: data.toString("base64"), offset: errAt, dropped: 0 });
      }
      if (!proc.running && proc.drained) {
        frame("exit", {
          exit_code: proc.exitCode,
          stdout_offset: outAt,
          stderr_offset: errAt,
          ...(proc.signal === undefined ? {} : { signal: proc.signal }),
        });
        proc.listeners.delete(pump);
        res.end();
      }
    };
    proc.listeners.add(pump);
    req.on("close", () => proc.listeners.delete(pump));
    pump();
  };

  const runBuffered = async (sbx: FakeSandbox, cmd: string[]) =>
    new Promise<{ stdout: string; stderr: string; exit_code: number }>((resolve) => {
      const child = spawnIn(sbx, cmd, undefined);
      child.stdin?.end();
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (c: Buffer) => {
        stdout += c.toString();
      });
      child.stderr?.on("data", (c: Buffer) => {
        stderr += c.toString();
      });
      child.on("close", (code) => resolve({ stdout, stderr, exit_code: code ?? 137 }));
    });

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const parsed = new URL(req.url ?? "/", url);
    const query = Object.fromEntries(parsed.searchParams);
    const method = req.method ?? "GET";
    const raw = await readBody(req);
    const isJson = (req.headers["content-type"] ?? "").includes("json");
    const body = isJson && raw.length > 0 ? JSON.parse(raw.toString()) : raw.length > 0 ? `<${raw.length} bytes>` : undefined;
    calls.push({ method, path: parsed.pathname, query, body });

    if (req.headers.authorization !== `Bearer ${options.apiKey}`) {
      json(res, 401, { error: "invalid api key", code: "unauthorized" });
      return;
    }
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts[0] !== "v1" || parts[1] !== "sandboxes") {
      json(res, 404, { error: "not found", code: "not_found" });
      return;
    }
    if (parts.length === 2 && method === "POST") {
      const spec = body as Record<string, unknown>;
      const id = `sbx_${randomBytes(8).toString("hex").toUpperCase()}`;
      const root = mkdtempSync(join(tmpdir(), "fake-platinum-"));
      mkdirSync(join(root, "home"));
      mkdirSync(join(root, "tmp"));
      sandboxes.set(id, {
        id,
        root,
        env: (spec.env as Record<string, string>) ?? {},
        spec,
        processes: new Map(),
        deleted: false,
      });
      json(res, 201, { id, name: spec.name ?? null, state: "running", region: "test", api_url: url });
      return;
    }
    const sbx = sandboxes.get(parts[2] ?? "");
    if (sbx === undefined || sbx.deleted) {
      json(res, 404, { error: "sandbox not found", code: "sandbox_not_found" });
      return;
    }
    const rest = parts.slice(3);
    if (rest.length === 0 && method === "GET") {
      json(res, 200, { id: sbx.id, state: "running", metadata: sbx.spec.metadata ?? {} });
      return;
    }
    if (rest.length === 0 && method === "DELETE") {
      sbx.deleted = true;
      for (const proc of sbx.processes.values()) {
        killGroup(proc);
      }
      rmSync(sbx.root, { recursive: true, force: true });
      json(res, 200, { id: sbx.id, state: "stopping" });
      return;
    }
    if (rest[0] === "exec" && method === "POST") {
      const { cmd } = body as { cmd: string[] | string };
      const argv = Array.isArray(cmd) ? cmd : ["sh", "-c", cmd];
      const result = await runBuffered(sbx, argv);
      json(res, 200, { result: { ok: result.exit_code === 0, ...result } });
      return;
    }
    if (rest[0] === "files") {
      const path = query.path ?? "";
      if (method === "PUT") {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, raw);
        json(res, 200, { ok: true, size: raw.length, mode: (statSync(path).mode & 0o777).toString(8) });
        return;
      }
      if (method === "GET") {
        try {
          const data = readFileSync(path);
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.end(data);
        } catch {
          json(res, 404, { error: "file not found", code: "file_not_found" });
        }
        return;
      }
    }
    if (rest[0] === "processes") {
      if (rest.length === 1 && method === "POST") {
        const spec = body as { cmd: string[] | string; cwd?: string; env?: Record<string, string> };
        const argv = Array.isArray(spec.cmd) ? spec.cmd : ["sh", "-c", spec.cmd];
        const proc = startProcess(sbx, argv, spec.cwd, spec.env ?? {});
        json(res, 201, { handle: proc.handle, pid: proc.child.pid ?? 0, pty: false });
        return;
      }
      const proc = sbx.processes.get(rest[1] ?? "");
      if (proc === undefined) {
        json(res, 404, { error: "process not found", code: "process_not_found" });
        return;
      }
      if (rest.length === 2 && method === "GET") {
        json(res, 200, record(proc));
        return;
      }
      if (rest.length === 2 && method === "DELETE") {
        killGroup(proc);
        json(res, 200, { ok: true, handle: proc.handle });
        return;
      }
      if (rest[2] === "stream" && method === "GET") {
        stream(req, res, proc, query);
        return;
      }
      if (rest[2] === "stdin" && method === "POST") {
        const { data, encoding, close } = body as { data: string; encoding: string; close?: boolean };
        if (!proc.running || proc.child.stdin === null || proc.child.stdin.destroyed) {
          json(res, 409, { error: "process is not running", code: "process_not_running" });
          return;
        }
        const bytes = Buffer.from(data ?? "", encoding === "base64" ? "base64" : "utf8");
        const stdin = proc.child.stdin;
        const ok = await new Promise<boolean>((resolve) => {
          stdin.write(bytes, (error) => resolve(error === undefined || error === null));
        });
        if (!ok) {
          json(res, 409, { error: "stdin closed", code: "process_not_running" });
          return;
        }
        if (close === true) {
          stdin.end();
        }
        json(res, 200, { written: bytes.length, closed: close === true });
        return;
      }
    }
    json(res, 404, { error: `no fake route for ${method} ${parsed.pathname}`, code: "not_found" });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      json(res, 500, { error: String(error), code: "fake_error" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url,
    calls,
    sandboxes,
    /** The host directory standing in for a sandbox's root. */
    rootOf: (id: string) => sandboxes.get(id)?.root,
    close: async () => {
      for (const sbx of sandboxes.values()) {
        for (const proc of sbx.processes.values()) {
          killGroup(proc);
        }
        rmSync(sbx.root, { recursive: true, force: true });
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

export type FakeApi = Awaited<ReturnType<typeof startFakeApi>>;
