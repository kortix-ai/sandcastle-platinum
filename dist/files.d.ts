/**
 * Copying files between the host and a Platinum sandbox with the files API.
 * A directory goes in as one gzipped tarball, unpacked in the sandbox.
 */
import type { ExecResult } from "@ai-hero/sandcastle";
import type { Sandbox } from "@platinum-dev/sdk";
/** Quotes one argument for a POSIX shell. */
export declare const shellQuote: (value: string) => string;
/** How the files code runs a setup command in the sandbox. */
export type RunInSandbox = (command: string) => Promise<ExecResult>;
/** What `copyIn` and `copyFileOut` need. */
export interface FilesContext {
    readonly sandbox: Sandbox;
    /** A writable temp directory in the sandbox, for tarballs in flight. */
    readonly sandboxTmpdir: string;
    readonly run: RunInSandbox;
}
/** The handle's `copyIn`: a file or a directory, keeping the host file's mode. */
export declare const makeCopyIn: (ctx: FilesContext) => (hostPath: string, sandboxPath: string) => Promise<void>;
/** The handle's `copyFileOut`: one sandbox file to a host path, creating its folder. */
export declare const makeCopyFileOut: (ctx: FilesContext) => (sandboxPath: string, hostPath: string) => Promise<void>;
