/** One leased Socket Mode connection, hosted by the ordinary worker. */
import { randomBytes } from "node:crypto";
import { abortablePause, busyError, leaseHeld, workChatQueue } from "./chat-follow.js";
import { loadSlackCredentials, slackApi } from "./slack-api.js";
import { ChatState } from "./chat-delivery-state.js";
import { runChatAcks } from "./chat-live.js";
import {
  receiveSlack,
  processSlackEvent,
  deliverSlackPart,
  planSlackNotifications,
  type SlackChatOptions,
  planSlackRooms,
  slackAckHooks,
} from "./slack-chat.js";

export async function followSlack(
  options: Omit<SlackChatOptions, "identity" | "api" | "owner" | "current"> & {
    dir: string;
    signal: AbortSignal;
    notifications: () => boolean;
  },
): Promise<void> {
  const owner = randomBytes(16).toString("hex"),
    state = new ChatState(options.store, "slack");
  const pause = abortablePause(options.signal);
  while (!options.signal.aborted) {
    const credentials = loadSlackCredentials(options.dir);
    if (
      !credentials ||
      !leaseHeld(() => state.lease(credentials.installation, owner, new Date()))
    ) {
      await pause(2000);
      continue;
    }
    let alive = true,
      connected = false;
    const same = () => {
      const current = loadSlackCredentials(options.dir);
      return (
        alive &&
        !options.signal.aborted &&
        current?.installation === credentials.installation &&
        current.botToken === credentials.botToken &&
        current.appToken === credentials.appToken &&
        state.owns(credentials.installation, owner)
      );
    };
    const problem = (text: string) => state.setProblem(credentials.installation, owner, text);
    // The SDK loads once Slack is set up, not with every command that could host the follower.
    const { ToolrollSlackSocket, LogLevel } = await import("./slack-socket.js");
    // SDK log output can include envelopes/tokens. Only fixed status phrases are saved.
    const client = new ToolrollSlackSocket({
      appToken: credentials.appToken,
      autoReconnectEnabled: true,
      clientOptions: { retryConfig: { retries: 2 }, timeout: 15_000 },
      logger: {
        debug() {},
        info() {},
        warn() {},
        error() {
          problem(
            "Slack is reconnecting. Check the app tokens if this continues.",
          );
        },
        setLevel() {},
        getLevel() {
          return LogLevel.ERROR;
        },
        setName() {},
      },
    });
    client.expectedApp = credentials.app;
    client.wrongApp = () => {
      alive = false;
      problem(
        "The app token and bot token belong to different Slack apps. Disconnect and use tokens from the same app.",
      );
    };
    const stop = () => {
      alive = false;
      void client.disconnect().catch(() => {});
    };
    options.signal.addEventListener("abort", stop, { once: true });
    const heartbeat = setInterval(() => {
      // A busy database proves nothing (self-healing): this beat is skipped, never a stop and never a crash.
      try {
        if (!same() || !state.lease(credentials.installation, owner, new Date()))
          stop();
      } catch (error) {
        if (!busyError(error)) stop();
      }
    }, 10_000);
    client.on("connected", () => {
      connected = true;
      state.setConnected(credentials.installation, owner, new Date());
    });
    client.on("disconnected", () => {
      connected = false;
      if (alive) problem("Slack is disconnected; queued replies are saved.");
    });
    client.on("reconnecting", () => {
      connected = false;
      problem("Reconnecting to Slack…");
    });
    client.on("error", () =>
      problem("Slack connection failed. Check the app tokens and reconnect."),
    );
    // The 👀 on each owner message as it arrives, beside the queue (a turn there can take a minute).
    const api = slackApi(credentials.botToken);
    const acks = runChatAcks({ state, installation: credentials.installation, owner, current: () => same() && connected,
      hooks: slackAckHooks({ api }), same, signal: options.signal });
    client.on(
      "slack_event",
      (envelope: { type: string; body: unknown; ack: () => Promise<void> }) => {
        if (!same()) return;
        try {
          if (receiveSlack(
            state,
            credentials,
            envelope.type,
            envelope.body,
            new Date(),
          )) acks.wake();
          void envelope
            .ack()
            .catch(() =>
              problem(
                "Slack acknowledgement was lost; a repeated event will be recognized.",
              ),
            );
        } catch {
          problem(
            "Slack could not save an incoming message; it has not been acknowledged.",
          );
        }
      },
    );
    const chat: SlackChatOptions = {
      ...options,
      identity: credentials,
      owner,
      api,
      canNotify: options.notifications,
      current: same,
      liveReplies: true,
    };
    try {
      await client.start();
      await workChatQueue({
        same,
        ready: () => connected && !(state.retryAt(credentials.installation) > new Date().toISOString()),
        pause,
        notifications: () => options.notifications(),
        process: () => processSlackEvent(chat),
        rooms: () => planSlackRooms(chat),
        deliver: () => deliverSlackPart(chat),
        notify: () => planSlackNotifications(chat),
      });
    } catch {
      if (alive) problem("Slack connection is unavailable. Retrying shortly.");
    } finally {
      clearInterval(heartbeat);
      alive = false;
      options.signal.removeEventListener("abort", stop);
      await client.disconnect().catch(() => {});
      state.stop(credentials.installation, owner);
    }
    await pause(5000);
  }
}
