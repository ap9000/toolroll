// @vitest-environment happy-dom
/**
 * React UI kit security rules (src/design/KIT.md "Approval"):
 * - KApprove renders nothing when approval is automatic, opens a password popover when password is required
 *   (including way-in even under Passwordless), and rejects synthetic non-trusted click events.
 * - PostForm injects the FormToken CSRF field and prevents empty-token POST submission.
 */
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { approvalAsk, type ApprovalFacts, type ApprovalKind } from "../../../design/kit.js";
import { FormToken, PostForm } from "../post-form.js";
import { KApprove, pressedByPerson } from "./k-approve.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("KApprove security rules", () => {
  test.each<[ApprovalKind, ApprovalFacts, "password" | "click" | "automatic"]>([
    ["standard", { passwordless: false, remembered: false }, "password"],
    ["standard", { passwordless: false, remembered: true }, "click"],
    ["standard", { passwordless: true, remembered: false }, "click"],
    ["step-up", { passwordless: false, remembered: true }, "password"],
    ["step-up", { passwordless: true, remembered: false }, "click"],
    ["none", { passwordless: false, remembered: false }, "click"],
    ["way-in", { passwordless: true, remembered: true }, "password"],
    ["way-in", { passwordless: true, remembered: true, automatic: true }, "password"],
    ["standard", { passwordless: false, remembered: false, automatic: true }, "automatic"],
    ["none", { passwordless: false, remembered: false, automatic: true }, "automatic"],
  ])("%s %j -> %s", (kind, facts, expected) => {
    expect(approvalAsk(kind, facts)).toBe(expected);
    const markup = renderToStaticMarkup(createElement(KApprove, {
      kind,
      facts,
      label: "Approve",
      terms: "Approve task",
      onApprove: async () => null,
    }));
    if (expected === "automatic") {
      expect(markup).toBe("");
    } else if (expected === "password") {
      expect(markup).toContain('aria-haspopup="dialog"');
    } else {
      expect(markup).not.toContain('aria-haspopup="dialog"');
    }
  });

  test("clicking KApprove with password asks in popover with required current-password token field and rejects untrusted clicks", async () => {
    expect(pressedByPerson({ nativeEvent: { isTrusted: false } })).toBe(false);
    expect(pressedByPerson({ nativeEvent: { isTrusted: true } })).toBe(true);
    const onApprove = vi.fn(async () => null);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(KApprove, {
          kind: "way-in",
          facts: { passwordless: true, remembered: true },
          label: "Create invite link",
          terms: "Invite term",
          onApprove,
        }));
      });
      const trigger = host.querySelector("button")!;
      await act(async () => {
        trigger.click();
      });
      const input = document.body.querySelector<HTMLInputElement>('input[type="password"][name="token"]');
      expect(input).not.toBeNull();
      expect(input!.autocomplete).toBe("current-password");
      expect(input!.required).toBe(true);
      expect(onApprove).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  test("PostForm carries FormToken CSRF hidden input", () => {
    const markup = renderToStaticMarkup(
      createElement(FormToken.Provider, { value: "csrf-secret-1" }, createElement(PostForm, { action: "/t/x/approve" }, createElement("button", { type: "submit" }, "Go"))),
    );
    expect(markup).toContain('method="post"');
    expect(markup).toContain('action="/t/x/approve"');
    expect(markup).toContain('<input type="hidden" name="csrf" value="csrf-secret-1"/>');
  });
});
