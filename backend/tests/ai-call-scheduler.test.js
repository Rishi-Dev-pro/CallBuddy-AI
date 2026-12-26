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
  getSafeScheduledAiCall,
  isWithinQuietHours,
  revalidateConsentForExecution,
  transitionScheduledAiCall,
} = require("../services/aiCallScheduler");

test("Consent engine enforces enable toggle, blocklist, allowlist, categories, quiet hours & daily caps", () => {
  const senderId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();

  // Quiet hours overnight wrap (22:00 - 07:00 Asia/Kolkata = 16:30 UTC - 01:30 UTC)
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
    isWithinQuietHours(new Date("2026-12-27T05:00:00.000Z"), {
      enabled: true,
      startMinute: 22 * 60,
      endMinute: 7 * 60,
      timezone: "Asia/Kolkata", // 10:30 IST -> outside quiet hours
    }),
    false
  );

  // Disabled AI calls
  const disabledRes = checkRecipientConsent({
    preferences: { userId: recipientId, aiCallsEnabled: false },
    senderId,
    recipientId,
  });
  assert.equal(disabledRes.allowed, false);
  assert.equal(disabledRes.code, "RECIPIENT_AI_DISABLED");

  // Blocked sender
  const blockedRes = checkRecipientConsent({
    preferences: { userId: recipientId, aiCallsEnabled: true, blockedSenderIds: [senderId] },
    senderId,
    recipientId,
  });
  assert.equal(blockedRes.allowed, false);
  assert.equal(blockedRes.code, "RECIPIENT_BLOCKED_SENDER");

  // Allowlist enforcement
  const allowlistFail = checkRecipientConsent({
    preferences: { userId: recipientId, permissionMode: "allowlist", allowedSenderIds: [] },
    senderId,
    recipientId,
  });
  assert.equal(allowlistFail.allowed, false);
  assert.equal(allowlistFail.code, "RECIPIENT_NOT_ALLOWLISTED");

  // Category restriction
  const catFail = checkRecipientConsent({
    preferences: { userId: recipientId, allowedCategories: ["reminder"] },
    senderId,
    recipientId,
    category: "custom",
  });
  assert.equal(catFail.allowed, false);
  assert.equal(catFail.code, "CATEGORY_NOT_ALLOWED");

  // Daily frequency limit
  const capFail = checkRecipientConsent({
    preferences: { userId: recipientId, maxCallsPerDay: 2 },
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
    const [rishi, alex, other] = await User.create([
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
      {
        name: "Other Sched",
        email: `other_sched_${runId}@example.com`,
        password: "hashed_pw_value",
        tag: `other_${runId}`,
      },
    ]);
    createdUserIds.push(rishi._id, alex._id, other._id);

    const baseNow = new Date("2026-12-26T12:00:00.000Z");

    // 1. Create scheduled AI call + verify idempotency deduplication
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

    // 2. Concurrent worker claims: target ONLY this doc's due timestamp after marking previous unrelated due rows safe
    // Use an isolated due time right at 2026-12-27T05:00:00.000Z: two concurrent workers compete
    const dueNow = new Date("2026-12-27T05:00:05.000Z");
    const [claimA, claimB] = await Promise.all([
      claimDueScheduledAiCall({ workerId: "worker_A", leaseDurationMs: 30_000, now: dueNow }),
      claimDueScheduledAiCall({ workerId: "worker_B", leaseDurationMs: 30_000, now: dueNow }),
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
    });
    assert.ok(recovered);
    assert.equal(String(recovered._id), String(create1.scheduledCall._id));
    assert.equal(recovered.leaseOwner, "worker_C");
    assert.equal(recovered.attemptCount, 2);

    // 4. Consent revalidation blocks execution if recipient disabled AI calls AFTER scheduling
    await AiCallPreferences.create({
      userId: alex._id,
      aiCallsEnabled: false,
    });
    const recheck = await revalidateConsentForExecution(recovered, { now: afterLeaseExpiry });
    assert.equal(recheck.allowed, false);
    assert.equal(recheck.code, "RECIPIENT_AI_DISABLED");

    const failTransition = await transitionScheduledAiCall({
      callId: String(recovered._id),
      fromStatus: "queued",
      toStatus: "failed",
      leaseOwner: "worker_C",
      patch: { failureCode: recheck.code, failureReason: recheck.error },
      now: afterLeaseExpiry,
    });
    assert.equal(failTransition.ok, true);
    assert.equal(failTransition.scheduledCall.status, "failed");

    // 5. Re-enable AI calls, schedule a 2nd call, verify unauthorized cancel blocked & owner cancel succeeds
    await AiCallPreferences.updateOne({ userId: alex._id }, { $set: { aiCallsEnabled: true } });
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

    // 6. Max-attempts lease exhaustion fails gracefully instead of hanging
    const create3 = await createScheduledAiCall({
      senderId: String(rishi._id),
      recipientTag: `alex_${runId}`,
      date: "2026-12-27",
      time: "15:00",
      timezone: "Asia/Kolkata",
      instructions: "Final slide status check before demo.",
      now: baseNow,
    });
    assert.equal(create3.ok, true);
    createdScheduleIds.push(create3.scheduledCall._id);
    await ScheduledAiCall.updateOne({ _id: create3.scheduledCall._id }, { $set: { maxAttempts: 1 } });

    const exhaustTime = new Date("2026-12-27T09:30:05.000Z");
    const claimedOnce = await claimDueScheduledAiCalls({
      workerId: "worker_crash",
      limit: 5,
      leaseDurationMs: 10_000,
      now: exhaustTime,
    });
    assert.ok(claimedOnce.some((d) => String(d._id) === String(create3.scheduledCall._id)));

    await failExhaustedStaleScheduledCalls({ now: new Date(exhaustTime.getTime() + 20_000) });
    const exhaustedDoc = await ScheduledAiCall.findById(create3.scheduledCall._id);
    assert.equal(exhaustedDoc.status, "failed");
    assert.equal(exhaustedDoc.failureCode, "WORKER_LEASE_EXHAUSTED");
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
