const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const mongoose = require("mongoose");
const dotenv = require("dotenv");

dotenv.config({ quiet: true });

const User = require("../models/User");
const Session = require("../models/Session");
const ScheduledAiCall = require("../models/ScheduledAiCall");
const AiCallPreferences = require("../models/AiCallPreferences");
const UserMemory = require("../models/UserMemory");
const UserMemoryPreferences = require("../models/UserMemoryPreferences");
const AiAction = require("../models/AiAction");
const { createToolRegistry } = require("../services/tools/toolRegistry");
const {
  CHAT_DEFAULT_TOOL_PERMISSIONS,
  INTERACTIVE_CHAT_CHANNEL_POLICY,
  createConfirmationService,
  createToolPolicy,
} = require("../services/tools/toolPolicy");
const { createToolOrchestrator } = require("../services/tools/toolOrchestrator");
const { createActionLifecycleService } = require("../services/tools/actionLifecycleService");
const { registerBuiltinTools } = require("../services/tools/builtinTools");
const { createCentralIntelligence } = require("../services/intelligence");
const {
  app,
  groq,
  persistentMemoryStore,
  actionLifecycleService: serverActionLifecycle,
  createToken,
  createRoomToken,
} = require("../server");

async function connectTestDb() {
  if (mongoose.connection.readyState === 1) return true;
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) return false;
  await mongoose.connect(mongoUri);
  await Promise.all([
    User.createIndexes(),
    Session.createIndexes(),
    ScheduledAiCall.createIndexes(),
    AiCallPreferences.createIndexes(),
    UserMemory.createIndexes(),
    UserMemoryPreferences.createIndexes(),
    AiAction.createIndexes(),
  ]);
  return true;
}

function makeTomorrowDateParts() {
  const future = new Date(Date.now() + 36 * 60 * 60 * 1000);
  const yyyy = future.getUTCFullYear();
  const mm = String(future.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(future.getUTCDate()).padStart(2, "0");
  return { date: `${yyyy}-${mm}-${dd}`, time: "17:00", timezone: "UTC" };
}

test("Phase 8 Action State Machine transitions are strict and terminal states immutable", () => {
  assert.equal(AiAction.isLegalActionTransition("requested", "validated"), true);
  assert.equal(AiAction.isLegalActionTransition("validated", "awaiting_confirmation"), true);
  assert.equal(AiAction.isLegalActionTransition("awaiting_confirmation", "confirmed"), true);
  assert.equal(AiAction.isLegalActionTransition("confirmed", "executing"), true);
  assert.equal(AiAction.isLegalActionTransition("executing", "succeeded"), true);
  assert.equal(AiAction.isLegalActionTransition("executing", "failed"), true);
  assert.equal(AiAction.isLegalActionTransition("executing", "timed_out"), true);
  assert.equal(AiAction.isLegalActionTransition("awaiting_confirmation", "cancelled"), true);
  assert.equal(AiAction.isLegalActionTransition("awaiting_confirmation", "expired"), true);

  // Terminal states never transition again; cannot execute before confirmation
  assert.equal(AiAction.isLegalActionTransition("awaiting_confirmation", "succeeded"), false);
  assert.equal(AiAction.isLegalActionTransition("succeeded", "executing"), false);
  assert.equal(AiAction.isLegalActionTransition("cancelled", "confirmed"), false);
  assert.equal(AiAction.isLegalActionTransition("expired", "confirmed"), false);
  assert.equal(AiAction.isLegalActionTransition("failed", "confirmed"), false);
});

test("Phase 8 Full E2E Action Lifecycle, Confirmation Security, Concurrency & Tools (HTTP + MongoDB)", async (t) => {
  const connected = await connectTestDb();
  if (!connected) {
    t.skip("MONGO_URI unavailable");
    return;
  }

  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const createdUserIds = [];
  const createdSessionIds = [];
  const createdActionIds = [];
  const createdCallIds = [];
  const createdMemIds = [];

  let server;
  try {
    const alice = await User.create({
      name: "Alice Phase8",
      email: `p8_alice_${stamp}@example.com`,
      password: "secret_hash_alice_p8",
      tag: `p8alice_${stamp.slice(-6)}`,
    });
    const bob = await User.create({
      name: "Bob Phase8",
      email: `p8_bob_${stamp}@example.com`,
      password: "secret_hash_bob_p8",
      tag: `p8bob_${stamp.slice(-6)}`,
    });
    const charlie = await User.create({
      name: "Charlie Disabled",
      email: `p8_charlie_${stamp}@example.com`,
      password: "secret_hash_charlie_p8",
      tag: `p8char_${stamp.slice(-6)}`,
    });
    createdUserIds.push(alice._id, bob._id, charlie._id);

    await AiCallPreferences.create([
      {
        userId: bob._id,
        aiCallsEnabled: true,
        optInConfirmedAt: new Date(),
        permissionMode: "anyone",
        allowedCategories: ["reminder", "check_in", "custom"],
        timezone: "UTC",
        maxCallsPerDay: 5,
      },
      {
        userId: charlie._id,
        aiCallsEnabled: false,
        permissionMode: "disabled",
        timezone: "UTC",
      },
    ]);

    const aliceSession = await Session.create({
      owner: alice._id,
      type: "text",
      title: "Action Planning Chat",
      messages: [{ role: "assistant", content: "Ready for Phase 8 interactive actions." }],
    });
    const aliceVoiceSession = await Session.create({
      owner: alice._id,
      type: "voice",
      title: "Alice Voice Chat Session",
      messages: [{ role: "assistant", content: "Voice session log." }],
    });
    createdSessionIds.push(aliceSession._id, aliceVoiceSession._id);

    const aliceToken = createToken(alice._id.toString());
    const bobToken = createToken(bob._id.toString());

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Unauthenticated / prototype-pollution checks on /api/actions
    const unauthList = await fetch(`${baseUrl}/api/actions`);
    assert.equal(unauthList.status, 401);

    const protoPolluteConfirm = await fetch(`${baseUrl}/api/actions/act_${"a".repeat(24)}/confirm`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
      body: '{"__proto__":{"polluted":true}}',
    });
    assert.equal(protoPolluteConfirm.status, 400);

    const extraFieldCancel = await fetch(`${baseUrl}/api/actions/act_${"a".repeat(24)}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ extraKey: "hack" }),
    });
    assert.equal(extraFieldCancel.status, 400);

    const { date, time, timezone } = makeTomorrowDateParts();
    const origGroqCreate = groq.chat.completions.create.bind(groq.chat.completions);

    try {
      // 2. Schedule AI Call proposal via POST /api/chat (lookup + duplicate proposal dedup + fake LLM approval claim)
      let turnRound = 0;
      groq.chat.completions.create = async (payload) => {
        turnRound += 1;
        if (turnRound === 1) {
          assert.ok(Array.isArray(payload.tools) && payload.tools.some((x) => x.function?.name === "schedule_ai_call"));
          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "lu_1",
                      type: "function",
                      function: {
                        name: "lookup_callbuddy_user",
                        arguments: JSON.stringify({ query: bob.tag.slice(0, 6) }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        if (turnRound === 2) {
          const lookupMsg = payload.messages.find((m) => m.role === "tool" && m.tool_call_id === "lu_1");
          assert.ok(lookupMsg && lookupMsg.content.includes(bob.tag));
          assert.ok(!lookupMsg.content.includes(bob.email));
          assert.ok(!lookupMsg.content.includes("secret_hash_bob_p8"));
          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "sch_1",
                      type: "function",
                      function: {
                        name: "schedule_ai_call",
                        arguments: JSON.stringify({
                          recipientTag: `@${bob.tag}`,
                          date,
                          time,
                          timezone,
                          instructions: "Remind Bob about tomorrow's release readiness review.",
                          mode: "scripted_reminder",
                          category: "reminder",
                        }),
                      },
                    },
                    // Same turn duplicate proposal must be deduplicated cleanly
                    {
                      id: "sch_2",
                      type: "function",
                      function: {
                        name: "schedule_ai_call",
                        arguments: JSON.stringify({
                          recipientTag: `@${bob.tag}`,
                          date,
                          time,
                          timezone,
                          instructions: "Remind Bob about tomorrow's release readiness review.",
                          mode: "scripted_reminder",
                          category: "reminder",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        // Final synthesis round after confirmation_required MUST omit tools
        assert.ok(!("tools" in payload));
        return {
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: `I prepared the scheduled AI call request for @${bob.tag} on ${date} at ${time} ${timezone}. Please click Confirm to schedule it.`,
              },
            },
          ],
        };
      };

      const stalePreview = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: String(aliceSession._id), message: `Schedule a call with @${bob.tag}`, timezone: "UTC" }),
      });
      const stale = (await stalePreview.json()).pendingActions[0];
      createdActionIds.push(stale.actionId);
      const original = await AiAction.findOne({ actionId: stale.actionId }).lean();
      assert.equal(original.executionPayload.confirmedRecipientId, String(bob._id));
      assert.equal(original.executionPayload.confirmedRecipientName, bob.name);
      await User.updateOne({ _id: bob._id }, { $set: { tag: bob.tag + "_old" } });
      await User.updateOne({ _id: charlie._id }, { $set: { tag: bob.tag } });
      const rejected = await fetch(`${baseUrl}/api/actions/${stale.actionId}/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(rejected.status, 404);
      assert.equal((await rejected.json()).code, "INVALID_TARGET");
      assert.equal(await ScheduledAiCall.countDocuments({ senderId: alice._id }), 0);
      await User.updateOne({ _id: charlie._id }, { $set: { tag: charlie.tag } });
      await User.updateOne({ _id: bob._id }, { $set: { tag: bob.tag } });
      turnRound = 0;
      const chatProposalRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: aliceSession._id.toString(),
          message: `Schedule an AI call with ${bob.tag} tomorrow at 5 PM UTC`,
          timezone: "UTC",
        }),
      });
      assert.equal(chatProposalRes.status, 200);
      const chatProposalBody = await chatProposalRes.json();
      assert.equal(Array.isArray(chatProposalBody.pendingActions), true);
      assert.equal(chatProposalBody.pendingActions.length, 1);

      const schedAction = chatProposalBody.pendingActions[0];
      createdActionIds.push(schedAction.actionId);
      assert.equal(schedAction.toolName, "schedule_ai_call");
      assert.equal(schedAction.riskLevel, "high");
      assert.equal(schedAction.state, "awaiting_confirmation");
      assert.equal("signatureHmac" in schedAction, false);
      assert.equal("executionPayload" in schedAction, false);
      const proposal = await AiAction.findOne({ actionId: schedAction.actionId }).lean();
      assert.equal(proposal.executionPayload.confirmedRecipientId, String(bob._id));
      assert.ok(chatProposalBody.assistantMessage.actionIds.includes(schedAction.actionId));

      // Before confirmation, NO ScheduledAiCall may exist in DB!
      const preConfirmCallCount = await ScheduledAiCall.countDocuments({ senderId: alice._id });
      assert.equal(preConfirmCallCount, 0);

      // Verify IDOR protection: Bob cannot inspect, confirm, or cancel Alice's pending action
      for (const [method, url] of [
        ["GET", `${baseUrl}/api/actions/${schedAction.actionId}`],
        ["POST", `${baseUrl}/api/actions/${schedAction.actionId}/confirm`],
        ["POST", `${baseUrl}/api/actions/${schedAction.actionId}/cancel`],
      ]) {
        const idorRes = await fetch(url, {
          method,
          headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
          ...(method === "POST" ? { body: "{}" } : {}),
        });
        assert.equal(idorRes.status, 404);
      }

      // Alice reloads pending actions cleanly on refresh
      const listRes = await fetch(
        `${baseUrl}/api/actions?conversationId=${aliceSession._id.toString()}`,
        { headers: { Authorization: `Bearer ${aliceToken}` } }
      );
      assert.equal(listRes.status, 200);
      const listBody = await listRes.json();
      assert.equal(listBody.items.some((a) => a.actionId === schedAction.actionId), true);
      assert.equal("signatureHmac" in listBody.items[0], false);
      assert.equal("executionPayload" in listBody.items[0], false);

      // 3. Double-click / concurrent confirmation test: ONLY ONE ScheduledAiCall may be created
      const [confA, confB] = await Promise.all([
        fetch(`${baseUrl}/api/actions/${schedAction.actionId}/confirm`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${aliceToken}`,
            "Content-Type": "application/json",
            "X-Idempotency-Key": "dbl_click_1",
          },
          body: JSON.stringify({ clientRequestId: "dbl_click_1" }),
        }),
        fetch(`${baseUrl}/api/actions/${schedAction.actionId}/confirm`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${aliceToken}`,
            "Content-Type": "application/json",
            "X-Idempotency-Key": "dbl_click_1",
          },
          body: JSON.stringify({ clientRequestId: "dbl_click_1" }),
        }),
      ]);
      assert.equal(confA.status, 200);
      assert.equal(confB.status, 200);
      const confBodyA = await confA.json();
      const confBodyB = await confB.json();
      assert.equal(confBodyA.ok, true);
      assert.equal(confBodyB.ok, true);
      assert.equal(confBodyA.deduplicated !== confBodyB.deduplicated, true);

      const postConfirmCalls = await ScheduledAiCall.find({ senderId: alice._id }).lean();
      assert.equal(postConfirmCalls.length, 1);
      createdCallIds.push(postConfirmCalls[0]._id);
      assert.equal(String(postConfirmCalls[0].recipientId), bob._id.toString());

      // Stored executionPayload & signatureHmac MUST be wiped after terminal state
      const rawDoneAction = await AiAction.findOne({ actionId: schedAction.actionId })
        .select("+signatureHmac")
        .lean();
      assert.equal(rawDoneAction.state, "succeeded");
      assert.equal(rawDoneAction.executionPayload, null);
      assert.equal(rawDoneAction.signatureHmac, "");
      assert.ok(rawDoneAction.auditRetentionUntil instanceof Date);

      // Replay confirm on already succeeded action -> idempotent deduplicated without duplicate call
      const replayRes = await fetch(`${baseUrl}/api/actions/${schedAction.actionId}/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(replayRes.status, 200);
      const replayBody = await replayRes.json();
      assert.equal(replayBody.deduplicated, true);
      assert.equal(await ScheduledAiCall.countDocuments({ senderId: alice._id }), 1);

      // 4. Preflight validation rejects disabled recipient (Charlie) without creating broken pending action
      let disabledRound = 0;
      groq.chat.completions.create = async (payload) => {
        disabledRound += 1;
        if (disabledRound === 1) {
          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "char_1",
                      type: "function",
                      function: {
                        name: "schedule_ai_call",
                        arguments: JSON.stringify({
                          recipientTag: `@${charlie.tag}`,
                          date,
                          time,
                          timezone,
                          instructions: "Ping Charlie when AI calls are disabled.",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        const toolMsg = payload.messages.find((m) => m.role === "tool" && m.tool_call_id === "char_1");
        assert.ok(toolMsg && toolMsg.content.includes("AI_CALLS_DISABLED"));
        return {
          choices: [{ finish_reason: "stop", message: { content: "Charlie has AI calls disabled right now." } }],
        };
      };

      const disabledRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: aliceSession._id.toString(),
          message: `Schedule AI call with @${charlie.tag} tomorrow at 5 PM UTC`,
        }),
      });
      assert.equal(disabledRes.status, 200);
      const disabledBody = await disabledRes.json();
      assert.deepEqual(disabledBody.pendingActions, []);

      // 5. list_scheduled_ai_calls + cancel_scheduled_ai_call lifecycle + confirmation
      let cancelRound = 0;
      groq.chat.completions.create = async (payload) => {
        cancelRound += 1;
        if (cancelRound === 1) {
          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    { id: "lsc_1", type: "function", function: { name: "list_scheduled_ai_calls", arguments: JSON.stringify({ status: "scheduled" }) } },
                  ],
                },
              },
            ],
          };
        }
        if (cancelRound === 2) {
          const lMsg = payload.messages.find((m) => m.role === "tool" && m.tool_call_id === "lsc_1");
          assert.ok(lMsg && lMsg.content.includes(postConfirmCalls[0]._id.toString()));
          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "canc_1",
                      type: "function",
                      function: {
                        name: "cancel_scheduled_ai_call",
                        arguments: JSON.stringify({
                          callId: postConfirmCalls[0]._id.toString(),
                          reason: "User requested reschedule.",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        return {
          choices: [{ finish_reason: "stop", message: { content: "Confirm below to cancel your scheduled AI call." } }],
        };
      };

      const cancelProposalRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: aliceSession._id.toString(),
          message: "Cancel my scheduled call to Bob",
        }),
      });
      const cancelProposalBody = await cancelProposalRes.json();
      assert.equal(cancelProposalBody.pendingActions.length, 1);
      const cancelAct = cancelProposalBody.pendingActions[0];
      createdActionIds.push(cancelAct.actionId);

      // Confirm cancellation -> call status flips to "cancelled" in DB
      const cancelConfirmRes = await fetch(`${baseUrl}/api/actions/${cancelAct.actionId}/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cancelConfirmRes.status, 200);
      const updatedSchedDoc = await ScheduledAiCall.findById(postConfirmCalls[0]._id).lean();
      assert.equal(updatedSchedDoc.status, "cancelled");

      // 6. Medium-risk rename_conversation + user Cancel path + Confirm-vs-Cancel concurrency race
      let renameRound = 0;
      groq.chat.completions.create = async () => {
        renameRound += 1;
        if (renameRound === 1) {
          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "ren_1",
                      type: "function",
                      function: {
                        name: "rename_conversation",
                        arguments: JSON.stringify({ title: "Q1 Launch Sync" }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        return {
          choices: [{ finish_reason: "stop", message: { content: "Click confirm to rename this chat." } }],
        };
      };
      const renamePropRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: aliceSession._id.toString(),
          message: "Rename this conversation to Q1 Launch Sync",
        }),
      });
      const renamePropBody = await renamePropRes.json();
      assert.equal(renamePropBody.pendingActions.length, 1);
      const renameAct = renamePropBody.pendingActions[0];
      createdActionIds.push(renameAct.actionId);
      assert.equal(renameAct.riskLevel, "medium");

      // User clicks Cancel first -> Confirm afterwards MUST fail closed cleanly!
      const userCancelRes = await fetch(`${baseUrl}/api/actions/${renameAct.actionId}/cancel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Changed my mind" }),
      });
      assert.equal(userCancelRes.status, 200);
      assert.equal((await userCancelRes.json()).action.state, "cancelled");

      const confirmAfterCancelRes = await fetch(`${baseUrl}/api/actions/${renameAct.actionId}/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(confirmAfterCancelRes.status, 409);
      assert.equal((await confirmAfterCancelRes.json()).code, "ACTION_CANCELLED");
      const postCancelSess = await Session.findById(aliceSession._id).lean();
      assert.notEqual(postCancelSess.title, "Q1 Launch Sync");
      assert.equal(postCancelSess.isTitleCustom, false);

      // Second rename proposal -> concurrent Confirm & Cancel race: strictly mutually exclusive
      renameRound = 0;
      const renameRacePropRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: aliceSession._id.toString(),
          message: "Please rename chat to Q1 Launch Sync",
        }),
      });
      const raceAct = (await renameRacePropRes.json()).pendingActions[0];
      createdActionIds.push(raceAct.actionId);

      const [raceConf, raceCanc] = await Promise.all([
        fetch(`${baseUrl}/api/actions/${raceAct.actionId}/confirm`, {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: "{}",
        }),
        fetch(`${baseUrl}/api/actions/${raceAct.actionId}/cancel`, {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: "{}",
        }),
      ]);
      // Either Confirm succeeded (200) + Cancel blocked (409) OR Cancel succeeded (200) + Confirm blocked (409)
      assert.equal([raceConf.status, raceCanc.status].sort().join(","), "200,409");

      // Deterministic positive rename confirmation updates Session title & isTitleCustom
      if (raceConf.status !== 200) {
        renameRound = 0;
        const posRenameRes = await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: aliceSession._id.toString(),
            message: "Confirm rename chat to Q1 Launch Sync",
          }),
        });
        const posAct = (await posRenameRes.json()).pendingActions[0];
        createdActionIds.push(posAct.actionId);
        const posConfRes = await fetch(`${baseUrl}/api/actions/${posAct.actionId}/confirm`, {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: "{}",
        });
        assert.equal(posConfRes.status, 200);
      }
      const renamedSess = await Session.findById(aliceSession._id).lean();
      assert.equal(renamedSess.title, "Q1 Launch Sync");
      assert.equal(renamedSess.isTitleCustom, true);

      // 7. Persistent Memory discovery + delete + clear with confirmation & consent boundaries
      await UserMemoryPreferences.findOneAndUpdate(
        { userId: alice._id },
        { userId: alice._id, memoryEnabled: true, consentVersion: 1 },
        { upsert: true }
      );
      const memA = await UserMemory.create({
        ownerId: alice._id,
        category: "project",
        content: "Working on CallBuddy Phase 8 security actions.",
        normalizedContent: "working on callbuddy phase 8 security actions",
        contentHash: crypto.createHash("sha256").update(`a_${stamp}`).digest("hex"),
        confidence: 0.92,
        importance: 4,
        status: "active",
      });
      const memB = await UserMemory.create({
        ownerId: alice._id,
        category: "preference",
        content: "Prefers concise bullet summaries.",
        normalizedContent: "prefers concise bullet summaries",
        contentHash: crypto.createHash("sha256").update(`b_${stamp}`).digest("hex"),
        confidence: 0.9,
        importance: 3,
        status: "active",
      });
      createdMemIds.push(memA._id, memB._id);

      let memRound = 0;
      groq.chat.completions.create = async (payload) => {
        memRound += 1;
        if (memRound === 1) {
          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    { id: "lm_1", type: "function", function: { name: "list_persistent_memories", arguments: "{}" } },
                  ],
                },
              },
            ],
          };
        }
        if (memRound === 2) {
          const lmMsg = payload.messages.find((m) => m.role === "tool" && m.tool_call_id === "lm_1");
          assert.ok(lmMsg && lmMsg.content.includes(memA._id.toString()));
          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "dm_1",
                      type: "function",
                      function: {
                        name: "delete_persistent_memory",
                        arguments: JSON.stringify({ memoryId: memA._id.toString() }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        return {
          choices: [{ finish_reason: "stop", message: { content: "Confirm below to delete this saved memory." } }],
        };
      };

      const delMemProp = await (
        await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: aliceSession._id.toString(),
            message: "Delete my saved memory about Phase 8.",
          }),
        })
      ).json();
      assert.equal(delMemProp.pendingActions.length, 1);
      const delMemAct = delMemProp.pendingActions[0];
      createdActionIds.push(delMemAct.actionId);

      // Verify expired & tampered confirmations fail closed via serverActionLifecycle
      await AiAction.updateOne(
        { actionId: delMemAct.actionId },
        { $set: { executionPayload: { memoryId: memB._id.toString() } } }
      );
      const tamperConfirmRes = await fetch(`${baseUrl}/api/actions/${delMemAct.actionId}/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(tamperConfirmRes.status, 403);
      assert.equal((await tamperConfirmRes.json()).code, "CONFIRMATION_INVALID");
      assert.notEqual(await UserMemory.findById(memA._id), null);
      assert.notEqual(await UserMemory.findById(memB._id), null);

      // Fresh delete proposal + actual confirm -> deletes memA, keeps memB
      memRound = 0;
      const delMemProp2 = await (
        await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: aliceSession._id.toString(),
            message: "Try deleting my Phase 8 memory again.",
          }),
        })
      ).json();
      const delMemAct2 = delMemProp2.pendingActions[0];
      createdActionIds.push(delMemAct2.actionId);
      const delMemConfirm2 = await fetch(`${baseUrl}/api/actions/${delMemAct2.actionId}/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(delMemConfirm2.status, 200);
      assert.equal(await UserMemory.findById(memA._id), null);
      assert.notEqual(await UserMemory.findById(memB._id), null);

      // Clear all persistent memories proposal + expiry check + real confirm
      let clrRound = 0;
      groq.chat.completions.create = async () => {
        clrRound += 1;
        if (clrRound === 1) {
          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [{ id: "clr_1", type: "function", function: { name: "clear_persistent_memories", arguments: "{}" } }],
                },
              },
            ],
          };
        }
        return { choices: [{ finish_reason: "stop", message: { content: "Confirm below to clear all memories." } }] };
      };
      const clrProp = await (
        await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: aliceSession._id.toString(),
            message: "Clear all my persistent memories.",
          }),
        })
      ).json();
      const clrAct = clrProp.pendingActions[0];
      createdActionIds.push(clrAct.actionId);
      // Force expiry and confirm fails with 410 ACTION_EXPIRED
      await AiAction.updateOne({ actionId: clrAct.actionId }, { $set: { expiresAt: new Date(Date.now() - 5000) } });
      const expConfirm = await fetch(`${baseUrl}/api/actions/${clrAct.actionId}/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(expConfirm.status, 410);
      assert.equal((await expConfirm.json()).code, "ACTION_EXPIRED");
      assert.notEqual(await UserMemory.findById(memB._id), null);

      // Fresh clear proposal + confirm wipes remaining memB cleanly
      clrRound = 0;
      const clrProp2 = await (
        await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: aliceSession._id.toString(),
            message: "Clear all memories now.",
          }),
        })
      ).json();
      const clrAct2 = clrProp2.pendingActions[0];
      createdActionIds.push(clrAct2.actionId);
      const clrConf2 = await fetch(`${baseUrl}/api/actions/${clrAct2.actionId}/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(clrConf2.status, 200);
      assert.equal(await UserMemory.countDocuments({ ownerId: alice._id }), 0);

      // 8. Non-chat channels & voice sessions strictly block action tools
      groq.chat.completions.create = async (payload) => {
        assert.ok(!("tools" in payload));
        return { choices: [{ finish_reason: "stop", message: { content: "Voice session clean." } }] };
      };
      const voiceRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: aliceVoiceSession._id.toString(),
          message: "Clear all memories please",
        }),
      });
      assert.equal(voiceRes.status, 200);
      assert.equal((await voiceRes.json()).pendingActions.length, 0);
      assert.equal(typeof serverActionLifecycle.confirmAndExecuteAction, "function");

      // 9. Timeout during confirmed execution marks timed_out and wipes executionPayload
      const confSvc = createConfirmationService({ secret: "phase8-timeout-test-secret-123456" });
      const tPolicy = createToolPolicy({ confirmationService: confSvc, channelPolicies: INTERACTIVE_CHAT_CHANNEL_POLICY });
      const tReg = createToolRegistry();
      tReg.registerTool({
        name: "slow_action",
        description: "Simulates a slow confirmed action that exceeds timeout.",
        version: "1.0.0",
        category: "utility",
        riskLevel: "high",
        allowedChannels: ["chat"],
        requiredPermissions: ["utility:run"],
        requiresConfirmation: true,
        timeoutMs: 80,
        maxOutputBytes: 512,
        enabled: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        outputSchema: { type: "object", properties: { summary: { type: "string", maxLength: 80 } }, required: ["summary"], additionalProperties: false },
        async handler() {
          await new Promise((r) => setTimeout(r, 200));
          return { summary: "too_late" };
        },
      });
      registerBuiltinTools({ toolRegistry: tReg, toolPolicy: tPolicy, persistentMemoryStore });
      tReg.freeze();
      const slowLifecycle = createActionLifecycleService({
        AiActionModel: AiAction,
        SessionModel: Session,
        confirmationService: confSvc,
        actorPermissions: ["utility:run"],
      });
      const slowOrch = createToolOrchestrator({
        toolRegistry: tReg,
        toolPolicy: tPolicy,
        actionLifecycleService: slowLifecycle,
      });
      slowLifecycle.setToolExecutor(slowOrch.executeToolCall);
      const slowEngine = createCentralIntelligence({
        toolRegistry: tReg,
        toolPolicy: tPolicy,
        toolOrchestrator: slowOrch,
        groqClient: {
          chat: {
            completions: {
              async create(payload) {
                if ("tools" in payload) {
                  return {
                    choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "sl_1", type: "function", function: { name: "slow_action", arguments: "{}" } }] } }],
                  };
                }
                return { choices: [{ finish_reason: "stop", message: { content: "Confirm slow action." } }] };
              },
            },
          },
        },
      });
      const slowTurn = await slowEngine.generateTurn({
        requestId: "req_slow_turn",
        channel: "chat",
        conversationId: aliceSession._id.toString(),
        auth: { actorUserId: alice._id.toString(), allowToolExecution: true, permissions: ["utility:run"] },
        sessionDoc: aliceSession,
        input: { text: "Run slow action" },
      });
      const slowActId = slowTurn.pendingActions[0].actionId;
      createdActionIds.push(slowActId);
      const slowConfirm = await slowLifecycle.confirmAndExecuteAction({
        actionId: slowActId,
        actorUserId: alice._id.toString(),
      });
      assert.equal(slowConfirm.ok, false);
      assert.equal(slowConfirm.statusCode, 504);
      assert.equal(slowConfirm.action.state, "timed_out");
      const rawSlowDoc = await AiAction.findOne({ actionId: slowActId }).lean();
      assert.equal(rawSlowDoc.executionPayload, null);

      // 10. Security & Reliability Remediation Regressions:
      // 10a. Full >160-char instructions preserved verbatim in schedule_ai_call preview (no silent truncation)
      const longInstructions =
        "Remind Bob cleanly about section one of the sprint review, section two of the API contract rollout, section three of deployment readiness, and ask whether all rollback playbooks have been verified end to end before tomorrow's release window.";
      assert.ok(longInstructions.length > 200);
      let longRound = 0;
      groq.chat.completions.create = async () => {
        longRound += 1;
        if (longRound === 1) {
          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "long_sch_1",
                      type: "function",
                      function: {
                        name: "schedule_ai_call",
                        arguments: JSON.stringify({
                          recipientTag: `@${bob.tag}`,
                          date,
                          time,
                          timezone,
                          instructions: longInstructions,
                          mode: "scripted_reminder",
                          category: "reminder",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        return { choices: [{ finish_reason: "stop", message: { content: "Confirm long schedule." } }] };
      };
      const longPropRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: aliceSession._id.toString(),
          message: `Schedule long instruction AI call to @${bob.tag}`,
        }),
      });
      assert.equal(longPropRes.status, 200);
      const longPropBody = await longPropRes.json();
      assert.equal(longPropBody.pendingActions.length, 1);
      createdActionIds.push(longPropBody.pendingActions[0].actionId);
      const instrPreview = longPropBody.pendingActions[0].parametersPreview.find(
        (p) => p.label === "Instructions"
      );
      assert.equal(instrPreview?.value, longInstructions);

      // 10b. Room-scoped JWTs (even for logged-in users) MUST be rejected by authRequired on /api/actions
      const aliceRoomToken = createRoomToken({
        participantId: "part_alice_room",
        roomId: "room_alice_1",
        userId: alice._id.toString(),
        isHost: true,
        name: alice.name,
      });
      const roomJwtRes = await fetch(`${baseUrl}/api/actions`, {
        headers: { Authorization: `Bearer ${aliceRoomToken}` },
      });
      assert.equal(roomJwtRes.status, 401);

      // 10c. Outcome messages must NOT duplicate actionIds in Session.messages (prevents double UI cards on reload)
      const aliceSessPostExec = await Session.findById(aliceSession._id).lean();
      const schedProposingMsgs = aliceSessPostExec.messages.filter(
        (m) => Array.isArray(m.actionIds) && m.actionIds.includes(schedAction.actionId)
      );
      assert.equal(schedProposingMsgs.length, 1);

      // 10d. Post-claim disconnect signal MUST NOT fail an executing mutation (disconnect-immune after atomic claim)
      let disconnectMutated = false;
      const discConfSvc = createConfirmationService({ secret: "phase8-disconnect-test-secret-123" });
      const discPolicy = createToolPolicy({ confirmationService: discConfSvc, channelPolicies: INTERACTIVE_CHAT_CHANNEL_POLICY });
      const discReg = createToolRegistry();
      const discCtrl = new AbortController();
      discReg.registerTool({
        name: "disconnect_safe_action",
        description: "Simulates client disconnect mid-execution after atomic confirmation claim.",
        version: "1.0.0",
        category: "utility",
        riskLevel: "high",
        allowedChannels: ["chat"],
        requiredPermissions: ["utility:run"],
        requiresConfirmation: true,
        timeoutMs: 1000,
        maxOutputBytes: 512,
        enabled: true,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        outputSchema: { type: "object", properties: { summary: { type: "string", maxLength: 80 } }, required: ["summary"], additionalProperties: false },
        async handler() {
          discCtrl.abort(new Error("HTTP socket closed"));
          await new Promise((r) => setTimeout(r, 30));
          disconnectMutated = true;
          return { summary: "Committed cleanly despite disconnect." };
        },
      });
      registerBuiltinTools({ toolRegistry: discReg, toolPolicy: discPolicy, persistentMemoryStore });
      discReg.freeze();
      const discLifecycle = createActionLifecycleService({
        AiActionModel: AiAction,
        SessionModel: Session,
        UserModel: User,
        confirmationService: discConfSvc,
        actorPermissions: ["utility:run"],
      });
      const discOrch = createToolOrchestrator({
        toolRegistry: discReg,
        toolPolicy: discPolicy,
        actionLifecycleService: discLifecycle,
      });
      discLifecycle.setToolExecutor(discOrch.executeToolCall);
      const discEngine = createCentralIntelligence({
        toolRegistry: discReg,
        toolPolicy: discPolicy,
        toolOrchestrator: discOrch,
        groqClient: {
          chat: {
            completions: {
              async create(payload) {
                if ("tools" in payload) {
                  return {
                    choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "dc_1", type: "function", function: { name: "disconnect_safe_action", arguments: "{}" } }] } }],
                  };
                }
                return { choices: [{ finish_reason: "stop", message: { content: "Confirm disconnect-safe action." } }] };
              },
            },
          },
        },
      });
      const discTurn = await discEngine.generateTurn({
        requestId: "req_disc_turn",
        channel: "chat",
        conversationId: aliceSession._id.toString(),
        auth: { actorUserId: alice._id.toString(), allowToolExecution: true, permissions: ["utility:run"] },
        sessionDoc: aliceSession,
        input: { text: "Run disconnect safe action" },
      });
      const discActId = discTurn.pendingActions[0].actionId;
      createdActionIds.push(discActId);
      const discRes = await discLifecycle.confirmAndExecuteAction({
        actionId: discActId,
        actorUserId: alice._id.toString(),
        signal: discCtrl.signal,
      });
      assert.equal(discRes.ok, true);
      assert.equal(discRes.action.state, "succeeded");
      assert.equal(disconnectMutated, true);

      // 10e. Startup stale recovery cleans up orphaned 'executing' rows and scrubs payloads
      await AiAction.create({
        actionId: `act_${"f".repeat(24)}`,
        confirmationId: `conf_${"f".repeat(24)}`,
        actorUserId: alice._id,
        conversationId: aliceSession._id,
        channel: "chat",
        toolName: "rename_conversation",
        toolVersion: "1.0.0",
        category: "conversation",
        riskLevel: "medium",
        argsDigest: "stale_digest",
        actionTitle: "Rename Chat",
        description: "Stuck action",
        executionPayload: { title: "Should Be Scrubbed" },
        signatureHmac: "stale_hmac",
        state: "executing",
        expiresAt: new Date(Date.now() + 60_000),
      });
      createdActionIds.push(`act_${"f".repeat(24)}`);
      const recSummary = await serverActionLifecycle.recoverStaleInFlightActions({ staleAfterMs: 0 });
      assert.ok(recSummary.recoveredInFlight >= 1);
      const recoveredStale = await AiAction.findOne({ actionId: `act_${"f".repeat(24)}` }).select("+signatureHmac").lean();
      assert.equal(recoveredStale.state, "failed");
      assert.equal(recoveredStale.failureCategory, "SERVER_RESTART");
      assert.equal(recoveredStale.executionPayload, null);
      assert.equal(recoveredStale.signatureHmac, "");
      assert.ok(recoveredStale.auditRetentionUntil instanceof Date);

      // 10f. Failed final synthesis cancels newly created pending proposal in that turn cleanly
      let failRound = 0;
      groq.chat.completions.create = async () => {
        failRound += 1;
        if (failRound === 1) {
          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    { id: "fail_ren_1", type: "function", function: { name: "rename_conversation", arguments: JSON.stringify({ title: "Should Auto Cancel" }) } },
                  ],
                },
              },
            ],
          };
        }
        throw Object.assign(new Error("Simulated synthesis outage"), { status: 502 });
      };
      const failChatRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: aliceSession._id.toString(),
          message: "Rename chat to Should Auto Cancel",
        }),
      });
      assert.equal(failChatRes.status, 500);
      const leakedPending = await AiAction.find({
        actorUserId: alice._id,
        conversationId: aliceSession._id,
        toolName: "rename_conversation",
        actionTitle: "Rename Chat",
        state: "awaiting_confirmation",
      }).lean();
      const autoCancelledCheck = await AiAction.find({
        actorUserId: alice._id,
        conversationId: aliceSession._id,
        failureCategory: "CANCELLED_BY_SYSTEM",
      }).lean();
      for (const ac of autoCancelledCheck) createdActionIds.push(ac.actionId);
      assert.equal(leakedPending.length, 0);
      assert.ok(autoCancelledCheck.length >= 1);

      // 10g. Verify GET /api/actions?state=... (both valid & invalid) and that session GET/PATCH preserve pending actions BEFORE DELETE cancels them
      const stateFilterOk = await fetch(
        `${baseUrl}/api/actions?conversationId=${aliceSession._id.toString()}&state=awaiting_confirmation`,
        { headers: { Authorization: `Bearer ${aliceToken}` } }
      );
      assert.equal(stateFilterOk.status, 200);
      const stateFilterBody = await stateFilterOk.json();
      assert.ok(stateFilterBody.items.some((item) => item.state === "awaiting_confirmation"));

      const stateFilterBad = await fetch(
        `${baseUrl}/api/actions?state=bogus_state`,
        { headers: { Authorization: `Bearer ${aliceToken}` } }
      );
      assert.equal(stateFilterBad.status, 400);

      // Failed turn re-emitting a deduplicated pending action MUST NOT cancel the pre-existing valid card
      let dedupeFailRound = 0;
      groq.chat.completions.create = async () => {
        dedupeFailRound += 1;
        if (dedupeFailRound === 1) {
          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "dup_long_1",
                      type: "function",
                      function: {
                        name: "schedule_ai_call",
                        arguments: JSON.stringify({
                          recipientTag: `@${bob.tag}`,
                          date,
                          time,
                          timezone,
                          instructions: longInstructions,
                          mode: "scripted_reminder",
                          category: "reminder",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        throw Object.assign(new Error("Simulated synthesis outage on deduped turn"), { status: 502 });
      };
      const dedupeFailRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: aliceSession._id.toString(),
          message: "Duplicate request during synthesis failure",
        }),
      });
      assert.equal(dedupeFailRes.status, 500);
      const survivedPending = await AiAction.findOne({ actionId: longPropBody.pendingActions[0].actionId }).lean();
      assert.equal(survivedPending?.state, "awaiting_confirmation");

      // 10h. Rolling-deploy / multi-instance safety: default bounded recoverStaleInFlightActions()
      // MUST NOT clobber fresh live 'confirmed'/'executing' actions while recovering aged stale rows.
      const freshExecId = `act_${"e".repeat(24)}`;
      const freshConfId = `act_${"d".repeat(24)}`;
      const oldStaleConfId = `act_${"c".repeat(24)}`;
      createdActionIds.push(freshExecId, freshConfId, oldStaleConfId);
      await AiAction.create([
        {
          actionId: freshExecId,
          confirmationId: `conf_${"e".repeat(24)}`,
          actorUserId: alice._id,
          conversationId: aliceSession._id,
          channel: "chat",
          toolName: "rename_conversation",
          toolVersion: "1.0.0",
          category: "conversation",
          riskLevel: "medium",
          argsDigest: "fresh_exec",
          actionTitle: "Rename Chat",
          description: "Live executing row on peer instance",
          executionPayload: { title: "Live" },
          signatureHmac: "hmac_live_exec",
          state: "executing",
          expiresAt: new Date(Date.now() + 60_000),
        },
        {
          actionId: freshConfId,
          confirmationId: `conf_${"d".repeat(24)}`,
          actorUserId: alice._id,
          conversationId: aliceSession._id,
          channel: "chat",
          toolName: "rename_conversation",
          toolVersion: "1.0.0",
          category: "conversation",
          riskLevel: "medium",
          argsDigest: "fresh_conf",
          actionTitle: "Rename Chat",
          description: "Live confirmed row on peer instance",
          executionPayload: { title: "LiveConf" },
          signatureHmac: "hmac_live_conf",
          state: "confirmed",
          expiresAt: new Date(Date.now() + 60_000),
        },
        {
          actionId: oldStaleConfId,
          confirmationId: `conf_${"c".repeat(24)}`,
          actorUserId: alice._id,
          conversationId: aliceSession._id,
          channel: "chat",
          toolName: "rename_conversation",
          toolVersion: "1.0.0",
          category: "conversation",
          riskLevel: "medium",
          argsDigest: "old_conf",
          actionTitle: "Rename Chat",
          description: "Aged confirmed row past stale threshold",
          executionPayload: { title: "Stale" },
          signatureHmac: "hmac_stale",
          state: "confirmed",
          expiresAt: new Date(Date.now() + 60_000),
        },
      ]);
      // Backdate only oldStaleConfId past default 60s threshold using raw collection to bypass Mongoose timestamps auto-update
      await AiAction.collection.updateOne(
        { actionId: oldStaleConfId },
        { $set: { updatedAt: new Date(Date.now() - 120_000) } }
      );
      // Invalid / negative / string staleAfterMs inputs safely fall back to DEFAULT_INFLIGHT_STALE_MS (never 0)
      const negRecovery = await serverActionLifecycle.recoverStaleInFlightActions({ staleAfterMs: -50 });
      assert.ok(negRecovery.recoveredInFlight >= 1);
      assert.equal((await AiAction.findOne({ actionId: freshExecId }).lean())?.state, "executing");
      assert.equal((await AiAction.findOne({ actionId: freshConfId }).lean())?.state, "confirmed");
      const boundedRecovery = await serverActionLifecycle.recoverStaleInFlightActions({ staleAfterMs: "0" });
      assert.equal(boundedRecovery.recoveredInFlight, 0);
      assert.equal((await AiAction.findOne({ actionId: freshExecId }).lean())?.state, "executing");
      assert.equal((await AiAction.findOne({ actionId: freshConfId }).lean())?.state, "confirmed");
      const recoveredOld = await AiAction.findOne({ actionId: oldStaleConfId }).select("+signatureHmac").lean();
      assert.equal(recoveredOld?.state, "failed");
      assert.equal(recoveredOld?.failureCategory, "SERVER_RESTART");
      assert.equal(recoveredOld?.executionPayload, null);
      assert.equal(recoveredOld?.signatureHmac, "");

      // 10i. Abort right after proposal DB insert leaves ZERO leaked pending actions while preserving committed ones
      const abortCtrlMid = new AbortController();
      let abortedTurnCount = 0;
      const abortedEngine = createCentralIntelligence({
        groqClient: {
          chat: {
            completions: {
              async create() {
                abortedTurnCount += 1;
                if (abortedTurnCount === 1) {
                  return {
                    choices: [
                      {
                        finish_reason: "tool_calls",
                        message: {
                          role: "assistant",
                          content: null,
                          tool_calls: [
                            { id: "ab_ren_1", type: "function", function: { name: "rename_conversation", arguments: JSON.stringify({ title: "Aborted Mid Turn" }) } },
                          ],
                        },
                      },
                    ],
                  };
                }
                return { choices: [{ finish_reason: "stop", message: { content: "unreachable" } }] };
              },
            },
          },
        },
        toolRegistry: (() => {
          const r = createToolRegistry();
          const c = createConfirmationService({ secret: "phase8-abort-race-secret-123456" });
          const p = createToolPolicy({ confirmationService: c, channelPolicies: INTERACTIVE_CHAT_CHANNEL_POLICY });
          registerBuiltinTools({
            toolRegistry: r,
            toolPolicy: p,
            SessionModel: Session,
            enableActionTools: true,
          });
          r.freeze();
          return r;
        })(),
        toolPolicy: (() => {
          const c = createConfirmationService({ secret: "phase8-abort-race-secret-123456" });
          return createToolPolicy({ confirmationService: c, channelPolicies: INTERACTIVE_CHAT_CHANNEL_POLICY });
        })(),
        toolOrchestrator: (() => {
          const r = createToolRegistry();
          const c = createConfirmationService({ secret: "phase8-abort-race-secret-123456" });
          const p = createToolPolicy({ confirmationService: c, channelPolicies: INTERACTIVE_CHAT_CHANNEL_POLICY });
          registerBuiltinTools({
            toolRegistry: r,
            toolPolicy: p,
            SessionModel: Session,
            enableActionTools: true,
          });
          r.freeze();
          const l = createActionLifecycleService({
            AiActionModel: {
              ...AiAction,
              findOne: AiAction.findOne.bind(AiAction),
              countDocuments: AiAction.countDocuments.bind(AiAction),
              updateMany: AiAction.updateMany.bind(AiAction),
              findOneAndUpdate: AiAction.findOneAndUpdate.bind(AiAction),
              async create(doc) {
                const inserted = await AiAction.create(doc);
                abortCtrlMid.abort(new Error("Mid-insert disconnect"));
                return inserted;
              },
            },
            SessionModel: Session,
            UserModel: User,
            confirmationService: c,
            actorPermissions: CHAT_DEFAULT_TOOL_PERMISSIONS,
          });
          return createToolOrchestrator({
            toolRegistry: r,
            toolPolicy: p,
            actionLifecycleService: l,
          });
        })(),
      });
      const abortedMidTurn = await abortedEngine.generateTurn({
        requestId: "req_abort_mid_insert",
        channel: "chat",
        conversationId: aliceSession._id.toString(),
        auth: { actorUserId: alice._id.toString(), allowToolExecution: true, permissions: ["conversation:rename"] },
        sessionDoc: aliceSession,
        input: { text: "Rename chat to Aborted Mid Turn" },
        signal: abortCtrlMid.signal,
      });
      assert.equal(abortedMidTurn.ok, false);
      const midAbortedRows = await AiAction.find({
        actorUserId: alice._id,
        conversationId: aliceSession._id,
        "parametersPreview.value": "Aborted Mid Turn",
      })
        .select("+signatureHmac")
        .lean();
      for (const r of midAbortedRows) createdActionIds.push(r.actionId);
      assert.equal(midAbortedRows.filter((r) => r.state === "awaiting_confirmation").length, 0);
      assert.ok(midAbortedRows.length >= 1);
      assert.equal(midAbortedRows[0].state, "cancelled");
      assert.equal(midAbortedRows[0].executionPayload, null);
      assert.equal(midAbortedRows[0].signatureHmac, "");

      // 10j. lookup_callbuddy_user enforces 2-char minimum tag query (rejects 1-char enumeration)
      groq.chat.completions.create = async (payload) => {
        if (!Array.isArray(payload.messages) || !payload.messages.some((m) => m.role === "tool")) {
          return {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [{ id: "lu_short", type: "function", function: { name: "lookup_callbuddy_user", arguments: JSON.stringify({ query: "a" }) } }],
                },
              },
            ],
          };
        }
        const toolErr = payload.messages.find((m) => m.role === "tool" && m.tool_call_id === "lu_short");
        assert.ok(toolErr && toolErr.content.includes("INVALID_TOOL_ARGUMENTS"));
        return { choices: [{ finish_reason: "stop", message: { content: "Need at least 2 tag characters." } }] };
      };
      const shortLookupSess = await Session.create({
        owner: alice._id,
        type: "text",
        title: "Lookup Check",
        messages: [],
      });
      createdSessionIds.push(shortLookupSess._id);
      const shortLookupRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: shortLookupSess._id.toString(), message: "Find user a" }),
      });
      assert.equal(shortLookupRes.status, 200);

      // Normal session GET, PATCH, and POST /memory MUST NOT cancel pending actions!
      const getSessRes = await fetch(`${baseUrl}/api/sessions/${aliceSession._id.toString()}`, {
        headers: { Authorization: `Bearer ${aliceToken}` },
      });
      assert.equal(getSessRes.status, 200);
      const patchSessRes = await fetch(`${baseUrl}/api/sessions/${aliceSession._id.toString()}`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Updated Manual Session Title" }),
      });
      assert.equal(patchSessRes.status, 200);
      assert.equal(
        (await AiAction.findOne({ actionId: longPropBody.pendingActions[0].actionId }).lean())?.state,
        "awaiting_confirmation"
      );

      // Deleting a text Session cancels remaining pending AiAction rows in that conversation
      const preDeletePending = await AiAction.find({
        actorUserId: alice._id,
        conversationId: aliceSession._id,
        state: "awaiting_confirmation",
      }).lean();
      assert.ok(preDeletePending.length >= 1);
      const delSessRes = await fetch(`${baseUrl}/api/sessions/${aliceSession._id.toString()}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${aliceToken}` },
      });
      assert.equal(delSessRes.status, 200);
      const postDeletePendingCount = await AiAction.countDocuments({
        actorUserId: alice._id,
        conversationId: aliceSession._id,
        state: "awaiting_confirmation",
      });
      assert.equal(postDeletePendingCount, 0);
    } finally {
      groq.chat.completions.create = origGroqCreate;
    }
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (createdActionIds.length > 0) {
      await AiAction.deleteMany({ actionId: { $in: createdActionIds } });
    }
    if (createdCallIds.length > 0) {
      await ScheduledAiCall.deleteMany({ _id: { $in: createdCallIds } });
    }
    if (createdMemIds.length > 0) {
      await UserMemory.deleteMany({ _id: { $in: createdMemIds } });
    }
    if (createdUserIds.length > 0) {
      await AiCallPreferences.deleteMany({ userId: { $in: createdUserIds } });
      await UserMemoryPreferences.deleteMany({ userId: { $in: createdUserIds } });
      await User.deleteMany({ _id: { $in: createdUserIds } });
    }
    if (createdSessionIds.length > 0) {
      await Session.deleteMany({ _id: { $in: createdSessionIds } });
    }
    await mongoose.disconnect();
  }
  assert.ok(CHAT_DEFAULT_TOOL_PERMISSIONS.includes("ai_calls:schedule"));
});
