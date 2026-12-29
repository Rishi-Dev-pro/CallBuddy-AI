const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const mongoose = require("mongoose");
const dotenv = require("dotenv");

dotenv.config({ quiet: true });

const { app, groq, chatIntelligenceAdapter, createToken, createRoomToken } = require("../server");
const User = require("../models/User");
const Session = require("../models/Session");
const { createChatIntelligenceAdapter } = require("../services/adapters/chatIntelligenceAdapter");
const { createCentralIntelligence } = require("../services/intelligence");

function listenServer(expressApp) {
  return new Promise((resolve) => {
    const server = http.createServer(expressApp);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function jsonRequest(baseUrl, path, { method = "GET", token, headers = {}, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test("POST /api/chat preserves REST contract, memorySnapshot injection, isolation, idempotency, and concurrency", async (t) => {
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    t.skip("MONGODB_URI not configured");
    return;
  }

  await mongoose.connect(mongoUri);
  await Promise.all([User.createIndexes(), Session.createIndexes()]);

  const originalGroqCreate = groq.chat.completions.create.bind(groq.chat.completions);
  const createdUserIds = [];
  const createdSessionIds = [];
  const { server, baseUrl } = await listenServer(app);

  try {
    const runId = `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 5)}`;
    const [alice, bob] = await User.create([
      {
        name: "Alice Chat",
        email: `alice_chat_${runId}@example.com`,
        password: "hashed_password",
        tag: `alice_c_${runId}`,
      },
      {
        name: "Bob Chat",
        email: `bob_chat_${runId}@example.com`,
        password: "hashed_password",
        tag: `bob_c_${runId}`,
      },
    ]);
    createdUserIds.push(alice._id, bob._id);

    const aliceToken = createToken(alice._id);
    const bobToken = createToken(bob._id);
    const guestToken = createRoomToken({ participantId: "guest_1", roomId: "room_1" });

    // Create a text session for Alice via existing endpoint
    const sessCreate = await jsonRequest(baseUrl, "/api/sessions", {
      method: "POST",
      token: aliceToken,
    });
    assert.equal(sessCreate.status, 201);
    const sessionId = sessCreate.data.session.id;
    createdSessionIds.push(sessionId);

    // Seed Session.memorySnapshot on Alice's session directly to test verified read injection
    await Session.updateOne(
      { _id: sessionId },
      { $set: { memorySnapshot: ["Alice prefers concise JavaScript examples."] } }
    );

    const capturedPrompts = [];
    let callCounter = 0;
    groq.chat.completions.create = async (params) => {
      callCounter += 1;
      capturedPrompts.push(params);
      await new Promise((r) => setTimeout(r, 25));
      return {
        choices: [
          {
            message: { content: `Reply #${callCounter}: Understood.` },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 50, completion_tokens: 8, total_tokens: 58 },
      };
    };

    // 1. Auth & ownership checks preserved
    assert.equal(
      (await jsonRequest(baseUrl, "/api/chat", { method: "POST", body: { sessionId, message: "Hi" } })).status,
      401
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/chat", {
          method: "POST",
          token: guestToken,
          body: { sessionId, message: "Hi" },
        })
      ).status,
      401
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/chat", {
          method: "POST",
          token: bobToken,
          body: { sessionId, message: "Steal session" },
        })
      ).status,
      404
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/chat", {
          method: "POST",
          token: aliceToken,
          body: { message: "No sessionId" },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/chat", {
          method: "POST",
          token: aliceToken,
          body: { sessionId, message: "   " },
        })
      ).status,
      400
    );

    // Validation: rejects >8000 chars and invalid clientRequestId
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/chat", {
          method: "POST",
          token: aliceToken,
          body: { sessionId, message: "a".repeat(8001) },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/chat", {
          method: "POST",
          token: aliceToken,
          body: { sessionId, message: "Bad idem", clientRequestId: "bad key with spaces!" },
        })
      ).status,
      400
    );

    // 2. Normal turn preserves response contract, title update, x-idempotency-key fallback, and injects Session.memorySnapshot
    const turn1 = await jsonRequest(baseUrl, "/api/chat", {
      method: "POST",
      token: aliceToken,
      headers: { "x-idempotency-key": `idem_1_${runId}` },
      body: {
        sessionId,
        message: "Explain Express middleware briefly",
        clientRequestId: null,
      },
    });
    assert.equal(turn1.status, 200);
    assert.equal(turn1.data.reply, "Reply #1: Understood.");
    assert.equal(turn1.data.assistantMessage.role, "assistant");
    assert.equal(turn1.data.assistantMessage.content, "Reply #1: Understood.");
    assert.equal(turn1.data.session.title, "Explain Express middleware briefly");
    assert.equal(turn1.data.session.messageCount, 3); // greeting + user + assistant
    assert.deepEqual(turn1.data.session.memorySnapshot, [
      "Alice prefers concise JavaScript examples.",
    ]);

    // Verify system prompt contains authorized memorySnapshot + untrusted data tag + wrapped current input
    assert.equal(capturedPrompts.length, 1);
    assert.ok(
      capturedPrompts[0].messages[0].content.includes("Alice prefers concise JavaScript examples.")
    );
    assert.ok(
      capturedPrompts[0].messages[capturedPrompts[0].messages.length - 1].content.includes(
        "<current_user_input>"
      )
    );

    // 3. Idempotent retry returns exact cached reply without calling Groq again
    //    (trimmed equivalent payload also matches), while different payload gets 409
    const retryTurn1 = await jsonRequest(baseUrl, "/api/chat", {
      method: "POST",
      token: aliceToken,
      body: {
        sessionId,
        message: "  Explain Express middleware briefly  ",
        clientRequestId: `idem_1_${runId}`,
      },
    });
    assert.equal(retryTurn1.status, 200);
    assert.equal(retryTurn1.data.reply, "Reply #1: Understood.");
    assert.equal(callCounter, 1);

    const mismatchCompleted = await jsonRequest(baseUrl, "/api/chat", {
      method: "POST",
      token: aliceToken,
      body: {
        sessionId,
        message: "Completely different question reusing same key",
        clientRequestId: `idem_1_${runId}`,
      },
    });
    assert.equal(mismatchCompleted.status, 409);
    assert.equal(callCounter, 1);

    // 3b. Concurrent idempotent retry survives first caller abort (Waiter A aborts, Waiter B still succeeds 200)
    const idemWaitKey = `idem_race_${runId}`;
    const ctrlA = new AbortController();
    let slowFlightCalls = 0;
    const prevCreate = groq.chat.completions.create;
    groq.chat.completions.create = async (params, opts) => {
      slowFlightCalls += 1;
      assert.equal(opts.signal.aborted, false);
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(opts.signal.aborted, false);
      return prevCreate(params, opts);
    };
    const waiterAPromise = chatIntelligenceAdapter.processChatTurn({
      userId: String(alice._id),
      sessionId,
      message: "Shared idempotent question",
      clientRequestId: idemWaitKey,
      signal: ctrlA.signal,
    });
    const waiterBPromise = chatIntelligenceAdapter.processChatTurn({
      userId: String(alice._id),
      sessionId,
      message: "Shared idempotent question",
      clientRequestId: idemWaitKey,
      signal: null,
    });
    ctrlA.abort(new Error("Caller A disconnected early"));
    const [resWaitA, resWaitB] = await Promise.all([waiterAPromise, waiterBPromise]);
    groq.chat.completions.create = prevCreate;
    assert.equal(slowFlightCalls, 1);
    assert.equal(resWaitA.status, 499);
    assert.equal(resWaitB.status, 200);
    assert.equal(resWaitB.body.reply, "Reply #2: Understood.");

    // 3c. Idempotency key payload mismatch while first request is still in-flight -> 409
    const idemFlightMismatchKey = `idem_flight_mismatch_${runId}`;
    let releaseMismatchFlight;
    const mismatchFlightGate = new Promise((resolve) => {
      releaseMismatchFlight = resolve;
    });
    let flight1StartedResolve;
    const flight1Started = new Promise((resolve) => {
      flight1StartedResolve = resolve;
    });
    const prevCreateForMismatch = groq.chat.completions.create;
    groq.chat.completions.create = async (params, opts) => {
      flight1StartedResolve();
      await mismatchFlightGate;
      return prevCreateForMismatch(params, opts);
    };
    const inFlightReq1 = chatIntelligenceAdapter.processChatTurn({
      userId: String(alice._id),
      sessionId,
      message: "Original in-flight message",
      clientRequestId: idemFlightMismatchKey,
    });
    await flight1Started;
    const inFlightMismatchRes = await chatIntelligenceAdapter.processChatTurn({
      userId: String(alice._id),
      sessionId,
      message: "Tampered different in-flight message",
      clientRequestId: idemFlightMismatchKey,
    });
    assert.equal(inFlightMismatchRes.status, 409);
    releaseMismatchFlight();
    const resFlight1 = await inFlightReq1;
    groq.chat.completions.create = prevCreateForMismatch;
    assert.equal(resFlight1.status, 200);

    // 3d. Aborted in-flight request re-join: waiter A disconnects (1 -> 0 abort),
    //     and waiter B arrives with same key BEFORE flight A finishes teardown ->
    //     waiter B must get a fresh non-aborted flight and succeed without old cleanup deleting it.
    const idemRejoinKey = `idem_rejoin_${runId}`;
    const ctrlEarlyA = new AbortController();
    let releaseFirstTeardown;
    const firstTeardownGate = new Promise((resolve) => {
      releaseFirstTeardown = resolve;
    });
    let flightASignalObserved = null;
    let flightBSignalObserved = null;
    let firstTurnEnteredResolve;
    const firstTurnEntered = new Promise((resolve) => {
      firstTurnEnteredResolve = resolve;
    });
    let releaseSecondFlight;
    const secondFlightGate = new Promise((resolve) => {
      releaseSecondFlight = resolve;
    });
    let secondFlightEnteredResolve;
    const secondFlightEntered = new Promise((resolve) => {
      secondFlightEnteredResolve = resolve;
    });
    let rejoinCalls = 0;
    const prevCreateForRejoin = groq.chat.completions.create;
    groq.chat.completions.create = async (params, opts) => {
      rejoinCalls += 1;
      if (rejoinCalls === 1) {
        flightASignalObserved = opts.signal;
        firstTurnEnteredResolve();
        // Hold first flight in slow teardown even after abort fires
        await firstTeardownGate;
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
      flightBSignalObserved = opts.signal;
      assert.equal(opts.signal.aborted, false);
      secondFlightEnteredResolve();
      await secondFlightGate;
      return prevCreateForRejoin(params, opts);
    };
    const rejoinWaiterAPromise = chatIntelligenceAdapter.processChatTurn({
      userId: String(alice._id),
      sessionId,
      message: "Question after aborted teardown",
      clientRequestId: idemRejoinKey,
      signal: ctrlEarlyA.signal,
    });
    await firstTurnEntered;
    ctrlEarlyA.abort(new Error("Waiter A left before teardown finished"));
    assert.equal(flightASignalObserved.aborted, true);

    // Waiter B & Waiter C arrive while Flight A is still blocked in teardown!
    const rejoinWaiterBPromise = chatIntelligenceAdapter.processChatTurn({
      userId: String(alice._id),
      sessionId,
      message: "Question after aborted teardown",
      clientRequestId: idemRejoinKey,
      signal: new AbortController().signal,
    });
    const rejoinWaiterCPromise = chatIntelligenceAdapter.processChatTurn({
      userId: String(alice._id),
      sessionId,
      message: "Question after aborted teardown",
      clientRequestId: idemRejoinKey,
      signal: null,
    });

    const resEarlyA = await rejoinWaiterAPromise;
    assert.equal(resEarlyA.status, 499);

    // Release Flight A's teardown AFTER Flight B+C were already registered under idemRejoinKey
    releaseFirstTeardown();
    await secondFlightEntered;

    // Waiter D arrives AFTER Flight A finished teardown while Flight B+C is still running;
    // proves Flight A cleanup did not delete Flight B+C's inFlightRequests entry.
    const rejoinWaiterDPromise = chatIntelligenceAdapter.processChatTurn({
      userId: String(alice._id),
      sessionId,
      message: "Question after aborted teardown",
      clientRequestId: idemRejoinKey,
      signal: null,
    });
    releaseSecondFlight();

    const [resRejoinB, resRejoinC, resRejoinD] = await Promise.all([
      rejoinWaiterBPromise,
      rejoinWaiterCPromise,
      rejoinWaiterDPromise,
    ]);
    groq.chat.completions.create = prevCreateForRejoin;

    assert.equal(rejoinCalls, 2);
    assert.ok(flightBSignalObserved);
    assert.notEqual(flightBSignalObserved, flightASignalObserved);
    assert.equal(resRejoinB.status, 200);
    assert.equal(resRejoinC.status, 200);
    assert.equal(resRejoinD.status, 200);
    assert.equal(resRejoinB.body.reply, resRejoinC.body.reply);
    assert.equal(resRejoinB.body.reply, resRejoinD.body.reply);

    // 4. Parallel overlapping requests for same session serialize cleanly without losing either turn
    const [pA, pB] = await Promise.all([
      jsonRequest(baseUrl, "/api/chat", {
        method: "POST",
        token: aliceToken,
        body: { sessionId, message: "First parallel message" },
      }),
      jsonRequest(baseUrl, "/api/chat", {
        method: "POST",
        token: aliceToken,
        body: { sessionId, message: "Second parallel message" },
      }),
    ]);
    assert.equal(pA.status, 200);
    assert.equal(pB.status, 200);

    const savedAfterParallel = await Session.findById(sessionId).lean();
    assert.equal(savedAfterParallel.messages.length, 13); // 1 + 2 (turn1) + 2 (3b) + 2 (3c) + 2 (3d) + 4 (4)
    assert.ok(
      savedAfterParallel.messages.some((m) => m.content === "First parallel message")
    );
    assert.ok(
      savedAfterParallel.messages.some((m) => m.content === "Second parallel message")
    );

    // 5. MongoDB conditional version boundary rejects stale commit if DB changes out-of-band during LLM call
    let injectedOutOfBand = false;
    const standaloneEngine = createCentralIntelligence({
      groqClient: {
        chat: {
          completions: {
            async create() {
              if (!injectedOutOfBand) {
                injectedOutOfBand = true;
                // Simulate external writer appending a message before our conditional update commits
                await Session.updateOne(
                  { _id: sessionId },
                  {
                    $push: {
                      messages: {
                        role: "user",
                        content: "Out-of-band message",
                        createdAt: new Date(),
                      },
                    },
                  }
                );
              }
              return { choices: [{ message: { content: "Stale completion" } }] };
            },
          },
        },
      },
    });
    const isolatedAdapter = createChatIntelligenceAdapter({
      intelligenceEngine: standaloneEngine,
      SessionModel: Session,
      UserModel: User,
      resolveSessionSummary: (s) => ({ id: String(s._id), messageCount: s.messages.length }),
    });
    try {
      const conflictRes = await isolatedAdapter.processChatTurn({
        userId: String(alice._id),
        sessionId,
        message: "Should hit conditional update conflict",
      });
      assert.equal(conflictRes.status, 409);

      const finalDoc = await Session.findById(sessionId).lean();
      assert.equal(finalDoc.messages.length, 14); // 13 + out-of-band; stale reply NOT written
      assert.equal(
        finalDoc.messages.some((m) => m.content === "Stale completion"),
        false
      );

      // 5b. Concurrent custom title rename (isTitleCustom: true) is preserved on a fresh session's first turn
      const customSess = await jsonRequest(baseUrl, "/api/sessions", {
        method: "POST",
        token: aliceToken,
      });
      assert.equal(customSess.status, 201);
      const customSessId = customSess.data.session.id;
      createdSessionIds.push(customSessId);
      const renameEngine = createCentralIntelligence({
        groqClient: {
          chat: {
            completions: {
              async create() {
                await Session.updateOne(
                  { _id: customSessId },
                  { $set: { title: "Alice Custom Room", isTitleCustom: true } }
                );
                return { choices: [{ message: { content: "Kept custom title!" } }] };
              },
            },
          },
        },
      });
      const renameAdapter = createChatIntelligenceAdapter({
        intelligenceEngine: renameEngine,
        SessionModel: Session,
        UserModel: User,
        resolveSessionSummary: (s) => ({
          id: String(s._id),
          title: s.title,
          isTitleCustom: s.isTitleCustom,
          messageCount: s.messages.length,
        }),
      });
      try {
        const firstTurn = await renameAdapter.processChatTurn({
          userId: String(alice._id),
          sessionId: customSessId,
          message: "Long initial message that would overwrite title if unguarded",
        });
        assert.equal(firstTurn.status, 200);
        assert.equal(firstTurn.body.session.title, "Alice Custom Room");

        // 5c. Legacy session lacking isTitleCustom field in MongoDB still commits first-turn title cleanly
        const legacySess = await jsonRequest(baseUrl, "/api/sessions", {
          method: "POST",
          token: aliceToken,
        });
        assert.equal(legacySess.status, 201);
        const legacySessId = legacySess.data.session.id;
        createdSessionIds.push(legacySessId);
        await Session.updateOne({ _id: legacySessId }, { $unset: { isTitleCustom: "" } });
        const legacyTurn = await jsonRequest(baseUrl, "/api/chat", {
          method: "POST",
          token: aliceToken,
          body: { sessionId: legacySessId, message: "Legacy doc title check" },
        });
        assert.equal(legacyTurn.status, 200);
        assert.equal(legacyTurn.data.session.title, "Legacy doc title check");
      } finally {
        renameAdapter.close();
      }
    } finally {
      isolatedAdapter.close();
    }

    // 6. Upstream provider failure returns redacted error and does NOT append orphaned user message
    groq.chat.completions.create = async () => {
      const err = new Error("Rate limit exceeded on key gsk_should_never_leak");
      err.status = 429;
      throw err;
    };
    const countBeforeErr = (await Session.findById(sessionId).lean()).messages.length;
    const failRes = await jsonRequest(baseUrl, "/api/chat", {
      method: "POST",
      token: aliceToken,
      body: { sessionId, message: "Trigger error" },
    });
    assert.equal(failRes.status, 429);
    assert.ok(!failRes.data.error.includes("gsk_should_never_leak"));
    const countAfterErr = (await Session.findById(sessionId).lean()).messages.length;
    assert.equal(countAfterErr, countBeforeErr);
  } finally {
    groq.chat.completions.create = originalGroqCreate;
    chatIntelligenceAdapter.close();
    await new Promise((resolve) => server.close(resolve));
    if (createdSessionIds.length) {
      await Session.deleteMany({ _id: { $in: createdSessionIds } });
    }
    if (createdUserIds.length) {
      await User.deleteMany({ _id: { $in: createdUserIds } });
    }
    await mongoose.disconnect();
  }
});
