/** What an MCP sign-in's token may do (mcp-oauth.ts grants it). Apart from the sign-in pages, so a remote command
 * checks its token without loading them. */
import type { Store } from "./store.js";

export const RESOURCE_PATH = "/mcp";
/**
 * Whether an API token may sign in to this request's path now. An ordinary token: yes (its own checks are elsewhere).
 * An MCP sign-in's token: only at /mcp, only while its access secret is fresh and the account is at the generation
 * that consented.
 */
export function oauthTokenAllowed(store: Store, tokenId: string, path: string, now: Date): boolean {
  const grant = store.oauthGrant(tokenId);
  if (grant === null) return store.apiTokenSecret(tokenId)?.row.purpose === "api";
  if (path !== RESOURCE_PATH || !(Date.parse(grant.accessExpiresAt) > now.getTime())) return false;
  const account = store.accountOf(grant.account);
  return account !== null && account.revokedAt === null && account.generation === grant.generation;
}

/** The projects an MCP sign-in's token was granted (the person's live access still applies), or null for an ordinary token. */
export const oauthProjects = (store: Store, tokenId: string): string[] | null => store.oauthGrant(tokenId)?.projects ?? null;
