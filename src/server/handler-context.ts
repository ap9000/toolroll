import type { IncomingMessage,ServerResponse } from 'node:http';
import type { RouteDeclaration } from './route-table.js';
import { type Who } from "./session.js";
export interface HandlerContext { url: URL; who: Who; request: IncomingMessage; response: ServerResponse; route: RouteDeclaration; now: Date; project: string | null; chosenProject: string | null; posted: URLSearchParams; proveWork?: () => boolean;
  /** A paired iPhone approver's Needs-you asks, derived by the companion read from the device's own access (reads.ts):
   * a bearer read otherwise carries none (pages.ts visitList). */
  companionAsks?: import("./work-read.js").AskInputs; }
export interface EdgeContext { route: RouteDeclaration; url: URL; who: Who | null; request: IncomingMessage; response: ServerResponse; method: string; }
