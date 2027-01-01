import { expect, test } from 'vitest';
import { matchRoute, ROUTES } from './route-table.js';

// Independent of both ROUTES and the password list: browser-only actions without passwords remain distinct from step-up ceremonies.
const COOKIE_ONLY_POSTS = [
  'edge.oauth-consent', 'code.act-other', 'code.answer-send', 'code.continue-send', 'code.recover-send', 'code.resume-send',
  'code.send-send', 'code.ship-send', 'code.start', 'code.stop-send', 'flow.hooks-address', 'flow.linear-key', 'flow.secrets', 'flow.trigger.secret', 'flow.trigger.scope', 'flow.trigger.sender', 'flow.trigger.setup', 'flow.unattended', 'flow.browser', 'flow.browser-off',
  'spend.budget', 'settings.openrouter-key-keep', 'settings.models-agent', 'settings.models-apply', 'settings.models-accept', 'settings.models-keep', 'settings.models-suggest-on', 'settings.models-try', 'settings.project-delete', 'settings.project-fallback', 'settings.project-live-view', 'settings.project-network', 'settings.project-sandbox', 'settings.project-writes', 'settings.project-check-access', 'settings.policy-send', 'settings.approval-send',
  'settings.request-limits-send', 'settings.sessions-send', 'settings.sign-in-send', 'settings.updates-send',
  'settings.updates-seen-send', 'settings.updates-cancel-send', 'settings.updates-rollback-send', 'settings.retention-send',
  'settings.storage-deep-check',
  'settings.storage-send', 'settings.storage-clean-send', 'settings.storage-discard-send',
  'settings.pull-requests-send', 'settings.checks-send', 'settings.backups-send', 'settings.data-send',
  'settings.monitoring-send', 'settings.tools-connect-send', 'settings.tools-change-send',
  'control.setup-approve', 'control.instructions-approve', 'settings.slack-alerts', 'settings.slack-connect', 'settings.slack-disconnect', 'settings.slack-pair', 'settings.slack-unpair', 'settings.teams-alerts', 'settings.teams-connect', 'settings.teams-disconnect', 'settings.teams-pair', 'settings.teams-unpair',
  'settings.discord-alerts', 'settings.discord-connect', 'settings.discord-disconnect', 'settings.discord-pair', 'settings.discord-unpair', 'settings.telegram-retry', 'settings.chat-approval-confirm',
  'settings.chat-approval-save', 'settings.chat-approval-off', 'settings.telegram-pair', 'settings.telegram-unpair',
  'fleet.register', 'mode.confirm', 'mode.sign', 'people.projects', 'people.invite', 'people.invite-revoke',
  'people.revoke', 'fleet.retire',
  'task.act.approve', 'task.act.reopen', 'task.act.accept-revision', 'task.act.reject-revision',
  'task.act.resume', 'projects.onboard-confirm', 'push.subscribe',
  // A person's own yes from a browser: Build (fast-start.ts), Approve it to keep it, a held release's Let it go on.
  'tasks.fast', 'task.act.keep-grown', 'task.release.go-on',
  // Findings, a repair's draft and evidence from a browser: a person's act, and none of them an approval.
  'task.act.follow-through',
  'chat.config', 'chat.mate-mint', 'chat.mate-follow', 'chat.mate-end', 'chat.mate-new', 'chat.mate-stop', 'chat.mate-take-back',
  // The lead queue: removing your own waiting message, from a browser.
  'chat.queued-remove',
  'agents.seen', 'agents.watch',
  // The shared browser: a person's own session only (its frames are the human view; takeover and fill act as the person).
  'api.browser.open', 'api.browser.takeover', 'api.browser.fill', 'api.browser.close',
  'engine.canvas.capture', 'engine.chat.crew', 'engine.workflow',
  'engine.browser.open', 'engine.browser.takeover', 'engine.browser.fill', 'engine.browser.close',
  // A Flexible thread's owner answering its agent's request, and starting a thread (refused while Flexible is off).
  'agents.live.thread.answer', 'agents.live.thread.start', 'agents.live.thread.turn', 'agents.live.thread.stop', 'agents.live.thread.end', 'agents.live.thread.ship', 'agents.live.thread.ship-cancel', 'agents.live.thread.ship-send-back', 'agents.live.thread.save',
  // Settings → Advanced: the person's own view switch, from their own browser.
  'settings.advanced',
  'chat.send', 'chat.file',
  // Cockpit E: Show in Finder reveals a proved checkout — a person's act in their own browser.
  'run.act.reveal',
  'session.forget-password',
  // Live terminals: an operator's own, from a browser.
  'term.start', 'term.cancel-switch', 'term.close', 'term.remove',
  // The Agents screen: the workbench's own session only (the handler re-proves it), never a token.
  'term.agent-sign-in', 'term.agent-install', 'engine.agents-check',
  // Passwordless: an operator's switch, from a browser (on proves a typed password in the handler; off is one click).
  'settings.passwordless-send', 'settings.phone-access', 'settings.phone-pair', 'settings.phone-remove', 'settings.phone-terminal', 'settings.phone-approvals', 'settings.phone-passkey-enable', 'settings.phone-passkey-revoke', 'settings.phone-passkey-window',
  // A person's own sign-in passkeys, from their own browser (adding and removing take a password typed now in the handler).
  'settings.passkeys-options', 'settings.passkeys-add', 'settings.passkeys-rename', 'settings.passkeys-remove',
  // Easy-start C5: turning local mode off, an operator's step-up from a full browser session.
  'settings.local-mode-off',
  // Solo or team: "It's just me", an operator's credential act from a full browser session.
  'settings.just-me',
  // Fast or Secure owner mode: switching to Secure is one tap; Secure → Fast proves a credential or passkey in the handler.
  'settings.owner-mode',
  // Saving a credential (a provider key, the Telegram bot token, the mail account, a Google account): from a browser.
  'settings.provider-key-send', 'settings.telegram-token-send', 'settings.1password-send', 'settings.email-send', 'settings.google-send',
  // Release approval: an approver's project switch, from a browser (automatic proves a typed password in the handler).
  'settings.release-approval-send', 'settings.fast-approvals',
  // Finish green results automatically: an approver's project switch, from a browser (on proves a typed password in the handler).
  'settings.computer-pair', 'settings.computer-stop', 'settings.computer-use', 'settings.auto-finish-send',
  // Flexible projects: an approver's project switch, from a browser (turning on proves a typed password in the handler).
  'settings.project-flexible',
  // Lead plan approval: an approver's project switch, from a browser (off is one click; on checks a fresh credential).
  'settings.project-lead-plans', 'settings.project-turbo',
  // Quiet page visits (docs/plans/get-side-effects.md): asking this computer's agent CLIs again, listing GitHub
  // repositories, from the person's own page.
  'lead.check', 'projects.github-list',
  // Reading a coding checkout (its changes, the shipping preview): the coding page's own POST.
  'code.changes-read', 'code.ship-preview',
  // Putting tasks away, restoring them, and moving them to the Roadmap: a person's act, from a browser.
  'work.put-away.apply', 'task.act.archive', 'task.act.restore', 'task.act.move-to-roadmap', 'work.move-to-roadmap.preview', 'work.move-to-roadmap',
  // The welcome's Try a sample project: makes and adds a project, from a browser.
  'welcome.sample',
  // Settings → Lead → Quick answers (responsive-chat.md §8): an operator's installation-wide switch for which model
  // answers plain questions, from a browser. No password, and never a bearer's choice.
  'settings.lead-quick',
  // Settings → General: task sizing by a quick model call, an operator's step-up from a browser.
  'settings.task-sizing',
  // Settings → General: interactive agent threads (beta), an operator's step-up from a browser, never a token.
  'settings.flexible',
  // Settings → General: your own Claude sign-in for threads (saved as a credential act, checked again, removed; an
  // operator removes someone else's from People), from a browser only, never a token.
  'settings.flexible-sign-in', 'settings.flexible-sign-in-check', 'settings.flexible-sign-in-clear',
  // Browser-confirmed CLI device pairing: credential step-up from a full browser session only, never a token.
  'edge.connect-pair-confirm',
  // Check agent from console (plan-v2 §Slice B #2 & #8): operator cookie session only, never a token.
  'engine.agents-attest',
  // Start release & console release passkey / phone-push handoff (plan-v2 §Slice B #4, Codex finding 8): approver cookie session only, never a token.
  'release.start', 'task.release.passkey-challenge', 'task.release.push-phone',
  // Direct Chat: local-clone direct agent chats, loopback + cookie session only, never a token.
  'direct-chat.step', 'direct-chat.turbo', 'direct-chat.start', 'direct-chat.send', 'direct-chat.secret-choices', 'direct-chat.queue', 'direct-chat.stop', 'direct-chat.model', 'direct-chat.delete',
  'direct-chat.attach', 'direct-chat.apply-main', 'direct-chat.repair', 'direct-chat.ship-preview', 'direct-chat.ship', 'direct-chat.ship-cancel',
  'api.direct-chats.handoff', 'engine.direct-chats.handoff', 'api.direct-chats.rewind', 'engine.direct-chats.rewind', 'api.direct-chats.fork', 'engine.direct-chats.fork',
  // The Direct Chat pages' Ship (everyday-8 #6): its review and its yes, from this computer's browser only.
  'direct-chat.page-ship-review', 'direct-chat.page-ship', 'direct-chat.page-reply',
  // Deferred project permission recovery (0.9.154 part C): operator cookie session only, never a token.
  'projects.retry-access',
  // Giving an unplaced task its project: operator cookie session only, never a token.
  'task.act.place',
  // Dismissing an agent-reported harness problem (rm-157 B3): approver cookie session only, never a token.
  'harness-problems.dismiss',
];

test('cookie-only POST routes match the independent browser-only list exactly', () => {
  expect(ROUTES.filter(row => row.method === 'POST' && row.callers.length === 1 && row.callers[0] === 'cookie')
    .map(row => row.id).sort()).toEqual([...COOKIE_ONLY_POSTS].sort());
});

/** Every address that asks for the operator's password, kept by hand and independently of the route table, so a row
 * quietly downgraded from step-up (and so open to bearers) fails here. serve.bearer-scope.slow.test.ts proves over HTTP that
 * every step-up row refuses password, API and OAuth bearers. */
const PASSWORD_CEREMONIES = [
  '/code/start', `/code/${'a'.repeat(32)}/answer`, '/term/start',
  '/flows/1/triggers/1/secret', '/flows/1/triggers/1/setup', '/flows/1/triggers/1/sender', '/flows/1/triggers/1/scope', '/flows/1/linear-key', '/spend/budget', '/settings/openrouter-key/keep', '/settings/models/agent', '/settings/models/apply', '/settings/project/delete',
  '/settings/computer-use/apps', '/settings/policy', '/settings/approval', '/settings/fast-approvals', '/settings/request-limits', '/settings/sessions', '/settings/sign-in',
  '/settings/storage/deep-check',
  '/settings/updates', '/settings/updates/rollback', '/settings/retention', '/settings/storage', '/settings/storage/clean', '/settings/storage/discard',
  '/settings/pull-requests', '/settings/checks', '/settings/backups', '/settings/data', '/settings/monitoring',
  '/settings/tools/connect', '/settings/tools/change', '/settings/slack/connect', '/settings/teams/connect', '/settings/discord/connect',
  '/settings/chat-approval/confirm', '/settings/chat-approval/save', '/settings/project/live-view', '/settings/project/fallback',
  '/control/instructions-approve', '/control/setup-approve', '/fleet/runner/register', '/fleet/runner/retire',
  '/mode/sign', '/mode/confirm', '/people/projects', '/people/invite', '/people/invite-revoke', '/people/revoke',
  '/projects/onboard-confirm', '/push/subscribe', '/settings/local-mode/off', '/settings/install-mode/solo', '/settings/task-sizing', '/settings/flexible',
  '/settings/flexible-sign-in', '/settings/flexible-sign-in-check', '/settings/flexible-sign-in-clear',
  '/settings/provider-key', '/settings/telegram-token', '/settings/1password', '/settings/email', '/settings/google',
  '/chat/config', '/chat', `/chat/file/${'a'.repeat(32)}`,
  '/connect/pair/ABCD-EFGH',
  '/t/guarded/reopen', '/t/guarded/accept-revision', '/t/guarded/resume', '/t/guarded/approve',
  // Passkey phone approvals (ADR 0005): set up and revoke are an approver's own; the prompt window is an instance operator's.
  '/settings/phone/passkey/enable', '/settings/phone/passkey/revoke', '/settings/phone/passkey/window',
  // Fast/Secure owner mode & Check agent from console (plan-v2 §Slice B #1, #2, #8).
  '/settings/owner-mode', '/engine/agents/attest',
];

test('every password ceremony has a cookie-only step-up declaration', () => {
  expect(new Set(PASSWORD_CEREMONIES).size).toBe(PASSWORD_CEREMONIES.length);
  for (const path of PASSWORD_CEREMONIES) {
    const row = matchRoute('POST', path);
    expect(row?.callers, path).toEqual(['cookie']);
    // The first chat-approval panel only presents terms; save performs its password check.
    if (path !== '/settings/chat-approval/confirm') expect(row?.scope, path).toBe('step-up');
  }
});
