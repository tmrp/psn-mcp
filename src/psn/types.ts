/** Shapes returned by the PSN API. Fields are optional where PSN omits them. */

export interface UserProfile {
  onlineId: string;
  accountId?: string;
  aboutMe?: string;
  avatars?: Array<{ size: string; url: string }>;
  languages?: string[];
  isPlus?: boolean;
  isOfficiallyVerified?: boolean;
  isMe?: boolean;
}

export interface UniversalSearchResult {
  domain: string;
  domainResponse: {
    totalResultCount: number;
    results?: Array<{
      id: string;
      socialMetadata?: {
        accountId: string;
        onlineId: string;
        verifiedUserName?: string;
        avatarUrl?: string;
        isPsPlus?: boolean;
        relationshipState?: string;
      };
    }>;
  };
}

export interface UniversalSearchResponse {
  domainResponses: UniversalSearchResult["domainResponse"][];
}

export interface FriendsResponse {
  friends: string[];
  totalItemCount: number;
  nextOffset?: number;
  previousOffset?: number;
}

export interface BasicPresence {
  accountId?: string;
  availability?: string;
  lastAvailableDate?: string;
  primaryPlatformInfo?: {
    onlineStatus?: string;
    platform?: string;
    lastOnlineDate?: string;
  };
  gameTitleInfoList?: Array<{
    npTitleId: string;
    titleName: string;
    format?: string;
    launchPlatform?: string;
    conceptIconUrl?: string;
  }>;
}

export interface TrophySummary {
  accountId: string;
  trophyLevel: number;
  progress: number;
  tier: number;
  earnedTrophies: TrophyCounts;
}

export interface TrophyCounts {
  bronze: number;
  silver: number;
  gold: number;
  platinum: number;
}

export interface TrophyTitle {
  npServiceName: "trophy" | "trophy2";
  npCommunicationId: string;
  trophyTitleName: string;
  trophyTitleDetail?: string;
  trophyTitleIconUrl?: string;
  platinumTrophyIconUrl?: string;
  trophyTitlePlatform: string;
  hasTrophyGroups: boolean;
  definedTrophies: TrophyCounts;
  progress: number;
  earnedTrophies: TrophyCounts;
  hiddenFlag?: boolean;
  lastUpdatedDateTime: string;
}

export interface TrophyTitlesResponse {
  trophyTitles: TrophyTitle[];
  totalItemCount: number;
  nextOffset?: number;
}

export interface Trophy {
  trophyId: number;
  trophyHidden: boolean;
  trophyType: "bronze" | "silver" | "gold" | "platinum";
  trophyName?: string;
  trophyDetail?: string;
  trophyIconUrl?: string;
  trophyGroupId?: string;
  // Fields present only on "earned trophies for a user" responses:
  earned?: boolean;
  earnedDateTime?: string;
  trophyEarnedRate?: string;
  trophyRare?: number;
  progress?: string;
  progressRate?: number;
}

export interface TrophiesResponse {
  trophySetVersion: string;
  hasTrophyGroups: boolean;
  trophies: Trophy[];
  totalItemCount: number;
  nextOffset?: number;
}

/** A trophy set's name and its groups: the base game plus one per add-on. */
export interface TrophyGroupsResponse {
  trophySetVersion?: string;
  trophyTitleName: string;
  trophyTitleDetail?: string;
  trophyTitleIconUrl?: string;
  trophyTitlePlatform?: string;
  definedTrophies?: TrophyCounts;
  trophyGroups: Array<{
    trophyGroupId: string;
    trophyGroupName?: string;
    trophyGroupDetail?: string;
    trophyGroupIconUrl?: string;
    definedTrophies?: TrophyCounts;
  }>;
}

/** A trophy set a game maps to, with the user's progress in it. */
export interface GameTrophyTitle {
  npServiceName: "trophy" | "trophy2";
  npCommunicationId: string;
  trophyTitleName: string;
  trophyTitleDetail?: string;
  trophyTitleIconUrl?: string;
  hasTrophyGroups?: boolean;
  trophyGroupCount?: number;
  definedTrophies?: TrophyCounts;
  progress?: number;
  earnedTrophies?: TrophyCounts;
  lastUpdatedDateTime?: string;
}

export interface GameTrophyTitlesResponse {
  titles: Array<{ npTitleId: string; trophyTitles: GameTrophyTitle[] }>;
}

export interface PlayedGame {
  titleId: string;
  name: string;
  localizedName?: string;
  imageUrl?: string;
  category: string;
  /** How the account has the game, such as "none(purchased)" or "ps_plus". */
  service?: string;
  playCount?: number;
  firstPlayedDateTime?: string;
  lastPlayedDateTime?: string;
  playDuration?: string;
  /**
   * The game this title belongs to. `titleIds` lists every title sold as part
   * of it: its PS4 and PS5 versions, regional releases, editions, and demos.
   */
  concept?: {
    id?: number;
    name?: string;
    titleIds?: string[];
    genres?: string[];
  };
}

export interface PlayedGamesResponse {
  titles: PlayedGame[];
  totalItemCount: number;
  nextOffset?: number;
}

/** A digital library entitlement, which may include free or PS Plus games. */
export interface PurchasedGame {
  titleId: string;
  name: string;
  platform: string;
  productId: string;
  entitlementId: string;
  conceptId?: string | null;
  image?: { url: string } | null;
  isActive?: boolean;
  isDownloadable?: boolean;
  isPreOrder?: boolean;
  membership?: string | null;
  /** Optional play-history fields, populated when includePlayTime is requested. */
  playDuration?: string;
  playCount?: number;
  firstPlayedDateTime?: string;
  lastPlayedDateTime?: string;
}

/**
 * An entry on the authenticated account's store wishlist: a product, or a
 * game that has no product to buy yet, whose `id` is then a concept id.
 */
export interface WishlistItem {
  __typename?: string;
  id: string;
  name: string;
  platforms?: string[] | null;
  boxArt?: { url?: string | null } | null;
  /** Absent for an item the store cannot price in the account's region. */
  price?: {
    basePrice?: string | null;
    discountedPrice?: string | null;
    discountText?: string | null;
    isFree?: boolean | null;
    isExclusive?: boolean | null;
    isTiedToSubscription?: boolean | null;
    serviceBranding?: string[] | null;
  } | null;
  localizedStoreDisplayClassification?: string | null;
}

/** The store community's rating of a product. */
export interface ProductRating {
  averageRating: number;
  totalRatingsCount: number;
  /** The store's classification, such as "FULL_GAME", "GAME_BUNDLE", or "DEMO". */
  type?: string;
}

export interface PurchasedGamesPageInfo {
  isLast: boolean;
  offset: number;
  size: number;
  totalCount: number;
}

export interface PurchasedGamesResponse {
  games: PurchasedGame[];
  /** Library results are still returned if the optional play-history lookup fails. */
  playTimeError?: string;
  /** Sony pagination, or filtered pagination after a complete NONE scan. */
  pageInfo?: PurchasedGamesPageInfo;
  /** For NONE, present only after all matching entitlements have been counted. */
  totalItemCount?: number;
  /** Position in the selected membership's results. NONE uses matching entries. */
  nextOffset?: number;
}
