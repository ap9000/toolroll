import type { ServerResponse } from "node:http";
import { expect, test } from "vitest";
import { sendJson } from "./json-response.js";

function captureResponse() {
  let statusCode = 0;
  let headers: Record<string, string> = {};
  let body = "";
  const response = {
    writeHead(status: number, hdrs: Record<string, string>) {
      statusCode = status;
      headers = hdrs;
      return this;
    },
    end(payload?: string) {
      body = payload ?? "";
      return this;
    },
  } as unknown as ServerResponse;
  return { response, result: () => ({ statusCode, headers, body }) };
}

test("sendJson writes UTF-8 JSON with default header order and exact byte content-length", () => {
  const cap = captureResponse();
  sendJson(cap.response, 201, { ok: true, note: "café" });
  const got = cap.result();
  expect(got.statusCode).toBe(201);
  expect(got.body).toBe('{"ok":true,"note":"café"}');
  expect(Object.keys(got.headers)).toEqual(["content-type", "cache-control", "content-length"]);
  expect(got.headers).toEqual({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(Buffer.byteLength('{"ok":true,"note":"café"}')),
  });
});

test("sendJson appends extraHeaders and lets extraHeaders override defaults", () => {
  const cap = captureResponse();
  sendJson(cap.response, 429, { error: "rate-limited" }, { "retry-after": "30", "cache-control": "private, no-store" });
  const got = cap.result();
  expect(got.statusCode).toBe(429);
  expect(Object.keys(got.headers)).toEqual(["content-type", "cache-control", "content-length", "retry-after"]);
  expect(got.headers["cache-control"]).toBe("private, no-store");
  expect(got.headers["retry-after"]).toBe("30");
});
