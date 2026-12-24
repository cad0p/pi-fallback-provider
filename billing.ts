/**
 * Which of a provider's budgets a request spends, when the provider reads that
 * from the request BODY rather than from the key.
 *
 * Mistral is the one that does (measured 2026-12-23): a key of an account with a
 * Le Chat plan bills the plan only when the body carries
 * `metadata.call_source: "vibe_code"`, and the API budget otherwise. Neither the
 * key nor a header changes it, so the choice is a provider ROW of its own: a
 * conversation on `mistral-plan` (or an account of it, `mistral-plan-2`) spends
 * the plan, one on `mistral` spends the API budget.
 *
 * Pure and framework-free: the CLI's before_provider_request and the durable
 * half's beforeProviderRequest both ask this one function.
 */
import { parseAliasId } from "./accounts.ts";

/** The provider row whose requests spend the Le Chat plan. */
export const MISTRAL_PLAN_ROW = "mistral-plan";
const MISTRAL_API = "mistral-conversations";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * The body to send for `account`, or undefined to leave the request alone. The
 * API is checked because the body is in that API's own format; what else the
 * body and its metadata carry is kept.
 */
export function planPayload(account: string | undefined, api: unknown, payload: unknown): Record<string, unknown> | undefined {
  if (account === undefined || api !== MISTRAL_API) return undefined;
  if ((parseAliasId(account)?.base ?? account) !== MISTRAL_PLAN_ROW) return undefined;
  const body = asRecord(payload);
  if (body === undefined) return undefined;
  return { ...body, metadata: { ...asRecord(body.metadata), call_source: "vibe_code" } };
}
