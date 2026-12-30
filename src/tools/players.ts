import type { PsnApi } from "../psn/api.js";

/** Whether two resolved user references name one account. */
async function isSameAccount(
  psn: Pick<PsnApi, "getOwnAccountId">,
  accountId: string,
  otherAccountId: string,
): Promise<boolean> {
  if (accountId === otherAccountId) return true;
  if (accountId !== "me" && otherAccountId !== "me") return false;
  // "me" and a numeric id are one account when the id is the caller's own.
  const ownAccountId = await psn.getOwnAccountId();
  return ownAccountId === (accountId === "me" ? otherAccountId : accountId);
}

export async function resolvePlayers(
  psn: Pick<PsnApi, "resolveAccountId" | "getOwnAccountId">,
  user: string,
  otherUser: string,
) {
  const [accountId, otherAccountId] = await Promise.all([
    psn.resolveAccountId(user),
    psn.resolveAccountId(otherUser),
  ]);
  if (await isSameAccount(psn, accountId, otherAccountId)) {
    throw new Error(
      "user and otherUser are the same account. Pass two different players.",
    );
  }
  return { accountId, otherAccountId };
}
