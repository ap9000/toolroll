/**
 * A running worker or console can outlive its dist directory during an update.
 * Load every service deferred by operate.ts before a loop or thread accepts work.
 */
export { createDecisionServer } from "./serve.js";
export { warmWorkspaceRenderer } from "./workspace-ssr.js";
export { startBackups } from "./backup.js";
export { startLiveBackups } from "./live-backup.js";
import "./mcp.js";
import "./mcp-oauth.js";
import "./lead-cli.js";
import "./lead-doors.js";
export { followBridge } from "./telegram.js";
export { followDiscord } from "./discord.js";
export { followSlack } from "./slack.js";
export { followTeams } from "./teams.js";
