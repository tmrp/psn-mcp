import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { PsnApi } from "../psn/api.js";
import { mapWithConcurrency } from "../psn/concurrency.js";
import type { BasicPresence } from "../psn/types.js";
import { handle, READS_PSN, userParam } from "./common.js";

/**
 * How many friend profiles to resolve at once. The friends endpoint returns
 * bare account ids, so each friend needs a profile lookup; bounding the
 * parallelism keeps a large friends list from fanning out into hundreds of
 * simultaneous PSN requests.
 */
const FRIEND_RESOLUTION_CONCURRENCY = 8;

interface ResolvedFriend {
  accountId: string;
  onlineId?: string;
  isPlus?: boolean;
}

/**
 * Resolves bare friend account ids to lightweight profiles, capping the number
 * of in-flight requests. A profile that can't be fetched (e.g. the friend's
 * privacy settings) falls back to just the account id.
 */
export async function resolveFriendProfiles(
  psn: Pick<PsnApi, "getProfile">,
  accountIds: readonly string[],
): Promise<ResolvedFriend[]> {
  return mapWithConcurrency(
    accountIds,
    FRIEND_RESOLUTION_CONCURRENCY,
    async (id) => {
      try {
        const profile = await psn.getProfile(id);
        return {
          accountId: id,
          onlineId: profile.onlineId,
          isPlus: profile.isPlus,
        };
      } catch {
        return { accountId: id };
      }
    },
  );
}

/**
 * Online on a console, or reachable some other way such as the PlayStation
 * App. PSN reports an availability of "unavailable" for offline friends.
 */
function isOnline(presence: BasicPresence | undefined): boolean {
  if (!presence) return false;
  return (
    presence.primaryPlatformInfo?.onlineStatus === "online" ||
    (presence.availability !== undefined &&
      presence.availability !== "unavailable")
  );
}

export interface FriendsPresenceOptions {
  onlineOnly: boolean;
  limit: number;
  offset: number;
}

/**
 * Presence for one page of a friends list, fetched in bulk. Profiles are
 * resolved only for the friends returned, so with `onlineOnly` an offline
 * friend costs nothing beyond its share of a presence batch.
 */
export async function getFriendsPresence(
  psn: Pick<PsnApi, "getFriends" | "getPresences" | "getProfile">,
  accountId: string,
  { onlineOnly, limit, offset }: FriendsPresenceOptions,
) {
  const page = await psn.getFriends(accountId, limit, offset);
  const presences = await psn.getPresences(page.friends);
  const online = page.friends.filter((id) => isOnline(presences.get(id)));
  const offline = page.friends.filter((id) => !isOnline(presences.get(id)));
  const profiles = await resolveFriendProfiles(
    psn,
    onlineOnly ? online : [...online, ...offline],
  );

  return {
    totalItemCount: page.totalItemCount,
    nextOffset: page.nextOffset,
    checkedCount: page.friends.length,
    onlineCount: online.length,
    presenceUnavailableCount: page.friends.filter((id) => !presences.has(id))
      .length,
    friends: profiles.map((profile) => {
      const { accountId: _, ...presence } =
        presences.get(profile.accountId) ?? {};
      return { ...profile, ...presence };
    }),
  };
}

export function registerFriendTools(server: McpServer, psn: PsnApi): void {
  server.registerTool(
    "psn_get_friends",
    {
      title: "Get PSN friends",
      annotations: READS_PSN,
      description:
        "List a user's PSN friends with their profiles. Friends lists other than your " +
        "own are only visible if that user's privacy settings allow it.",
      inputSchema: z.object({
        user: userParam.default("me"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .default(50)
          .describe("Max friends to return."),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Pagination offset."),
      }),
    },
    handle(async ({ user, limit, offset }) => {
      const accountId = await psn.resolveAccountId(user);
      const friends = await psn.getFriends(accountId, limit, offset);
      // The friends endpoint returns bare account ids; resolve them to profiles.
      const profiles = await resolveFriendProfiles(psn, friends.friends);
      return {
        totalItemCount: friends.totalItemCount,
        nextOffset: friends.nextOffset,
        friends: profiles,
      };
    }),
  );

  server.registerTool(
    "psn_get_presence",
    {
      title: "Get PSN presence",
      annotations: READS_PSN,
      description:
        "Get a user's current online status: whether they are online, on which " +
        "platform (PS5/PS4), what game they are playing, and when they were last online.",
      inputSchema: z.object({ user: userParam.default("me") }),
    },
    handle(async ({ user }) =>
      psn.getBasicPresence(await psn.resolveAccountId(user)),
    ),
  );

  server.registerTool(
    "psn_get_friends_presence",
    {
      title: "Get PSN friends' presence",
      annotations: READS_PSN,
      description:
        "See which of a user's PSN friends are online right now, on which platform, " +
        "and what they are playing, in one call. Prefer this over calling " +
        "psn_get_presence for each friend. Friends lists other than your own are " +
        "only visible if that user's privacy settings allow it.",
      inputSchema: z.object({
        user: userParam.default("me"),
        onlineOnly: z
          .boolean()
          .default(true)
          .describe(
            "Return only friends who are online. Set false to return every friend " +
              "checked, online first, with last-online dates; that looks up a profile " +
              "per friend, so pass a smaller limit.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .default(500)
          .describe(
            "Max friends to check, which can exceed the number returned.",
          ),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe(
            "Offset into the friends list. Pass the returned nextOffset to check more.",
          ),
      }),
    },
    handle(async ({ user, onlineOnly, limit, offset }) =>
      getFriendsPresence(psn, await psn.resolveAccountId(user), {
        onlineOnly,
        limit,
        offset,
      }),
    ),
  );
}
