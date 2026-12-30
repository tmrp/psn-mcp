import { test } from "node:test";
import assert from "node:assert/strict";
import type { PsnApi } from "../psn/api.js";
import type { BasicPresence, UserProfile } from "../psn/types.js";
import { getFriendsPresence, resolveFriendProfiles } from "../tools/friends.js";

function psnStub(
  getProfile: (id: string) => Promise<Partial<UserProfile>>,
): Pick<PsnApi, "getProfile"> {
  return { getProfile: getProfile as PsnApi["getProfile"] };
}

test("resolveFriendProfiles resolves account ids to lightweight profiles, in order", async () => {
  const psn = psnStub(async (id) => ({
    onlineId: `Player_${id}`,
    isPlus: id === "111",
  }));

  const resolved = await resolveFriendProfiles(psn, ["111", "222", "333"]);

  assert.deepEqual(resolved, [
    { accountId: "111", onlineId: "Player_111", isPlus: true },
    { accountId: "222", onlineId: "Player_222", isPlus: false },
    { accountId: "333", onlineId: "Player_333", isPlus: false },
  ]);
});

test("resolveFriendProfiles falls back to a bare account id when a profile can't be fetched", async () => {
  const psn = psnStub(async (id) => {
    if (id === "222") throw new Error("profile is private");
    return { onlineId: `Player_${id}`, isPlus: false };
  });

  const resolved = await resolveFriendProfiles(psn, ["111", "222", "333"]);

  assert.deepEqual(resolved, [
    { accountId: "111", onlineId: "Player_111", isPlus: false },
    { accountId: "222" },
    { accountId: "333", onlineId: "Player_333", isPlus: false },
  ]);
});

const PLAYING: BasicPresence = {
  accountId: "1",
  availability: "availableToPlay",
  primaryPlatformInfo: { onlineStatus: "online", platform: "PS5" },
  gameTitleInfoList: [{ npTitleId: "PPSA00001_00", titleName: "Example Game" }],
};
const OFFLINE: BasicPresence = {
  accountId: "2",
  availability: "unavailable",
  primaryPlatformInfo: {
    onlineStatus: "offline",
    platform: "PS5",
    lastOnlineDate: "2026-12-01T10:00:00.000Z",
  },
};
// Signed in to the PlayStation App only: no console is online.
const ON_APP: BasicPresence = {
  accountId: "3",
  availability: "availableToCommunicate",
  primaryPlatformInfo: { onlineStatus: "offline", platform: "PS5" },
};

/** Friends 1-3 have presence; friend 4's presence is hidden. */
function friendsPresenceStub() {
  const calls = {
    getFriends: [] as unknown[][],
    getPresences: [] as string[][],
    getProfile: [] as string[],
  };
  const psn = {
    getFriends: async (...args: unknown[]) => {
      calls.getFriends.push(args);
      return {
        friends: ["2", "1", "4", "3"],
        totalItemCount: 9,
        nextOffset: 4,
      };
    },
    getPresences: async (ids: readonly string[]) => {
      calls.getPresences.push([...ids]);
      return new Map(
        [PLAYING, OFFLINE, ON_APP].map((p) => [p.accountId!, p] as const),
      );
    },
    getProfile: async (id: string) => {
      calls.getProfile.push(id);
      return { onlineId: `Player_${id}`, isPlus: false };
    },
  } as unknown as Pick<PsnApi, "getFriends" | "getPresences" | "getProfile">;
  return { psn, calls };
}

test("getFriendsPresence returns online friends and resolves profiles only for them", async () => {
  const { psn, calls } = friendsPresenceStub();

  const result = await getFriendsPresence(psn, "me", {
    onlineOnly: true,
    limit: 4,
    offset: 0,
  });

  assert.deepEqual(calls.getFriends, [["me", 4, 0]]);
  assert.deepEqual(calls.getPresences, [["2", "1", "4", "3"]]);
  assert.deepEqual(calls.getProfile.sort(), ["1", "3"]);
  assert.deepEqual(result, {
    totalItemCount: 9,
    nextOffset: 4,
    checkedCount: 4,
    onlineCount: 2,
    presenceUnavailableCount: 1,
    friends: [
      {
        accountId: "1",
        onlineId: "Player_1",
        isPlus: false,
        availability: "availableToPlay",
        primaryPlatformInfo: { onlineStatus: "online", platform: "PS5" },
        gameTitleInfoList: [
          { npTitleId: "PPSA00001_00", titleName: "Example Game" },
        ],
      },
      {
        accountId: "3",
        onlineId: "Player_3",
        isPlus: false,
        availability: "availableToCommunicate",
        primaryPlatformInfo: { onlineStatus: "offline", platform: "PS5" },
      },
    ],
  });
});

test("getFriendsPresence lists every friend, online first, when onlineOnly is off", async () => {
  const { psn, calls } = friendsPresenceStub();

  const result = await getFriendsPresence(psn, "123", {
    onlineOnly: false,
    limit: 4,
    offset: 4,
  });

  assert.deepEqual(calls.getFriends, [["123", 4, 4]]);
  assert.equal(result.onlineCount, 2);
  assert.deepEqual(
    result.friends.map((friend) => friend.accountId),
    ["1", "3", "2", "4"],
  );
  assert.equal(
    result.friends[2].primaryPlatformInfo?.lastOnlineDate,
    "2026-12-01T10:00:00.000Z",
  );
  // A friend whose presence PSN hides still appears, with profile fields only.
  assert.deepEqual(result.friends[3], {
    accountId: "4",
    onlineId: "Player_4",
    isPlus: false,
  });
});
