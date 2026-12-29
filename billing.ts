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
 * A person can also say it for the rows they have, as a rule in a file of their
 * own (`request-marks.json`): which providers' bodies carry which fields. The
 * durable half applies it when its host hands it over ({@link markedPayload});
 * in the CLI the person's own extension does.
 *
 * Pure and framework-free: the CLI's before_provider_request and the durable
 * half's beforeProviderRequest both ask these functions.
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

/** One rule of a person's request-marks.json: the accounts it is for, and the body fields their requests carry. */
export type RequestMark = { readonly providers: RegExp; readonly except?: RegExp; readonly body: Record<string, unknown> };

/**
 * The rules of a request-marks.json (`{ "marks": [{ providers, except?, body }] }`,
 * both patterns regular expressions on the account's name). A document or a rule
 * this cannot read is no mark, and never a request that isn't sent.
 */
export function parseMarks(text: string): readonly RequestMark[] {
  let listed: unknown;
  try {
    listed = asRecord(JSON.parse(text))?.marks;
  } catch {
    return [];
  }
  const marks: RequestMark[] = [];
  for (const entry of Array.isArray(listed) ? listed : []) {
    const rule = asRecord(entry);
    const body = asRecord(rule?.body);
    if (typeof rule?.providers !== "string" || body === undefined) continue;
    if (rule.except !== undefined && typeof rule.except !== "string") continue;
    try {
      marks.push({
        providers: new RegExp(rule.providers),
        ...(rule.except === undefined ? {} : { except: new RegExp(rule.except) }),
        body,
      });
    } catch {
      // A pattern that doesn't compile: without its `except` a rule would mark too much.
    }
  }
  return marks;
}

/**
 * The body to send for `account` under the person's rules, or undefined to leave
 * the request alone. A field that is an object is merged one level down, any
 * other is replaced. Only a chat request (one with `messages`) is marked.
 */
export function markedPayload(
  account: string | undefined,
  payload: unknown,
  marks: readonly RequestMark[],
): Record<string, unknown> | undefined {
  const body = asRecord(payload);
  if (account === undefined || body === undefined || !("messages" in body)) return undefined;
  let out: Record<string, unknown> | undefined;
  for (const mark of marks) {
    if (!mark.providers.test(account) || mark.except?.test(account) === true) continue;
    out = { ...(out ?? body) };
    for (const [key, value] of Object.entries(mark.body)) {
      const fields = asRecord(value);
      out[key] = fields === undefined ? value : { ...asRecord(out[key]), ...fields };
    }
  }
  return out;
}
