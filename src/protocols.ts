/**
 * The request shapes a connection to a URL can speak. `responses` is OpenAI's Responses API
 * (`/responses`): the same keys, base URL and `/models` list as `openai`, a different
 * request and stream.
 */
export const PROTOCOLS = ['openai', 'anthropic', 'responses'] as const;
/**
 * A ChatGPT plan, signed in with ChatGPT: the Responses API at `api.openai.com/v1` with an
 * OAuth access token and the plan route's request rules. Chosen as a provider, never as
 * the kind of API behind a typed URL.
 */
export const CHATGPT_PROTOCOL = 'chatgpt';
/**
 * OpenCode's inference service: one key and one root for models of several APIs. Which of the three
 * request shapes a model takes, and where, is in the service's own list (opencode.ts). Chosen as a
 * provider, never as the kind of API behind a typed URL.
 */
export const OPENCODE_PROTOCOL = 'opencode';
export type Protocol =
  | (typeof PROTOCOLS)[number]
  | typeof CHATGPT_PROTOCOL
  | typeof OPENCODE_PROTOCOL;
export function isProtocol(value: unknown): value is Protocol {
  return (
    (PROTOCOLS as readonly unknown[]).includes(value) ||
    value === CHATGPT_PROTOCOL ||
    value === OPENCODE_PROTOCOL
  );
}
/** The API family that owns the keys, model list, base URL rules and model profiles. */
export function apiFamily(protocol: string): 'openai' | 'anthropic' {
  return protocol === 'anthropic' ? 'anthropic' : 'openai';
}
/** Whether calls have a price of their own. A plan is not billed per token: nothing is shown, not even `N/A`. */
export function pricedPerCall(protocol: string): boolean {
  return protocol !== CHATGPT_PROTOCOL && protocol !== OPENCODE_PROTOCOL;
}
/** Requests in the Responses API's shape. */
export function speaksResponses(protocol: string): boolean {
  return protocol === 'responses' || protocol === CHATGPT_PROTOCOL;
}
