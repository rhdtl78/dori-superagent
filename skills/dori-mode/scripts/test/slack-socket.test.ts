import { expect, test } from "bun:test";

import { slackInboundLine } from "../src/messenger/slack-inbound.ts";
import { readSocketFrame } from "../src/messenger/slack-socket.ts";

// #1: Socket Mode hears what a bot token's poll cannot, a DM's main line and an @mention.
const SELF = { selfUserId: "U_DORI", selfBotId: "B_DORI", selfAppId: "A_DORI" };
const envelope = (id: string, event: object): string =>
  JSON.stringify({ type: "events_api", envelope_id: id, payload: { event } });
const dm = (fields: object = {}) => ({
  type: "message",
  channel: "D1",
  channel_type: "im",
  ts: "100.1",
  user: "U_OWNER",
  text: "how is the server?",
  ...fields,
});
const mention = (fields: object = {}) => ({
  type: "app_mention",
  channel: "C1",
  ts: "200.1",
  user: "U_OWNER",
  text: "<@U_DORI> look",
  ...fields,
});
const HELLO = JSON.stringify({ type: "hello" });
const DISCONNECT = JSON.stringify({ type: "disconnect", reason: "refresh_requested" });

test("a DM's main line from someone else is an INBOUND dm, and its envelope is acked", () => {
  expect(readSocketFrame(envelope("e1", dm()), SELF)).toEqual({
    ack: "e1",
    inbound: { source: "dm", channel: "D1", ts: "100.1", user: "U_OWNER", text: "how is the server?" },
  });
  expect(readSocketFrame(envelope("e2", dm({ channel: "G1", channel_type: "mpim" })), SELF).inbound?.source).toBe("dm");
});

test("an @mention is an INBOUND mention that keeps its thread; a plain channel message is only acked", () => {
  expect(readSocketFrame(envelope("e3", mention({ thread_ts: "150.1" })), SELF).inbound).toEqual({
    source: "mention",
    channel: "C1",
    ts: "200.1",
    threadTs: "150.1",
    user: "U_OWNER",
    text: "<@U_DORI> look",
  });
  expect(readSocketFrame(envelope("e4", dm({ channel: "C1", channel_type: "channel" })), SELF)).toEqual({ ack: "e4" });
});

test("the Dori's own user, bot and app, and housekeeping events, are acked and never delivered", () => {
  for (const own of [{ user: "U_DORI" }, { bot_id: "B_DORI" }, { bot_profile: { app_id: "A_DORI" } }])
    expect(readSocketFrame(envelope("e5", dm(own)), SELF)).toEqual({ ack: "e5" });
  expect(readSocketFrame(envelope("e6", dm({ subtype: "message_changed", user: undefined })), SELF)).toEqual({
    ack: "e6",
  });
});

test("hello and disconnect are told apart; a frame that is not a JSON object asks nothing", () => {
  expect(readSocketFrame(HELLO, SELF)).toEqual({ hello: true });
  expect(readSocketFrame(DISCONNECT, SELF)).toEqual({ disconnect: true });
  for (const raw of ["not json", "null", "42"]) expect(readSocketFrame(raw, SELF)).toEqual({});
});

test("an interactive envelope is acked and hands its payload over as sent; one with no payload is only acked", () => {
  const payload = { type: "block_actions", user: { id: "U_OWNER" }, actions: [{ action_id: "dori_ask:a1:approve" }] };
  expect(readSocketFrame(JSON.stringify({ type: "interactive", envelope_id: "i1", payload }), SELF)).toEqual({
    ack: "i1",
    interactive: payload,
  });
  expect(readSocketFrame(JSON.stringify({ type: "interactive", envelope_id: "i2" }), SELF)).toEqual({ ack: "i2" });
});

test("a channel or group thread reply is an own-thread candidate; a top-level one or an edit is only acked", () => {
  const reply = (fields: object) =>
    dm({ channel: "C1", channel_type: "channel", ts: "300.5", thread_ts: "300.1", ...fields });
  expect(readSocketFrame(envelope("e7", reply({})), SELF).inbound).toEqual({
    source: "own-thread",
    channel: "C1",
    ts: "300.5",
    threadTs: "300.1",
    user: "U_OWNER",
    text: "how is the server?",
  });
  expect(readSocketFrame(envelope("e8", reply({ channel_type: "group" })), SELF).inbound?.source).toBe("own-thread");
  expect(readSocketFrame(envelope("e9", reply({ thread_ts: "300.5" })), SELF)).toEqual({ ack: "e9" });
  expect(readSocketFrame(envelope("e10", reply({ subtype: "channel_join" })), SELF)).toEqual({ ack: "e10" });
});

test("the line is the poll's INBOUND format", () => {
  expect(slackInboundLine({ source: "dm", channel: "D1", ts: "100.1", user: "U_OWNER", text: 'say "hi"' })).toBe(
    'INBOUND dm D1 - 100.1 U_OWNER "say \\"hi\\""',
  );
});
