import test from "node:test";
import assert from "node:assert/strict";
import {
  CALL_HISTORY_MAX_LIMIT,
  clampHistoryLimit,
  deleteAiCallTranscriptRequest,
  fetchAiCallTranscriptRequest,
  fetchCallDetailRequest,
  fetchCallHistoryRequest,
  filterDeliveredTranscriptTurns,
  formatReliableDuration,
  getCallDisplayInfo,
  getCallDirection,
  getTranscriptTurnMeta,
  isTranscriptExpiredClient,
  matchesDirectionFilter,
  mergeCallHistoryPages,
} from "../src/services/callHistoryApi.js";
import { createCallHistoryController } from "../src/services/callHistoryController.js";

function makeHumanCall({
  id = "64b000000000000000000001",
  viewerRole = "caller",
  status = "ended",
  durationSeconds = null,
  initiatedAt = "2026-12-31T08:00:00.000Z",
} = {}) {
  return {
    id,
    callerType: "human",
    viewerRole,
    status,
    callType: "audio",
    caller: { id: "u1", tag: "rishi", displayTag: "@rishi", name: "Rishi", type: "human" },
    callee: { id: "u2", tag: "alex", displayTag: "@alex", name: "Alex" },
    onBehalfOf: null,
    aiAgent: null,
    scheduledAiCallId: null,
    scheduledCall: null,
    initiatedAt,
    acceptedAt: status === "ended" ? initiatedAt : null,
    connectedAt: durationSeconds !== null ? initiatedAt : null,
    endedAt: initiatedAt,
    durationSeconds,
    endReason: status === "ended" ? "hangup" : "",
  };
}

function makeAiCall({
  id = "64b000000000000000000010",
  scheduledAiCallId = "64b000000000000000000099",
  viewerRole = "recipient",
  status = "ended",
  durationSeconds = 42,
  initiatedAt = "2026-12-31T09:00:00.000Z",
  instructions,
} = {}) {
  return {
    id,
    callerType: "ai",
    viewerRole,
    status,
    callType: "audio",
    caller: {
      id: null,
      tag: "callbuddy",
      displayTag: "@callbuddy",
      name: "CallBuddy AI",
      type: "ai",
    },
    callee: { id: "u2", tag: "alex", displayTag: "@alex", name: "Alex" },
    onBehalfOf: { id: "u1", tag: "rishi", displayTag: "@rishi", name: "Rishi" },
    aiAgent: {
      agentKey: "callbuddy_ai",
      displayName: "CallBuddy AI",
      mode: "scripted_reminder",
      voiceId: "autumn",
    },
    scheduledAiCallId,
    scheduledCall: {
      id: scheduledAiCallId,
      status: "completed",
      category: "reminder",
      localDateTime: "2026-12-31 14:30",
      timezone: "Asia/Kolkata",
      outcome: { summary: "Slides confirmed ready.", resultStatus: "completed", durationSeconds },
      ...(instructions ? { instructions } : {}),
    },
    initiatedAt,
    acceptedAt: initiatedAt,
    connectedAt: durationSeconds !== null ? initiatedAt : null,
    endedAt: initiatedAt,
    durationSeconds,
    endReason: "hangup",
  };
}

test("Call history helpers enforce honest duration, identity derivation, deduplication, and delivery state rules", () => {
  // Reliable duration never fabricates missing/negative/non-integer durations
  assert.equal(formatReliableDuration(null), null);
  assert.equal(formatReliableDuration(undefined), null);
  assert.equal(formatReliableDuration(-5), null);
  assert.equal(formatReliableDuration(0), "00:00");
  assert.equal(formatReliableDuration(75), "01:15");
  assert.equal(clampHistoryLimit(200), CALL_HISTORY_MAX_LIMIT);

  // Direction & display info for human and AI calls
  const outgoingHuman = makeHumanCall({ viewerRole: "caller", durationSeconds: null });
  const incomingHuman = makeHumanCall({ viewerRole: "callee" });
  const sponsorAi = makeAiCall({ viewerRole: "sponsor", durationSeconds: 65 });
  const recipientAi = makeAiCall({ viewerRole: "recipient", durationSeconds: 65 });

  assert.equal(getCallDirection(outgoingHuman), "outgoing");
  assert.equal(getCallDirection(incomingHuman), "incoming");
  assert.equal(getCallDirection(sponsorAi), "outgoing");
  assert.equal(getCallDirection(recipientAi), "incoming");
  assert.equal(matchesDirectionFilter(sponsorAi, "outgoing"), true);
  assert.equal(matchesDirectionFilter(sponsorAi, "incoming"), false);

  const humanInfo = getCallDisplayInfo(outgoingHuman);
  assert.equal(humanInfo.isAi, false);
  assert.equal(humanInfo.title, "Alex");
  assert.equal(humanInfo.subtitleTag, "@alex");
  assert.equal(humanInfo.durationText, null);

  const aiInfo = getCallDisplayInfo(recipientAi);
  assert.equal(aiInfo.isAi, true);
  assert.equal(aiInfo.title, "CallBuddy AI");
  assert.match(aiInfo.secondaryContext, /@rishi/);
  assert.equal(aiInfo.durationText, "01:05");

  // Deduplication prevents repeated logical records across cursor boundaries
  const merged = mergeCallHistoryPages([outgoingHuman, sponsorAi], [sponsorAi, incomingHuman]);
  assert.equal(merged.length, 2);

  // Transcript delivery statuses: playback_submitted NEVER labelled PLAYED; cancelled_before_playback NEVER delivered
  const submittedMeta = getTranscriptTurnMeta({ deliveryStatus: "playback_submitted" });
  assert.equal(submittedMeta.shouldRenderAsDelivered, true);
  assert.notEqual(submittedMeta.label, "PLAYED");
  assert.match(submittedMeta.label, /SUBMITTED/i);

  const interruptedMeta = getTranscriptTurnMeta({
    deliveryStatus: "playback_interrupted",
    framesSent: 18,
    totalFrames: 50,
  });
  assert.equal(interruptedMeta.shouldRenderAsDelivered, true);
  assert.equal(interruptedMeta.frameProgress, "18/50 frames");

  const delivered = filterDeliveredTranscriptTurns([
    { turnId: "t1", seq: 1, speaker: "user", content: "Hi", deliveryStatus: "received" },
    {
      turnId: "t2",
      seq: 2,
      speaker: "ai",
      content: "Never spoken",
      deliveryStatus: "cancelled_before_playback",
    },
    {
      turnId: "t2b",
      seq: 3,
      speaker: "ai",
      content: "Transient state",
      deliveryStatus: "playback_started",
    },
    {
      turnId: "t2c",
      seq: 4,
      speaker: "ai",
      content: "Unknown future status",
      deliveryStatus: "unexpected_future_state",
    },
    { turnId: "t3", seq: 5, speaker: "ai", content: "Hello!", deliveryStatus: "played" },
    { turnId: "t4", seq: 6, speaker: "ai", content: "Audio cut", deliveryStatus: "playback_interrupted", framesSent: 18, totalFrames: 50 },
    { turnId: "t5", seq: 7, speaker: "ai", content: "Partial fail", deliveryStatus: "failed", framesSent: 5, totalFrames: 20 },
  ]);
  assert.equal(delivered.length, 4);
  assert.equal(delivered.some((t) => t.turnId === "t2"), false);
  assert.equal(delivered.some((t) => t.turnId === "t2b"), false);
  assert.equal(delivered.some((t) => t.turnId === "t2c"), false);

  assert.equal(isTranscriptExpiredClient({ expiresAt: null }, Date.now()), true);
  assert.equal(isTranscriptExpiredClient({ expiresAt: "2020-01-01T00:00:00.000Z" }, Date.now()), true);
  assert.equal(isTranscriptExpiredClient({ expiresAt: "2099-01-01T00:00:00.000Z" }, Date.now()), false);
});

test("History & transcript REST wrappers respect cursor limit caps, no-store, auth headers, and endpoints", async () => {
  const requests = [];
  const fakeFetch = async (url, init) => {
    requests.push({ url, method: init.method, headers: init.headers, cache: init.cache });
    return {
      ok: true,
      status: 200,
      json: async () => ({ calls: [], hasMore: false, nextCursor: null }),
    };
  };

  await fetchCallHistoryRequest({
    token: "jwt_abc",
    limit: 500,
    cursor: "cur_1",
    callerType: "ai",
    baseUrl: "http://127.0.0.1:5000",
    fetchImpl: fakeFetch,
  });
  assert.match(requests[0].url, /\/api\/calls\/history\?limit=50&callerType=ai&cursor=cur_1$/);
  assert.equal(requests[0].headers.Authorization, "Bearer jwt_abc");
  assert.equal(requests[0].cache, "no-store");

  await fetchCallDetailRequest({
    token: "jwt_abc",
    callId: "c_1",
    baseUrl: "http://127.0.0.1:5000",
    fetchImpl: fakeFetch,
  });
  assert.match(requests[1].url, /\/api\/calls\/c_1$/);
  assert.equal(requests[1].cache, "no-store");

  await fetchAiCallTranscriptRequest({
    token: "jwt_abc",
    callId: "c_1",
    baseUrl: "http://127.0.0.1:5000",
    fetchImpl: fakeFetch,
  });
  assert.match(requests[2].url, /\/api\/ai-calls\/c_1\/transcript$/);
  assert.equal(requests[2].cache, "no-store");

  await deleteAiCallTranscriptRequest({
    token: "jwt_abc",
    callId: "c_1",
    baseUrl: "http://127.0.0.1:5000",
    fetchImpl: fakeFetch,
  });
  assert.equal(requests[3].method, "DELETE");
  assert.match(requests[3].url, /\/api\/ai-calls\/c_1\/transcript$/);
  assert.equal(requests[3].cache, "no-store");
});

test("CallHistoryController handles filtering, cursor pagination, duplicate/overlapping guards, and stale responses", async () => {
  let token = "tok_u2";
  let userId = "u2";
  const deferredResponses = [];
  let historyCallsCount = 0;

  const human1 = makeHumanCall({ id: "call_h1", viewerRole: "callee", durationSeconds: null });
  const ai1 = makeAiCall({ id: "call_a1", viewerRole: "recipient", durationSeconds: 30 });
  const ai2 = makeAiCall({ id: "call_a2", viewerRole: "sponsor", durationSeconds: 15, instructions: "Check deck" });

  const ctrl = createCallHistoryController({
    getAuthToken: () => token,
    getCurrentUserId: () => userId,
    apiClient: {
      fetchCallHistory: ({ callerType, cursor, signal }) => {
        historyCallsCount += 1;
        return new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
          deferredResponses.push({ callerType, cursor, resolve, reject });
        });
      },
      fetchCallDetail: async ({ callId }) => ({
        viewerRole: "recipient",
        call: callId === "call_h1" ? human1 : ai1,
      }),
      fetchAiCallTranscript: async () => ({
        viewerRole: "recipient",
        transcript: { id: "tx1", turns: [] },
      }),
      deleteAiCallTranscript: async () => ({ deleted: true }),
    },
  });

  // 1. Open drawer starts initial load, switch rapidly to "ai" before first finishes -> stale response ignored
  const pOpen = ctrl.openDrawer();
  const pAi = ctrl.setCallerTypeFilter("ai");
  assert.equal(deferredResponses.length, 2);

  // Even if request 1 resolves late (if not aborted), controller rejects stale response by requestSeq
  deferredResponses[0].resolve({
    calls: [human1],
    hasMore: true,
    nextCursor: "cur_stale",
  });
  await pOpen;
  assert.equal(ctrl.getState().calls.length, 0);

  // Resolve AI filter page 1 with hasMore=true
  deferredResponses[1].resolve({
    calls: [ai1],
    hasMore: true,
    nextCursor: "cur_ai_2",
  });
  await pAi;
  assert.equal(ctrl.getState().callerTypeFilter, "ai");
  assert.equal(ctrl.getState().calls.length, 1);
  assert.equal(ctrl.getState().hasMore, true);

  // 2. Overlapping loadMore() calls fire only one request; duplicate row from server is deduplicated
  const pMore1 = ctrl.loadMore();
  const pMore2 = ctrl.loadMore();
  assert.equal(historyCallsCount, 3);
  deferredResponses[2].resolve({
    calls: [ai1, ai2],
    hasMore: false,
    nextCursor: null,
  });
  await Promise.all([pMore1, pMore2]);
  assert.equal(ctrl.getState().calls.length, 2);
  assert.equal(ctrl.getState().hasMore, false);

  // 3. Incoming vs outgoing direction filter
  ctrl.setDirectionFilter("incoming");
  assert.deepEqual(
    ctrl.getState().filteredCalls.map((c) => c.id),
    ["call_a1"]
  );
  ctrl.setDirectionFilter("outgoing");
  assert.deepEqual(
    ctrl.getState().filteredCalls.map((c) => c.id),
    ["call_a2"]
  );
  ctrl.setDirectionFilter("all");
  assert.equal(ctrl.getState().filteredCalls.length, 2);

  // 3b. Failed filter switch clears stale rows from previous filter
  const failedCtrl = createCallHistoryController({
    getAuthToken: () => "tok_f",
    getCurrentUserId: () => "u_f",
    apiClient: {
      fetchCallHistory: async ({ callerType }) => {
        if (callerType === "ai") {
          const err = new Error("Server busy");
          err.status = 500;
          throw err;
        }
        return { calls: [human1], hasMore: false, nextCursor: null };
      },
      fetchCallDetail: async () => ({ call: human1 }),
    },
  });
  await failedCtrl.openDrawer();
  assert.equal(failedCtrl.getState().calls.length, 1);
  await failedCtrl.setCallerTypeFilter("ai");
  assert.equal(failedCtrl.getState().callerTypeFilter, "ai");
  assert.equal(failedCtrl.getState().calls.length, 0);
  assert.match(failedCtrl.getState().listError, /Server busy/i);

  // 4. Account switch / logout & token rotation wipe all sensitive history & detail cache state immediately
  userId = "u99";
  token = "tok_u99";
  ctrl.resetForAccountChange();
  assert.equal(ctrl.getState().isOpen, false);
  assert.equal(ctrl.getState().calls.length, 0);
  assert.equal(ctrl.getState().selectedDetail, null);
  assert.equal(ctrl.getState().transcriptState.status, "idle");
});

test("CallHistoryController handles human/AI details, partial/truncated/unavailable/expired transcripts, recipient deletion, and 401 expiry", async () => {
  let detailFetches = 0;
  let deleteCalls = 0;
  let authExpiredCount = 0;
  let transcriptMode = "partial_truncated";

  const humanDetail = makeHumanCall({ id: "call_h1", viewerRole: "caller", durationSeconds: null });
  const aiDetailRecipient = makeAiCall({ id: "call_ai_rec", viewerRole: "recipient", durationSeconds: 48 });
  const aiDetailSponsor = makeAiCall({
    id: "call_ai_spon",
    viewerRole: "sponsor",
    durationSeconds: 30,
    instructions: "Remind Alex about sprint demo.",
  });

  const ctrl = createCallHistoryController({
    getAuthToken: () => "tok_user",
    getCurrentUserId: () => "u_cur",
    onAuthExpired: () => {
      authExpiredCount += 1;
    },
    apiClient: {
      fetchCallHistory: async () => ({
        calls: [humanDetail, aiDetailRecipient, aiDetailSponsor],
        hasMore: false,
        nextCursor: null,
      }),
      fetchCallDetail: async ({ callId }) => {
        detailFetches += 1;
        if (callId === "call_h1") return { viewerRole: "caller", call: humanDetail };
        if (callId === "call_ai_spon") return { viewerRole: "sponsor", call: aiDetailSponsor };
        return { viewerRole: "recipient", call: aiDetailRecipient };
      },
      fetchAiCallTranscript: async ({ callId }) => {
        if (transcriptMode === "forbidden_403") {
          const err = new Error("Forbidden");
          err.status = 403;
          err.code = "FORBIDDEN";
          throw err;
        }
        if (transcriptMode === "unavailable_404") {
          const err = new Error("AI call transcript not found.");
          err.status = 404;
          err.code = "TRANSCRIPT_NOT_FOUND";
          throw err;
        }
        if (transcriptMode === "expired") {
          return {
            viewerRole: callId === "call_ai_spon" ? "sponsor" : "recipient",
            transcript: {
              id: "tx_exp",
              callSessionId: callId,
              expiresAt: "2020-01-01T00:00:00.000Z",
              turns: [],
            },
          };
        }
        if (transcriptMode === "unauth_401") {
          const err = new Error("Token expired");
          err.status = 401;
          throw err;
        }
        return {
          viewerRole: callId === "call_ai_spon" ? "sponsor" : "recipient",
          transcript: {
            id: "tx_1",
            callSessionId: callId,
            capturePolicy: { recipientOptedIn: true, shareWithSender: true },
            persistenceState: "partial",
            truncated: true,
            expiresAt: "2099-01-01T00:00:00.000Z",
            turns: [
              { turnId: "1", seq: 1, speaker: "ai", content: "Hello!", deliveryStatus: "played" },
              {
                turnId: "2",
                seq: 2,
                speaker: "ai",
                content: "Wait before speaking",
                deliveryStatus: "cancelled_before_playback",
              },
            ],
          },
        };
      },
      deleteAiCallTranscript: async () => {
        deleteCalls += 1;
        return { deleted: true, callSessionId: "call_ai_rec" };
      },
    },
  });

  await ctrl.openDrawer();

  // Human call detail uses cached result on repeat select without redundant fetch
  await ctrl.selectCall("call_h1");
  assert.equal(detailFetches, 1);
  assert.equal(ctrl.getState().selectedDetail?.durationSeconds, null);
  assert.equal(ctrl.getState().transcriptState.status, "idle");
  await ctrl.selectCall("call_h1");
  assert.equal(detailFetches, 1);

  // Sponsor cannot open recipient delete confirmation
  await ctrl.selectCall("call_ai_spon");
  assert.equal(ctrl.getState().selectedDetail?.scheduledCall?.instructions, "Remind Alex about sprint demo.");
  assert.equal(ctrl.getState().transcriptState.status, "ready");
  assert.equal(ctrl.getState().transcriptState.transcript?.persistenceState, "partial");
  assert.equal(ctrl.getState().transcriptState.transcript?.truncated, true);
  ctrl.openDeleteConfirmation();
  assert.equal(ctrl.getState().transcriptState.confirmDeleteOpen, false);

  // Recipient sees transcript, confirms deletion, and transcript clears cleanly
  await ctrl.selectCall("call_ai_rec");
  ctrl.openDeleteConfirmation();
  assert.equal(ctrl.getState().transcriptState.confirmDeleteOpen, true);
  ctrl.cancelDeleteConfirmation();
  assert.equal(ctrl.getState().transcriptState.confirmDeleteOpen, false);
  ctrl.openDeleteConfirmation();
  await ctrl.confirmDeleteTranscript();
  assert.equal(deleteCalls, 1);
  assert.equal(ctrl.getState().transcriptState.status, "deleted");
  assert.equal(ctrl.getState().transcriptState.transcript, null);

  // Unavailable 404, 403 forbidden & expired transcript states do not break drawer, preserving viewerRole copy context only
  transcriptMode = "forbidden_403";
  await ctrl.reloadTranscript();
  assert.equal(ctrl.getState().transcriptState.status, "unavailable");
  assert.equal(ctrl.getState().transcriptState.viewerRole, "recipient");

  await ctrl.selectCall("call_ai_spon");
  assert.equal(ctrl.getState().transcriptState.status, "unavailable");
  assert.equal(ctrl.getState().transcriptState.viewerRole, "sponsor");

  transcriptMode = "unavailable_404";
  await ctrl.reloadTranscript();
  assert.equal(ctrl.getState().transcriptState.status, "unavailable");
  assert.equal(ctrl.getState().isOpen, true);

  // openCallById resets previous callerTypeFilter to "all" and loads AI call detail + transcript directly
  await ctrl.setCallerTypeFilter("human");
  transcriptMode = "partial_truncated";
  await ctrl.openCallById("call_ai_rec");
  assert.equal(ctrl.getState().isOpen, true);
  assert.equal(ctrl.getState().callerTypeFilter, "all");
  assert.equal(ctrl.getState().selectedCallId, "call_ai_rec");
  assert.equal(ctrl.getState().transcriptState.status, "ready");
  assert.equal(ctrl.getState().transcriptState.viewerRole, "recipient");

  transcriptMode = "expired";
  await ctrl.reloadTranscript();
  assert.equal(ctrl.getState().transcriptState.status, "expired");

  // 401 expiry clears sensitive state and calls onAuthExpired
  transcriptMode = "unauth_401";
  await ctrl.reloadTranscript();
  assert.equal(authExpiredCount, 1);
  assert.equal(ctrl.getState().calls.length, 0);
  assert.equal(ctrl.getState().selectedDetail, null);
});

test("CallHistoryController handles detailCache bounds, non-terminal AI schedule refresh, 404/403 detail clearing, DELETE 500/404, and openCallById 401 race", async () => {
  let activeToken = "tok_1";
  let authExpired = 0;
  let scheduleStatus = "active";
  let detailShould403 = false;
  let deleteMode = "fail_500";
  let detailFetchCalls = 0;

  const dynamicAiCall = () =>
    makeAiCall({
      id: "call_dyn",
      viewerRole: "recipient",
      durationSeconds: 12,
    });

  const ctrl = createCallHistoryController({
    getAuthToken: () => activeToken,
    getCurrentUserId: () => "u_rec",
    onAuthExpired: () => {
      authExpired += 1;
    },
    apiClient: {
      fetchCallHistory: async () => {
        if (activeToken === "tok_401_race") {
          const err = new Error("Expired");
          err.status = 401;
          throw err;
        }
        return { calls: [dynamicAiCall()], hasMore: false, nextCursor: null };
      },
      fetchCallDetail: async ({ callId }) => {
        detailFetchCalls += 1;
        if (detailShould403) {
          const err = new Error("Forbidden");
          err.status = 403;
          throw err;
        }
        const call = dynamicAiCall();
        call.id = callId;
        call.scheduledCall.status = scheduleStatus;
        return { viewerRole: "recipient", call };
      },
      fetchAiCallTranscript: async ({ callId }) => ({
        viewerRole: "recipient",
        transcript: {
          id: `tx_${callId}`,
          callSessionId: callId,
          expiresAt: "2099-01-01T00:00:00.000Z",
          persistenceState: "complete",
          turns: [{ turnId: "1", seq: 1, speaker: "ai", content: "Hi", deliveryStatus: "played" }],
        },
      }),
      deleteAiCallTranscript: async () => {
        if (deleteMode === "fail_500") {
          const err = new Error("Database error");
          err.status = 500;
          throw err;
        }
        const err = new Error("AI call transcript not found.");
        err.status = 404;
        err.code = "TRANSCRIPT_NOT_FOUND";
        throw err;
      },
    },
  });

  // Non-terminal scheduledCall.status ("active") prevents caching until schedule reaches terminal "completed"
  await ctrl.openCallById("call_dyn");
  assert.equal(detailFetchCalls, 1);
  scheduleStatus = "completed";
  await ctrl.selectCall("call_dyn");
  assert.equal(detailFetchCalls, 2);
  await ctrl.selectCall("call_dyn");
  assert.equal(detailFetchCalls, 2);

  // Failed DELETE 500 keeps transcript open and sets deleteError; subsequent 404 marks deleted cleanly
  ctrl.openDeleteConfirmation();
  await ctrl.confirmDeleteTranscript();
  assert.equal(ctrl.getState().transcriptState.status, "ready");
  assert.equal(ctrl.getState().transcriptState.deleting, false);
  assert.match(ctrl.getState().transcriptState.deleteError, /Database error/i);

  deleteMode = "not_found_404";
  await ctrl.confirmDeleteTranscript();
  assert.equal(ctrl.getState().transcriptState.status, "deleted");
  assert.equal(ctrl.getState().transcriptState.transcript, null);

  // Detail 403/404 evicts detailCache and clears selectedDetail
  detailShould403 = true;
  await ctrl.refreshSelectedDetail();
  assert.equal(ctrl.getState().selectedDetail, null);
  assert.match(ctrl.getState().detailError, /permission/i);
  detailShould403 = false;
  await ctrl.selectCall("call_dyn");
  assert.equal(detailFetchCalls, 4);

  // Token change invalidates cache & state cleanly
  activeToken = "tok_2";
  await ctrl.selectCall("call_dyn");
  assert.equal(detailFetchCalls, 5);

  // openCallById where history returns 401 wipes drawer and fires onAuthExpired once
  activeToken = "tok_401_race";
  await ctrl.openCallById("call_dyn");
  assert.equal(authExpired, 1);
  assert.equal(ctrl.getState().isOpen, false);
  assert.equal(ctrl.getState().selectedDetail, null);
});
