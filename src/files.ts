/**
 * Copying files between the host and a Platinum sandbox with the files API.
 * A directory goes in as one gzipped tarball, unpacked in the sandbox.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExecResult } from "@ai-hero/sandcastle";
import type { Sandbox } from "@platinum-dev/sdk";

/** Quotes one argument for a POSIX shell. */
export const shellQuote = (value: string): string =>
  `'${value.replaceAll("'", `'\\''`)}'`;

/** How the files code runs a setup command in the sandbox. */
export type RunInSandbox = (command: string) => Promise<ExecResult>;

/** Runs `command` and fails with its stderr unless it exits 0. */
const runOk = async (run: RunInSandbox, command: string, what: string): Promise<void> => {
  const result = await run(command);
  if (result.exitCode !== 0) {
    const why = (result.stderr || result.stdout).trim();
    throw new Error(`platinum(): ${what} failed (exit ${result.exitCode})${why ? `: ${why}` : ""}`);
  }
};

/** Packs `dir` into a gzipped tarball at `archive` on the host. */
const tarDirectory = async (archive: string, dir: string): Promise<void> => {
  const child = spawn("tar", ["-czf", archive, "-C", dir, "."], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const [code] = (await once(child, "close")) as [number | null];
  if (code !== 0) {
    throw new Error(`platinum(): tar exited with ${String(code)}: ${stderr.trim()}`);
  }
};

/** What `copyIn` and `copyFileOut` need. */
export interface FilesContext {
  readonly sandbox: Sandbox;
  /** A writable temp directory in the sandbox, for tarballs in flight. */
  readonly sandboxTmpdir: string;
  readonly run: RunInSandbox;
}

/** Copies a host directory in as one tarball, unpacked at `sandboxPath`. */
const copyDirIn = async (ctx: FilesContext, hostPath: string, sandboxPath: string): Promise<void> => {
  const hostDir = await mkdtemp(join(tmpdir(), "sandcastle-platinum-"));
  const archive = join(hostDir, "copyin.tar.gz");
  const remote = `${ctx.sandboxTmpdir}/sandcastle-copyin-${randomUUID()}.tar.gz`;
  try {
    await tarDirectory(archive, hostPath);
    await ctx.sandbox.files.write(remote, await readFile(archive));
    const dest = shellQuote(sandboxPath);
    const tar = shellQuote(remote);
    // Remove the archive even when extraction fails, keeping tar's exit code.
    await runOk(
      ctx.run,
      `mkdir -p ${dest} && tar --no-same-owner -xzf ${tar} -C ${dest}; s=$?; rm -f ${tar}; exit $s`,
      `unpacking ${hostPath} into ${sandboxPath}`,
    );
  } finally {
    await rm(hostDir, { recursive: true, force: true });
  }
};

/** The handle's `copyIn`: a file or a directory, keeping the host file's mode. */
export const makeCopyIn =
  (ctx: FilesContext) =>
  async (hostPath: string, sandboxPath: string): Promise<void> => {
    const info = await stat(hostPath);
    if (info.isDirectory()) {
      await copyDirIn(ctx, hostPath, sandboxPath);
      return;
    }
    // The files API creates missing parent directories.
    await ctx.sandbox.files.write(sandboxPath, await readFile(hostPath));
    // A write keeps an existing file's mode, so always apply the host's.
    const mode = (info.mode & 0o7777).toString(8);
    await runOk(ctx.run, `chmod ${mode} ${shellQuote(sandboxPath)}`, `chmod of ${sandboxPath}`);
  };

/** The handle's `copyFileOut`: one sandbox file to a host path, creating its folder. */
export const makeCopyFileOut =
  (ctx: FilesContext) =>
  async (sandboxPath: string, hostPath: string): Promise<void> => {
    const content = await ctx.sandbox.files.read(sandboxPath);
    await mkdir(dirname(hostPath), { recursive: true });
    await writeFile(hostPath, content);
  };
