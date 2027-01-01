const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const dotenv = require("dotenv");

dotenv.config({ quiet: true });

const User = require("../models/User");
const ScheduledAiCall = require("../models/ScheduledAiCall");
const AiCallPreferences = require("../models/AiCallPreferences");
const {
  checkRecipientConsent,
  claimDueScheduledAiCall,
  claimDueScheduledAiCalls,
  createScheduledAiCall,
  cancelScheduledAiCall,
  failExhaustedStaleScheduledCalls,
  getRecipientAiCallPreferences,
  getRecipientUtcDayBounds,
  getSafeScheduledAiCall,
  isWithinQuietHours,
  migrateLegacyDefaultAiPreferences,
  revalidateConsentForExecution,
  transitionScheduledAiCall,
  updateRecipientAiCallPreferences,
} = require("../services/aiCallScheduler");

test("Consent engine enforces enable toggle, blocklist, allowlist, categories, quiet hours & daily caps", () => {
  const senderId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();

  // Self-call check
  assert.equal(checkRecipientConsent({ preferences: null, senderId, recipientId: senderId }).code, "SELF_CALL");

  // Quiet hours overnight wrap (22:00 - 07:00 Asia/Kolkata = 16:30 UTC - 01:30 UTC) + exact boundary minutes
  assert.equal(
    isWithinQuietHours(new Date("2026-12-27T18:00:00.000Z"), {
      enabled: true,
      startMinute: 22 * 60,
      endMinute: 7 * 60,
      timezone: "Asia/Kolkata", // 23:30 IST -> inside quiet hours
    }),
    true
  );
  assert.equal(
    isWithinQuietHours(new Date("2026-12-27T16:30:00.000Z"), {
      enabled: true,
      startMinute: 22 * 60,
      endMinute: 7 * 60,
      timezone: "Asia/Kolkata", // 22:00 IST exact startMinute -> inclusive
    }),
    true
  );
  assert.equal(
    isWithinQuietHours(new Date("2026-12-27T01:30:00.000Z"), {
      enabled: true,
      startMinute: 22 * 60,
      endMinute: 7 * 60,
      timezone: "Asia/Kolkata", // 07:00 IST exact endMinute -> exclusive
    }),
    false
  );

  // Daytime quiet hours (09:00 - 17:00 UTC)
  assert.equal(
    isWithinQuietHours(new Date("2026-12-27T12:00:00.000Z"), {
      enabled: true,
      startMinute: 9 * 60,
      endMinute: 17 * 60,
      timezone: "UTC",
    }),
    true
  );
  assert.equal(
    isWithinQuietHours(new Date("2026-12-27T18:00:00.000Z"), {
      enabled: true,
      startMinute: 9 * 60,
      endMinute: 17 * 60,
      timezone: "UTC",
    }),
    false
  );

  // Non-UTC day bounds & midnight DST spring-forward resilience (America/Havana 2027-03-14 skips 00:00)
  const istBounds = getRecipientUtcDayBounds(new Date("2026-12-27T05:00:00.000Z"), "Asia/Kolkata");
  assert.equal(istBounds.startUtc.toISOString(), "2026-12-26T18:30:00.000Z");
  assert.equal(istBounds.endUtc.toISOString(), "2026-12-27T18:30:00.000Z");

  const havanaBounds = getRecipientUtcDayBounds(new Date("2027-03-14T15:00:00.000Z"), "America/Havana");
  assert.equal(havanaBounds.startUtc.toISOString(), "2027-03-14T05:00:00.000Z");

  // Unconfigured / null preferences fail closed with AI_CALLS_DISABLED
  assert.equal(
    checkRecipientConsent({ preferences: null, senderId, recipientId }).code,
    "AI_CALLS_DISABLED"
  );
  assert.equal(
    checkRecipientConsent({ preferences: { userId: recipientId }, senderId, recipientId }).code,
    "AI_CALLS_DISABLED"
  );

  // Disabled AI calls
  const disabledRes = checkRecipientConsent({
    preferences: { userId: recipientId, aiCallsEnabled: false },
    senderId,
    recipientId,
  });
  assert.equal(disabledRes.allowed, false);
  assert.equal(disabledRes.code, "AI_CALLS_DISABLED");

  for (const optInConfirmedAt of [null, undefined, "bad-date", true, new Date(Date.now() + 60000)]) {
    const preferences = { userId: recipientId, aiCallsEnabled: true, optInConfirmedAt };
    assert.equal(checkRecipientConsent({ preferences, senderId, recipientId }).code, "AI_CALLS_DISABLED");
  }
  const consent = { userId: recipientId, aiCallsEnabled: true, optInConfirmedAt: new Date() };

  // Blocked sender takes precedence over allowlist membership
  const blockedRes = checkRecipientConsent({
    preferences: {
      ...consent,
      permissionMode: "allowlist",
      allowedSenderIds: [senderId],
      blockedSenderIds: [senderId],
    },
    senderId,
    recipientId,
  });
  assert.equal(blockedRes.allowed, false);
  assert.equal(blockedRes.code, "RECIPIENT_BLOCKED_SENDER");

  // Allowlist positive match and non-member rejection
  const allowlistPass = checkRecipientConsent({
    preferences: { ...consent, permissionMode: "allowlist", allowedSenderIds: [senderId] },
    senderId,
    recipientId,
  });
  assert.equal(allowlistPass.allowed, true);

  const allowlistFail = checkRecipientConsent({
    preferences: { ...consent, permissionMode: "allowlist", allowedSenderIds: [] },
    senderId,
    recipientId,
  });
  assert.equal(allowlistFail.allowed, false);
  assert.equal(allowlistFail.code, "RECIPIENT_NOT_ALLOWLISTED");

  // Category restriction
  const catFail = checkRecipientConsent({
    preferences: { ...consent, allowedCategories: ["reminder"] },
    senderId,
    recipientId,
    category: "custom",
  });
  assert.equal(catFail.allowed, false);
  assert.equal(catFail.code, "CATEGORY_NOT_ALLOWED");

  // Daily frequency limit
  const capFail = checkRecipientConsent({
    preferences: { ...consent, maxCallsPerDay: 2 },
    senderId,
    recipientId,
    recipientDailyCount: 2,
  });
  assert.equal(capFail.allowed, false);
  assert.equal(capFail.code, "RECIPIENT_DAILY_LIMIT");
});

test("Safe serializer strips internal worker leases and protects instructions from recipients", () => {
  const senderId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();

  const doc = {
    _id: new mongoose.Types.ObjectId(),
    senderId,
    recipientId,
    senderTagSnapshot: "rishi",
    recipientTagSnapshot: "alex",
    aiAgent: { agentKey: "callbuddy_ai", displayName: "CallBuddy AI", mode: "scripted_reminder", voiceId: "default" },
    category: "reminder",
    instructions: "Private prompt instructions from Rishi.",
    scheduledAtUtc: new Date("2026-12-27T05:00:00.000Z"),
    timezone: "Asia/Kolkata",
    localDateTime: "2026-12-27 10:30",
    status: "queued",
    leaseOwner: "worker_secret_host_1",
    leaseExpiresAt: new Date(),
    idempotencyKey: "client_req_1",
  };

  const senderView = getSafeScheduledAiCall(doc, { viewerRole: "sender" });
  assert.equal(senderView.instructions, "Private prompt instructions from Rishi.");
  assert.equal("leaseOwner" in senderView, false);
  assert.equal("idempotencyKey" in senderView, false);

  const defaultView = getSafeScheduledAiCall(doc);
  assert.equal("instructions" in defaultView, false);

  const recipientView = getSafeScheduledAiCall(doc, { viewerRole: "recipient" });
  assert.equal("instructions" in recipientView, false);
  assert.equal(recipientView.aiAgent.displayName, "CallBuddy AI");
});

test("Durable MongoDB scheduler enforces atomic claims, stale lease recovery, consent re-check, idempotency & cancellation", async (t) => {
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    t.skip("MONGODB_URI not configured");
    return;
  }

  await mongoose.connect(mongoUri);
  await User.createIndexes();
  await ScheduledAiCall.createIndexes();
  await AiCallPreferences.createIndexes();

  const createdUserIds = [];
  const createdScheduleIds = [];

  try {
    const runId = Date.now().toString(36).slice(-5);
    const [rishi, alex] = await User.create([
      {
        name: "Rishi Sched",
        email: `rishi_sched_${runId}@example.com`,
        password: "hashed_pw_value",
        tag: `rishi_${runId}`,
      },
      {
        name: "Alex Sched",
        email: `alex_sched_${runId}@example.com`,
        password: "hashed_pw_value",
        tag: `alex_${runId}`,
      },
    ]);
    createdUserIds.push(rishi._id, alex._id);

    const testScopeFilter = { senderId: rishi._id };

    const baseNow = new Date("2026-12-26T12:00:00.000Z");

    // 0. Unconfigured recipient rejects with AI_CALLS_DISABLED until explicit opt-in
    const unoptedDefaults = await getRecipientAiCallPreferences(alex._id);
    assert.equal(unoptedDefaults.preferences.aiCallsEnabled, false);

    const blockedBeforeOptIn = await createScheduledAiCall({
      senderId: String(rishi._id),
      recipientTag: `@alex_${runId}`,
      date: "2026-12-27",
      time: "10:30",
      timezone: "Asia/Kolkata",
      instructions: "Remind Alex about tomorrow's presentation.",
      now: baseNow,
    });
    assert.equal(blockedBeforeOptIn.ok, false);
    assert.equal(blockedBeforeOptIn.code, "AI_CALLS_DISABLED");

    // Simulate legacy pre-v2 doc migration safety (never silently keeps legacy docs opted in)
    await AiCallPreferences.collection.insertOne({
      userId: alex._id,
      aiCallsEnabled: true,
      permissionMode: "anyone",
    });
    await migrateLegacyDefaultAiPreferences();
    const migratedCheck = await getRecipientAiCallPreferences(alex._id);
    assert.equal(migratedCheck.preferences.aiCallsEnabled, false);
    assert.equal(migratedCheck.preferences.policyVersion, 2);

    // Explicit recipient opt-in
    const optInRes = await updateRecipientAiCallPreferences(alex._id, {
      aiCallsEnabled: true,
      timezone: "Asia/Kolkata",
      maxCallsPerDay: 2,
    });
    assert.equal(optInRes.ok, true);
    assert.equal(optInRes.preferences.aiCallsEnabled, true);

    // 1. Create scheduled AI call + verify idempotency deduplication
    const changedTarget = await createScheduledAiCall({
      senderId: String(rishi._id), recipientTag: alex.tag, expectedRecipientId: String(rishi._id),
      date: "2026-12-27", time: "15:00", timezone: "Asia/Kolkata",
      instructions: "Recipient changed after the preview.", now: baseNow,
    });
    assert.equal(changedTarget.code, "INVALID_TARGET");
    assert.match(changedTarget.error, /recipient changed/i);

    const create1 = await createScheduledAiCall({
      senderId: String(rishi._id),
      recipientTag: `@alex_${runId}`,
      date: "2026-12-27",
      time: "10:30",
      timezone: "Asia/Kolkata",
      instructions: "Remind Alex about tomorrow's presentation and ask if slides are finished.",
      idempotencyKey: `idem_${runId}_1`,
      now: baseNow,
    });
    assert.equal(create1.ok, true);
    assert.equal(create1.deduplicated, false);
    createdScheduleIds.push(create1.scheduledCall._id);

    const createDup = await createScheduledAiCall({
      senderId: String(rishi._id),
      recipientTag: `alex_${runId}`,
      date: "2026-12-27",
      time: "10:30",
      timezone: "Asia/Kolkata",
      instructions: "Remind Alex about tomorrow's presentation and ask if slides are finished.",
      idempotencyKey: `idem_${runId}_1`,
      now: baseNow,
    });
    assert.equal(createDup.ok, true);
    assert.equal(createDup.deduplicated, true);
    assert.equal(String(createDup.scheduledCall._id), String(create1.scheduledCall._id));

    // 2. Concurrent worker claims strictly scoped to this test sender so unrelated DB docs are untouched
    const dueNow = new Date("2026-12-27T05:00:05.000Z");
    const [claimA, claimB] = await Promise.all([
      claimDueScheduledAiCall({ workerId: "worker_A", leaseDurationMs: 30_000, now: dueNow, filter: testScopeFilter }),
      claimDueScheduledAiCall({ workerId: "worker_B", leaseDurationMs: 30_000, now: dueNow, filter: testScopeFilter }),
    ]);
    const claimedList = [claimA, claimB].filter(
      (c) => c && String(c._id) === String(create1.scheduledCall._id)
    );
    assert.equal(claimedList.length, 1);
    assert.equal(claimedList[0].status, "queued");
    assert.equal(claimedList[0].attemptCount, 1);

    // 3. Stale lease recovery after worker crash (advance clock past leaseExpiresAt)
    const afterLeaseExpiry = new Date(dueNow.getTime() + 45_000);
    const recovered = await claimDueScheduledAiCall({
      workerId: "worker_C",
      leaseDurationMs: 30_000,
      now: afterLeaseExpiry,
      filter: testScopeFilter,
    });
    assert.ok(recovered);
    assert.equal(String(recovered._id), String(create1.scheduledCall._id));
    assert.equal(recovered.leaseOwner, "worker_C");
    assert.equal(recovered.attemptCount, 2);

    // Illegal transition & status-overwrite patch guard
    const illegalTransition = await transitionScheduledAiCall({
      callId: String(recovered._id),
      fromStatus: "queued",
      toStatus: "completed",
      leaseOwner: "worker_C",
      now: afterLeaseExpiry,
    });
    assert.equal(illegalTransition.ok, false);

    // Transition queued -> scheduled with future nextRetryAt backoff: must NOT be claimed before nextRetryAt
    const backoffUntil = new Date(afterLeaseExpiry.getTime() + 120_000);
    const backoffRes = await transitionScheduledAiCall({
      callId: String(recovered._id),
      fromStatus: "queued",
      toStatus: "scheduled",
      leaseOwner: "worker_C",
      patch: { nextRetryAt: backoffUntil, status: "completed" }, // attempted status overwrite must be ignored
      now: afterLeaseExpiry,
    });
    assert.equal(backoffRes.ok, true);
    assert.equal(backoffRes.scheduledCall.status, "scheduled");

    const prematureClaim = await claimDueScheduledAiCall({
      workerId: "worker_D",
      leaseDurationMs: 30_000,
      now: new Date(afterLeaseExpiry.getTime() + 30_000),
      filter: testScopeFilter,
    });
    assert.equal(prematureClaim, null);

    // After backoff elapses, claim succeeds for final attempt (attemptCount = 3 = maxAttempts)
    const retryClaim = await claimDueScheduledAiCall({
      workerId: "worker_D",
      leaseDurationMs: 30_000,
      now: new Date(backoffUntil.getTime() + 1000),
      filter: testScopeFilter,
    });
    assert.ok(retryClaim);
    assert.equal(retryClaim.attemptCount, 3);
    assert.equal(retryClaim.leaseOwner, "worker_D");

    // 4. Consent revalidation blocks execution if recipient disabled AI calls AFTER scheduling
    await AiCallPreferences.updateOne(
      { userId: alex._id },
      { $set: { aiCallsEnabled: false, optInConfirmedAt: null } }
    );
    const recheck = await revalidateConsentForExecution(retryClaim, { now: backoffUntil });
    assert.equal(recheck.allowed, false);
    assert.equal(recheck.code, "AI_CALLS_DISABLED");

    const failTransition = await transitionScheduledAiCall({
      callId: String(retryClaim._id),
      fromStatus: "queued",
      toStatus: "failed",
      leaseOwner: "worker_D",
      patch: { failureCode: recheck.code, failureReason: recheck.error },
      now: backoffUntil,
    });
    assert.equal(failTransition.ok, true);
    assert.equal(failTransition.scheduledCall.status, "failed");

    // 5. Re-enable AI calls, verify pair/daily limits & mutex serialization + cancel auth
    await updateRecipientAiCallPreferences(alex._id, { aiCallsEnabled: true });

    const missingActorCancel = await cancelScheduledAiCall({
      callId: String(failTransition.scheduledCall._id),
      actorUserId: "",
    });
    assert.equal(missingActorCancel.code, "UNAUTHENTICATED");

    const create2 = await createScheduledAiCall({
      senderId: String(rishi._id),
      recipientTag: `alex_${runId}`,
      date: "2026-12-27",
      time: "14:00",
      timezone: "Asia/Kolkata",
      instructions: "Check if the slides are uploaded.",
      now: baseNow,
    });
    assert.equal(create2.ok, true);
    createdScheduleIds.push(create2.scheduledCall._id);

    const unauthCancel = await cancelScheduledAiCall({
      callId: String(create2.scheduledCall._id),
      actorUserId: String(alex._id),
    });
    assert.equal(unauthCancel.ok, false);
    assert.equal(unauthCancel.code, "NOT_SCHEDULE_OWNER");

    const ownerCancel = await cancelScheduledAiCall({
      callId: String(create2.scheduledCall._id),
      actorUserId: String(rishi._id),
    });
    assert.equal(ownerCancel.ok, true);
    assert.equal(ownerCancel.scheduledCall.status, "cancelled");

    // Cannot cancel already terminal call
    const terminalCancel = await cancelScheduledAiCall({
      callId: String(create2.scheduledCall._id),
      actorUserId: String(rishi._id),
    });
    assert.equal(terminalCancel.code, "INVALID_CALL_STATE");

    // Concurrent calls hitting maxCallsPerDay=2 must not overshoot daily limit under mutex
    const concurrentCreates = await Promise.all([
      createScheduledAiCall({
        senderId: String(rishi._id),
        recipientTag: `alex_${runId}`,
        date: "2026-12-27",
        time: "15:00",
        timezone: "Asia/Kolkata",
        instructions: "Concurrent check slot 1 for slides.",
        now: baseNow,
      }),
      createScheduledAiCall({
        senderId: String(rishi._id),
        recipientTag: `alex_${runId}`,
        date: "2026-12-27",
        time: "16:00",
        timezone: "Asia/Kolkata",
        instructions: "Concurrent check slot 2 for slides.",
        now: baseNow,
      }),
      createScheduledAiCall({
        senderId: String(rishi._id),
        recipientTag: `alex_${runId}`,
        date: "2026-12-27",
        time: "17:00",
        timezone: "Asia/Kolkata",
        instructions: "Concurrent check slot 3 should hit daily cap.",
        now: baseNow,
      }),
    ]);
    for (const r of concurrentCreates) {
      if (r.ok) createdScheduleIds.push(r.scheduledCall._id);
    }
    const succeededCreates = concurrentCreates.filter((r) => r.ok);
    const dailyCapRejected = concurrentCreates.filter((r) => !r.ok && r.code === "RECIPIENT_DAILY_LIMIT");
    assert.equal(succeededCreates.length, 2);
    assert.equal(dailyCapRejected.length, 1);

    // 6. Max-attempts lease exhaustion & stale initiating expiry fail gracefully instead of hanging
    const exhaustTarget = succeededCreates[0].scheduledCall;
    await ScheduledAiCall.updateOne({ _id: exhaustTarget._id }, { $set: { maxAttempts: 1 } });

    const exhaustTime = new Date(new Date(exhaustTarget.scheduledAtUtc).getTime() + 5_000);
    const claimedOnce = await claimDueScheduledAiCalls({
      workerId: "worker_crash",
      limit: 5,
      leaseDurationMs: 10_000,
      now: exhaustTime,
      filter: { _id: exhaustTarget._id },
    });
    assert.equal(claimedOnce.length, 1);

    await failExhaustedStaleScheduledCalls({
      now: new Date(exhaustTime.getTime() + 20_000),
      filter: testScopeFilter,
    });
    const exhaustedDoc = await ScheduledAiCall.findById(exhaustTarget._id);
    assert.equal(exhaustedDoc.status, "failed");
    assert.equal(exhaustedDoc.failureCode, "WORKER_LEASE_EXHAUSTED");

    // Stale initiating lease recovery
    const staleInitTarget = succeededCreates[1].scheduledCall;
    await ScheduledAiCall.updateOne(
      { _id: staleInitTarget._id },
      {
        $set: {
          status: "initiating",
          leaseOwner: "worker_dead",
          leaseExpiresAt: new Date(exhaustTime.getTime() + 5_000),
        },
      }
    );
    await failExhaustedStaleScheduledCalls({
      now: new Date(exhaustTime.getTime() + 20_000),
      filter: testScopeFilter,
    });
    const staleInitDoc = await ScheduledAiCall.findById(staleInitTarget._id);
    assert.equal(staleInitDoc.status, "failed");
    assert.equal(staleInitDoc.failureCode, "INITIATION_LEASE_EXPIRED");
  } finally {
    if (createdScheduleIds.length) {
      await ScheduledAiCall.deleteMany({ _id: { $in: createdScheduleIds } });
    }
    if (createdUserIds.length) {
      await AiCallPreferences.deleteMany({ userId: { $in: createdUserIds } });
      await User.deleteMany({ _id: { $in: createdUserIds } });
    }
    await mongoose.disconnect();
  }
});
