process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_jwt_secret_for_device_presence_32!";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const jwt = require("jsonwebtoken");

const Device = require("../models/Device");
const {
  app,
  io,
  createToken,
  createRoomToken,
  JWT_SECRET,
  getSafeDevice,
  presenceRegistry,
  socketAuthMiddleware,
  handleSocketConnection,
  sweepStalePresenceSockets,
} = require("../server");
const {
  DEVICE_PLATFORMS,
  isValidDeviceId,
  validateDeviceRegistration,
  registerUserDevice,
} = require("../services/devices");
const { createPresenceRegistry } = require("../services/presenceRegistry");

async function withServer(fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function stubMethods(target, overrides) {
  const originals = {};
  for (const [key, fn] of Object.entries(overrides)) {
    originals[key] = target[key];
    target[key] = fn;
  }
  return () => {
    for (const [key, fn] of Object.entries(originals)) {
      target[key] = fn;
    }
  };
}

function createFakeSocket({ id, token = null, roomToken = null, deviceId = undefined } = {}) {
  const handlers = new Map();
  const emitted = [];
  const joinedRooms = new Set();

  return {
    id,
    handshake: {
      auth: {
        ...(token ? { token } : {}),
        ...(roomToken ? { roomToken } : {}),
        ...(deviceId !== undefined ? { deviceId } : {}),
      },
      headers: {},
    },
    data: {},
    rooms: joinedRooms,
    disconnected: false,
    emitted,
    join(room) {
      joinedRooms.add(room);
    },
    on(event, fn) {
      handlers.set(event, fn);
    },
    emit(event, payload) {
      emitted.push({ event, payload });
    },
    trigger(event, ...args) {
      const fn = handlers.get(event);
      if (fn) return fn(...args);
      return undefined;
    },
  };
}

test("Device schema, validation helpers, and safe serialization", async (t) => {
  await t.test("Device schema defines deviceId unique index and platform enum", () => {
    const deviceIdPath = Device.schema.path("deviceId");
    const platformPath = Device.schema.path("platform");
    assert.equal(deviceIdPath.options.unique, true);
    assert.deepEqual(platformPath.options.enum, DEVICE_PLATFORMS);

    const indexes = Device.schema.indexes();
    assert.ok(
      indexes.some(([fields]) => fields.userId === 1 && fields.isActive === 1),
      "Device schema must index { userId: 1, isActive: 1 }"
    );
  });

  await t.test("validateDeviceRegistration accepts valid platforms & sanitizes metadata", () => {
    for (const platform of ["web", "WINDOWS", "Android", "test"]) {
      const res = validateDeviceRegistration(
        {
          deviceId: `dev-${platform.toLowerCase()}-001`,
          platform,
          deviceName: "  Workstation  ",
          appVersion: "1.2.0",
        },
        "Mozilla/5.0\r\nCustomAgent"
      );
      assert.equal(res.valid, true);
      assert.equal(res.value.platform, platform.toLowerCase());
      assert.equal(res.value.deviceName, "Workstation");
      assert.equal(res.value.metadata.userAgent, "Mozilla/5.0 CustomAgent");
      assert.equal(res.value.metadata.appVersion, "1.2.0");
    }
  });

  await t.test("validateDeviceRegistration rejects invalid platforms, invalid IDs, and reserved web_default prefix", () => {
    assert.equal(isValidDeviceId("web_default:507f1f77bcf86cd799439011"), false);

    for (const bad of [
      null,
      [],
      {},
      { deviceId: "short", platform: "web" },
      { deviceId: "a".repeat(129), platform: "web" },
      { deviceId: "bad$device!id", platform: "web" },
      { deviceId: "web_default:victim", platform: "web" },
      { deviceId: "valid_device_1", platform: "ios" },
      { deviceId: "valid_device_1", platform: "smartfridge" },
      { deviceId: "valid_device_1", platform: "web", deviceName: "bad\u0007name" },
      { deviceId: "valid_device_1", platform: "web", deviceName: "x".repeat(65) },
    ]) {
      const res = validateDeviceRegistration(bad);
      assert.equal(res.valid, false, `Expected payload ${JSON.stringify(bad)} to be rejected`);
    }
  });

  await t.test("getSafeDevice exposes public device fields only and hides sensitive metadata", () => {
    const now = new Date();
    const safe = getSafeDevice({
      _id: "507f1f77bcf86cd799439088",
      deviceId: "dev-win-12345",
      userId: "507f1f77bcf86cd799439011",
      platform: "windows",
      deviceName: "Rishi Laptop",
      isActive: true,
      lastSeenAt: now,
      createdAt: now,
      metadata: {
        userAgent: "SecretInternalUA/1.0",
        appVersion: "0.1.0",
      },
      __v: 0,
    });

    assert.deepEqual(
      Object.keys(safe).sort(),
      ["deviceId", "deviceName", "id", "isActive", "lastSeenAt", "platform", "registeredAt", "userId"]
    );
    assert.equal(safe.metadata, undefined);
    assert.equal(safe.userAgent, undefined);
    assert.equal(safe.__v, undefined);
  });
});

test("POST /api/devices/register API security, ownership, duplicates, and rate limits", async (t) => {
  const userA = "507f1f77bcf86cd799439011";
  const userB = "507f1f77bcf86cd799439022";
  const tokenA = createToken(userA);
  const tokenB = createToken(userB);

  await t.test("rejects unauthenticated, forged, expired, roomToken, and invalid-userId tokens", async () => {
    const expired = jwt.sign({ userId: userA }, JWT_SECRET, { expiresIn: "-5s" });
    const forged = jwt.sign({ userId: userA }, "wrong_secret_abc");
    const guestRoomToken = createRoomToken({
      participantId: "part_guest",
      roomId: "507f1f77bcf86cd799439055",
    });
    const invalidUserIdToken = createToken("not-an-object-id");

    await withServer(async (baseUrl) => {
      for (const headers of [
        {},
        { Authorization: `Bearer ${expired}` },
        { Authorization: `Bearer ${forged}` },
        { Authorization: `Bearer ${guestRoomToken}` },
        { Authorization: `Bearer ${invalidUserIdToken}` },
      ]) {
        const res = await fetch(`${baseUrl}/api/devices/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({ deviceId: "dev_valid_123", platform: "web" }),
        });
        assert.equal(res.status, 401);
      }
    });
  });

  await t.test("registers new device (201) and handles same-user repeat registration idempotently (200)", async () => {
    const stored = new Map();
    const restore = stubMethods(Device, {
      findOne: async ({ deviceId }) => stored.get(deviceId) || null,
      create: async (doc) => {
        const record = {
          _id: "507f1f77bcf86cd799439071",
          ...doc,
          createdAt: new Date(),
          async save() {
            stored.set(this.deviceId, this);
            return this;
          },
        };
        stored.set(doc.deviceId, record);
        return record;
      },
    });

    try {
      await withServer(async (baseUrl) => {
        const createRes = await fetch(`${baseUrl}/api/devices/register`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenA}`,
          },
          body: JSON.stringify({
            deviceId: "win-device-001",
            platform: "windows",
            deviceName: "Rishi Laptop",
          }),
        });
        const createData = await createRes.json();
        assert.equal(createRes.status, 201);
        assert.equal(createData.device.deviceId, "win-device-001");
        assert.equal(createData.device.userId, userA);
        assert.equal(createData.device.platform, "windows");
        assert.equal(createData.device.deviceName, "Rishi Laptop");
        assert.equal(createData.device.isActive, true);

        const repeatRes = await fetch(`${baseUrl}/api/devices/register`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenA}`,
          },
          body: JSON.stringify({
            deviceId: "win-device-001",
            platform: "windows",
            deviceName: "Rishi Laptop Pro",
          }),
        });
        const repeatData = await repeatRes.json();
        assert.equal(repeatRes.status, 200);
        assert.equal(repeatData.device.deviceName, "Rishi Laptop Pro");
      });
    } finally {
      restore();
    }
  });

  await t.test("blocks cross-account deviceId ownership hijack (409) in both pre-check and E11000 race", async () => {
    const ownedRecord = {
      _id: "507f1f77bcf86cd799439072",
      deviceId: "shared_victim_device",
      userId: userA,
      platform: "android",
    };

    const restorePrecheck = stubMethods(Device, {
      findOne: async ({ deviceId }) =>
        deviceId === "shared_victim_device" ? ownedRecord : null,
    });

    try {
      await withServer(async (baseUrl) => {
        const hijackRes = await fetch(`${baseUrl}/api/devices/register`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenB}`,
          },
          body: JSON.stringify({
            deviceId: "shared_victim_device",
            platform: "android",
            userId: userB,
          }),
        });
        assert.equal(hijackRes.status, 409);
      });
    } finally {
      restorePrecheck();
    }

    // E11000 concurrent race simulation
    let findCalls = 0;
    const restoreRace = stubMethods(Device, {
      findOne: async () => {
        findCalls += 1;
        return findCalls === 1 ? null : ownedRecord;
      },
      create: async () => {
        throw Object.assign(new Error("E11000 duplicate key error index: deviceId_1"), {
          code: 11000,
          keyPattern: { deviceId: 1 },
        });
      },
    });

    try {
      await assert.rejects(
        () =>
          registerUserDevice({
            userId: userB,
            deviceId: "shared_victim_device",
            platform: "android",
            deviceName: "Attacker Phone",
            metadata: {},
          }),
        (err) => err.statusCode === 409 && err.code === "DEVICE_OWNERSHIP_CONFLICT"
      );
    } finally {
      restoreRace();
    }
  });

  await t.test("rejects invalid payloads and enforces per-user registration rate limit (429 after 20 requests)", async () => {
    const rateUser = "507f1f77bcf86cd799439066";
    const rateToken = createToken(rateUser);
    const restore = stubMethods(Device, {
      findOne: async () => null,
      create: async (doc) => ({
        _id: "507f1f77bcf86cd799439073",
        ...doc,
        createdAt: new Date(),
      }),
    });

    try {
      await withServer(async (baseUrl) => {
        const badPlatform = await fetch(`${baseUrl}/api/devices/register`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${rateToken}`,
          },
          body: JSON.stringify({ deviceId: "valid_dev_123", platform: "symbian" }),
        });
        assert.equal(badPlatform.status, 400);

        const badId = await fetch(`${baseUrl}/api/devices/register`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${rateToken}`,
          },
          body: JSON.stringify({ deviceId: "x", platform: "web" }),
        });
        assert.equal(badId.status, 400);

        // First 20 total requests (2 invalid + 18 valid = 20) hit the limit at 21st
        for (let i = 0; i < 18; i += 1) {
          const okRes = await fetch(`${baseUrl}/api/devices/register`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${rateToken}`,
            },
            body: JSON.stringify({ deviceId: `rate_dev_${i}_001`, platform: "web" }),
          });
          assert.equal(okRes.status, 201);
        }

        const limited = await fetch(`${baseUrl}/api/devices/register`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${rateToken}`,
          },
          body: JSON.stringify({ deviceId: "rate_dev_overflow", platform: "web" }),
        });
        assert.equal(limited.status, 429);
      });
    } finally {
      restore();
    }
  });
});

test("PresenceRegistry multi-device lifecycle, race guards, and restart semantics", async (t) => {
  const userId = "507f1f77bcf86cd799439011";

  await t.test("single connect marks online, disconnect marks offline", () => {
    const reg = createPresenceRegistry();
    assert.equal(reg.getUserPresence(userId).status, "offline");

    const onRes = reg.registerConnection({
      userId,
      deviceId: "win_laptop",
      platform: "windows",
      socketId: "sock_1",
    });
    assert.equal(onRes.status, "online");
    assert.equal(onRes.transitioned, true);
    assert.equal(onRes.activeDeviceCount, 1);

    const offRes = reg.unregisterConnection("sock_1", onRes.connectionSeq);
    assert.equal(offRes.status, "offline");
    assert.equal(offRes.transitioned, true);
    assert.equal(reg.getUserPresence(userId).status, "offline");
  });

  await t.test("multiple devices keep user online until last device disconnects", () => {
    const reg = createPresenceRegistry();
    const win = reg.registerConnection({
      userId,
      deviceId: "win_laptop",
      platform: "windows",
      socketId: "sock_win",
    });
    const android = reg.registerConnection({
      userId,
      deviceId: "android_phone",
      platform: "android",
      socketId: "sock_android",
    });

    assert.equal(win.transitioned, true);
    assert.equal(android.transitioned, false);
    assert.equal(reg.getUserPresence(userId).activeDeviceCount, 2);

    const winLeave = reg.unregisterConnection("sock_win", win.connectionSeq);
    assert.equal(winLeave.status, "online");
    assert.equal(winLeave.transitioned, false);
    assert.equal(reg.getUserPresence(userId).status, "online");
    assert.equal(reg.getUserPresence(userId).activeDeviceCount, 1);

    const androidLeave = reg.unregisterConnection("sock_android", android.connectionSeq);
    assert.equal(androidLeave.status, "offline");
    assert.equal(androidLeave.transitioned, true);
    assert.equal(reg.getUserPresence(userId).status, "offline");
  });

  await t.test("old socket disconnect cannot override newer connection state (generation & reconnect safe)", () => {
    const reg = createPresenceRegistry();

    const first = reg.registerConnection({
      userId,
      deviceId: "web_browser",
      platform: "web",
      socketId: "sock_old",
    });
    const second = reg.registerConnection({
      userId,
      deviceId: "web_browser",
      platform: "web",
      socketId: "sock_new",
    });

    assert.equal(reg.getUserPresence(userId).activeSocketCount, 2);

    // Late disconnect of old socket leaves new tab/reconnect socket online
    const lateOldDrop = reg.unregisterConnection("sock_old", first.connectionSeq);
    assert.equal(lateOldDrop.status, "online");
    assert.equal(lateOldDrop.transitioned, false);
    assert.equal(reg.getUserPresence(userId).status, "online");

    // Stale sequence cleanup against sock_new is ignored
    const staleSeqResult = reg.unregisterConnection("sock_new", first.connectionSeq);
    assert.equal(staleSeqResult, null);
    assert.equal(reg.getUserPresence(userId).status, "online");

    // Duplicate registration on same socket is idempotent; disconnecting closes cleanly
    const dup = reg.registerConnection({
      userId,
      deviceId: "web_browser",
      platform: "web",
      socketId: "sock_new",
    });
    assert.equal(dup.transitioned, false);
    assert.equal(reg.getUserPresence(userId).activeSocketCount, 1);

    const finalDrop = reg.unregisterConnection("sock_new", second.connectionSeq);
    assert.equal(finalDrop.transitioned, true);
    assert.equal(finalDrop.status, "offline");
  });

  await t.test("reconnecting restores presence cleanly, and switching default web to registered device does not flicker offline", () => {
    const reg = createPresenceRegistry();

    // Reconnect after full disconnect
    const s1 = reg.registerConnection({ userId, deviceId: "android_1", platform: "android", socketId: "s1" });
    reg.unregisterConnection("s1", s1.connectionSeq);
    assert.equal(reg.getUserPresence(userId).status, "offline");

    const s2 = reg.registerConnection({ userId, deviceId: "android_1", platform: "android", socketId: "s2" });
    assert.equal(s2.transitioned, true);
    assert.equal(s2.status, "online");

    // Switching s2 from default web device to registered device does not falsely emit transitioned=true
    const regDefault = createPresenceRegistry();
    regDefault.registerConnection({ userId, deviceId: null, platform: "web", socketId: "s_tab" });
    const rebound = regDefault.registerConnection({
      userId,
      deviceId: "registered_web_1",
      platform: "web",
      socketId: "s_tab",
    });
    assert.equal(rebound.transitioned, false);
    assert.equal(rebound.activeDeviceCount, 1);
    assert.equal(regDefault.getUserPresence(userId).devices[0].deviceId, "registered_web_1");
  });

  await t.test("server restart starts empty (stale DB registrations stay offline) & pruneStaleSockets removes dead handles", () => {
    const freshRegistryAfterRestart = createPresenceRegistry();
    assert.equal(freshRegistryAfterRestart.getOnlineUserCount(), 0);
    assert.equal(freshRegistryAfterRestart.getUserPresence(userId).status, "offline");

    freshRegistryAfterRestart.registerConnection({
      userId,
      deviceId: "win_1",
      platform: "windows",
      socketId: "dead_socket_1",
    });
    const transitions = freshRegistryAfterRestart.pruneStaleSockets(() => false);
    assert.equal(transitions.length, 1);
    assert.equal(transitions[0].status, "offline");
    assert.equal(freshRegistryAfterRestart.getUserPresence(userId).status, "offline");
  });
});

test("Socket.IO middleware & presence handlers enforce device ownership and guest isolation", async (t) => {
  const aliceId = "507f1f77bcf86cd799439011";
  const bobId = "507f1f77bcf86cd799439022";
  const aliceToken = createToken(aliceId);
  const bobToken = createToken(bobId);
  const guestRoomToken = createRoomToken({
    participantId: "part_guest_1",
    roomId: "507f1f77bcf86cd799439055",
    role: "guest",
  });

  async function runIoMiddlewares(socket) {
    await new Promise((resolve, reject) => {
      socketAuthMiddleware(socket, (err) => (err ? reject(err) : resolve()));
    });
  }

  await t.test("io.use allows backward-compatible user & guest sockets without deviceId while rejecting cross-user, inactive, or guest deviceId spoofing", async () => {
    const restore = stubMethods(Device, {
      findOne: async ({ deviceId }) => {
        if (deviceId === "alice_win_1") {
          return {
            _id: "507f1f77bcf86cd799439091",
            deviceId: "alice_win_1",
            userId: aliceId,
            platform: "windows",
            isActive: true,
          };
        }
        if (deviceId === "alice_inactive_1") {
          return {
            _id: "507f1f77bcf86cd799439092",
            deviceId: "alice_inactive_1",
            userId: aliceId,
            platform: "web",
            isActive: false,
          };
        }
        return null;
      },
    });

    try {
      // Guest Voice Room socket without deviceId succeeds as before
      const guestSock = createFakeSocket({ id: "sock_guest", roomToken: guestRoomToken });
      await runIoMiddlewares(guestSock);
      assert.equal(guestSock.data.isGuest, true);
      assert.equal(guestSock.data.deviceId, null);

      // Authenticated user socket without deviceId succeeds (backward compatible)
      const compatUserSock = createFakeSocket({ id: "sock_alice_compat", token: aliceToken });
      await runIoMiddlewares(compatUserSock);
      assert.equal(compatUserSock.data.userId, aliceId);

      // Authenticated user socket with own active registered deviceId binds cleanly
      const aliceDevSock = createFakeSocket({
        id: "sock_alice_dev",
        token: aliceToken,
        deviceId: "alice_win_1",
      });
      await runIoMiddlewares(aliceDevSock);
      assert.equal(aliceDevSock.data.deviceId, "alice_win_1");
      assert.equal(aliceDevSock.data.devicePlatform, "windows");

      // Inactive device (isActive: false) is rejected
      const inactiveDevSock = createFakeSocket({
        id: "sock_alice_inactive",
        token: aliceToken,
        deviceId: "alice_inactive_1",
      });
      await assert.rejects(() => runIoMiddlewares(inactiveDevSock), /not registered/i);

      // Guest room-token attempting to supply Alice's deviceId is rejected
      const guestSpoof = createFakeSocket({
        id: "sock_guest_spoof",
        roomToken: guestRoomToken,
        deviceId: "alice_win_1",
      });
      await assert.rejects(() => runIoMiddlewares(guestSpoof), /Authenticated user account/i);

      // Bob attempting to supply Alice's deviceId is rejected
      const bobSpoof = createFakeSocket({
        id: "sock_bob_spoof",
        token: bobToken,
        deviceId: "alice_win_1",
      });
      await assert.rejects(() => runIoMiddlewares(bobSpoof), /another account/i);

      // Unregistered deviceId is rejected
      const unregDev = createFakeSocket({
        id: "sock_unreg",
        token: aliceToken,
        deviceId: "unknown_device_999",
      });
      await assert.rejects(() => runIoMiddlewares(unregDev), /not registered/i);
    } finally {
      restore();
    }
  });

  await t.test("handleSocketConnection isolates guests, tracks multi-device transitions, and enforces presence:register & disconnect races", async () => {
    presenceRegistry.clear();
    const roomEmissions = [];
    let pendingLookupResolve = null;

    const restoreDevice = stubMethods(Device, {
      findOne: async ({ deviceId }) => {
        if (deviceId === "alice_win_1") {
          return {
            _id: "507f1f77bcf86cd799439091",
            deviceId: "alice_win_1",
            userId: aliceId,
            platform: "windows",
            isActive: true,
          };
        }
        if (deviceId === "alice_android_1") {
          return {
            _id: "507f1f77bcf86cd799439092",
            deviceId: "alice_android_1",
            userId: aliceId,
            platform: "android",
            isActive: true,
          };
        }
        if (deviceId === "alice_inactive_1") {
          return {
            _id: "507f1f77bcf86cd799439093",
            deviceId: "alice_inactive_1",
            userId: aliceId,
            platform: "web",
            isActive: false,
          };
        }
        if (deviceId === "alice_delayed_race") {
          return new Promise((resolve) => {
            pendingLookupResolve = () =>
              resolve({
                _id: "507f1f77bcf86cd799439094",
                deviceId: "alice_delayed_race",
                userId: aliceId,
                platform: "web",
                isActive: true,
              });
          });
        }
        return null;
      },
      updateOne: async () => ({ acknowledged: true }),
    });

    const restoreIo = stubMethods(io, {
      to: (room) => ({
        emit(event, payload) {
          roomEmissions.push({ room, event, payload });
        },
      }),
    });

    try {
      // 1. Guest socket is excluded from presence rooms, events, and presenceRegistry
      const guestSock = createFakeSocket({ id: "handler_guest", roomToken: guestRoomToken });
      await runIoMiddlewares(guestSock);
      handleSocketConnection(guestSock);
      assert.equal(guestSock.rooms.has("presence:authenticated"), false);
      assert.equal(guestSock.emitted.length, 0);
      assert.equal(presenceRegistry.getOnlineUserCount(), 0);

      const guestAck = await new Promise((resolve) =>
        guestSock.trigger("presence:register", { deviceId: "alice_win_1" }, resolve)
      );
      assert.equal(guestAck.ok, false);
      assert.match(guestAck.error, /Authentication required/i);

      // 2. Authenticated socket connects via web_default and rebinds cleanly via presence:register
      const aliceSock1 = createFakeSocket({ id: "handler_alice_1", token: aliceToken });
      await runIoMiddlewares(aliceSock1);
      handleSocketConnection(aliceSock1);

      assert.equal(aliceSock1.rooms.has(`user:${aliceId}`), true);
      assert.equal(aliceSock1.rooms.has("presence:authenticated"), true);
      assert.equal(aliceSock1.emitted[0].event, "presence:state");
      assert.equal(aliceSock1.emitted[0].payload.status, "online");
      assert.equal(roomEmissions.length, 1);
      assert.deepEqual(
        { room: roomEmissions[0].room, event: roomEmissions[0].event, status: roomEmissions[0].payload.status },
        { room: "presence:authenticated", event: "presence:updated", status: "online" }
      );

      // Invalid/inactive/cross-user presence:register checks
      const inactiveAck = await new Promise((resolve) =>
        aliceSock1.trigger("presence:register", { deviceId: "alice_inactive_1" }, resolve)
      );
      assert.equal(inactiveAck.ok, false);

      const bobSock = createFakeSocket({ id: "handler_bob_1", token: bobToken });
      await runIoMiddlewares(bobSock);
      handleSocketConnection(bobSock);
      const bobHijackAck = await new Promise((resolve) =>
        bobSock.trigger("presence:register", { deviceId: "alice_win_1" }, resolve)
      );
      assert.equal(bobHijackAck.ok, false);
      assert.match(bobHijackAck.error, /another account/i);

      // Rebinding Alice from web_default to alice_win_1 causes zero extra online/offline broadcast
      const emissionsBeforeRebind = roomEmissions.length;
      const rebindAck = await new Promise((resolve) =>
        aliceSock1.trigger("presence:register", { deviceId: "alice_win_1" }, resolve)
      );
      assert.equal(rebindAck.ok, true);
      assert.equal(rebindAck.deviceId, "alice_win_1");
      assert.equal(rebindAck.activeDeviceCount, 1);
      assert.equal(roomEmissions.length, emissionsBeforeRebind);

      // 3. Second device connects -> disconnecting first leaves Alice online; disconnecting second marks offline
      const aliceSock2 = createFakeSocket({
        id: "handler_alice_2",
        token: aliceToken,
        deviceId: "alice_android_1",
      });
      await runIoMiddlewares(aliceSock2);
      handleSocketConnection(aliceSock2);
      assert.equal(presenceRegistry.getUserPresence(aliceId).activeDeviceCount, 2);

      aliceSock1.disconnected = true;
      aliceSock1.trigger("disconnect");
      assert.equal(presenceRegistry.getUserPresence(aliceId).status, "online");
      assert.equal(
        roomEmissions.some((e) => e.payload.userId === aliceId && e.payload.status === "offline"),
        false
      );

      aliceSock2.disconnected = true;
      aliceSock2.trigger("disconnect");
      assert.equal(presenceRegistry.getUserPresence(aliceId).status, "offline");
      assert.equal(
        roomEmissions.some((e) => e.payload.userId === aliceId && e.payload.status === "offline"),
        true
      );

      // 4. Async disconnect race during presence:register does NOT resurrect disconnected socket as online
      const raceSock = createFakeSocket({ id: "handler_race_1", token: aliceToken });
      await runIoMiddlewares(raceSock);
      handleSocketConnection(raceSock);
      assert.equal(presenceRegistry.getUserPresence(aliceId).status, "online");

      const racePromise = new Promise((resolve) =>
        raceSock.trigger("presence:register", { deviceId: "alice_delayed_race" }, resolve)
      );
      // Disconnect mid-DB lookup
      raceSock.disconnected = true;
      raceSock.trigger("disconnect");
      assert.equal(presenceRegistry.getUserPresence(aliceId).status, "offline");

      pendingLookupResolve();
      const raceAck = await racePromise;
      assert.equal(raceAck.ok, false);
      assert.match(raceAck.error, /disconnected/i);
      assert.equal(
        presenceRegistry.getUserPresence(aliceId).status,
        "offline",
        "Socket disconnected mid-register must NEVER appear falsely online"
      );

      // 5. sweepStalePresenceSockets clears orphaned sockets (Bob) and broadcasts offline
      const swept = sweepStalePresenceSockets();
      assert.equal(swept.length, 1);
      assert.equal(swept[0].userId, bobId);
      assert.equal(presenceRegistry.getUserPresence(bobId).status, "offline");
      assert.equal(
        roomEmissions.some((e) => e.payload.userId === bobId && e.payload.status === "offline"),
        true
      );
    } finally {
      presenceRegistry.clear();
      restoreIo();
      restoreDevice();
    }
  });
});
