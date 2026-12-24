/**
 * A scripted stand-in for an agent CLI, for proving a sandbox provider
 * without model calls. It is a public `AgentProvider`: Sandcastle sends the
 * prompt on stdin and reads stdout lines, exactly as with a real agent.
 */
import type { AgentProvider } from "@ai-hero/sandcastle";
/**
 * Returns an agent provider whose "agent" is `script`, run with `sh` in the
 * sandbox's worktree. The prompt arrives on stdin. Each stdout line is agent
 * text, so a line holding `<promise>COMPLETE</promise>` ends the run.
 */
export declare const scriptedAgent: (script: string) => AgentProvider;
