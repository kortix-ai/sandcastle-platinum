# sandcastle-platinum

A [Platinum](https://www.platinum.dev) sandbox provider for [Sandcastle](https://github.com/mattpocock/sandcastle).
Each run gets its own Platinum sandbox, a Cloud Hypervisor microVM, made from a template or an image and deleted when the run closes it.

It is a community package built on Sandcastle's public sandbox provider API (`createIsolatedSandboxProvider()`), so it works with `run()`, `createSandbox()` and both isolated branch strategies (merge-to-head and branch), like the built-in `e2b()` and `daytona()` providers.

## Install

The package is not on npm yet. Install it from GitHub, next to Sandcastle:

```bash
npm install @ai-hero/sandcastle github:kortix-ai/sandcastle-platinum
```

## Use

```ts
import { claudeCode, run } from "@ai-hero/sandcastle";
import { platinum, Template } from "sandcastle-platinum";

await run({
  agent: claudeCode("sonnet"),
  sandbox: platinum({
    // Node 22 + git + Claude Code, built once on first use, then cached.
    image: Template.fromNodeImage("22-bookworm-slim")
      .aptInstall(["git"])
      .npmInstall(["@anthropic-ai/claude-code"]),
    // Commands run as root in the VM. Claude Code refuses
    // --dangerously-skip-permissions as root unless IS_SANDBOX=1.
    env: { IS_SANDBOX: "1" },
  }),
  promptFile: ".sandcastle/prompt.md",
});
```

Set `PLATINUM_API_KEY` in the host shell. Do not declare it in `.sandcastle/.env`: Sandcastle forwards every key declared there into the sandbox. The agent's own key (`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`) goes in `.sandcastle/.env` as usual.

With no options, `platinum()` uses the `pt-base` template (Debian 13, Python, bash, apt-get). It has no git, which Sandcastle needs in the sandbox, so `create` installs it first, which takes about 14 s. For fast starts, use an image or template that already has git, as above.

## Configuration

| Option | Environment variable | Default | What it does |
| --- | --- | --- | --- |
| `apiKey` | `PLATINUM_API_KEY` | required | Platinum API key. Never logged. |
| `baseUrl` | `PLATINUM_BASE_URL` | `https://api.platinum.dev` | API base URL. |
| `template` | `PLATINUM_TEMPLATE` | `pt-base` | Template name or id. |
| `image` | | | An inline image (`Template` builder or image spec) instead of `template`. |
| `ttlSeconds` | `PLATINUM_TTL_SECONDS` | `3600` | Hard lifetime, 60 to 86400 s. Platinum deletes the sandbox after it even if `close()` never runs (a crash, a killed host). A run longer than this loses its sandbox. |
| `region`, `cpu`, `ramMb`, `diskGb` | | the template's | Placement and size. |
| `env` | | `{}` | Env vars for the sandbox, merged with the agent provider's env. |
| `metadata` | | | Tags stored on the sandbox. `created_by: "sandcastle-platinum"` is always added. |
| `installGit` | | `true` | Install git with apt-get or apk when the image has none. |
| `createTimeoutMs` | | `120000` | How long to wait for the sandbox to be running. Raise it for an image's first build. |
| `maxOutputTailChars` | | 64 KiB | How much of each output stream a streamed `exec` keeps for its result. |

## How it maps to Sandcastle's handle

| `IsolatedSandboxHandle` | Platinum |
| --- | --- |
| `create` | `POST /v1/sandboxes` with `ttl_seconds`, waiting until running; then one command makes `$HOME/workspace` (the worktree, `/root/workspace`) and installs git if needed. A failed setup deletes the sandbox. |
| `exec` | A managed process running `sh -c <command>`. stdout reaches `onLine` line by line while the command runs (server-sent events), stdin is written and then closed (no stdin: closed at once, so a reader sees EOF), and the exit code comes from the process. No request-length limit. |
| `exec` with `signal` | SIGKILL to the command's process group, then a sweep that kills any process carrying the exec's marker env var (one that called `setsid`, say), then a rejection with `signal.reason`. The same marker approach as Sandcastle's remote built-ins. |
| `exec` with `sudo` | No change: commands already run as root. |
| `copyIn` | Files API. A directory goes in as one tar.gz, unpacked in the VM. A file keeps the host's mode. |
| `copyFileOut` | Files API read, byte for byte. |
| `close` | `DELETE /v1/sandboxes/:id`. A sandbox that is already gone counts as closed. |

## Measured

Measured on 2026-12-24 against a Platinum deployment in the eu-west region, with [`examples/live-proof.ts`](examples/live-proof.ts): Sandcastle's own `run()` with a scripted agent (no model calls), then each handle method on its own. Three runs of each setup; the ranges are min to max.

The scripted agent reads the prompt on stdin, prints lines with two 1 s sleeps between them, writes a file and commits it. Every run landed that commit on the host's `main`, and after every `close()` a `GET` of the sandbox answered `404 sandbox_not_found`.

| `run()`, one iteration | `pt-base` (default) | Node 22 + git image, cached |
| --- | --- | --- |
| Whole run, wall clock | 22.1 to 26.0 s | 6.9 to 7.0 s |
| Sandbox create + setup | 16.7 to 20.4 s (git install) | 1.1 to 1.2 s |
| Agent exec (2 s of it is the agent's sleeps) | 2.2 to 2.4 s | 2.1 to 2.2 s |
| `exec` calls Sandcastle made | 23, median 98 to 106 ms | 23, median 104 to 114 ms |
| `copyIn` of the repo bundle | 158 to 207 ms | 198 to 228 ms |
| `copyFileOut` during sync-out | 38 to 56 ms | 44 to 50 ms |
| `close()` | 47 to 49 ms | 49 to 56 ms |

| Handle on its own | `pt-base` | Node 22 + git image |
| --- | --- | --- |
| `exec("true")`, median of 10 | 109 to 118 ms | 86 to 121 ms |
| `copyIn` of a directory of 51 files | 217 to 285 ms | 227 to 252 ms |
| `copyIn` of an 8 MiB file (SHA-256 checked in the VM) | 662 to 710 ms | 591 to 852 ms |
| `copyFileOut` of an 8 MiB file (SHA-256 checked) | 515 to 712 ms | 190 to 584 ms |
| `close()` | 45 to 61 ms | 51 to 71 ms |

The Node 22 + git image took 43.8 s to build on first use; later creates hit the cache. The image in [Use](#use) (Node 22, git and Claude Code) took 100 s to build; once cached, `createSandbox()` with it, from a GitHub install of this package, was ready in 4.6 s with git 2.39.5, Node 22.24.0, Claude Code 2.1.358 and `IS_SANDBOX=1` in the VM. Streamed lines arrived while the command ran: for `echo` lines 500 ms apart, they arrived 359 to 604 ms apart.

To run the proof yourself:

```bash
PLATINUM_API_KEY=... npm run proof                       # pt-base
PLATINUM_API_KEY=... PROOF_IMAGE=node-git npm run proof  # Node 22 + git image
```

## Tests

```bash
npx -y npm@11 ci
npm run typecheck
npm test
```

29 tests, with no network and no Platinum account. They run the published `@platinum-dev/sdk` against a fake Platinum API on localhost ([`test/fakePlatinumApi.ts`](test/fakePlatinumApi.ts)) that runs each command as a real local process, the way Sandcastle tests its own `e2b()` provider:

- config: environment variables, defaults, precedence, TTL bounds, and a missing key named without any value;
- the handle: create and delete, live line streaming, bounded tails, stdin (chunked past 1 MiB, unread, or absent), exit codes including a signal death, `cwd`, copying a directory, a file and binary data both ways, and setup failure deleting the sandbox;
- Sandcastle's own `describeExecAbort` spec, vendored unchanged from its repo ([`test/vendor/execAbortSpec.ts`](test/vendor/execAbortSpec.ts)), plus a `setsid` escape;
- end to end through Sandcastle's `run()` (merge-to-head and branch strategies) and `createSandbox()`.

Sandcastle publishes no conformance suite for community providers. Its verify harness runs real agents on paid models against the built-in providers only, so it was not run here.

## Limits

- Commands run as root. `sudo` changes nothing, and agents that refuse root need their own switch (Claude Code: `IS_SANDBOX=1`, checked in a sandbox).
- Only a scripted agent was run live. A real agent CLI on a real model has not been run with this provider yet.
- `pt-base` has no git, so each create on it spends about 14 s installing git. Use an image or template with git.
- One `exec` is about 100 ms of round trips; Sandcastle makes about 23 of them per iteration.

## License

MIT

## See also

- [Agent sandbox benchmarks](https://agentruntimesguide.com/): start, resume and restore times across providers
