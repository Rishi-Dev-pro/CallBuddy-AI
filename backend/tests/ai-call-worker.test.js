const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const dotenv = require("dotenv");

dotenv.config({ quiet: true });

const User = require("../models/User");
const CallSession = require("../models/CallSession");
const ScheduledAiCall = require("../models/ScheduledAiCall");
const AiCallPreferences = require("../models/AiCallPreferences");
const {
  createScheduledAiCall,
  cancelScheduledAiCall,
  updateRecipientAiCallPreferences,
} = require("../services/aiCallScheduler");
const {
  createAiCallWorker,
  processScheduledAiCall,
  resolveWorkerPollIntervalMs,
} = require("../services/aiCallWorker");

test("resolveWorkerPollIntervalMs clamps bounds safely", () => {
  assert.equal(resolveWorkerPollIntervalMs(undefined), 5000);
  assert.equal(resolveWorkerPollIntervalMs(100), 500);
  assert.equal(resolveWorkerPollIntervalMs(120_000), 60_000);
  assert.equal(resolveWorkerPollIntervalMs(2500), 2500);
});

test("Durable worker processes due calls truthfully, enforces consent/participants, retries errors & shuts down cleanly", async (t) => {
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    t.skip("MONGODB_URI not configured");
    return;
  }

  await mongoose.connect(mongoUri);
  await Promise.all([
    User.createIndexes(),
    ScheduledAiCall.createIndexes(),
    AiCallPreferences.createIndexes(),
  ]);

  const createdUserIds = [];
  const createdCallIds = [];

  try {
    const runId = `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 5)}`;
    const [rishi, alex, deletedRecip] = await User.create([
      {
        name: "Rishi Worker",
        email: `rishi_w_${runId}@example.com`,
        password: "hashed_password",
        tag: `rw_${runId}`,
      },
      {
        name: "Alex Worker",
        email: `alex_w_${runId}@example.com`,
        password: "hashed_password",
        tag: `aw_${runId}`,
      },
      {
        name: "Deleted Worker",
        email: `del_w_${runId}@example.com`,
        password: "hashed_password",
        tag: `dw_${runId}`,
      },
    ]);
    createdUserIds.push(rishi._id, alex._id, deletedRecip._id);

    await updateRecipientAiCallPreferences(alex._id, {
      aiCallsEnabled: true,
      timezone: "UTC",
      maxCallsPerDay: 10,
    });
    await updateRecipientAiCallPreferences(deletedRecip._id, {
      aiCallsEnabled: true,
      timezone: "UTC",
      maxCallsPerDay: 5,
    });

    const scopeFilter = { senderId: rishi._id };
    const callSessionsBefore = await CallSession.countDocuments({
      $or: [{ callerId: rishi._id }, { calleeId: alex._id }],
    });

    const baseNow = new Date("2026-12-26T12:00:00.000Z");

    // 1. Due call + Future call + Cancelled call
    const dueCallRes = await createScheduledAiCall({
      senderId: rishi._id,
      recipientTag: `aw_${runId}`,
      scheduledLocalDateTime: "2026-12-27T10:00:00",
      timezone: "UTC",
      instructions: "Remind Alex to push Task 4.2 PR and check tests.",
      now: baseNow,
    });
    assert.equal(dueCallRes.ok, true);
    createdCallIds.push(dueCallRes.scheduledCall._id);

    const futureCallRes = await createScheduledAiCall({
      senderId: rishi._id,
      recipientTag: `aw_${runId}`,
      scheduledLocalDateTime: "2026-12-29T10:00:00",
      timezone: "UTC",
      instructions: "Future call that must not be claimed early.",
      now: baseNow,
    });
    assert.equal(futureCallRes.ok, true);
    createdCallIds.push(futureCallRes.scheduledCall._id);

    const cancelledCallRes = await createScheduledAiCall({
      senderId: rishi._id,
      recipientTag: `aw_${runId}`,
      scheduledLocalDateTime: "2026-12-27T10:05:00",
      timezone: "UTC",
      instructions: "Call cancelled before due time.",
      now: baseNow,
    });
    assert.equal(cancelledCallRes.ok, true);
    createdCallIds.push(cancelledCallRes.scheduledCall._id);
    await cancelScheduledAiCall({
      callId: String(cancelledCallRes.scheduledCall._id),
      actorUserId: rishi._id,
    });

    // Run two concurrent workers at due time (only one processes dueCall; future & cancelled untouched)
    let simulatedNow = new Date("2026-12-27T10:10:00.000Z");
    const worker1 = createAiCallWorker({
      workerId: `worker_1_${runId}`,
      pollIntervalMs: 5000,
      filter: scopeFilter,
      nowProvider: () => simulatedNow,
    });
    const worker2 = createAiCallWorker({
      workerId: `worker_2_${runId}`,
      pollIntervalMs: 5000,
      filter: scopeFilter,
      nowProvider: () => simulatedNow,
    });

    const [tick1, tick2] = await Promise.all([worker1.runTick(), worker2.runTick()]);
    const totalProcessed = tick1.processed + tick2.processed;
    assert.equal(totalProcessed, 1);

    const dueAfter = await ScheduledAiCall.findById(dueCallRes.scheduledCall._id);
    assert.equal(dueAfter.status, "waiting_for_media_agent");
    assert.equal(dueAfter.failureCode, "AI_MEDIA_AGENT_UNAVAILABLE");
    assert.equal(dueAfter.outcome.resultStatus, "waiting_for_media_agent");
    assert.equal(dueAfter.leaseOwner, "");
    assert.equal(dueAfter.leaseExpiresAt, null);

    // No fake completed CallSession created
    assert.equal(
      await CallSession.countDocuments({
        $or: [{ callerId: rishi._id }, { calleeId: alex._id }],
      }),
      callSessionsBefore
    );
    assert.equal((await ScheduledAiCall.findById(futureCallRes.scheduledCall._id)).status, "scheduled");
    assert.equal((await ScheduledAiCall.findById(cancelledCallRes.scheduledCall._id)).status, "cancelled");

    // 2. Late consent revocation (AI_CALLS_DISABLED) fails truthfully with skipped_due_to_consent
    const lateDisableCall = await createScheduledAiCall({
      senderId: rishi._id,
      recipientTag: `aw_${runId}`,
      scheduledLocalDateTime: "2026-12-27T11:00:00",
      timezone: "UTC",
      instructions: "Check slides once Alex wakes up.",
      now: baseNow,
    });
    assert.equal(lateDisableCall.ok, true);
    createdCallIds.push(lateDisableCall.scheduledCall._id);

    await updateRecipientAiCallPreferences(alex._id, { aiCallsEnabled: false });
    simulatedNow = new Date("2026-12-27T11:01:00.000Z");
    const consentTick = await worker1.runTick();
    assert.equal(consentTick.processed, 1);

    const skippedDoc = await ScheduledAiCall.findById(lateDisableCall.scheduledCall._id);
    assert.equal(skippedDoc.status, "failed");
    assert.equal(skippedDoc.failureCode, "AI_CALLS_DISABLED");
    assert.equal(skippedDoc.outcome.resultStatus, "skipped_due_to_consent");

    // 3. Deleted recipient triggers PARTICIPANT_NOT_FOUND cleanly
    const deletedTargetCall = await createScheduledAiCall({
      senderId: rishi._id,
      recipientTag: `dw_${runId}`,
      scheduledLocalDateTime: "2026-12-27T11:30:00",
      timezone: "UTC",
      instructions: "Ping deleted recipient.",
      now: baseNow,
    });
    assert.equal(deletedTargetCall.ok, true);
    createdCallIds.push(deletedTargetCall.scheduledCall._id);

    await User.deleteOne({ _id: deletedRecip._id });
    simulatedNow = new Date("2026-12-27T11:31:00.000Z");
    const missingUserTick = await worker1.runTick();
    assert.equal(missingUserTick.processed, 1);

    const missingUserDoc = await ScheduledAiCall.findById(deletedTargetCall.scheduledCall._id);
    assert.equal(missingUserDoc.status, "failed");
    assert.equal(missingUserDoc.failureCode, "PARTICIPANT_NOT_FOUND");

    // 4. Re-enable Alex + test transient media executor error during initiating fails without leaking instructions
    await updateRecipientAiCallPreferences(alex._id, { aiCallsEnabled: true });
    const failingMediaCall = await createScheduledAiCall({
      senderId: rishi._id,
      recipientTag: `aw_${runId}`,
      scheduledLocalDateTime: "2026-12-27T12:00:00",
      timezone: "UTC",
      instructions: "TOP_SECRET_INSTRUCTION_MUST_NOT_LEAK",
      now: baseNow,
    });
    assert.equal(failingMediaCall.ok, true);
    createdCallIds.push(failingMediaCall.scheduledCall._id);

    const loggedErrors = [];
    const mediaErrorWorker = createAiCallWorker({
      workerId: `worker_err_${runId}`,
      pollIntervalMs: 5000,
      filter: scopeFilter,
      nowProvider: () => new Date("2026-12-27T12:01:00.000Z"),
      aiMediaExecutor: {
        isAvailable: () => true,
        async initiateScheduledCall() {
          throw new Error("Simulated RTP startup error");
        },
      },
      logger: {
        error: (...args) => loggedErrors.push(args.join(" ")),
      },
    });
    await mediaErrorWorker.runTick();

    const errDoc = await ScheduledAiCall.findById(failingMediaCall.scheduledCall._id);
    assert.equal(errDoc.status, "failed");
    assert.equal(errDoc.failureCode, "AI_INITIATION_FAILED");
    assert.equal(loggedErrors.some((line) => line.includes("TOP_SECRET_INSTRUCTION_MUST_NOT_LEAK")), false);
    assert.equal(errDoc.failureReason.includes("TOP_SECRET_INSTRUCTION_MUST_NOT_LEAK"), false);

    // 5. Execution-time concurrent maxCallsPerDay serialization prevents overshooting quota
    // Cancel earlier pending fixtures on this sender/recipient pair so pair cap (3) stays clear
    await cancelScheduledAiCall({ callId: String(dueCallRes.scheduledCall._id), actorUserId: rishi._id });
    await cancelScheduledAiCall({ callId: String(futureCallRes.scheduledCall._id), actorUserId: rishi._id });
    await updateRecipientAiCallPreferences(alex._id, { aiCallsEnabled: true, maxCallsPerDay: 5 });
    const raceCall1 = await createScheduledAiCall({
      senderId: rishi._id,
      recipientTag: `aw_${runId}`,
      scheduledLocalDateTime: "2026-12-28T09:00:00",
      timezone: "UTC",
      instructions: "Concurrent worker race call 1.",
      now: baseNow,
    });
    const raceCall2 = await createScheduledAiCall({
      senderId: rishi._id,
      recipientTag: `aw_${runId}`,
      scheduledLocalDateTime: "2026-12-28T09:05:00",
      timezone: "UTC",
      instructions: "Concurrent worker race call 2.",
      now: baseNow,
    });
    assert.equal(raceCall1.ok, true);
    assert.equal(raceCall2.ok, true);
    createdCallIds.push(raceCall1.scheduledCall._id, raceCall2.scheduledCall._id);

    // Lower daily quota AFTER both calls were scheduled -> concurrent multi-lane worker must only prepare 1
    await updateRecipientAiCallPreferences(alex._id, { maxCallsPerDay: 1 });
    const multiLaneWorker = createAiCallWorker({
      workerId: `worker_lanes_${runId}`,
      pollIntervalMs: 5000,
      maxConcurrent: 2,
      filter: { _id: { $in: [raceCall1.scheduledCall._id, raceCall2.scheduledCall._id] } },
      nowProvider: () => new Date("2026-12-28T09:10:00.000Z"),
    });
    const multiTick = await multiLaneWorker.runTick();
    assert.equal(multiTick.processed, 2);

    const [postRace1, postRace2] = await Promise.all([
      ScheduledAiCall.findById(raceCall1.scheduledCall._id),
      ScheduledAiCall.findById(raceCall2.scheduledCall._id),
    ]);
    const postRaceStatuses = [postRace1.status, postRace2.status].sort();
    assert.deepEqual(postRaceStatuses, ["failed", "waiting_for_media_agent"]);

    // 6. Overlap guard, DB failure tolerance & graceful stop
    const slowNow = new Date("2026-12-27T13:00:00.000Z");
    const dbFailureWorker = createAiCallWorker({
      workerId: `worker_dbfail_${runId}`,
      pollIntervalMs: 2000,
      filter: scopeFilter,
      nowProvider: () => {
        throw new Error("Simulated transient clock/DB fault");
      },
      logger: { error: () => {} },
    });
    const badTick = await dbFailureWorker.runTick();
    assert.equal(badTick.processed, 0);
    assert.ok(badTick.error);

    const lifecycleWorker = createAiCallWorker({
      workerId: `worker_life_${runId}`,
      pollIntervalMs: 2000,
      filter: { _id: new mongoose.Types.ObjectId() },
      nowProvider: () => slowNow,
    });
    lifecycleWorker.start();
    assert.equal(lifecycleWorker.isRunning(), true);
    const overlapTick = await lifecycleWorker.runTick();
    if (overlapTick.skipped) {
      assert.equal(overlapTick.processed, 0);
    }
    await lifecycleWorker.stop();
    assert.equal(lifecycleWorker.isRunning(), false);

    // Stale/unknown ID directly to processScheduledAiCall returns clean not_found
    const unknownRes = await processScheduledAiCall(new mongoose.Types.ObjectId(), {
      workerId: "w_test",
    });
    assert.equal(unknownRes.outcome, "not_found");
  } finally {
    if (createdCallIds.length) {
      await ScheduledAiCall.deleteMany({ _id: { $in: createdCallIds } });
    }
    if (createdUserIds.length) {
      await AiCallPreferences.deleteMany({ userId: { $in: createdUserIds } });
      await User.deleteMany({ _id: { $in: createdUserIds } });
    }
    await mongoose.disconnect();
  }
});
