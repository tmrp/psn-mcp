import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { authenticateWithNpsso, type TokenManager } from "../psn/auth.js";
import {
  beginBrowserLogin,
  cancelBrowserLogin,
  completeBrowserLogin,
  hasActiveBrowserLogin,
} from "../psn/browser-login.js";
import { credentialsPath, saveStoredNpsso } from "../psn/credentials.js";
import { handle } from "./common.js";

export function registerAuthTools(
  server: McpServer,
  tokens: TokenManager,
): void {
  server.registerTool(
    "psn_auth_status",
    {
      title: "Get PSN auth status",
      // Reports this server's own state; it does not contact PSN.
      annotations: { readOnlyHint: true, openWorldHint: false },
      description:
        "Check whether this MCP server has PSN account credentials configured.",
      inputSchema: z.object({}),
    },
    handle(async () => ({
      configured: tokens.hasNpsso(),
      loginInProgress: hasActiveBrowserLogin(),
      credentialsPath: credentialsPath(),
    })),
  );

  server.registerTool(
    "psn_begin_login",
    {
      title: "Begin PSN login",
      // Opens a browser window; calling it again reuses the open one.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      description:
        "Open a temporary browser profile for PlayStation login. After signing in, " +
        "call psn_complete_login to capture the NPSSO token automatically.",
      inputSchema: z.object({}),
    },
    handle(() => beginBrowserLogin()),
  );

  server.registerTool(
    "psn_complete_login",
    {
      title: "Complete PSN login",
      // Saves the token for the sign-in the user just completed, replacing
      // any stored one. No PSN data is changed.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
      description:
        "Capture the NPSSO token from the browser opened by psn_begin_login, verify it, " +
        "and save it for future MCP server starts.",
      inputSchema: z.object({}),
    },
    handle(async () => {
      const { npsso } = await completeBrowserLogin();
      await authenticateWithNpsso(npsso);
      tokens.setNpsso(npsso);
      const savedTo = await saveStoredNpsso(npsso);
      return {
        authenticated: true,
        savedTo,
        message:
          "PSN login completed. Account tools can now use the authenticated account.",
      };
    }),
  );

  server.registerTool(
    "psn_cancel_login",
    {
      title: "Cancel PSN login",
      // Closes the login browser and removes its temporary profile.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      description:
        "Close the temporary browser profile opened by psn_begin_login without saving credentials.",
      inputSchema: z.object({}),
    },
    handle(async () => {
      await cancelBrowserLogin();
      return { cancelled: true };
    }),
  );
}
