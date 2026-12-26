import { slackCardBlocks } from "./card-render.js";
import { withoutCard } from "./chat-card-part.js";
import { cardWithin } from "./chat-card.js";
import { chatFlowButtons } from "./chat-flow.js";
import { refuseResultShots, resultShotsPruned, shotWaitsUntil } from "./result-shots.js";
import { chatQuestionButtons } from "./subagent-question.js";
import { chatAskButtons } from "./chat-ask.js";
import { admitChatEvent } from "./chat-admission.js";
import {
  processChatEvent,
  planChatNotifications,
  channelAccess,
  type ChatDeliveryOptions,
  planRoomMessages,
  heldForWatch,
} from "./chat-delivery.js";
/** Slack is a transport for the same saved assistant and confirmation doors. */
import {
  proposalPreview,
  proposalLink,
  proposalOutcomeText,
  armedCardText,
  armedYesLabel,
} from "./chat-channel.js";
import { LEAD_MESSAGE_MAX_CHARS } from "./lead.js";
import { renderReply } from "./reply-shape.js";
import { ChatDeliveryError, ChatState, chatHash, chatRetryAt, partContent, withheldPart, type ChatBinding, type ChatContent, type ChatEvent } from "./chat-delivery-state.js";
import { readChatPart, type ChatEventBody } from "./contracts/chat-content.js";
import { readSlackBlockActions, readSlackButton, SLACK_LINK_ACTION } from "./contracts/slack-callback.js";
import {
  object,
  slackId,
  slackTs,
  slackMember,
  SlackError,
  uploadSlackBytes,
  type SlackApi,
  type SlackIdentity,
} from "./slack-api.js";
import {
  resultImageFileName,
  safeResultImageCaption,
  verifyResultImage,
} from "./chat-evidence.js";
import { type Store } from "./store.js";
import { isLiveMessage, liveSpacingOf, type ChatAckHooks, type ChatLiveTransport, type LiveReplies } from "./chat-live.js";
import type { SubscriptionLeadRunner } from "./subscription-chat.js";
import { checkedChunks, guardSlack, taskSubject } from "./outbound-privacy.js";

export type SlackChatOptions = {
  store: Store;
  identity: SlackIdentity;
  api: SlackApi;
  owner: string;
  readProjects: () => Promise<readonly string[]>;
  evidenceRoot: string;
  current: () => boolean;
  origin: () => string | null;
  subscriptionRunner?: SubscriptionLeadRunner;
  canNotify?: () => boolean;
  clock?: () => Date;
  upload?: typeof uploadSlackBytes;
  /** The live "Working on it…" message (chat-live.ts): on in the worker, off unless asked for. */
  liveReplies?: LiveReplies;
};
const SLACK_REFUSED_BLOCKS: ReadonlySet<string> = new Set(["invalid_blocks", "invalid_blocks_format", "invalid_arguments", "msg_too_long", "msg_blocks_too_long"]);
const SLACK_UNEDITABLE: ReadonlySet<string> = new Set(["message_not_found", "cant_update_message", "edit_window_closed"]);
const nowOf = (options: SlackChatOptions): Date =>
  options.clock?.() ?? new Date();
const split = (text: string, size = 2800): string[] => {
  const parts: string[] = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(at + size, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    parts.push(text.slice(at, end));
    at = end;
  }
  return parts.length ? parts : ["No reply was recorded."];
};

/** Synchronous receipt before ACK. Never stores response_url, raw tokens, or a pairing code. */
export function receiveSlack(
  state: ChatState,
  identity: SlackIdentity,
  type: string,
  raw: unknown,
  now: Date,
): boolean {
  const body = object(raw);
  if (body.api_app_id !== identity.app) return false;
  const team = type === "events_api" ? body.team_id : object(body.team).id;
  if (team !== identity.team || body.is_ext_shared_channel === true)
    return false;
  const event = type === "events_api" ? object(body.event) : body;
  if (
    type === "events_api" &&
    (event.type === "app_uninstalled" || event.type === "tokens_revoked")
  ) {
    state.revoke(identity.installation, now);
    return true;
  }
  if (type === "events_api" && event.type === "user_change") {
    const user = object(event.user),
      binding = typeof user.id === "string" ? state.bindingFor(identity.installation, user.id) : null;
    if (binding !== null && user.deleted === true)
      state.revokeBinding(binding, now);
    return true;
  }
  let member: unknown,
    channel: unknown,
    ts: unknown,
    thread: unknown,
    id: string,
    payload: ChatEventBody,
    kind: ChatEvent["kind"];
  if (type === "events_api" && event.type === "message") {
    if (
      event.subtype !== undefined ||
      event.bot_id !== undefined ||
      !["im", "channel", "group"].includes(String(event.channel_type)) ||
      typeof event.text !== "string"
    )
      return false;
    if (typeof body.event_id !== "string" || body.event_id.length > 120)
      return false;
    member = event.user;
    channel = event.channel;
    ts = event.ts;
    thread = event.thread_ts ?? event.ts;
    const match = /^pair ([a-f0-9]{32})$/.exec(event.text.trim());
    kind = match ? "pair" : "message";
    payload = match
      ? { hash: chatHash(match[1]!) }
      : {
          text: event.text.slice(0, LEAD_MESSAGE_MAX_CHARS + 1),
          originalLength: event.text.length,
        };
    id = chatHash(`${identity.installation}:event:${body.event_id}`);
  } else if (type === "interactive" && body.type === "block_actions") {
    const interaction = readSlackBlockActions(body);
    if (!interaction.ok || interaction.value.container.type !== "message") return false;
    const { actions, container, user } = interaction.value;
    // A link button opens its page itself: nothing to do, and nothing to say.
    if (actions.length === 1 && SLACK_LINK_ACTION.test(actions[0]!.action_id ?? "")) return false;
    member = user.id;
    channel = container.channel_id;
    ts = container.message_ts;
    thread = interaction.value.message?.thread_ts ?? ts;
    kind = "action";
    // A button that isn't one Toolroll made is answered with why, once the tap is proved to be the paired person's below.
    const button = readSlackButton(interaction.value);
    payload = button.ok ? { token: button.value.value } : { problem: button.issues.map(issue => issue.line).join("; ") };
    const tapped = actions[0];
    id = chatHash(
      `${identity.installation}:action:${member}:${ts}:${tapped?.value ?? ""}:${tapped?.action_ts ?? ""}`,
    );
  } else return false;
  if (
    !slackId(member, "UW") ||
    !slackId(channel, "DCG") ||
    !slackTs(ts) ||
    !slackTs(thread) ||
    member === identity.bot
  )
    return false;
  // A channel or private group is a room: accepted only while it follows a
  // conversation, or for the `/team` words that make it follow one.
  const isRoom = !slackId(channel, "D");
  const admitted = admitChatEvent(state, "slack", identity.installation, { kind, member, channel, isRoom, payload });
  if (admitted === null) return false;
  const { binding } = admitted;
  return state.enqueue({
    id,
    installation: identity.installation,
    binding: kind === "pair" || binding === null ? null : binding.id,
    kind,
    channel,
    member,
    ts,
    thread,
    payload,
    created: now.toISOString(),
  });
}

const delivery = (options: SlackChatOptions): ChatDeliveryOptions => ({
  ...options,
  state: new ChatState(options.store, "slack"),
  label: "Slack",
  member: (member, channel) =>
    slackMember(options.api, options.identity, member, channel),
  // Slack shows bots no typing indicator; the 👀 goes at arrival (slackAckHooks) and the live message shows the rest.
  ...(options.liveReplies ? { live: (event: ChatEvent) => slackLive(options, event, liveSpacingOf(options.liveReplies)) } : {}),
});
export const processSlackEvent = (options: SlackChatOptions) =>
  processChatEvent(delivery(options));
export const planSlackNotifications = (options: SlackChatOptions) =>
  planChatNotifications(delivery(options));
export const planSlackRooms = (options: SlackChatOptions) =>
  planRoomMessages(delivery(options));
const access = (
  options: SlackChatOptions,
  binding: ChatBinding,
  ceiling?: string,
) => channelAccess(delivery(options), binding, ceiling);
export function slackBlocks(
  text: string,
  buttons: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  const lines = text.split("\n"),
    title = lines[0] ?? "Toolroll";
  const blocks: Record<string, unknown>[] = [];
  if (title.length <= 150 && lines.length > 1) {
    blocks.push({
      type: "header",
      text: { type: "plain_text", text: title, emoji: true },
    });
    text = lines.slice(1).join("\n").trim();
  }
  // Checked whole before the cut (outbound-privacy.ts), then the call again at the client.
  for (const part of checkedChunks(text, split(text)))
    blocks.push({
      type: "section",
      text: { type: "plain_text", text: part, emoji: true },
    });
  if (buttons.length) blocks.push({ type: "actions", elements: buttons });
  return blocks;
}
/** The lead's reply as mrkdwn sections: no header block, so its first line stays an ordinary line. */
export function slackVoiceBlocks(
  mrkdwn: string,
  buttons: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = checkedChunks(mrkdwn, split(mrkdwn)).map((part) => ({
    type: "section",
    // verbatim: Slack never turns words of the reply into a mention, a channel or a link (renderReply escapes the rest).
    text: { type: "mrkdwn", text: part, verbatim: true },
  }));
  if (buttons.length) blocks.push({ type: "actions", elements: buttons });
  return blocks;
}
function linkButton(
  origin: string | null,
  link: ChatContent["link"],
): Record<string, unknown>[] {
  if (
    !origin ||
    !link ||
    !link.path.startsWith("/") ||
    link.path.startsWith("//")
  )
    return [];
  try {
    const url = new URL(origin);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return [];
    return [
      {
        type: "button",
        text: { type: "plain_text", text: link.label },
        url: `${url.origin}${link.path}`,
        action_id: "toolroll_link",
      },
    ];
  } catch {
    return [];
  }
}

export async function deliverSlackPart(
  options: SlackChatOptions,
): Promise<boolean> {
  const state = new ChatState(options.store, "slack"),
    { store, identity } = options,
    now = nowOf(options);
  if (
    !state.owns(identity.installation, options.owner, now) ||
    !options.current()
  )
    return false;
  const row = state.nextPart(identity.installation, options.canNotify?.() !== false, now);
  if (!row) return false;
  const event = state.event(row.event)!,
    binding = event.binding === null ? null : state.bindingById(event.binding);
  if (!binding) {
    state.dropPart(row.id, "Chat access changed");
    return true;
  }
  if (new Date(row.created).getTime() + 86_400_000 < now.getTime()) {
    state.dropPart(row.id, "Delivery expired; open the saved chat to recover it");
    return true;
  }
  try {
    const session =
      event.session === null ? null : store.getLeadSession(event.session);
    const ceiling = session ? state.replyCeiling(identity.installation, event.id, session.ceilingDigest) : undefined;
    const repos = await access(options, binding, ceiling);
    if (event.kind === "notice" && options.canNotify?.() === false)
      return false;
    const content = partContent(row.payload);
    // Past here every call names this part's project if its words have to go as their safe version (outbound-privacy.ts).
    options = { ...options, api: guardSlack(options.api, withheldPart, taskSubject(store, content.task ?? content.image?.taskId)) };
    const destination = content.channel ?? binding.channel;
    let text = content.text,
      buttons: Record<string, unknown>[] = [];
    if (
      content.task &&
      !repos.includes(store.lookupRef(content.task)?.repo ?? "")
    )
      throw new SlackError("Connected projects changed");
    if (content.rich && !cardWithin(content.rich, repos)) {
      state.dropPart(row.id, "Connected projects changed");
      return true;
    }
    // A screenshot sent with a result goes in that result's thread once its message is placed, and waits until then.
    const result = content.shot?.follows == null ? null : state.part(content.shot.follows);
    if (result !== null && !slackTs(result.message) && result.state === "pending") {
      state.holdPart(row.id, shotWaitsUntil(result.next_at, now));
      return true;
    }
    const follows = result?.message;
    const thread = slackTs(follows) ? String(follows) : event.thread;
    if (content.image && content.shot && resultShotsPruned(options.evidenceRoot, content.image.run)) {
      state.dropPart(row.id, "Removed by retention");
      return true;
    }
    if (content.image) {
      const verified = verifyResultImage(
        store,
        options.evidenceRoot,
        repos,
        content.image,
      );
      if (!verified.ok) {
        text = `Screenshot not sent\n${verified.problem}. Open the saved result to review it.`;
      } else {
        let file = row.file;
        if (!row.uploaded) {
          const allocated = await options.api("files.getUploadURLExternal", {
            filename: resultImageFileName(
              content.image.taskId,
              content.image.run,
              content.image.artifact,
              verified.format,
            ),
            length: verified.bytes.length,
          });
          if (
            !slackId(allocated.file_id, "F") ||
            typeof allocated.upload_url !== "string"
          )
            throw new SlackError("Slack did not identify the upload");
          file = allocated.file_id;
          state.setPartFile(row.id, file);
          await access(options, binding, ceiling);
          const fresh = verifyResultImage(
            store,
            options.evidenceRoot,
            repos,
            content.image,
          );
          if (!fresh.ok)
            throw new SlackError("Screenshot evidence changed before upload");
          await (options.upload ?? uploadSlackBytes)(
            allocated.upload_url,
            fresh.bytes,
          );
          state.setPartFile(row.id, null, true);
        }
        await access(options, binding, ceiling);
        if (
          !verifyResultImage(store, options.evidenceRoot, repos, content.image)
            .ok
        )
          throw new SlackError("Screenshot evidence changed before sharing");
        // A lost completion response is reconciled against Slack's file receipt.
        if (row.uncertain && file) {
          const remote = object(
              (await options.api("files.info", { file })).file,
            ),
            shares = object(object(remote.shares).private);
          const receipts = Array.isArray(shares[destination])
            ? (shares[destination] as unknown[])
            : [];
          const found = receipts
            .map(object)
            .find(
              (receipt) =>
                (receipt.thread_ts ?? "") === thread && slackTs(receipt.ts),
            );
          if (found) {
            state.partSent(row.id, String(found.ts), nowOf(options), false);
            return true;
          }
        }
        const completed = await options.api("files.completeUploadExternal", {
          files: [
            {
              id: file,
              title: safeResultImageCaption(
                content.text,
                content.image.taskId,
                content.image.run,
              ),
            },
          ],
          channel_id: destination,
          thread_ts: thread === "" ? undefined : thread,
          initial_comment: safeResultImageCaption(
            content.text,
            content.image.taskId,
            content.image.run,
          ),
        });
        if (
          !Array.isArray(completed.files) ||
          !completed.files.some((value) => object(value).id === file)
        )
          throw new SlackError(
            "Slack did not confirm the file identity",
            15_000,
            true,
          );
        state.partSent(row.id, null, nowOf(options), false);
        return true;
      }
    }
    if (content.proposal) {
      const proposal = store.getLeadProposal(content.proposal);
      if (!proposal) text = "This proposal is unavailable.";
      else if (proposal.state !== "pending")
        text = proposalOutcomeText(proposal);
      else {
        const preview = proposalPreview(store, proposal, repos, "slack");
        text =
          content.phase === "armed"
            ? armedCardText(proposal, preview.text)
            : preview.text.replace(
                "\n\nConfirm or Dismiss below. Nothing changes until you confirm.",
                "",
              );
        if (preview.buttons && preview.text.length <= 10_000) {
          const tokens = state.partTokens(row.id, now);
          buttons = tokens.map((action) => ({
            type: "button",
            text: {
              type: "plain_text",
              text:
                action.phase === "yes"
                  ? armedYesLabel(proposal)
                  : action.phase === "cancel"
                    ? "Cancel"
                    : action.phase === "dismiss"
                      ? "Dismiss"
                      : "Confirm",
            },
            action_id: `toolroll_${action.phase}`,
            value: String(action.token),
            ...(action.phase === "confirm"
              ? { style: "primary" }
              : action.phase === "yes"
                ? { style: "danger" }
                : {}),
          }));
          if (!buttons.length)
            text = "This confirmation expired. Ask for a fresh proposal.";
        } else {
          const link = proposalLink(store, proposal, repos, "slack") ?? {
            label: "Review action",
            path: `/chat`,
          };
          buttons = linkButton(options.origin(), link);
          if (!buttons.length)
            text +=
              "\n\nOpen Toolroll on your computer to review this action.";
          if (text.length > 10_000)
            text =
              "Review the full action in Toolroll before confirming.";
        }
      }
    } else
      buttons = [
        // A flow decision (v88): Approve / Edit / Send back, then the link.
        ...(content.flow || content.choose || content.note
          ? chatFlowButtons(state, row.id, now).map((one) => ({
              type: "button",
              text: { type: "plain_text", text: one.label },
              action_id: `toolroll_flow_${one.key}`,
              value: one.token,
              ...(one.action === "approve" ? { style: "primary" } : {}),
            }))
          : []),
        // A subagent's question (v93): its options, then "Answer in words".
        ...(content.question
          ? chatQuestionButtons(state, row.id, now).map((one) => ({
              type: "button",
              text: { type: "plain_text", text: one.label },
              action_id: one.words ? "toolroll_question_words" : "toolroll_question_choice",
              value: one.token,
            }))
          : []),
        // The lead's question to its owner: its options, then "Something else".
        ...(content.ask
          ? chatAskButtons(state, row.id, now).map((one) => ({
              type: "button",
              text: { type: "plain_text", text: one.label },
              action_id: one.words ? "toolroll_question_words" : "toolroll_question_choice",
              value: one.token,
            }))
          : []),
        // A result's, plan's, failure's or pull request's own buttons (chat-decide.ts): its acts, then its links.
        ...(content.decide?.rows.flat() ?? []).flatMap((one, index) => "token" in one
          ? [{ type: "button", text: { type: "plain_text", text: one.label }, action_id: `toolroll_decide_${index}`, value: one.token, ...(index === 0 ? { style: "primary" } : {}) }]
          : linkButton(options.origin(), one.link).map(button => ({ ...button, action_id: `toolroll_link_${index + 10}` }))),
        ...linkButton(options.origin(), content.link),
        // [Look first] beside [Merge] or [Accept and finish]: each button's own action id.
        ...(content.also ?? []).flatMap((one, index) => linkButton(options.origin(), one).map(button => ({ ...button, action_id: `toolroll_link_${index + 2}` }))),
      ];
    const target = content.edit ?? row.message;
    // The lead's own reply goes out in Slack's mrkdwn (bold anchors, labelled links); everything else stays plain.
    const voiced = content.voice === true && !content.proposal && !content.image ? renderReply(text, "slack") : null;
    const args = {
      channel: destination,
      text: voiced ?? text
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;"),
      blocks: content.rich ? slackCardBlocks(content.rich, buttons) : voiced === null ? slackBlocks(text, buttons) : slackVoiceBlocks(voiced, buttons),
      mrkdwn: voiced !== null,
      parse: "none",
      link_names: false,
      unfurl_links: false,
      unfurl_media: false,
    };
    // The watch, at the last moment before the network (cockpit §3).
    if (heldForWatch(state, store, row.id, event, binding.approver, content, now)) return true;
    const answer = target
      ? await options.api("chat.update", { ...args, ts: target })
      : await options.api("chat.postMessage", {
          ...args,
          thread_ts:
            event.kind === "notice" && thread === ""
              ? undefined
              : thread,
        });
    if (!slackTs(answer.ts) || (target && answer.ts !== target))
      throw new SlackError(
        "Slack did not confirm the message identity",
        15_000,
        true,
      );
    state.partSent(row.id, String(answer.ts), nowOf(options));
    state.setProblem(identity.installation, options.owner, null);
    return true;
  } catch (error) {
    if (error instanceof ChatDeliveryError && error.permanent) {
      state.dropPart(row.id, error.message);
      return true;
    }
    // No permission to upload files here: one plain line instead of the result's screenshots.
    const saved = readChatPart(row.payload), content = saved.ok ? saved.value : null;
    // The live message the reply was to replace is gone (deleted, or too old to edit): the reply goes out as a new one.
    if (content?.edit !== undefined && error instanceof SlackError && SLACK_UNEDITABLE.has(error.code) && isLiveMessage(state, row.event, content.edit)) {
      const { edit: _edit, ...asNew } = content;
      state.repaint(row.id, asNew);
      return true;
    }
    // Slack refused the card's blocks: the part's own plain text goes instead, so the message is never lost.
    if (content?.rich && error instanceof SlackError && SLACK_REFUSED_BLOCKS.has(error.code)) {
      state.repaint(row.id, withoutCard(content));
      return true;
    }
    if (content !== null && content.image && content.shot && error instanceof SlackError && ["missing_scope", "no_permission"].includes(error.code)) {
      refuseResultShots(state, store, row, content, "Slack", nowOf(options));
      return true;
    }
    const problem =
      error instanceof SlackError
        ? error
        : new SlackError("Slack delivery is waiting to retry", 15_000, true);
    state.setProblem(identity.installation, options.owner, problem.message);
    const until = chatRetryAt(nowOf(options), problem.retryMs, row.attempts);
    state.partFailed(row.id, { problem: problem.message, until, uncertain: problem.uncertain });
    if (problem.code === "ratelimited") state.deferUntil(identity.installation, until);
    return true;
  }
}

/** A live message's exact payload (§3.2): the rendered mrkdwn as the top-level text and as verbatim sections, every
 * field sent on every edit, nothing parsed, linked or unfurled, no buttons. */
export function slackLivePayload(channel: string, mrkdwn: string): Record<string, unknown> {
  return { channel, text: mrkdwn, blocks: slackVoiceBlocks(mrkdwn), mrkdwn: true, parse: "none", link_names: false, unfurl_links: false, unfurl_media: false };
}

/** The live message for one owner message, in its thread (where the reply goes). */
function slackLive(options: Pick<SlackChatOptions, "api">, event: ChatEvent, spacingMs?: number): ChatLiveTransport {
  return {
    platform: "slack",
    ...(spacingMs === undefined ? {} : { spacingMs }),
    limit: 2_800,
    create: async (text) => {
      const answer = await options.api("chat.postMessage", { ...slackLivePayload(event.channel, text), thread_ts: event.thread });
      if (!slackTs(answer.ts)) throw new SlackError("Slack did not confirm the message identity", 15_000, true);
      return answer.ts;
    },
    edit: async (message, text) => {
      const answer = await options.api("chat.update", { ...slackLivePayload(event.channel, text), ts: message });
      if (answer.ts !== message) throw new SlackError("Slack did not confirm the message identity", 15_000, true);
    },
    rateLimited: error => error instanceof SlackError && error.code === "ratelimited" ? error.retryMs : null,
    uncertain: error => !(error instanceof SlackError) || error.uncertain,
  };
}

/** The 👀 on the owner's message (reactions:write). An install without that scope is asked at most once a minute, quietly. */
export function slackAckHooks(options: Pick<SlackChatOptions, "api">): ChatAckHooks {
  const code = (error: unknown) => error instanceof SlackError ? error.code : "";
  return {
    react: (event) => options.api("reactions.add", { channel: event.channel, timestamp: event.ts, name: "eyes" }),
    unreact: (event) => options.api("reactions.remove", { channel: event.channel, timestamp: event.ts, name: "eyes" }),
    refused: error => ["missing_scope", "no_permission", "not_in_channel", "channel_not_found"].includes(code(error)),
    settled: error => ["already_reacted", "no_reaction", "message_not_found"].includes(code(error)),
    rateLimited: error => code(error) === "ratelimited" ? (error as SlackError).retryMs : null,
  };
}
