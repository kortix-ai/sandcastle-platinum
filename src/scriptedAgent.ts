/**
 * A scripted stand-in for an agent CLI, for proving a sandbox provider
 * without model calls. It is a public `AgentProvider`: Sandcastle sends the
 * prompt on stdin and reads stdout lines, exactly as with a real agent.
 */

import type { AgentProvider } from "@ai-hero/sandcastle";
import { shellQuote } from "./files.js";

/**
 * Returns an agent provider whose "agent" is `script`, run with `sh` in the
 * sandbox's worktree. The prompt arrives on stdin. Each stdout line is agent
 * text, so a line holding `<promise>COMPLETE</promise>` ends the run.
 */
export const scriptedAgent = (script: string): AgentProvider => ({
  name: "scripted",
  env: {},
  captureSessions: false,
  buildPrintCommand: ({ prompt }) => ({
    command: `sh -c ${shellQuote(script)}`,
    stdin: prompt,
  }),
  parseStreamLine: (line) => [{ type: "text", text: `${line}\n` }],
});
