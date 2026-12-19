import assert from "node:assert/strict";
import test from "node:test";
import { handleMessengerWebhook } from "../src/routes/messenger";
import { BOT_MESSAGE_METADATA } from "../src/services/messenger-api";
import {
  createEnvHarness,
  installFakeClock,
  installMetaFetchMock,
  signMetaPayload,
} from "./helpers/chat-session-harness";

async function postWebhook(
  harness: ReturnType<typeof createEnvHarness>,
  events: Array<Record<string, unknown>>
): Promise<Response> {
  const payload = {
    object: "page",
    entry: [{ id: "page-1", time: Date.now(), messaging: events }],
  };
  const rawBody = JSON.stringify(payload);
  const sig = await signMetaPayload(rawBody, harness.env.META_APP_SECRET);
  const req = new Request("https://example.com/api/webhook/messenger", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Hub-Signature-256": sig,
    },
    body: rawBody,
  });

  const exec = harness.createExecutionContext();
  const res = await handleMessengerWebhook(req, harness.env, exec.ctx);
  await exec.flushWaitUntil();
  return res;
}

test("batches rapid webhook text events in order and coalesces into one AI reply", async (t) => {
  const clock = installFakeClock(10_000_000);
  const meta = installMetaFetchMock();
  t.after(() => {
    clock.restore();
    meta.restore();
  });

  const harness = createEnvHarness();
  const res = await postWebhook(harness, [
    {
      sender: { id: "cust-1" },
      recipient: { id: "page-1" },
      timestamp: clock.now(),
      message: { mid: "w1", text: "hey" },
    },
    {
      sender: { id: "cust-1" },
      recipient: { id: "page-1" },
      timestamp: clock.now() + 100,
      message: { mid: "w2", text: "ugm" },
    },
  ]);

  assert.equal(res.status, 200);
  assert.equal(await res.text(), "EVENT_RECEIVED");
  assert.equal(harness.aiCalls.length, 0);
  assert.equal(meta.typingCalls.length, 1);

  clock.advance(2800);
  await harness.triggerAlarm("messenger:cust-1");

  assert.equal(harness.aiCalls.length, 1);
  assert.equal(harness.aiCalls[0].lastUserMessage, "hey\nugm");
  assert.equal(meta.replyCalls.length, 1);
});

test("quick replies, postbacks, #bot, and explicit Live Handoff bypass debounce immediately", async (t) => {
  const clock = installFakeClock(11_000_000);
  const meta = installMetaFetchMock();
  t.after(() => {
    clock.restore();
    meta.restore();
  });

  const harness = createEnvHarness();

  // Quick reply
  await postWebhook(harness, [
    {
      sender: { id: "cust-qr" },
      recipient: { id: "page-1" },
      timestamp: clock.now(),
      message: {
        mid: "qr-1",
        text: "Prices",
        quick_reply: { payload: "Prices & financing" },
      },
    },
  ]);
  assert.equal(harness.aiCalls.length, 1);
  assert.equal(harness.aiCalls[0].lastUserMessage, "Prices & financing");
  assert.equal(meta.replyCalls.length, 1);

  // Postback
  await postWebhook(harness, [
    {
      sender: { id: "cust-pb" },
      recipient: { id: "page-1" },
      timestamp: clock.now(),
      postback: { title: "Get Started", payload: "GET_STARTED" },
    },
  ]);
  assert.equal(harness.aiCalls.length, 2);
  assert.equal(harness.aiCalls[1].lastUserMessage, "Get Started");
  assert.equal(meta.replyCalls.length, 2);

  // Explicit Live Handoff
  await postWebhook(harness, [
    {
      sender: { id: "cust-lh" },
      recipient: { id: "page-1" },
      timestamp: clock.now(),
      message: { mid: "lh-1", text: "Can I talk to a real agent?" },
    },
  ]);
  assert.equal(harness.aiCalls.length, 3);
  assert.equal(meta.replyCalls.length, 3);

  const stub = harness.env.CHAT_SESSION.get(
    harness.env.CHAT_SESSION.idFromName("messenger:cust-lh")
  );
  const modeData = (await (await stub.fetch("https://do/mode")).json()) as {
    mode: string;
  };
  assert.equal(modeData.mode, "human");

  // #bot while paused resumes immediately
  await postWebhook(harness, [
    {
      sender: { id: "cust-lh" },
      recipient: { id: "page-1" },
      timestamp: clock.now(),
      message: { mid: "lh-2", text: "#bot" },
    },
  ]);
  assert.equal(meta.replyCalls.length, 4);
  assert.match(meta.replyCalls[3].text ?? "", /Welcome back/i);
});

test("human-agent echo cancels pending flush, preserves history, ignores bot echo, and dedups echo retries", async (t) => {
  const clock = installFakeClock(12_000_000);
  const meta = installMetaFetchMock();
  t.after(() => {
    clock.restore();
    meta.restore();
  });

  const harness = createEnvHarness();

  // Customer sends a message (buffered)
  await postWebhook(harness, [
    {
      sender: { id: "cust-e" },
      recipient: { id: "page-1" },
      timestamp: clock.now(),
      message: { mid: "e-u1", text: "hey" },
    },
  ]);
  assert.equal(harness.aiCalls.length, 0);

  // Bot echo should be ignored and NOT pause the session
  await postWebhook(harness, [
    {
      sender: { id: "page-1" },
      recipient: { id: "cust-e" },
      timestamp: clock.now(),
      message: {
        mid: "e-bot",
        text: "bot echo",
        is_echo: true,
        metadata: BOT_MESSAGE_METADATA,
      },
    },
  ]);

  const stub = harness.env.CHAT_SESSION.get(
    harness.env.CHAT_SESSION.idFromName("messenger:cust-e")
  );
  const modeBefore = (await (await stub.fetch("https://do/mode")).json()) as {
    mode: string;
  };
  assert.equal(modeBefore.mode, "bot");

  // Human agent echo arrives mid-buffer (and is retried with same mid)
  const agentEchoEvent = {
    sender: { id: "page-1" },
    recipient: { id: "cust-e" },
    timestamp: clock.now() + 500,
    message: { mid: "e-agent-1", text: "Hi, I'm Ana!", is_echo: true },
  };
  await postWebhook(harness, [agentEchoEvent]);
  await postWebhook(harness, [agentEchoEvent]);

  const modeAfter = (await (await stub.fetch("https://do/mode")).json()) as {
    mode: string;
  };
  assert.equal(modeAfter.mode, "human");
  assert.equal(harness.aiCalls.length, 0);

  const history = (await (await stub.fetch("https://do/history")).json()) as {
    messages: Array<{ role: string; content: string }>;
  };
  assert.equal(history.messages.length, 2);
  assert.equal(history.messages[0].role, "user");
  assert.equal(history.messages[0].content, "hey");
  assert.equal(history.messages[1].role, "assistant");
  assert.equal(history.messages[1].content, "Hi, I'm Ana!");
});
