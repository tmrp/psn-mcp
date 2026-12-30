import type { GameTrophyTitle, Trophy, TrophyTitle } from "../../psn/types.js";

// A base game with a platinum plus one add-on. Trophies 1 and 4 are earned.
export const DEFINITIONS: Trophy[] = [
  {
    trophyId: 0,
    trophyHidden: false,
    trophyType: "platinum",
    trophyName: "All Done",
    trophyDetail: "Earn every other trophy.",
    trophyIconUrl: "https://example.test/0.png",
    trophyGroupId: "default",
  },
  {
    trophyId: 1,
    trophyHidden: false,
    trophyType: "bronze",
    trophyName: "First Steps",
    trophyDetail: "Finish the tutorial.",
    trophyIconUrl: "https://example.test/1.png",
    trophyGroupId: "default",
  },
  {
    trophyId: 2,
    trophyHidden: true,
    trophyType: "gold",
    trophyName: "The End",
    trophyDetail: "Finish the story.",
    trophyIconUrl: "https://example.test/2.png",
    trophyGroupId: "default",
  },
  {
    trophyId: 3,
    trophyHidden: false,
    trophyType: "silver",
    trophyName: "Collector",
    trophyDetail: "Find every collectible.",
    trophyIconUrl: "https://example.test/3.png",
    trophyGroupId: "default",
  },
  {
    trophyId: 4,
    trophyHidden: false,
    trophyType: "bronze",
    trophyName: "Islander",
    trophyDetail: "Reach the island.",
    trophyIconUrl: "https://example.test/4.png",
    trophyGroupId: "001",
  },
];
export const STATES: Trophy[] = [
  {
    trophyId: 0,
    trophyHidden: false,
    trophyType: "platinum",
    earned: false,
    trophyRare: 0,
    trophyEarnedRate: "2.1",
  },
  {
    trophyId: 1,
    trophyHidden: false,
    trophyType: "bronze",
    earned: true,
    earnedDateTime: "2026-11-02T20:00:00Z",
    trophyRare: 3,
    trophyEarnedRate: "91.4",
  },
  {
    trophyId: 2,
    trophyHidden: true,
    trophyType: "gold",
    earned: false,
    trophyRare: 2,
    trophyEarnedRate: "34.0",
  },
  {
    trophyId: 3,
    trophyHidden: false,
    trophyType: "silver",
    earned: false,
    trophyRare: 1,
    trophyEarnedRate: "8.5",
  },
  {
    trophyId: 4,
    trophyHidden: false,
    trophyType: "bronze",
    earned: true,
    earnedDateTime: "2026-12-05T09:30:00Z",
    trophyRare: 2,
    trophyEarnedRate: "40.2",
  },
];
export const EXAMPLE_SET: GameTrophyTitle = {
  npServiceName: "trophy2",
  npCommunicationId: "NPWR00001_00",
  trophyTitleName: "Example Game",
};

export function trophyTitle(
  npCommunicationId: string,
  trophyTitleName: string,
  lastUpdatedDateTime: string,
  trophyTitlePlatform = "PS5",
): TrophyTitle {
  return {
    npServiceName: trophyTitlePlatform === "PS5" ? "trophy2" : "trophy",
    npCommunicationId,
    trophyTitleName,
    trophyTitleIconUrl: `https://example.test/${npCommunicationId}.png`,
    trophyTitlePlatform,
    hasTrophyGroups: false,
    definedTrophies: { bronze: 10, silver: 5, gold: 2, platinum: 1 },
    progress: 40,
    earnedTrophies: { bronze: 6, silver: 1, gold: 0, platinum: 0 },
    lastUpdatedDateTime,
  };
}

export function earnedTrophy(
  trophyId: number,
  earnedDateTime: string | undefined,
  trophyType: Trophy["trophyType"] = "bronze",
): Trophy {
  return {
    trophyId,
    trophyHidden: false,
    trophyType,
    earned: earnedDateTime !== undefined,
    ...(earnedDateTime ? { earnedDateTime } : {}),
    trophyRare: 2,
    trophyEarnedRate: "40.0",
  };
}

export function trophyDefinition(trophyId: number, trophyName: string): Trophy {
  return {
    trophyId,
    trophyHidden: false,
    trophyType: "bronze",
    trophyName,
    trophyDetail: `How to earn ${trophyName}.`,
    trophyIconUrl: `https://example.test/${trophyId}.png`,
    trophyGroupId: "default",
  };
}
