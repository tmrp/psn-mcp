import { z } from "zod";

export const userParam = z
  .string()
  .describe(
    'PSN user: "me" for the authenticated account, a PSN online id (username), or a numeric account id.',
  );

/**
 * Reads PSN or the store and changes nothing. Clients use this to tell which
 * calls can run without asking the user first.
 */
export const READS_PSN = { readOnlyHint: true, openWorldHint: true } as const;

function jsonResult(data: unknown) {
  return {
    // Not indented: a model reads it as well without, and pays for whitespace.
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

/** Wraps a handler so PSN/auth failures surface as MCP tool errors, not crashes. */
export function handle<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A) => {
    try {
      return jsonResult(await fn(args));
    } catch (error) {
      return errorResult(error);
    }
  };
}

/** Drops properties PSN did not report, so absent fields stay absent. */
export function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, property]) => property !== undefined),
  ) as T;
}

export function unavailable(what: string, reason: unknown): string {
  return `${what} unavailable: ${reason instanceof Error ? reason.message : String(reason)}`;
}

export function timestamp(dateTime: string | undefined): number {
  const time = Date.parse(dateTime ?? "");
  return Number.isNaN(time) ? 0 : time;
}
