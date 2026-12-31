import test from "node:test";
import assert from "node:assert/strict";
import {
  ACTION_STATUS_META,
  cancelActionRequest,
  confirmActionRequest,
  createClientActionRequestId,
  fetchUserActionsRequest,
  formatActionCountdown,
  getActionStatusMeta,
  getActionStatusRequest,
  getRenderableTranscriptActions,
  isActionExpiredClient,
  mergeActionsById,
  shouldMergeSessionAction,
} from "../src/services/actionsApi.js";

test("Action status metadata, countdown, expiry detection, and merge helpers behave accurately", () => {
  const futureIso = new Date(Date.now() + 95_000).toISOString();
  const pastIso = new Date(Date.now() - 5_000).toISOString();

  const pendingAction = {
    actionId: "act_1",
    toolName: "schedule_ai_call",
    actionTitle: "Schedule AI Call",
    state: "awaiting_confirmation",
    expiresAt: futureIso,
    createdAt: "2026-12-31T01:00:00.000Z",
  };
  const expiredAction = {
    ...pendingAction,
    actionId: "act_2",
    expiresAt: pastIso,
  };
  const succeededAction = {
    actionId: "act_3",
    state: "succeeded",
    resultSummary: "Scheduled AI call to @alex.",
    createdAt: "2026-12-31T01:02:00.000Z",
  };

  assert.equal(isActionExpiredClient(pendingAction), false);
  assert.equal(isActionExpiredClient(expiredAction), true);
  assert.equal(getActionStatusMeta(pendingAction).isPending, true);
  assert.equal(getActionStatusMeta(pendingAction).label, ACTION_STATUS_META.awaiting_confirmation.label);
  assert.equal(getActionStatusMeta(expiredAction).isExpired, true);
  assert.equal(getActionStatusMeta(expiredAction).isPending, false);
  assert.equal(getActionStatusMeta(succeededAction).label, "COMPLETED");
  assert.match(formatActionCountdown(futureIso), /1m \d{2}s left/);
  assert.equal(formatActionCountdown(pastIso), "Expired");

  // Merge updates existing action in place without duplicating IDs
  const merged = mergeActionsById(
    [pendingAction, succeededAction],
    [{ ...pendingAction, state: "cancelled", failureMessage: "Cancelled by user." }],
    { order: "asc" }
  );
  assert.equal(merged.length, 2);
  assert.equal(merged.find((a) => a.actionId === "act_1")?.state, "cancelled");
  assert.match(createClientActionRequestId("confirm"), /^confirm_/);
});

test("Actions API client sends auth + idempotency headers and preserves failure/action state safely", async () => {
  const calls = [];
  let nextResp = {
    ok: true,
    status: 200,
    json: async () => ({
      items: [{ actionId: "act_100", state: "awaiting_confirmation" }],
      total: 1,
    }),
  };

  const fakeFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    return nextResp;
  };

  const listed = await fetchUserActionsRequest({
    token: "jwt_1",
    conversationId: "64b000000000000000000111",
    baseUrl: "http://127.0.0.1:5000",
    fetchImpl: fakeFetch,
  });
  assert.equal(listed.total, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].headers.Authorization, "Bearer jwt_1");

  // Confirm attaches X-Idempotency-Key and clientRequestId
  nextResp = {
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      deduplicated: false,
      action: { actionId: "act_100", state: "succeeded", resultSummary: "Renamed chat." },
    }),
  };
  const confirmed = await confirmActionRequest({
    token: "jwt_1",
    actionId: "act_100",
    clientRequestId: "confirm_abc123",
    baseUrl: "http://127.0.0.1:5000",
    fetchImpl: fakeFetch,
  });
  assert.equal(confirmed.action.state, "succeeded");
  assert.equal(calls[1].headers["X-Idempotency-Key"], "confirm_abc123");
  assert.equal(JSON.parse(calls[1].body).clientRequestId, "confirm_abc123");

  // Expired / cancelled error carries server action payload cleanly so UI transitions without lying
  nextResp = {
    ok: false,
    status: 410,
    json: async () => ({
      ok: false,
      code: "ACTION_EXPIRED",
      error: "This confirmation has expired.",
      action: { actionId: "act_100", state: "expired" },
    }),
  };
  await assert.rejects(
    confirmActionRequest({
      token: "jwt_1",
      actionId: "act_100",
      baseUrl: "http://127.0.0.1:5000",
      fetchImpl: fakeFetch,
    }),
    (err) => err.status === 410 && err.code === "ACTION_EXPIRED" && err.action?.state === "expired"
  );

  nextResp = {
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      action: { actionId: "act_101", state: "cancelled" },
    }),
  };
  const cancelled = await cancelActionRequest({
    token: "jwt_1",
    actionId: "act_101",
    reason: "User declined.",
    baseUrl: "http://127.0.0.1:5000",
    fetchImpl: fakeFetch,
  });
  assert.equal(cancelled.action.state, "cancelled");

  // Single-action status resynchronization fetch
  nextResp = {
    ok: true,
    status: 200,
    json: async () => ({
      action: { actionId: "act_100", conversationId: "sess_a", state: "awaiting_confirmation" },
    }),
  };
  const fetched = await getActionStatusRequest({
    token: "jwt_1",
    actionId: "act_100",
    baseUrl: "http://127.0.0.1:5000",
    fetchImpl: fakeFetch,
  });
  assert.equal(fetched.action.state, "awaiting_confirmation");

  // Cross-conversation guard + duplicate transcript actionId deduplication
  assert.equal(shouldMergeSessionAction({ actionId: "act_1", conversationId: "sess_a" }, "sess_a"), true);
  assert.equal(shouldMergeSessionAction({ actionId: "act_1", conversationId: "sess_b" }, "sess_a"), false);

  const actionById = new Map([
    ["act_1", { actionId: "act_1", state: "succeeded" }],
    ["act_2", { actionId: "act_2", state: "awaiting_confirmation" }],
  ]);
  const plan = getRenderableTranscriptActions(
    [
      { id: "msg_1", actionIds: ["act_1"] },
      { id: "msg_2", actionIds: ["act_1"] },
    ],
    actionById
  );
  assert.equal(plan.perMessageActions.get("msg_1")?.length, 1);
  assert.equal(plan.perMessageActions.get("msg_2")?.length, 0);
  assert.equal(plan.seenActionIds.has("act_1"), true);
  assert.equal(plan.seenActionIds.has("act_2"), false);

  // Stale non-terminal payload must NEVER overwrite an existing terminal state
  const protectedTerminal = mergeActionsById(
    [{ actionId: "act_term", state: "cancelled", failureMessage: "Cancelled.", createdAt: "2026-12-31T01:00:00.000Z" }],
    [{ actionId: "act_term", state: "awaiting_confirmation", createdAt: "2026-12-31T01:00:00.000Z" }]
  );
  assert.equal(protectedTerminal[0].state, "cancelled");
});
