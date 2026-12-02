/**
 * Console refusal response helper extracted from `src/server/chrome.ts`: inside the workspace it is the refusal view
 * (browser/views/pages-extra-view.tsx RefusalView), else `bareOutPage` (`src/server/bare-document.ts`).
 */
import type { ServerResponse } from "node:http";
import { NOT_FOUND } from "../design/kit.js";
import { html } from "../html.js";
import { bareOutPage } from "./bare-document.js";
import { page, refusedInPlace, respond } from "./http.js";
import { requestContext } from "./request-context.js";
import type { Who } from "./session.js";

const alertNotice = (text: string): ReturnType<typeof html> =>
  html`<p class="k-notice" role="alert"><svg class="k-i k-i-sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16.5v.5"/></svg><span>${text}</span></p>`;

export function refuse(
  response: ServerResponse,
  who: Who | null,
  status: number,
  message: string,
  backHref = "/",
  act?: { label: string; href: string },
): void {
  if (who === null || who.via === "bearer") {
    return respond(response, status, "text/plain; charset=utf-8", message);
  }
  if (refusedInPlace(response, status, message)) return;
  const path = new URL(requestContext.getStore()?.returnTo ?? "/", "http://standing-orders.local").pathname;
  const generic = /^there'?s no page at this address\.?$/i.test(message.replace("\u2019", "'"));
  const framed = requestContext.getStore()?.refusal;
  if (framed !== undefined && who.via === "cookie") {
    return framed(response, status, {
      kind: "refusal", message, backHref, act: act ?? null,
      notFound: status === 404 ? { path, title: generic ? NOT_FOUND.title(path) : message, text: generic ? NOT_FOUND.text : "Work has every task and what needs you." } : null,
    });
  }
  return page(
    response,
    status,
    bareOutPage(status === 404 ? "Not found" : "Request refused", {
      title: status === 404 ? "Not found" : "Request refused",
      body: html`<div class="k-refusal">${alertNotice(status === 404 && generic ? `There\u2019s no page at ${path}.` : message)}</div>`,
      foot:
        act === undefined
          ? html`<a class="k-link" href="${status === 404 ? "/" : backHref}">${status === 404 ? "Go to Work" : "Go back"}</a>`
          : html`<a class="k-link" href="${act.href}">${act.label}</a>`,
    }),
  );
}
