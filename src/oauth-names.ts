/** The names a tool connected by signing in keeps its secrets under (oauth-run-token.ts), and whether a tool is one:
 * free of the token code and its schemas, so the browser's Settings views can read them. */
import type { ToolSpec } from "./contracts/integration-metadata.js";

/** The secrets a connected tool keeps: the bearer the MCP server takes, and what renewing it needs. */
export const ACCESS = "OAUTH_ACCESS_TOKEN", REFRESH = "OAUTH_REFRESH_TOKEN", CLIENT = "OAUTH_CLIENT_ID", CLIENT_SECRET = "OAUTH_CLIENT_SECRET",
  TOKEN_URL = "OAUTH_TOKEN_URL", EXPIRES = "OAUTH_EXPIRES_AT", RESOURCE = "OAUTH_RESOURCE";
/** The scope the sign-in granted, kept beside its token. Not one of the spec's secrets, so it never reaches a launch. */
export const GRANTED = "OAUTH_GRANTED_SCOPE";
/** Where the service revokes a token (RFC 7009), when its sign-in said. Not one of the spec's secrets either. */
export const REVOKE_URL = "OAUTH_REVOKE_URL";

/** A tool connected by signing in: a web tool whose sign-in is the access token. */
export const signedIn = (spec: Pick<ToolSpec, "transport" | "bearer">): boolean => spec.transport === "http" && spec.bearer === ACCESS;
