import type { IsolatedCreateOptions, IsolatedSandboxHandle, IsolatedSandboxProvider } from "@ai-hero/sandcastle";

/**
 * The object createIsolatedSandboxProvider() returns carries `tag` and
 * `create` at runtime; Sandcastle's public type hides them. Tests reach them
 * here, the way Sandcastle's own provider tests do.
 */
export interface RuntimeProvider extends IsolatedSandboxProvider {
  readonly tag: "isolated";
  create(options: IsolatedCreateOptions): Promise<IsolatedSandboxHandle>;
}

export const runtime = (provider: IsolatedSandboxProvider): RuntimeProvider =>
  provider as RuntimeProvider;
