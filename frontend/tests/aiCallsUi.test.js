import test from "node:test";
import assert from "node:assert/strict";
import {
  AI_SCHEDULE_STATUS_META,
  buildPreferencesPatchPayload,
  savedAiConsent,
  canCancelScheduledCall,
  cancelScheduledAiCallRequest,
  createScheduledAiCallRequest,
  detectLocalTimezone,
  getAiCallPreferencesRequest,
  getScheduledStatusMeta,
  getTimezoneOptions,
  listScheduledAiCallsRequest,
  minutesToTimeInput,
  normalizePreferenceTagList,
  searchDiscoveryTags,
  timeInputToMinutes,
  translateAiCallApiError,
  updateAiCallPreferencesRequest,
  validateScheduleFormDraft,
} from "../src/services/aiCallsApi.js";

test("Schedule form validation & truthful status badges prevent fake completion displays", () => {
  assert.equal(detectLocalTimezone().length > 0, true);
  assert.ok(getTimezoneOptions(["Europe/Paris"]).includes("Europe/Paris"));

  const valid = validateScheduleFormDraft({
    recipientTag: "@alex",
    date: "2026-12-27",
    time: "10:30",
    timezone: "Asia/Kolkata",
    instructions: "Remind Alex about tomorrow's project presentation.",
    mode: "scripted_reminder",
    category: "reminder",
  });
  assert.equal(valid.valid, true);

  const invalid = validateScheduleFormDraft({
    recipientTag: "x",
    date: "bad",
    time: "99:99",
    timezone: "IST",
    instructions: "hi",
    mode: "invalid",
    category: "invalid",
  });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.recipientTag);
  assert.ok(invalid.errors.date);
  assert.ok(invalid.errors.time);
  assert.ok(invalid.errors.timezone);
  assert.ok(invalid.errors.instructions);

  // Oversized (>2000 raw) instructions caught cleanly client-side
  const oversized = validateScheduleFormDraft({
    recipientTag: "@alex",
    date: "2026-12-27",
    time: "10:30",
    timezone: "Asia/Kolkata",
    instructions: "a".repeat(2001),
  });
  assert.equal(oversized.valid, false);
  assert.ok(oversized.errors.instructions);

  // Truthful status badges never label waiting_for_media_agent / queued / failed as COMPLETED
  for (const status of ["scheduled", "queued", "waiting_for_media_agent", "failed", "cancelled"]) {
    const meta = getScheduledStatusMeta(status);
    assert.equal(meta.label.includes("COMPLETED") && !meta.label.includes("NOT COMPLETED"), false);
  }
  assert.match(AI_SCHEDULE_STATUS_META.waiting_for_media_agent.label, /AWAITING AI MEDIA WORKER/i);
  assert.equal(canCancelScheduledCall("waiting_for_media_agent"), true);
  assert.equal(canCancelScheduledCall("completed"), false);
  assert.equal(canCancelScheduledCall("cancelled"), false);
});

test("API adapters handle discovery search, schedule create/list/cancel, AI_CALLS_DISABLED & preferences", async () => {
  const requests = [];
  let mockResponse = { ok: true, status: 200, json: async () => ({}) };

  const fakeFetch = async (url, init) => {
    requests.push({ url, method: init.method, headers: init.headers, body: init.body });
    return mockResponse;
  };

  // Search ignores short <2-char queries without firing network calls
  assert.deepEqual(await searchDiscoveryTags({ token: "t1", query: "@a", fetchImpl: fakeFetch }), []);
  assert.equal(requests.length, 0);

  mockResponse = {
    ok: true,
    status: 200,
    json: async () => ({ users: [{ id: "u2", tag: "alex", displayTag: "@alex", name: "Alex" }] }),
  };
  const found = await searchDiscoveryTags({ token: "t1", query: "@al", fetchImpl: fakeFetch });
  assert.equal(found.length, 1);
  assert.equal(found[0].displayTag, "@alex");

  // Disabled recipient surfaces human-readable opt-in error
  mockResponse = {
    ok: false,
    status: 403,
    json: async () => ({ code: "AI_CALLS_DISABLED", error: "Recipient disabled AI calls." }),
  };
  await assert.rejects(
    createScheduledAiCallRequest({
      token: "t1",
      baseUrl: "http://127.0.0.1:5000",
      payload: { recipientTag: "@alex" },
      fetchImpl: fakeFetch,
    }),
    (err) => err.code === "AI_CALLS_DISABLED" && err.message.includes("opted in")
  );
  assert.match(translateAiCallApiError({ code: "AI_CALLS_DISABLED" }), /opted in/i);

  // Successful create, list & cancel
  mockResponse = {
    ok: true,
    status: 201,
    json: async () => ({
      deduplicated: false,
      scheduledCall: { id: "c1", status: "scheduled" },
    }),
  };
  const created = await createScheduledAiCallRequest({
    token: "t1",
    baseUrl: "http://127.0.0.1:5000",
    payload: { recipientTag: "@alex", instructions: "Hello Alex." },
    fetchImpl: fakeFetch,
  });
  assert.equal(created.scheduledCall.id, "c1");

  mockResponse = {
    ok: true,
    status: 200,
    json: async () => ({
      items: [{ id: "c1", status: "waiting_for_media_agent" }],
      total: 1,
      page: 1,
      hasMore: false,
    }),
  };
  const listRes = await listScheduledAiCallsRequest({
    token: "t1",
    baseUrl: "http://127.0.0.1:5000",
    status: "waiting_for_media_agent",
    fetchImpl: fakeFetch,
  });
  assert.equal(listRes.items[0].status, "waiting_for_media_agent");

  mockResponse = {
    ok: true,
    status: 200,
    json: async () => ({ scheduledCall: { id: "c1", status: "cancelled" } }),
  };
  const cancelRes = await cancelScheduledAiCallRequest({
    token: "t1",
    baseUrl: "http://127.0.0.1:5000",
    callId: "c1",
    fetchImpl: fakeFetch,
  });
  assert.equal(cancelRes.scheduledCall.status, "cancelled");

  // Preferences GET/PATCH and time conversions
  assert.equal(minutesToTimeInput(22 * 60 + 30), "22:30");
  assert.equal(timeInputToMinutes("07:15"), 7 * 60 + 15);
  assert.equal(timeInputToMinutes("99:00"), null);

  mockResponse = {
    ok: true,
    status: 200,
    json: async () => ({ preferences: { aiCallsEnabled: false, permissionMode: "anyone" } }),
  };
  const prefGet = await getAiCallPreferencesRequest({
    token: "t1",
    baseUrl: "http://127.0.0.1:5000",
    fetchImpl: fakeFetch,
  });
  assert.equal(prefGet.preferences.aiCallsEnabled, false);

  mockResponse = {
    ok: true,
    status: 200,
    json: async () => ({ preferences: { aiCallsEnabled: true, maxCallsPerDay: 5 } }),
  };
  const prefPatch = await updateAiCallPreferencesRequest({
    token: "t1",
    baseUrl: "http://127.0.0.1:5000",
    updates: { aiCallsEnabled: true, maxCallsPerDay: 5 },
    fetchImpl: fakeFetch,
  });
  assert.equal(prefPatch.preferences.aiCallsEnabled, true);
  assert.equal(prefPatch.preferences.maxCallsPerDay, 5);

  // Preferences draft payload normalization & disabled/enabled state mapping
  assert.deepEqual(normalizePreferenceTagList(["Rishi", "@rishi", "@alex", "invalid tag!"]), [
    "@rishi",
    "@alex",
  ]);
  const disabledPatch = buildPreferencesPatchPayload({
    aiCallsEnabled: false,
    permissionMode: "disabled",
    timezone: "Asia/Kolkata",
    maxCallsPerDay: 99,
    allowedCategories: ["reminder"],
    allowedSenderTags: ["@alex", "@alex"],
    blockedSenderTags: ["spamer_1"],
    quietHoursEnabled: true,
    quietHoursStartTime: "22:30",
    quietHoursEndTime: "07:15",
  });
  assert.equal(disabledPatch.aiCallsEnabled, false);
  const staleDraft = { aiCallsEnabled: false, inAppNotificationsEnabled: true, recordTranscript: true, shareTranscriptWithSender: true };
  const saved = buildPreferencesPatchPayload(staleDraft);
  assert.deepEqual(buildPreferencesPatchPayload({ ...staleDraft, aiCallsEnabled: true }, saved), { aiCallsEnabled: true });
  assert.equal("aiCallsEnabled" in buildPreferencesPatchPayload({ recordSummary: true }), false);
  assert.equal("aiCallsEnabled" in buildPreferencesPatchPayload({ aiCallsEnabled: "false" }), false);
  assert.equal(buildPreferencesPatchPayload({ aiCallsEnabled: true }).aiCallsEnabled, true);
  assert.equal(disabledPatch.permissionMode, "disabled");
  assert.equal(disabledPatch.maxCallsPerDay, 20);
  assert.equal(disabledPatch.recordTranscript, false);
  assert.equal(disabledPatch.shareTranscriptWithSender, false);
  assert.equal(disabledPatch.quietHours.startMinute, 22 * 60 + 30);
  assert.equal(disabledPatch.quietHours.endMinute, 7 * 60 + 15);
  assert.deepEqual(disabledPatch.allowedSenderTags, ["@alex"]);
  assert.deepEqual(disabledPatch.blockedSenderTags, ["@spamer_1"]);

  // Independent H2 transcript consent toggles: enabling one never enables the other
  const recordOnlyPatch = buildPreferencesPatchPayload({
    recordTranscript: true,
    shareTranscriptWithSender: false,
  });
  assert.equal(recordOnlyPatch.recordTranscript, true);
  assert.equal(recordOnlyPatch.shareTranscriptWithSender, false);

  const shareOnlyPatch = buildPreferencesPatchPayload({
    recordTranscript: false,
    shareTranscriptWithSender: true,
    inAppNotificationsEnabled: false,
  });
  assert.equal(shareOnlyPatch.recordTranscript, false);
  assert.equal(shareOnlyPatch.shareTranscriptWithSender, true);
  assert.equal(shareOnlyPatch.inAppNotificationsEnabled, false);

  // Failed preference PATCH surfaces error cleanly without returning fake updated preferences
  mockResponse = {
    ok: false,
    status: 500,
    json: async () => ({ code: "PREFS_UNAVAILABLE", error: "Could not update AI call preferences." }),
  };
  await assert.rejects(
    updateAiCallPreferencesRequest({
      token: "t1",
      baseUrl: "http://127.0.0.1:5000",
      updates: { recordTranscript: true },
      fetchImpl: fakeFetch,
    }),
    (err) => err.status === 500 && /Could not update/i.test(err.message)
  );
});

test("AI consent requires a saved confirmation and never implies alerts or a stale re-opt-in", () => {
  assert.throws(() => savedAiConsent(null), /unavailable/);
  assert.equal(savedAiConsent({ aiCallsEnabled: false }).aiCallsEnabled, false);
  assert.equal(savedAiConsent({ aiCallsEnabled: true }).aiCallsEnabled, false);
  const saved = { aiCallsEnabled: true, optInConfirmedAt: "2025-01-01T00:00:00Z", inAppNotificationsEnabled: false };
  assert.deepEqual(savedAiConsent(saved), { aiCallsEnabled: true, inAppNotificationsEnabled: false });
  assert.equal(savedAiConsent({ ...saved, aiCallsEnabled: false }).aiCallsEnabled, false);
  const patch = buildPreferencesPatchPayload({ ...saved, maxCallsPerDay: 5 }, saved);
  const remote = { ...saved, aiCallsEnabled: false, optInConfirmedAt: null };
  assert.equal(savedAiConsent({ ...remote, ...patch }).aiCallsEnabled, false);
  assert.equal("optInConfirmedAt" in patch, false);
});
