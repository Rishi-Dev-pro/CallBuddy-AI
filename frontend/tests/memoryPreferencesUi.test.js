import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MEMORY_PREFERENCES,
  getMemoryPreferencesRequest,
  updateMemoryPreferencesRequest,
} from "../src/services/memoryApi.js";

test("DEFAULT_MEMORY_PREFERENCES fails closed for privacy consent toggles", () => {
  assert.deepEqual(DEFAULT_MEMORY_PREFERENCES, {
    memoryEnabled: false,
    allowAutoExtraction: true,
    allowVoiceRoomRetrieval: false,
    allowScheduledCallRetrieval: false,
  });
});

test("memoryApi requests load, persist, and preserve auth tokens and validation errors", async () => {
  const calls = [];
  const prefsState = {
    userA: { ...DEFAULT_MEMORY_PREFERENCES },
    userB: { ...DEFAULT_MEMORY_PREFERENCES },
  };

  const fetchFn = async (url, options = {}) => {
    calls.push({ url, method: options.method, auth: options.headers?.Authorization });
    const userKey = options.headers?.Authorization === "Bearer tok_a" ? "userA" : "userB";
    if (options.method === "GET") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ preferences: prefsState[userKey] }),
      };
    }
    if (options.method === "PATCH") {
      const body = JSON.parse(options.body || "{}");
      if ("unsupported" in body) {
        return {
          ok: false,
          status: 400,
          json: async () => ({ code: "INVALID_FIELD", error: "Unsupported field." }),
        };
      }
      prefsState[userKey] = { ...prefsState[userKey], ...body };
      return {
        ok: true,
        status: 200,
        json: async () => ({ preferences: prefsState[userKey] }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ error: "Not found" }) };
  };

  const initialA = await getMemoryPreferencesRequest("http://localhost:5000", "tok_a", { fetchFn });
  assert.equal(initialA.memoryEnabled, false);

  const updatedA = await updateMemoryPreferencesRequest(
    "http://localhost:5000",
    "tok_a",
    { memoryEnabled: true, allowVoiceRoomRetrieval: true },
    { fetchFn }
  );
  assert.equal(updatedA.memoryEnabled, true);
  assert.equal(updatedA.allowVoiceRoomRetrieval, true);

  // Account B remains strictly isolated with privacy defaults
  const loadedB = await getMemoryPreferencesRequest("http://localhost:5000", "tok_b", { fetchFn });
  assert.equal(loadedB.memoryEnabled, false);
  assert.equal(loadedB.allowVoiceRoomRetrieval, false);

  await assert.rejects(
    () =>
      updateMemoryPreferencesRequest(
        "http://localhost:5000",
        "tok_a",
        { unsupported: true },
        { fetchFn }
      ),
    (err) => err.status === 400 && err.code === "INVALID_FIELD"
  );

  // HTTP 200 missing/malformed preferences must fail closed instead of fabricating defaults
  await assert.rejects(
    () =>
      getMemoryPreferencesRequest("http://localhost:5000", "tok_a", {
        fetchFn: async () => ({ ok: true, status: 200, json: async () => ({}) }),
      }),
    (err) => err.code === "INVALID_RESPONSE" && err.status === 502
  );
  await assert.rejects(
    () =>
      getMemoryPreferencesRequest("http://localhost:5000", "", { fetchFn }),
    (err) => err.code === "UNAUTHENTICATED" && err.status === 401
  );
  assert.equal(calls.length, 4);
});
