process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_jwt_secret_for_call_history_h1_32!";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const mongoose = require("mongoose");
const dotenv = require("dotenv");

dotenv.config({ quiet: true });

const User = require("../models/User");
const CallSession = require("../models/CallSession");
const ScheduledAiCall = require("../models/ScheduledAiCall");
const {
  app,
  io,
  createToken,
  createRoomToken,
  SERVER_INSTANCE_ID,
  sweepOrphanedAcceptedCallSessions,
  renewOwnedAcceptedCallLeases,
  ownedAcceptedCallSessions,
  aiMediaBridge,
} = require("../server");
const {
  encodeCallHistoryCursor,
  decodeCallHistoryCursor,
  parseCallHistoryQuery,
  getSafeCallSession,
  acceptCallInvitation,
  hangupCallSession,
  terminateAiCallSession,
  markCallSessionConnected,
  renewAcceptedCallLeases,
  recoverOrphanedAcceptedCallSessions,
  getUserCallHistory,
  getAuthorizedCallDetail,
} = require("../services/callSessions");

function listenServer(expressApp) {
  return new Promise((resolve) => {
    const server = http.createServer(expressApp);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function jsonRequest(baseUrl, path, { method = "GET", token } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test("CallSession and ScheduledAiCall schemas expose H1 indexes and zero TTL expiration", () => {
  const callIndexes = CallSession.schema.indexes();
  assert.ok(
    callIndexes.some(([f]) => f.callerId === 1 && f.initiatedAt === -1 && f._id === -1),
    "Missing caller tie-safe history index"
  );
  assert.ok(
    callIndexes.some(([f]) => f.calleeId === 1 && f.initiatedAt === -1 && f._id === -1),
    "Missing callee tie-safe history index"
  );
  assert.ok(
    callIndexes.some(([f]) => f.onBehalfOfUserId === 1 && f.initiatedAt === -1 && f._id === -1),
    "Missing AI sponsor tie-safe history index"
  );
  assert.ok(
    callIndexes.some(([f]) => f.status === 1 && f.activeLeaseExpiresAt === 1),
    "Missing accepted-call lease recovery index"
  );
  assert.equal(
    callIndexes.some(([, o]) => o && o.expireAfterSeconds !== undefined),
    false,
    "CallSession must have zero TTL indexes"
  );

  const schedIndexes = ScheduledAiCall.schema.indexes();
  assert.ok(
    schedIndexes.some(([f]) => f.senderId === 1 && f.createdAt === -1 && f._id === -1),
    "Missing sender createdAt history index on ScheduledAiCall"
  );
});

test("Cursor encoding/decoding and parseCallHistoryQuery reject malformed or unsafe inputs", () => {
  const sampleDate = new Date("2026-12-30T10:15:30.123Z");
  const sampleId = "507f1f77bcf86cd799439011";
  const encoded = encodeCallHistoryCursor(sampleDate, sampleId);
  assert.equal(typeof encoded, "string");

  const decoded = decodeCallHistoryCursor(encoded);
  assert.equal(decoded.valid, true);
  assert.equal(decoded.beforeDate.toISOString(), sampleDate.toISOString());
  assert.equal(decoded.beforeId, sampleId);

  for (const badCursor of [
    "",
    "!!!not-base64url!!!",
    "a".repeat(300),
    Buffer.from("[]").toString("base64url"),
    Buffer.from(JSON.stringify({ t: sampleDate.toISOString() })).toString("base64url"),
    Buffer.from(JSON.stringify({ t: "1", id: sampleId })).toString("base64url"),
    Buffer.from(JSON.stringify({ t: "not-a-date", id: sampleId })).toString("base64url"),
    Buffer.from(JSON.stringify({ t: sampleDate.toISOString(), id: "short" })).toString("base64url"),
    Buffer.from(JSON.stringify({ t: sampleDate.toISOString(), id: sampleId, extra: 1 })).toString("base64url"),
  ]) {
    assert.equal(decodeCallHistoryCursor(badCursor).valid, false);
  }

  assert.equal(parseCallHistoryQuery({ cursor: "   " }).valid, false);
  assert.equal(parseCallHistoryQuery({ cursor: "bad!!!" }).valid, false);
  assert.equal(parseCallHistoryQuery({ before: "1" }).valid, false);
  assert.equal(parseCallHistoryQuery({ limit: "0" }).valid, false);
  assert.equal(parseCallHistoryQuery({ status: ["ended", "missed"] }).valid, false);
  assert.equal(parseCallHistoryQuery({ "status.foo": "ended" }).valid, false);
  assert.equal(parseCallHistoryQuery({ cursor: encoded, before: sampleDate.toISOString() }).valid, false);
  assert.equal(parseCallHistoryQuery({ beforeId: sampleId }).valid, false);
  assert.equal(parseCallHistoryQuery({ before: sampleDate.toISOString(), beforeId: "bad" }).valid, false);
  assert.equal(parseCallHistoryQuery({ callerType: "pstn" }).valid, false);
  assert.equal(parseCallHistoryQuery({ callerType: "human", type: "ai" }).valid, false);
  assert.equal(parseCallHistoryQuery({ status: "bogus" }).valid, false);
  assert.equal(parseCallHistoryQuery({ $ne: "x" }).valid, false);
  assert.equal(parseCallHistoryQuery({ unknownParam: "1" }).valid, false);

  const okQuery = parseCallHistoryQuery({
    limit: "10",
    cursor: encoded,
    type: "ai",
    status: "ended",
  });
  assert.equal(okQuery.valid, true);
  assert.equal(okQuery.limit, 10);
  assert.equal(okQuery.callerType, "ai");
  assert.equal(okQuery.status, "ended");
  assert.equal(okQuery.beforeId, sampleId);
});

test("getSafeCallSession distinguishes acceptedAt, connectedAt, durationSeconds & preserves historical docs", () => {
  const legacyDoc = {
    _id: new mongoose.Types.ObjectId(),
    callerType: "human",
    callerId: new mongoose.Types.ObjectId(),
    calleeId: new mongoose.Types.ObjectId(),
    callerDeviceId: "dev_caller_secret",
    calleeDeviceId: "dev_callee_secret",
    activeOwnerId: "srv_internal_secret",
    activeLeaseExpiresAt: new Date(),
    status: "ended",
    callType: "audio",
    initiatedAt: new Date("2026-12-30T09:00:00.000Z"),
    acceptedAt: new Date("2026-12-30T09:00:05.000Z"),
    endedAt: new Date("2026-12-30T09:01:05.000Z"),
    expiresAt: new Date("2026-12-30T09:00:30.000Z"),
    endReason: "hangup",
  };

  const safeLegacy = getSafeCallSession(legacyDoc);
  assert.equal(safeLegacy.connectedAt, null);
  assert.equal(safeLegacy.durationSeconds, null);
  assert.equal(safeLegacy.callerDeviceId, undefined);
  assert.equal(safeLegacy.calleeDeviceId, undefined);
  assert.equal(safeLegacy.activeOwnerId, undefined);
  assert.equal(safeLegacy.activeLeaseExpiresAt, undefined);

  const aiConnectedDoc = {
    ...legacyDoc,
    callerType: "ai",
    callerId: null,
    onBehalfOfUserId: new mongoose.Types.ObjectId(),
    connectedAt: new Date("2026-12-30T09:00:08.000Z"),
    durationSeconds: 57,
  };
  const safeAi = getSafeCallSession(aiConnectedDoc);
  assert.equal(safeAi.acceptedAt, "2026-12-30T09:00:05.000Z");
  assert.equal(safeAi.connectedAt, "2026-12-30T09:00:08.000Z");
  assert.equal(safeAi.durationSeconds, 57);
});

test("H1 live MongoDB integration: visibility, redaction, tie-safe pagination, detail, duration & crash recovery", async (t) => {
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    t.skip("MONGODB_URI not configured");
    return;
  }

  await mongoose.connect(mongoUri);
  await Promise.all([
    User.createIndexes(),
    CallSession.createIndexes(),
    ScheduledAiCall.createIndexes(),
  ]);

  const createdUserIds = [];
  const createdCallIds = [];
  const createdSchedIds = [];
  const { server, baseUrl } = await listenServer(app);

  try {
    const runId = `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 5)}`;
    const [rishi, alex, stranger, emptyUser] = await User.create([
      {
        name: "Rishi H1",
        email: `rishi_h1_${runId}@example.com`,
        password: "hashed_password",
        tag: `rh1_${runId}`,
      },
      {
        name: "Alex H1",
        email: `alex_h1_${runId}@example.com`,
        password: "hashed_password",
        tag: `ah1_${runId}`,
      },
      {
        name: "Stranger H1",
        email: `stranger_h1_${runId}@example.com`,
        password: "hashed_password",
        tag: `sh1_${runId}`,
      },
      {
        name: "Empty H1",
        email: `empty_h1_${runId}@example.com`,
        password: "hashed_password",
        tag: `eh1_${runId}`,
      },
    ]);
    createdUserIds.push(rishi._id, alex._id, stranger._id, emptyUser._id);

    const rishiToken = createToken(rishi._id);
    const alexToken = createToken(alex._id);
    const strangerToken = createToken(stranger._id);
    const emptyToken = createToken(emptyUser._id);
    const guestToken = createRoomToken({
      participantId: "guest_h1_1",
      roomId: new mongoose.Types.ObjectId(),
      name: "Guest",
    });

    // 1. Empty history returns clean empty contract
    const emptyRes = await jsonRequest(baseUrl, "/api/calls/history", { token: emptyToken });
    assert.equal(emptyRes.status, 200);
    assert.deepEqual(emptyRes.data, {
      count: 0,
      limit: 20,
      hasMore: false,
      nextCursor: null,
      calls: [],
    });

    // 2. Seed Linked ScheduledAiCall records (completed vs cancelled/pre-delivery) + CallSessions with EQUAL timestamps!
    const secretInstructions = "TOP_SECRET_SENDER_INSTRUCTIONS: Ask Alex why sprint 4 slipped.";
    const schedCompleted = await ScheduledAiCall.create({
      senderId: rishi._id,
      recipientId: alex._id,
      senderTagSnapshot: rishi.tag,
      recipientTagSnapshot: alex.tag,
      aiAgent: { agentKey: "callbuddy_ai", displayName: "CallBuddy AI", mode: "conversational", voiceId: "warm" },
      category: "check_in",
      instructions: secretInstructions,
      scheduledAtUtc: new Date("2026-12-30T11:00:00.000Z"),
      timezone: "UTC",
      localDateTime: "2026-12-30 11:00",
      status: "completed",
      leaseOwner: "internal_worker_99",
      idempotencyKey: `idem_secret_${runId}_1`,
      executedAt: new Date("2026-12-30T11:00:02.000Z"),
      completedAt: new Date("2026-12-30T11:00:45.000Z"),
      outcome: {
        summary: "Alex said slides will be ready tonight.",
        resultStatus: "acknowledged",
        durationSeconds: 37,
      },
    });
    const schedCancelled = await ScheduledAiCall.create({
      senderId: rishi._id,
      recipientId: alex._id,
      senderTagSnapshot: rishi.tag,
      recipientTagSnapshot: alex.tag,
      aiAgent: { agentKey: "callbuddy_ai", displayName: "CallBuddy AI", mode: "scripted_reminder", voiceId: "default" },
      category: "reminder",
      instructions: "CANCELLED_SECRET_INSTRUCTIONS: Remind Alex privately.",
      scheduledAtUtc: new Date("2026-12-30T12:00:00.000Z"),
      timezone: "UTC",
      localDateTime: "2026-12-30 12:00",
      status: "cancelled",
      cancelledAt: new Date("2026-12-30T12:00:10.000Z"),
      cancelledBy: rishi._id,
      failureCode: "CANCELLED_BY_SENDER",
      failureReason: "Sender changed plans",
      outcome: { summary: "", resultStatus: "cancelled", durationSeconds: 0 },
    });
    const schedUnrun = await ScheduledAiCall.create({
      senderId: rishi._id,
      recipientId: alex._id,
      senderTagSnapshot: rishi.tag,
      recipientTagSnapshot: alex.tag,
      aiAgent: { agentKey: "callbuddy_ai", displayName: "CallBuddy AI", mode: "scripted_reminder", voiceId: "default" },
      category: "reminder",
      instructions: "PRE_DELIVERY_FUTURE_CALL_MUST_NEVER_SHOW_FOR_RECIPIENT",
      scheduledAtUtc: new Date("2026-12-31T12:00:00.000Z"),
      timezone: "UTC",
      localDateTime: "2026-12-31 12:00",
      status: "scheduled",
    });
    createdSchedIds.push(schedCompleted._id, schedCancelled._id, schedUnrun._id);

    // Identical initiatedAt timestamps across 5 calls touching Rishi + Alex (plus 1 Stranger-only call)
    const tiedTime = new Date("2026-12-30T11:00:00.000Z");
    const olderTime = new Date("2026-12-30T10:00:00.000Z");

    const humanCallNoConnected = await CallSession.create({
      callerType: "human",
      callerId: rishi._id,
      calleeId: alex._id,
      callerDeviceId: "rishi_web_secret",
      calleeDeviceId: "alex_android_secret",
      status: "ended",
      callType: "audio",
      initiatedAt: olderTime,
      acceptedAt: new Date(olderTime.getTime() + 4000),
      endedAt: new Date(olderTime.getTime() + 64000),
      expiresAt: new Date(olderTime.getTime() + 30000),
      endedBy: rishi._id,
      endReason: "hangup",
      metadata: { callerTag: rishi.tag, callerName: rishi.name, calleeTag: alex.tag, calleeName: alex.name },
    });

    const aiCallCompleted = await CallSession.create({
      callerType: "ai",
      callerId: null,
      calleeId: alex._id,
      onBehalfOfUserId: rishi._id,
      scheduledAiCallId: schedCompleted._id,
      aiAgent: { agentKey: "callbuddy_ai", displayName: "CallBuddy AI", mode: "conversational", voiceId: "warm" },
      calleeDeviceId: "alex_device_hidden",
      status: "ended",
      callType: "audio",
      initiatedAt: tiedTime,
      acceptedAt: new Date(tiedTime.getTime() + 3000),
      connectedAt: new Date(tiedTime.getTime() + 8000),
      endedAt: new Date(tiedTime.getTime() + 45000),
      durationSeconds: 37,
      expiresAt: new Date(tiedTime.getTime() + 30000),
      endReason: "ai_completed",
      metadata: { callerTag: "callbuddy", callerName: "CallBuddy AI", sponsoredByTag: rishi.tag, sponsoredByName: rishi.name, calleeTag: alex.tag, calleeName: alex.name },
    });

    await ScheduledAiCall.updateOne({ _id: schedCompleted._id }, { $set: { callSessionId: aiCallCompleted._id } });

    const aiCallCancelled = await CallSession.create({
      callerType: "ai",
      callerId: null,
      calleeId: alex._id,
      onBehalfOfUserId: rishi._id,
      scheduledAiCallId: schedCancelled._id,
      aiAgent: { agentKey: "callbuddy_ai", displayName: "CallBuddy AI", mode: "scripted_reminder", voiceId: "default" },
      status: "cancelled",
      callType: "audio",
      initiatedAt: tiedTime,
      cancelledAt: new Date(tiedTime.getTime() + 5000),
      endedAt: new Date(tiedTime.getTime() + 5000),
      expiresAt: new Date(tiedTime.getTime() + 30000),
      endReason: "caller_cancelled",
      metadata: { callerTag: "callbuddy", callerName: "CallBuddy AI", sponsoredByTag: rishi.tag, sponsoredByName: rishi.name, calleeTag: alex.tag, calleeName: alex.name },
    });

    const tiedHuman1 = await CallSession.create({
      callerType: "human",
      callerId: alex._id,
      calleeId: rishi._id,
      status: "missed",
      callType: "audio",
      initiatedAt: tiedTime,
      missedAt: new Date(tiedTime.getTime() + 30000),
      endedAt: new Date(tiedTime.getTime() + 30000),
      expiresAt: new Date(tiedTime.getTime() + 30000),
      endReason: "timeout",
    });

    const tiedHuman2 = await CallSession.create({
      callerType: "human",
      callerId: rishi._id,
      calleeId: alex._id,
      status: "rejected",
      callType: "audio",
      initiatedAt: tiedTime,
      rejectedAt: new Date(tiedTime.getTime() + 2000),
      endedAt: new Date(tiedTime.getTime() + 2000),
      expiresAt: new Date(tiedTime.getTime() + 30000),
      endedBy: alex._id,
      endReason: "declined",
    });

    const strangerOnlyCall = await CallSession.create({
      callerType: "human",
      callerId: stranger._id,
      calleeId: emptyUser._id,
      status: "ended",
      callType: "audio",
      initiatedAt: tiedTime,
      expiresAt: new Date(tiedTime.getTime() + 30000),
    });

    createdCallIds.push(
      humanCallNoConnected._id,
      aiCallCompleted._id,
      aiCallCancelled._id,
      tiedHuman1._id,
      tiedHuman2._id,
      strangerOnlyCall._id
    );

    // Clear emptyUser from strangerOnlyCall awareness isn't relevant to Rishi/Alex, wait let's check Rishi & Alex!
    // Expected for Rishi: 5 calls total (4 tied at tiedTime + 1 at olderTime). NO duplicate AI entries, NO strangerOnlyCall!
    // Walk ALL pages with limit=2 via nextCursor:
    const rishiSeenIds = [];
    let cursor = null;
    for (let pageIdx = 0; pageIdx < 5; pageIdx += 1) {
      const qs = cursor ? `?limit=2&cursor=${encodeURIComponent(cursor)}` : "?limit=2";
      const pageRes = await jsonRequest(baseUrl, `/api/calls/history${qs}`, { token: rishiToken });
      assert.equal(pageRes.status, 200);
      for (const c of pageRes.data.calls) {
        rishiSeenIds.push(c.id);
      }
      if (!pageRes.data.hasMore) {
        assert.equal(pageRes.data.nextCursor, null);
        break;
      }
      cursor = pageRes.data.nextCursor;
      assert.ok(cursor);
    }

    assert.equal(rishiSeenIds.length, 5, "Tie-safe pagination must return all 5 records without skips");
    assert.equal(new Set(rishiSeenIds).size, 5, "Tie-safe pagination must return zero duplicates");
    assert.equal(rishiSeenIds.includes(String(strangerOnlyCall._id)), false);

    // Verify strict (initiatedAt DESC, _id DESC) order on tied records
    const expectedTiedOrder = [aiCallCompleted._id, aiCallCancelled._id, tiedHuman1._id, tiedHuman2._id]
      .map(String)
      .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    assert.deepEqual(rishiSeenIds.slice(0, 4), expectedTiedOrder);
    assert.equal(rishiSeenIds[4], String(humanCallNoConnected._id));

    assert.equal((await jsonRequest(baseUrl, `/api/calls/history?limit=1&before=1`, { token: rishiToken })).status, 400);
    assert.equal(
      (await jsonRequest(baseUrl, `/api/calls/history?status=ended&status=missed`, { token: rishiToken })).status,
      400
    );
    assert.equal(
      (await jsonRequest(baseUrl, `/api/calls/history?status.foo=ended`, { token: rishiToken })).status,
      400
    );
    assert.equal((await jsonRequest(baseUrl, `/api/calls/history?cursor=%20%20%20`, { token: rishiToken })).status, 400);

    // Also test legacy ?before WITHOUT ?beforeId + HTTP ?status= filter
    const beforeOnlyRes = await jsonRequest(
      baseUrl,
      `/api/calls/history?limit=10&before=${encodeURIComponent(tiedTime.toISOString())}`,
      { token: rishiToken }
    );
    assert.equal(beforeOnlyRes.status, 200);
    assert.deepEqual(beforeOnlyRes.data.calls.map((c) => c.id), [String(humanCallNoConnected._id)]);

    const statusOnlyRes = await jsonRequest(baseUrl, `/api/calls/history?status=cancelled`, { token: rishiToken });
    assert.equal(statusOnlyRes.status, 200);
    assert.equal(statusOnlyRes.data.count, 1);
    assert.equal(statusOnlyRes.data.calls[0].id, String(aiCallCancelled._id));

    // Also test legacy ?before + ?beforeId tie-breaker compatibility
    const firstTiedId = expectedTiedOrder[0];
    const beforeTieRes = await jsonRequest(
      baseUrl,
      `/api/calls/history?limit=10&before=${encodeURIComponent(tiedTime.toISOString())}&beforeId=${firstTiedId}`,
      { token: rishiToken }
    );
    assert.equal(beforeTieRes.status, 200);
    assert.deepEqual(
      beforeTieRes.data.calls.map((c) => c.id),
      [...expectedTiedOrder.slice(1), String(humanCallNoConnected._id)]
    );

    // Verify AI Sponsor (Rishi) visibility & zero duplicate AI rows + instructions present for sponsor ONLY
    const rishiAiRes = await jsonRequest(baseUrl, "/api/calls/history?callerType=ai", { token: rishiToken });
    assert.equal(rishiAiRes.status, 200);
    assert.equal(rishiAiRes.data.count, 2);
    const rishiCompletedAi = rishiAiRes.data.calls.find((c) => c.id === String(aiCallCompleted._id));
    assert.equal(rishiCompletedAi.viewerRole, "sponsor");
    assert.equal(rishiCompletedAi.durationSeconds, 37);
    assert.equal(rishiCompletedAi.connectedAt, new Date(tiedTime.getTime() + 8000).toISOString());
    assert.equal(rishiCompletedAi.scheduledCall.instructions, secretInstructions);
    assert.equal(rishiCompletedAi.scheduledCall.leaseOwner, undefined);
    assert.equal(rishiCompletedAi.scheduledCall.idempotencyKey, undefined);

    // Verify Human-only filter & null duration when connectedAt missing
    const rishiHumanRes = await jsonRequest(baseUrl, "/api/calls/history?type=human", { token: rishiToken });
    assert.equal(rishiHumanRes.status, 200);
    assert.equal(rishiHumanRes.data.count, 3);
    const olderHuman = rishiHumanRes.data.calls.find((c) => c.id === String(humanCallNoConnected._id));
    assert.equal(olderHuman.viewerRole, "caller");
    assert.equal(olderHuman.connectedAt, null);
    assert.equal(olderHuman.durationSeconds, null); // acceptedAt != connectedAt -> NEVER fabricated!
    assert.equal(olderHuman.callerDeviceId, undefined);

    // Verify Recipient (Alex) visibility & strict redaction
    const alexAiRes = await jsonRequest(baseUrl, "/api/calls/history?callerType=ai", { token: alexToken });
    assert.equal(alexAiRes.status, 200);
    assert.equal(alexAiRes.data.count, 2);
    const alexCompletedAi = alexAiRes.data.calls.find((c) => c.id === String(aiCallCompleted._id));
    assert.equal(alexCompletedAi.viewerRole, "recipient");
    assert.equal("instructions" in alexCompletedAi.scheduledCall, false, "Recipient must NEVER see sender instructions");
    assert.equal(alexCompletedAi.scheduledCall.outcome.summary, "Alex said slides will be ready tonight.");
    assert.equal(alexCompletedAi.calleeDeviceId, undefined);

    const alexCancelledAi = alexAiRes.data.calls.find((c) => c.id === String(aiCallCancelled._id));
    assert.equal(alexCancelledAi.viewerRole, "recipient");
    assert.equal(alexCancelledAi.scheduledCall, null, "Cancelled schedule metadata must remain hidden from recipient");

    // 3. Call Detail API (GET /api/calls/:id)
    assert.equal((await jsonRequest(baseUrl, `/api/calls/${aiCallCompleted._id}`)).status, 401);
    assert.equal((await jsonRequest(baseUrl, `/api/calls/${aiCallCompleted._id}`, { token: guestToken })).status, 401);
    assert.equal((await jsonRequest(baseUrl, "/api/calls/bad-id", { token: rishiToken })).status, 400);
    assert.equal(
      (await jsonRequest(baseUrl, `/api/calls/${new mongoose.Types.ObjectId()}`, { token: rishiToken })).status,
      404
    );
    assert.equal(
      (await jsonRequest(baseUrl, `/api/calls/${aiCallCompleted._id}`, { token: strangerToken })).status,
      404
    );
    assert.equal(
      (await jsonRequest(baseUrl, `/api/calls/${humanCallNoConnected._id}`, { token: strangerToken })).status,
      404
    );

    const detailHumanCallee = await jsonRequest(baseUrl, `/api/calls/${humanCallNoConnected._id}`, { token: alexToken });
    assert.equal(detailHumanCallee.status, 200);
    assert.equal(detailHumanCallee.data.viewerRole, "callee");
    assert.equal(detailHumanCallee.data.call.durationSeconds, null);

    const detailAiSponsor = await jsonRequest(baseUrl, `/api/calls/${aiCallCompleted._id}`, { token: rishiToken });
    assert.equal(detailAiSponsor.status, 200);
    assert.equal(detailAiSponsor.data.viewerRole, "sponsor");
    assert.equal(detailAiSponsor.data.call.scheduledCall.instructions, secretInstructions);

    const detailAiRecip = await jsonRequest(baseUrl, `/api/calls/${aiCallCompleted._id}`, { token: alexToken });
    assert.equal(detailAiRecip.status, 200);
    assert.equal(detailAiRecip.data.viewerRole, "recipient");
    assert.equal("instructions" in detailAiRecip.data.call.scheduledCall, false);

    const detailAiCancelledRecip = await jsonRequest(baseUrl, `/api/calls/${aiCallCancelled._id}`, { token: alexToken });
    assert.equal(detailAiCancelledRecip.status, 200);
    assert.equal(detailAiCancelledRecip.data.call.scheduledCall, null);

    // 4. Duration distinction & non-overwrite guarantees during live transitions
    const tBase = new Date("2026-12-30T15:00:00.000Z");
    const durHumanCall = await CallSession.create({
      callerType: "human",
      callerId: stranger._id,
      calleeId: emptyUser._id,
      status: "ringing",
      callType: "audio",
      initiatedAt: tBase,
      expiresAt: new Date(tBase.getTime() + 30000),
    });
    createdCallIds.push(durHumanCall._id);

    const accDurRes = await acceptCallInvitation({
      callId: String(durHumanCall._id),
      userId: String(emptyUser._id),
      calleeDeviceId: "dev_empty_1",
      ownerId: "srv_test_1",
      leaseDurationMs: 60000,
      now: new Date(tBase.getTime() + 2000),
    });
    assert.equal(accDurRes.ok, true);
    assert.equal(accDurRes.session.activeOwnerId, "srv_test_1");

    // Human hangup WITHOUT connectedAt must NOT invent durationSeconds from acceptedAt
    const hangNoConn = await hangupCallSession({
      callId: String(durHumanCall._id),
      userId: String(stranger._id),
      now: new Date(tBase.getTime() + 25000),
    });
    assert.equal(hangNoConn.ok, true);
    assert.equal(hangNoConn.session.connectedAt, null);
    assert.equal(hangNoConn.session.durationSeconds, null);
    assert.equal(hangNoConn.session.activeOwnerId, "");
    assert.equal(hangNoConn.session.activeLeaseExpiresAt, null);

    // AI session connectedAt -> durationSeconds -> never overwritten on duplicate terminate
    const durAiCall = await CallSession.create({
      callerType: "ai",
      callerId: null,
      calleeId: emptyUser._id,
      onBehalfOfUserId: stranger._id,
      status: "accepted",
      callType: "audio",
      initiatedAt: tBase,
      acceptedAt: new Date(tBase.getTime() + 2000),
      expiresAt: new Date(tBase.getTime() + 30000),
      activeOwnerId: "srv_test_1",
      activeLeaseExpiresAt: new Date(tBase.getTime() + 60000),
    });
    createdCallIds.push(durAiCall._id);

    const connectedTime = new Date(tBase.getTime() + 6000);
    const markedConn = await markCallSessionConnected({
      callId: String(durAiCall._id),
      connectedAt: connectedTime,
    });
    assert.equal(markedConn.connectedAt.toISOString(), connectedTime.toISOString());

    const termAi = await terminateAiCallSession({
      callId: String(durAiCall._id),
      targetStatus: "ended",
      endReason: "ai_completed",
      durationSeconds: 19,
      now: new Date(tBase.getTime() + 25000),
    });
    assert.equal(termAi.ok, true);
    assert.equal(termAi.session.durationSeconds, 19);
    assert.equal(termAi.session.activeOwnerId, "");
    assert.equal(termAi.session.activeLeaseExpiresAt, null);

    // Second terminate cannot overwrite durationSeconds
    const termAiRepeat = await terminateAiCallSession({
      callId: String(durAiCall._id),
      targetStatus: "ended",
      endReason: "ai_completed",
      durationSeconds: 999,
      now: new Date(tBase.getTime() + 40000),
    });
    assert.equal(termAiRepeat.ok, true);
    assert.equal(termAiRepeat.idempotent, true);
    assert.equal(termAiRepeat.session.durationSeconds, 19);

    // Invalid non-numeric durationStrings / booleans must NOT coerce to 0
    const durAiStringCall = await CallSession.create({
      callerType: "ai",
      callerId: null,
      calleeId: emptyUser._id,
      onBehalfOfUserId: stranger._id,
      status: "accepted",
      callType: "audio",
      initiatedAt: tBase,
      acceptedAt: new Date(tBase.getTime() + 2000),
      expiresAt: new Date(tBase.getTime() + 30000),
    });
    createdCallIds.push(durAiStringCall._id);
    const termNonNum = await terminateAiCallSession({
      callId: String(durAiStringCall._id),
      targetStatus: "ended",
      endReason: "ai_completed",
      durationSeconds: "",
      now: new Date(tBase.getTime() + 15000),
    });
    assert.equal(termNonNum.ok, true);
    assert.equal(termNonNum.session.durationSeconds, null);

    // markCallSessionConnected idempotency & hangupCallSession when connectedAt IS set
    const durConnectedHuman = await CallSession.create({
      callerType: "human",
      callerId: stranger._id,
      calleeId: emptyUser._id,
      status: "accepted",
      callType: "audio",
      initiatedAt: tBase,
      acceptedAt: new Date(tBase.getTime() + 2000),
      expiresAt: new Date(tBase.getTime() + 30000),
    });
    createdCallIds.push(durConnectedHuman._id);
    const firstMark = await markCallSessionConnected({
      callId: String(durConnectedHuman._id),
      connectedAt: new Date(tBase.getTime() + 5000),
    });
    assert.equal(firstMark.connectedAt.toISOString(), new Date(tBase.getTime() + 5000).toISOString());
    const secondMark = await markCallSessionConnected({
      callId: String(durConnectedHuman._id),
      connectedAt: new Date(tBase.getTime() + 99000),
    });
    assert.equal(secondMark, null, "markCallSessionConnected must be idempotent once set");
    const hangWithConn = await hangupCallSession({
      callId: String(durConnectedHuman._id),
      userId: String(stranger._id),
      now: new Date(tBase.getTime() + 17000),
    });
    assert.equal(hangWithConn.ok, true);
    assert.equal(hangWithConn.session.durationSeconds, 12);

    // Cross-user failed schedule & tampered scheduledAiCallId link defense-in-depth
    const failedSched = await ScheduledAiCall.create({
      senderId: rishi._id,
      recipientId: alex._id,
      senderTagSnapshot: rishi.tag,
      recipientTagSnapshot: alex.tag,
      localDateTime: "2026-12-30 17:00",
      scheduledAtUtc: new Date("2026-12-30T11:30:00.000Z"),
      timezone: "Asia/Kolkata",
      instructions: "Secret failed-call instructions",
      status: "failed",
      failureReason: "Provider error",
    });
    createdSchedIds.push(failedSched._id);
    const failedAiCall = await CallSession.create({
      callerType: "ai",
      callerId: null,
      calleeId: alex._id,
      onBehalfOfUserId: rishi._id,
      scheduledAiCallId: failedSched._id,
      status: "missed",
      callType: "audio",
      initiatedAt: new Date("2026-12-30T11:30:00.000Z"),
      expiresAt: new Date("2026-12-30T11:30:45.000Z"),
      missedAt: new Date("2026-12-30T11:30:45.000Z"),
      endReason: "unanswered",
    });
    createdCallIds.push(failedAiCall._id);

    const recipFailedDetail = await jsonRequest(baseUrl, `/api/calls/${failedAiCall._id}`, { token: alexToken });
    assert.equal(recipFailedDetail.status, 200);
    assert.equal(recipFailedDetail.data.call.scheduledCall, null, "Failed schedule must stay redacted from recipient");
    const sponsorFailedDetail = await jsonRequest(baseUrl, `/api/calls/${failedAiCall._id}`, { token: rishiToken });
    assert.equal(sponsorFailedDetail.status, 200);
    assert.equal(sponsorFailedDetail.data.call.scheduledCall.instructions, "Secret failed-call instructions");

    const mismatchedLinkCall = await CallSession.create({
      callerType: "ai",
      callerId: null,
      calleeId: emptyUser._id,
      onBehalfOfUserId: stranger._id,
      scheduledAiCallId: failedSched._id, // belongs to rishi -> alex, NOT stranger -> emptyUser
      status: "ended",
      callType: "audio",
      initiatedAt: new Date("2026-12-30T11:31:00.000Z"),
      expiresAt: new Date("2026-12-30T11:31:30.000Z"),
    });
    createdCallIds.push(mismatchedLinkCall._id);
    const mismatchDetail = await getAuthorizedCallDetail({
      callId: String(mismatchedLinkCall._id),
      userId: String(stranger._id),
    });
    assert.equal(mismatchDetail.ok, true);
    assert.equal(mismatchDetail.call.scheduledCall, null, "Cross-check must block mismatched schedule owner");

    // 5. Accepted-call crash recovery guarantees (safe lease ownership, idempotency, zero false kills)
    const nowRec = new Date();
    const healthyOtherCall = await CallSession.create({
      callerType: "human",
      callerId: alex._id,
      calleeId: stranger._id,
      status: "accepted",
      callType: "audio",
      initiatedAt: new Date(nowRec.getTime() - 30000),
      acceptedAt: new Date(nowRec.getTime() - 25000),
      expiresAt: new Date(nowRec.getTime()),
      activeOwnerId: "healthy_srv_2",
      activeLeaseExpiresAt: new Date(nowRec.getTime() + 45000),
    });
    const legacyUnownedAccepted = await CallSession.create({
      callerType: "human",
      callerId: rishi._id,
      calleeId: emptyUser._id,
      status: "accepted",
      callType: "audio",
      initiatedAt: new Date(nowRec.getTime() - 30000),
      acceptedAt: new Date(nowRec.getTime() - 25000),
      expiresAt: new Date(nowRec.getTime()),
      // activeOwnerId "" and activeLeaseExpiresAt null -> NEVER blindly swept
    });
    const emptyOwnerMalformed = await CallSession.create({
      callerType: "human",
      callerId: emptyUser._id,
      calleeId: stranger._id,
      status: "accepted",
      callType: "audio",
      initiatedAt: new Date(nowRec.getTime() - 30000),
      acceptedAt: new Date(nowRec.getTime() - 25000),
      expiresAt: new Date(nowRec.getTime()),
      activeOwnerId: "",
      activeLeaseExpiresAt: new Date(nowRec.getTime() - 5000),
    });
    const sameProcessExpired = await CallSession.create({
      callerType: "ai",
      callerId: null,
      calleeId: alex._id,
      onBehalfOfUserId: stranger._id,
      status: "accepted",
      callType: "audio",
      initiatedAt: new Date(nowRec.getTime() - 90000),
      acceptedAt: new Date(nowRec.getTime() - 85000),
      expiresAt: new Date(nowRec.getTime() - 60000),
      activeOwnerId: SERVER_INSTANCE_ID,
      activeLeaseExpiresAt: new Date(nowRec.getTime() - 5000),
    });
    createdCallIds.push(
      healthyOtherCall._id,
      legacyUnownedAccepted._id,
      emptyOwnerMalformed._id,
      sameProcessExpired._id
    );

    // Renew healthy lease keeps healthyOtherCall alive
    const renewRes = await renewAcceptedCallLeases({
      ownerId: "healthy_srv_2",
      callIds: [String(healthyOtherCall._id)],
      leaseDurationMs: 60000,
      now: nowRec,
    });
    assert.equal(renewRes.modifiedCount, 1);

    // Create orphanedCall with a lease slightly in the future vs real wall-clock so the 5s background timer
    // cannot sweep it before the explicit sweep at sweepNow fires.
    const orphanedCall = await CallSession.create({
      callerType: "human",
      callerId: stranger._id,
      calleeId: emptyUser._id,
      status: "accepted",
      callType: "audio",
      initiatedAt: new Date(nowRec.getTime() - 90000),
      acceptedAt: new Date(nowRec.getTime() - 85000),
      expiresAt: new Date(nowRec.getTime() - 60000),
      activeOwnerId: "dead_srv_1",
      activeLeaseExpiresAt: new Date(nowRec.getTime() + 10000),
    });
    createdCallIds.push(orphanedCall._id);

    const sweepNow = new Date(nowRec.getTime() + 15000);
    // Periodic sweep with excludeOwnerId=SERVER_INSTANCE_ID recovers ONLY dead_srv_1 orphanedCall
    const emittedEnded = [];
    const origIoTo = io.to;
    const origAiNotifyEnded = aiMediaBridge.notifyEnded;
    const aiEndedNotifications = [];
    aiMediaBridge.notifyEnded = (payload) => {
      aiEndedNotifications.push(payload);
    };
    io.to = (room) => ({
      emit(event, payload) {
        emittedEnded.push({ room, event, payload });
      },
    });
    try {
      const firstSweep = await sweepOrphanedAcceptedCallSessions({
        force: true,
        now: sweepNow,
        excludeOwnerId: SERVER_INSTANCE_ID,
      });
      assert.equal(firstSweep.length, 1);
      assert.equal(String(firstSweep[0]._id), String(orphanedCall._id));
      assert.equal(firstSweep[0].status, "ended");
      assert.equal(firstSweep[0].endReason, "server_interrupted");
      assert.equal(firstSweep[0].activeOwnerId, "");
      assert.equal(firstSweep[0].activeLeaseExpiresAt, null);
      assert.equal(
        emittedEnded.some((e) => e.event === "call:ended" && e.payload.call.id === String(orphanedCall._id)),
        true
      );

      // Healthy, legacy null-lease, and excluded current-process sessions remain untouched
      const [checkHealthy, checkLegacy, checkSameProc, checkTerminal] = await Promise.all([
        CallSession.findById(healthyOtherCall._id).lean(),
        CallSession.findById(legacyUnownedAccepted._id).lean(),
        CallSession.findById(sameProcessExpired._id).lean(),
        CallSession.findById(humanCallNoConnected._id).lean(),
      ]);
      assert.equal(checkHealthy.status, "accepted");
      assert.equal(checkLegacy.status, "accepted");
      assert.equal(checkSameProc.status, "accepted");
      assert.equal(checkTerminal.status, "ended");
      assert.equal(checkTerminal.endReason, "hangup");

      // Idempotent second run changes nothing
      const secondSweep = await recoverOrphanedAcceptedCallSessions({
        now: sweepNow,
        excludeOwnerId: SERVER_INSTANCE_ID,
      });
      assert.equal(secondSweep.length, 0);

      // Startup sweep path (excludeOwnerId: "") recovers sameProcessExpired, notifies aiMediaBridge,
      // and skips emptyOwnerMalformed & legacy rows.
      const startupSweep = await sweepOrphanedAcceptedCallSessions({
        force: true,
        now: sweepNow,
        excludeOwnerId: "",
      });
      assert.equal(startupSweep.length, 1);
      assert.equal(String(startupSweep[0]._id), String(sameProcessExpired._id));
      assert.equal(
        aiEndedNotifications.some((p) => p?.call?.id === String(sameProcessExpired._id)),
        true
      );
      const checkMalformed = await CallSession.findById(emptyOwnerMalformed._id).lean();
      assert.equal(checkMalformed.status, "accepted");
    } finally {
      io.to = origIoTo;
      aiMediaBridge.notifyEnded = origAiNotifyEnded;
    }

    // Exercise server renewOwnedAcceptedCallLeases offline grace (3 ticks kept, 4th evicts)
    const graceCallId = String(healthyOtherCall._id);
    ownedAcceptedCallSessions.set(graceCallId, {
      callerType: "human",
      callerId: String(alex._id),
      calleeId: String(stranger._id),
      offlineTicks: 0,
    });
    try {
      for (let tick = 1; tick <= 3; tick += 1) {
        await renewOwnedAcceptedCallLeases({ force: true, now: sweepNow });
        assert.equal(ownedAcceptedCallSessions.has(graceCallId), true, `Tick ${tick} must preserve grace entry`);
        assert.equal(ownedAcceptedCallSessions.get(graceCallId).offlineTicks, tick);
      }
      await renewOwnedAcceptedCallLeases({ force: true, now: sweepNow });
      assert.equal(ownedAcceptedCallSessions.has(graceCallId), false, "Tick 4 must evict abandoned entry");
    } finally {
      ownedAcceptedCallSessions.delete(graceCallId);
    }

    // 6. Verify MongoDB uses IXSCAN on CallSession unified history (including cursor query) & ScheduledAiCall
    const explainCursor = await CallSession.find({
      $and: [
        { $or: [{ callerId: rishi._id }, { calleeId: rishi._id }, { onBehalfOfUserId: rishi._id }] },
        { initiatedAt: { $lte: tiedTime } },
        {
          $or: [
            { initiatedAt: { $lt: tiedTime } },
            { initiatedAt: tiedTime, _id: { $lt: aiCallCompleted._id } },
          ],
        },
      ],
    })
      .sort({ initiatedAt: -1, _id: -1 })
      .limit(21)
      .explain("executionStats");
    const cursorPlanText = JSON.stringify(explainCursor.queryPlanner?.winningPlan || {});
    assert.ok(cursorPlanText.includes("IXSCAN"), `Expected IXSCAN in cursor winningPlan, got: ${cursorPlanText}`);
    assert.equal(cursorPlanText.includes('"stage":"COLLSCAN"'), false);

    const explainSched = await ScheduledAiCall.find({ senderId: rishi._id })
      .sort({ createdAt: -1, _id: -1 })
      .limit(20)
      .explain("executionStats");
    const schedPlanText = JSON.stringify(explainSched.queryPlanner?.winningPlan || {});
    assert.ok(schedPlanText.includes("IXSCAN"), `Expected IXSCAN in ScheduledAiCall plan, got: ${schedPlanText}`);
    assert.equal(schedPlanText.includes('"stage":"COLLSCAN"'), false);

    // Direct service helper smoke check & fail-closed checks
    const histNullUser = await getUserCallHistory({ userId: null });
    assert.deepEqual(histNullUser.calls, []);
    const histBadStatus = await getUserCallHistory({ userId: String(rishi._id), status: "bogus" });
    assert.deepEqual(histBadStatus.calls, []);
    const histBadType = await getUserCallHistory({ userId: String(rishi._id), callerType: "pstn" });
    assert.deepEqual(histBadType.calls, []);
    const histBadBefore = await getUserCallHistory({ userId: String(rishi._id), beforeDate: new Date("bad") });
    assert.deepEqual(histBadBefore.calls, []);
    const histOrphanBeforeId = await getUserCallHistory({ userId: String(rishi._id), beforeId: String(rishi._id) });
    assert.deepEqual(histOrphanBeforeId.calls, []);
    const histBadBeforeId = await getUserCallHistory({
      userId: String(rishi._id),
      beforeDate: new Date(),
      beforeId: "invalid-id",
    });
    assert.deepEqual(histBadBeforeId.calls, []);
    const histBadLimit = await getUserCallHistory({ userId: String(rishi._id), limit: "foo" });
    assert.equal(histBadLimit.limit, 20);

    const histDirect = await getUserCallHistory({
      userId: String(rishi._id),
      callerType: "ai",
      status: "ended",
    });
    assert.equal(histDirect.calls.length, 1);
    assert.equal(histDirect.calls[0].id, String(aiCallCompleted._id));

    const detailBadUser = await getAuthorizedCallDetail({
      callId: String(aiCallCompleted._id),
      userId: "bad",
    });
    assert.equal(detailBadUser.ok, false);
    assert.equal(detailBadUser.statusCode, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (createdCallIds.length) {
      await CallSession.deleteMany({ _id: { $in: createdCallIds } });
    }
    if (createdSchedIds.length) {
      await ScheduledAiCall.deleteMany({ _id: { $in: createdSchedIds } });
    }
    if (createdUserIds.length) {
      await User.deleteMany({ _id: { $in: createdUserIds } });
    }
    await mongoose.disconnect();
  }
});
