import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  accountIdFromAccessToken,
  authenticateWithNpsso,
  PsnAuthError,
  TokenManager,
} from "../psn/auth.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(responses: Response[]): void {
  const queue = [...responses];
  globalThis.fetch = async () => {
    const next = queue.shift();
    if (!next) throw new Error("unexpected extra fetch call");
    return next;
  };
}

test("TokenManager rejects an empty NPSSO token", async () => {
  const manager = new TokenManager("");
  assert.equal(manager.hasNpsso(), false);
  await assert.rejects(manager.getAccessToken(), PsnAuthError);
});

test("TokenManager accepts NPSSO after construction", async () => {
  let authCalls = 0;
  globalThis.fetch = async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/authorize")) {
      authCalls++;
      return new Response(null, {
        status: 302,
        headers: {
          location: "com.scee.psxandroid.scecompcall://redirect?code=v3.later",
        },
      });
    }
    return Response.json({
      access_token: `access-${authCalls}`,
      token_type: "bearer",
      expires_in: 3600,
      refresh_token: "refresh",
      refresh_token_expires_in: 5184000,
      scope: "psn:mobile.v2.core psn:clientapp",
    });
  };

  const manager = new TokenManager();
  manager.setNpsso("npsso-token");
  assert.equal(manager.hasNpsso(), true);
  assert.equal(await manager.getAccessToken(), "access-1");
});

test("authenticateWithNpsso exchanges NPSSO for a token set", async () => {
  stubFetch([
    new Response(null, {
      status: 302,
      headers: {
        location: "com.scee.psxandroid.scecompcall://redirect?code=v3.abc123",
      },
    }),
    Response.json({
      access_token: "access-1",
      token_type: "bearer",
      expires_in: 3600,
      refresh_token: "refresh-1",
      refresh_token_expires_in: 5184000,
      scope: "psn:mobile.v2.core psn:clientapp",
    }),
  ]);

  const before = Date.now();
  const tokens = await authenticateWithNpsso("npsso-token");
  assert.equal(tokens.accessToken, "access-1");
  assert.equal(tokens.refreshToken, "refresh-1");
  assert.ok(tokens.expiresAt >= before + 3600_000);
  assert.ok(tokens.refreshExpiresAt > tokens.expiresAt);
});

test("authenticateWithNpsso fails clearly on an expired NPSSO token", async () => {
  stubFetch([
    new Response(null, {
      status: 302,
      headers: { location: "https://example.com/error" },
    }),
  ]);
  await assert.rejects(authenticateWithNpsso("stale"), PsnAuthError);
});

test("authenticateWithNpsso explains an expired token when Sony redirects with error_code", async () => {
  // The redirect Sony sends for an expired NPSSO: back to its sign-in page,
  // with no `code` parameter but an `error_code` one.
  const location =
    "https://my.account.sony.com/sonyacct/signin/?" +
    new URLSearchParams({
      access_type: "offline",
      response_type: "code",
      auth_ver: "v3",
      error: "login_required",
      error_code: "4165",
      error_description: "User is not authenticated",
      no_captcha: "true",
    });
  stubFetch([new Response(null, { status: 302, headers: { location } })]);

  await assert.rejects(authenticateWithNpsso("stale"), (error) => {
    assert.ok(error instanceof PsnAuthError);
    assert.match(error.message, /most likely expired or invalid/);
    assert.match(error.message, /User is not authenticated/);
    return true;
  });
});

test("authenticateWithNpsso reports a missing or unparseable redirect as an auth error", async () => {
  for (const headers of [{}, { location: "/error?code=" }]) {
    stubFetch([new Response(null, { status: 302, headers })]);
    await assert.rejects(
      authenticateWithNpsso("stale"),
      (error) =>
        error instanceof PsnAuthError &&
        /most likely expired or invalid/.test(error.message),
    );
  }
});

test("TokenManager caches the access token until it nears expiry", async () => {
  let authCalls = 0;
  globalThis.fetch = async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/authorize")) {
      authCalls++;
      return new Response(null, {
        status: 302,
        headers: {
          location: "com.scee.psxandroid.scecompcall://redirect?code=v3.xyz",
        },
      });
    }
    return Response.json({
      access_token: `access-${authCalls}`,
      token_type: "bearer",
      expires_in: 3600,
      refresh_token: "refresh",
      refresh_token_expires_in: 5184000,
      scope: "psn:mobile.v2.core psn:clientapp",
    });
  };

  const manager = new TokenManager("npsso");
  assert.equal(await manager.getAccessToken(), "access-1");
  assert.equal(await manager.getAccessToken(), "access-1");
  assert.equal(authCalls, 1);
});

/** An unsigned JWT with the given claims, shaped like a PSN access token. */
function jwt(claims: unknown): string {
  const part = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256" })}.${part(claims)}.signature`;
}

test("accountIdFromAccessToken reads the account id out of a JWT access token", () => {
  assert.equal(
    accountIdFromAccessToken(
      jwt({ account_id: "1234567890123456789", locale: "en-US" }),
    ),
    "1234567890123456789",
  );
});

test("accountIdFromAccessToken returns nothing for a token without a usable account id", () => {
  for (const token of [
    "",
    "opaque-access-token",
    "not.base64url-json.signature",
    jwt({ locale: "en-US" }),
    jwt({ account_id: 1234567890 }),
    jwt({ account_id: "me" }),
    jwt(null),
    jwt("claims"),
  ]) {
    assert.equal(accountIdFromAccessToken(token), undefined, token);
  }
});

test("authenticateWithNpsso says so when Sony's sign-in service does not answer", async () => {
  const redirect = () =>
    new Response(null, {
      status: 302,
      headers: {
        location: "com.scee.psxandroid.scecompcall://redirect?code=v3.code",
      },
    });
  // Neither step of the exchange may wait forever.
  for (const silentStep of ["/authorize", "/token"]) {
    globalThis.fetch = async (input, init) => {
      assert.ok(init?.signal, `${String(input)} has no time limit`);
      if (!String(input).includes(silentStep)) return redirect();
      throw new DOMException("Timed out", "TimeoutError");
    };
    await assert.rejects(authenticateWithNpsso("npsso-token"), {
      message: "Sony's sign-in service did not answer within 30 seconds.",
    });
  }
});
