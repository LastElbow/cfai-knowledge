import assert from "node:assert/strict";
import test from "node:test";
import {
  ATTACHMENT_ONLY_FALLBACK_REPLY,
  MESSENGER_ERROR_FALLBACK_REPLY,
} from "../src/services/messenger-api";
import {
  createEnvHarness,
  installFakeClock,
  installMetaFetchMock,
} from "./helpers/chat-session-harness";

const SESSION_KEY = "messenger:psid-1";
const TTL_MS = 24 * 60 * 60 * 1000;

async function enqueue(
  stub: DurableObjectStub,
  body: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await stub.fetch("https://do/messenger/enqueue", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

test("slides debounce window, sends typing_on once, coalesces into one AI call and one rate-limit turn", async (t) => {
  const clock = installFakeClock(1_000_000);
  const meta = installMetaFetchMock();
  t.after(() => {
    clock.restore();
    meta.restore();
  });

  const harness = createEnvHarness();
  const stub = harness.env.CHAT_SESSION.get(
    harness.env.CHAT_SESSION.idFromName(SESSION_KEY)
  );

  const r1 = await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "m1",
    text: "hey",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.status, "buffered");
  assert.equal(harness.getAlarm(SESSION_KEY), 1_000_000 + 2800);
  assert.equal(meta.typingCalls.length, 1);
  assert.equal(meta.typingCalls[0].senderAction, "typing_on");

  clock.advance(1500);
  const r2 = await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "m2",
    text: "ugm",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });
  assert.equal(r2.json.status, "buffered");
  assert.equal(harness.getAlarm(SESSION_KEY), 1_001_500 + 2800);
  assert.equal(meta.typingCalls.length, 1);
  assert.equal(harness.aiCalls.length, 0);

  clock.set(1_001_500 + 2800);
  await harness.triggerAlarm(SESSION_KEY);

  assert.equal(harness.aiCalls.length, 1);
  assert.equal(harness.aiCalls[0].lastUserMessage, "hey\nugm");
  assert.equal(meta.replyCalls.length, 1);
  assert.equal(meta.replyCalls[0].recipientId, "psid-1");

  const historyRes = await stub.fetch("https://do/history");
  const historyData = (await historyRes.json()) as {
    messages: Array<{ role: string; content: string }>;
  };
  assert.equal(historyData.messages.length, 2);
  assert.equal(historyData.messages[0].role, "user");
  assert.equal(historyData.messages[0].content, "hey\nugm");
  assert.equal(historyData.messages[1].role, "assistant");

  // Rate limit counted as 1 turn (19 more allowed in window, 20th blocked)
  for (let i = 0; i < 19; i++) {
    const rl = await stub.fetch("https://do/rate-limit", { method: "POST" });
    const data = (await rl.json()) as { allowed: boolean };
    assert.equal(data.allowed, true, `Expected request ${i + 2} to be allowed`);
  }
  const blocked = await stub.fetch("https://do/rate-limit", { method: "POST" });
  const blockedData = (await blocked.json()) as { allowed: boolean };
  assert.equal(blockedData.allowed, false);
});

test("enforces max-wait cap of 9000ms, per-burst cap of 10, and 1000-char limit", async (t) => {
  const clock = installFakeClock(2_000_000);
  const meta = installMetaFetchMock();
  t.after(() => {
    clock.restore();
    meta.restore();
  });

  const harness = createEnvHarness();
  const stub = harness.env.CHAT_SESSION.get(
    harness.env.CHAT_SESSION.idFromName(SESSION_KEY)
  );

  // Max-wait cap: bubbles at t=0, 2000, 4000, 6000, 8000 -> capped at t=9000
  for (let i = 0; i < 5; i++) {
    if (i > 0) clock.advance(2000);
    await enqueue(stub, {
      senderPsid: "psid-1",
      mid: `mw-${i}`,
      text: "x".repeat(300),
      hasAttachment: false,
      immediate: false,
      timestamp: clock.now(),
    });
  }
  assert.equal(harness.getAlarm(SESSION_KEY), 2_000_000 + 9000);

  // 10th message triggers immediate flush without waiting for alarm
  for (let i = 5; i < 10; i++) {
    await enqueue(stub, {
      senderPsid: "psid-1",
      mid: `mw-${i}`,
      text: "y",
      hasAttachment: false,
      immediate: false,
      timestamp: clock.now(),
    });
  }

  assert.equal(harness.aiCalls.length, 1);
  assert.equal(harness.aiCalls[0].lastUserMessage.length, 1000);
  assert.equal(meta.replyCalls.length, 1);
});

test("deduplicates repeated message.mid and prunes seen_mids after 24 hours", async (t) => {
  const clock = installFakeClock(3_000_000);
  const meta = installMetaFetchMock();
  t.after(() => {
    clock.restore();
    meta.restore();
  });

  const harness = createEnvHarness();
  const stub = harness.env.CHAT_SESSION.get(
    harness.env.CHAT_SESSION.idFromName(SESSION_KEY)
  );

  const first = await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "dup-1",
    text: "hello",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });
  assert.equal(first.json.status, "buffered");

  const dupBeforeFlush = await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "dup-1",
    text: "hello",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });
  assert.equal(dupBeforeFlush.json.status, "duplicate");

  clock.advance(2800);
  await harness.triggerAlarm(SESSION_KEY);
  assert.equal(harness.aiCalls.length, 1);
  assert.equal(meta.replyCalls.length, 1);

  const dupAfterFlush = await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "dup-1",
    text: "hello",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });
  assert.equal(dupAfterFlush.json.status, "duplicate");
  assert.equal(harness.aiCalls.length, 1);

  // Advance past 24 hours (seen_mids TTL) -> same mid is pruned and accepted again
  clock.advance(TTL_MS + 1000);
  const afterPrune = await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "dup-1",
    text: "hello again",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });
  assert.equal(afterPrune.json.status, "buffered");
});

test("handles attachment-only vs attachment+text batches", async (t) => {
  const clock = installFakeClock(4_000_000);
  const meta = installMetaFetchMock();
  t.after(() => {
    clock.restore();
    meta.restore();
  });

  const harness = createEnvHarness();
  const stub = harness.env.CHAT_SESSION.get(
    harness.env.CHAT_SESSION.idFromName(SESSION_KEY)
  );

  // Attachment-only -> fallback reply, 0 AI calls
  await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "att-only",
    text: "",
    hasAttachment: true,
    immediate: false,
    timestamp: clock.now(),
  });
  clock.advance(2800);
  await harness.triggerAlarm(SESSION_KEY);
  assert.equal(harness.aiCalls.length, 0);
  assert.equal(meta.replyCalls.length, 1);
  assert.equal(meta.replyCalls[0].text, ATTACHMENT_ONLY_FALLBACK_REPLY);

  meta.clear();

  // Attachment + text -> skips fallback, sends text with note to AI
  await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "att-1",
    text: "",
    hasAttachment: true,
    immediate: false,
    timestamp: clock.now(),
  });
  await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "txt-1",
    text: "is this unit available?",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });
  clock.advance(2800);
  await harness.triggerAlarm(SESSION_KEY);
  assert.equal(harness.aiCalls.length, 1);
  assert.equal(
    harness.aiCalls[0].lastUserMessage,
    "is this unit available?\n[User also sent an attachment I cannot view]"
  );
  assert.equal(meta.replyCalls.length, 1);
  assert.notEqual(meta.replyCalls[0].text, ATTACHMENT_ONLY_FALLBACK_REPLY);
});

test("buffers mid-generation arrivals and processes follow-up turn after in-flight reply finishes", async (t) => {
  const clock = installFakeClock(5_000_000);
  const meta = installMetaFetchMock();
  t.after(() => {
    clock.restore();
    meta.restore();
  });

  let resolveFirstAi!: (val: { response: string }) => void;
  let aiCallCount = 0;

  const harness = createEnvHarness({
    aiHandler: async () => {
      aiCallCount++;
      if (aiCallCount === 1) {
        return await new Promise<{ response: string }>((resolve) => {
          resolveFirstAi = resolve;
        });
      }
      return { response: "Follow-up reply for 2BR!" };
    },
  });

  const stub = harness.env.CHAT_SESSION.get(
    harness.env.CHAT_SESSION.idFromName(SESSION_KEY)
  );

  await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "g1",
    text: "hi",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });
  clock.advance(2800);
  const firstFlushPromise = harness.triggerAlarm(SESSION_KEY);

  // Wait for the async flush pipeline to reach env.AI.run
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(harness.aiCalls.length, 1);

  // New message arrives while AI is generating
  await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "g2",
    text: "also check 2BR",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });
  assert.equal(harness.aiCalls.length, 1, "Must not invoke AI concurrently");

  // Finish first AI call
  resolveFirstAi({ response: "First reply!" });
  await firstFlushPromise;

  assert.equal(meta.replyCalls.length, 1);
  assert.equal(meta.replyCalls[0].text, "First reply!");

  // Follow-up alarm should be scheduled for the buffered second turn
  const followUpAlarm = harness.getAlarm(SESSION_KEY);
  assert.ok(followUpAlarm !== null);
  assert.ok(followUpAlarm <= clock.now() + 2800);

  clock.set(followUpAlarm);
  await harness.triggerAlarm(SESSION_KEY);

  assert.equal(harness.aiCalls.length, 2);
  assert.equal(harness.aiCalls[1].lastUserMessage, "also check 2BR");
  assert.equal(meta.replyCalls.length, 2);
  assert.equal(meta.replyCalls[1].text, "Follow-up reply for 2BR!");
  assert.equal(meta.typingCalls.length, 2);
});

test("cancels pending flush on Live Handoff pause and preserves buffered user text in history", async (t) => {
  const clock = installFakeClock(6_000_000);
  const meta = installMetaFetchMock();
  t.after(() => {
    clock.restore();
    meta.restore();
  });

  const harness = createEnvHarness();
  const stub = harness.env.CHAT_SESSION.get(
    harness.env.CHAT_SESSION.idFromName(SESSION_KEY)
  );

  await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "p1",
    text: "hey",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });
  await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "p2",
    text: "2br?",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });

  await stub.fetch("https://do/pause", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ durationMs: 4 * 60 * 60 * 1000, mid: "echo-1" }),
  });

  // Alarm should be pushed out to 24h TTL, not the debounce window
  const alarm = harness.getAlarm(SESSION_KEY);
  assert.ok(alarm !== null && alarm >= clock.now() + TTL_MS);

  const historyRes = await stub.fetch("https://do/history");
  const historyData = (await historyRes.json()) as {
    messages: Array<{ role: string; content: string }>;
  };
  assert.equal(historyData.messages.length, 1);
  assert.equal(historyData.messages[0].role, "user");
  assert.equal(historyData.messages[0].content, "hey\n2br?");

  // Normal message during Live Handoff is appended silently
  meta.clear();
  const pausedRes = await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "p3",
    text: "still there?",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });
  assert.equal(pausedRes.json.status, "paused");
  assert.equal(meta.typingCalls.length, 0);
  assert.equal(meta.replyCalls.length, 0);
  assert.equal(harness.aiCalls.length, 0);

  // #bot resumes immediately
  const resumeRes = await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "p4",
    text: "#bot",
    hasAttachment: false,
    immediate: true,
    timestamp: clock.now(),
  });
  assert.equal(resumeRes.json.status, "resumed");
  assert.equal(meta.replyCalls.length, 1);
  assert.match(meta.replyCalls[0].text ?? "", /Welcome back/i);
});

test("sends fallback reply on AI failure, releases lock, and clears session on 24h TTL alarm", async (t) => {
  const clock = installFakeClock(7_000_000);
  const meta = installMetaFetchMock();
  t.after(() => {
    clock.restore();
    meta.restore();
  });

  const harness = createEnvHarness({
    aiHandler: async () => {
      throw new Error("Simulated Workers AI failure");
    },
  });
  const stub = harness.env.CHAT_SESSION.get(
    harness.env.CHAT_SESSION.idFromName(SESSION_KEY)
  );

  await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "err-1",
    text: "hello",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });
  clock.advance(2800);
  await harness.triggerAlarm(SESSION_KEY);

  assert.equal(meta.replyCalls.length, 1);
  assert.equal(meta.replyCalls[0].text, MESSENGER_ERROR_FALLBACK_REPLY);

  // Next message works (lock was released in finally)
  harness.setAiHandler(async () => ({ response: "Recovered!" }));
  await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "ok-1",
    text: "try again",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });
  clock.advance(2800);
  await harness.triggerAlarm(SESSION_KEY);
  assert.equal(meta.replyCalls.length, 2);
  assert.equal(meta.replyCalls[1].text, "Recovered!");

  // TTL alarm is scheduled after flush and clears everything at +24h
  const ttlAlarm = harness.getAlarm(SESSION_KEY);
  assert.ok(ttlAlarm !== null && ttlAlarm >= clock.now() + TTL_MS - 5000);

  clock.set(ttlAlarm);
  await harness.triggerAlarm(SESSION_KEY);

  const historyRes = await stub.fetch("https://do/history");
  const historyData = (await historyRes.json()) as { messages: unknown[] };
  assert.equal(historyData.messages.length, 0);
  assert.equal(harness.getAlarm(SESSION_KEY), null);
});

test("suppresses in-flight AI reply if Live Handoff starts mid-generation", async (t) => {
  const clock = installFakeClock(8_000_000);
  const meta = installMetaFetchMock();
  t.after(() => {
    clock.restore();
    meta.restore();
  });

  let resolveAi!: (val: { response: string }) => void;
  const harness = createEnvHarness({
    aiHandler: async () =>
      await new Promise<{ response: string }>((resolve) => {
        resolveAi = resolve;
      }),
  });
  const stub = harness.env.CHAT_SESSION.get(
    harness.env.CHAT_SESSION.idFromName(SESSION_KEY)
  );

  await enqueue(stub, {
    senderPsid: "psid-1",
    mid: "lh-mg-1",
    text: "price?",
    hasAttachment: false,
    immediate: false,
    timestamp: clock.now(),
  });
  clock.advance(2800);
  const flushPromise = harness.triggerAlarm(SESSION_KEY);

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(harness.aiCalls.length, 1);

  // Human agent replies mid-generation, triggering Live Handoff
  await stub.fetch("https://do/pause", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ durationMs: 4 * 60 * 60 * 1000, mid: "echo-mg-1" }),
  });

  resolveAi({ response: "Stale bot reply that must not be sent" });
  await flushPromise;

  assert.equal(meta.replyCalls.length, 0);
  const historyRes = await stub.fetch("https://do/history");
  const historyData = (await historyRes.json()) as {
    messages: Array<{ role: string; content: string }>;
  };
  assert.equal(historyData.messages.length, 1);
  assert.equal(historyData.messages[0].role, "user");
  assert.equal(historyData.messages[0].content, "price?");
});
