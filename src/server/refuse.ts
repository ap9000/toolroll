/**
 * Console refusal response helper extracted from `src/server/chrome.ts`, backed by
 * `bareOutPage` (`src/server/bare-document.ts`) when no framed refusal handler is active.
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
  const body = html`<div class="k-refusal">${status === 404
    ? html`<header class="k-ph"><p class="k-ph-t">Not found</p></header><div class="k-tb"><h1>Not found</h1></div><div class="k-nf"><div class="k-empty"><p class="k-empty-t">${generic ? NOT_FOUND.title(path) : message}</p><p class="k-empty-x">${generic ? NOT_FOUND.text : "Work has every task and what needs you."}</p><div class="k-acts"><a class="k-btn k-btn-outline k-btn-sm" href="/"><span class="k-face">Go to Work</span></a></div></div></div>`
    : html`<div class="k-doc"><a class="k-backlink" href="${backHref}">Back</a><header class="k-dh"><div><h1>Request refused</h1></div></header>${alertNotice(message)}<div class="k-acts">${act === undefined ? html`<a class="k-btn k-btn-outline" href="${backHref}"><span class="k-face">Go back</span></a>` : html`<a class="k-btn k-btn-primary" href="${act.href}"><span class="k-face">${act.label}</span></a>`}</div></div>`}</div>`;
  const framed = requestContext.getStore()?.refusal;
  if (framed !== undefined && who.via === "cookie") return framed(response, status, body);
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
