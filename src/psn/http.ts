import { setTimeout as sleep } from "node:timers/promises";
import { accountIdFromAccessToken, type TokenManager } from "./auth.js";
import { REQUEST_TIMEOUT_MS, withTimeout } from "./timeout.js";

const API_BASES = {
  mobile: "https://m.np.playstation.com/api",
  web: "https://web.np.playstation.com/api",
};

export class PsnApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = "PsnApiError";
  }
}

export interface RequestOptions {
  /** Sony API host; account REST endpoints use mobile, library GraphQL uses web. */
  api?: keyof typeof API_BASES;
  method?: "GET" | "POST";
  /** Query string parameters; undefined values are dropped. */
  query?: Record<string, string | number | boolean | undefined>;
  /** JSON body for POST requests. */
  body?: unknown;
  /** Extra headers merged over the defaults. */
  headers?: Record<string, string>;
}

export interface PsnHttpClientOptions {
  /** How long to wait for one answer. */
  timeoutMs?: number;
  /** How long to wait before each new attempt; its length is how many. */
  retryDelaysMs?: readonly number[];
}

/**
 * Whether the same request may well succeed a moment later: PSN had a server
 * error, or the connection dropped, which fetch reports as a TypeError.
 *
 * Throttling (HTTP 429) is not one of these, since asking again adds to it.
 * Nor is running out of time, since the caller has waited long enough.
 */
function isTransient(error: unknown): boolean {
  return (
    (error instanceof PsnApiError && error.status >= 500) ||
    error instanceof TypeError
  );
}

/**
 * Authenticated JSON client for Sony's mobile and web APIs. It tries a request
 * again after a transient failure, which is safe because every request made
 * through it only reads, the POST ones included.
 */
export class PsnHttpClient {
  private readonly timeoutMs: number;
  private readonly retryDelaysMs: readonly number[];

  constructor(
    private readonly tokens: TokenManager,
    {
      timeoutMs = REQUEST_TIMEOUT_MS,
      retryDelaysMs = [300, 1_000],
    }: PsnHttpClientOptions = {},
  ) {
    this.timeoutMs = timeoutMs;
    this.retryDelaysMs = retryDelaysMs;
  }

  /**
   * The authenticated account's numeric id, read from the access token, or
   * undefined if the token does not carry one.
   */
  async ownAccountId(): Promise<string | undefined> {
    return accountIdFromAccessToken(await this.tokens.getAccessToken());
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const accessToken = await this.tokens.getAccessToken();

    const url = new URL(`${API_BASES[options.api ?? "mobile"]}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    const init: RequestInit = {
      method: options.method ?? "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Accept-Language": "en-US",
        ...(options.body !== undefined
          ? { "Content-Type": "application/json" }
          : {}),
        ...options.headers,
      },
      body:
        options.body !== undefined ? JSON.stringify(options.body) : undefined,
    };

    let text: string;
    for (let attempt = 0; ; attempt++) {
      try {
        text = await withTimeout(
          `PSN did not answer the request to ${path}`,
          this.timeoutMs,
          (signal) => this.send(path, url, { ...init, signal }),
        );
        break;
      } catch (error) {
        const delay = this.retryDelaysMs[attempt];
        if (delay === undefined || !isTransient(error)) throw error;
        await sleep(delay);
      }
    }
    // A few endpoints return 204 / empty bodies.
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** Makes one attempt at a request and returns the body of a good answer. */
  private async send(
    path: string,
    url: URL,
    init: RequestInit,
  ): Promise<string> {
    const res = await fetch(url, init);

    if (!res.ok) {
      let body: unknown;
      let message = `PSN API request to ${path} failed with HTTP ${res.status}`;
      try {
        body = await res.json();
        const errorBody = body as {
          error?: { message?: unknown };
          errors?: { message?: unknown }[];
          message?: unknown;
        };
        const restMessage = errorBody?.error?.message;
        const detail =
          typeof restMessage === "string" && restMessage.trim()
            ? restMessage
            : Array.isArray(errorBody?.errors)
              ? errorBody.errors
                  .map((error) => error?.message)
                  .filter(
                    (message): message is string =>
                      typeof message === "string" && message.trim().length > 0,
                  )
                  .join("; ")
              : // How the web GraphQL API rejects a query hash it does not accept.
                typeof errorBody?.message === "string" &&
                  errorBody.message.trim()
                ? errorBody.message
                : undefined;
        if (detail) message += `: ${detail}`;
      } catch {
        // Non-JSON error body; keep the generic message.
      }
      if (res.status === 403) {
        message +=
          ". The target profile may be private, or your account may not be allowed to view it.";
      }
      throw new PsnApiError(message, res.status, body);
    }

    return res.text();
  }
}
