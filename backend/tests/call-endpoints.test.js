const test = require("node:test");
const assert = require("node:assert/strict");
const { bindEndpoints, ownsEndpoint, endpointsLive, reconnectEndpoint } = require("../services/callEndpoints");

test("human leases require both exact endpoints and fence reconnect races until media returns", async () => {
  const socket = (id, userId = "bob", deviceId = "phone") => ({ id, data: { userId, deviceId } });
  const caller = socket("a", "alice", "web");
  const winner = socket("b");
  const sibling = socket("c", "bob", "tablet");
  const endpoints = bindEndpoints({
    callerId: "alice", callerDeviceId: "web", calleeId: "bob", calleeDeviceId: "phone",
  }, { socket: caller, recoveryKey: "caller" }, winner);
  const meta = { endpoints, leaseUntil: 100 };
  const key = endpoints.callee.key;
  assert.equal(ownsEndpoint(meta, sibling, 1), false);
  assert.equal(endpointsLive(meta, 1), false);
  meta.mediaEstablished = true;
  sibling.disconnected = true;
  assert.equal(endpointsLive(meta, 1), true);
  sibling.disconnected = false;
  assert.equal(reconnectEndpoint(meta, socket("dup"), key, true, 1), null);
  winner.disconnected = true;
  assert.equal(endpointsLive(meta, 2), false);
  assert.equal(reconnectEndpoint(meta, sibling, key, true, 2), null);
  assert.equal(reconnectEndpoint(meta, socket("bad", "eve"), key, true, 2), null);
  const replacement = socket("new");
  const results = await Promise.all([replacement, socket("race")].map(async s =>
    reconnectEndpoint(meta, s, key, true, 3)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(results[0].mediaRequired, true);
  assert.equal(endpointsLive(meta, 3), false);
  assert.equal(ownsEndpoint(meta, replacement, 3), true);
  endpoints.callee.recovering = false;
  assert.equal(endpointsLive(meta, 4), true);
  replacement.disconnected = true;
  assert.equal(reconnectEndpoint(meta, socket("stale"), key, true, 5), null);
  assert.equal(reconnectEndpoint(meta, socket("late"), results[0].recoveryKey, true, 100), null);
  assert.equal(reconnectEndpoint(null, socket("ended"), results[0].recoveryKey, true, 5), null);
});
