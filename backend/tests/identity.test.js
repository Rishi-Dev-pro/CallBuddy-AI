process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_jwt_secret_for_identity_suite_32chars!";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const bcrypt = require("bcryptjs");

const User = require("../models/User");
const Session = require("../models/Session");
const AiCallPreferences = require("../models/AiCallPreferences");
const { app, createToken, getSafeUser } = require("../server");
const {
  TAG_MIN_LENGTH,
  TAG_MAX_LENGTH,
  RESERVED_TAGS,
  normalizeTag,
  formatPublicTag,
  validateTag,
  buildAutoTagBase,
  generateAutoTagCandidate,
  isDuplicateKeyError,
} = require("../services/identity");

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

test("Identity service: tag normalization, validation, reserved tags, and helpers", async (t) => {
  await t.test("normalizeTag trims whitespace, strips leading @, and lowercases", () => {
    assert.equal(normalizeTag("  @Rishi_Dev  "), "rishi_dev");
    assert.equal(normalizeTag("ALEX"), "alex");
    assert.equal(normalizeTag("@@double"), "@double");
    assert.equal(normalizeTag(null), "");
    assert.equal(normalizeTag(12345), "");
  });

  await t.test("formatPublicTag adds @ prefix only for valid non-empty tags", () => {
    assert.equal(formatPublicTag("rishi"), "@rishi");
    assert.equal(formatPublicTag("  @Mochi_01 "), "@mochi_01");
    assert.equal(formatPublicTag(""), null);
    assert.equal(formatPublicTag(null), null);
  });

  await t.test("validateTag accepts valid tags across boundary lengths", () => {
    const minValid = "a".repeat(TAG_MIN_LENGTH);
    const maxValid = "a".repeat(TAG_MAX_LENGTH);

    assert.deepEqual(validateTag(`@${minValid.toUpperCase()}`), {
      valid: true,
      tag: minValid,
    });
    assert.deepEqual(validateTag(maxValid), {
      valid: true,
      tag: maxValid,
    });
    assert.deepEqual(validateTag("@Mochi_2026"), {
      valid: true,
      tag: "mochi_2026",
    });
  });

  await t.test("validateTag rejects empty, short, long, special-char, and underscore-only tags", () => {
    for (const bad of ["", "   ", "@", "ab", "a".repeat(TAG_MAX_LENGTH + 1), "bad-tag", "bad.tag", "bad tag", "___", "____"]) {
      const res = validateTag(bad);
      assert.equal(res.valid, false, `Expected tag '${bad}' to be rejected`);
      assert.equal(typeof res.error, "string");
    }
  });

  await t.test("validateTag rejects reserved system tags case-insensitively", () => {
    for (const reserved of ["admin", "@Root", "CallBuddy", "SYSTEM", "null", "undefined", "support"]) {
      assert.equal(RESERVED_TAGS.has(normalizeTag(reserved)), true);
      const res = validateTag(reserved);
      assert.equal(res.valid, false, `Expected reserved tag '${reserved}' to be rejected`);
      assert.match(res.error, /reserved/i);
    }
    assert.equal(validateTag("@AI").valid, false);
  });

  await t.test("auto-tag helpers produce valid non-reserved candidate tags", () => {
    assert.equal(buildAutoTagBase("Rishi Kumar!", "rishi@example.com"), "rishi_kumar");
    assert.equal(buildAutoTagBase("Admin", "admin@example.com"), "admin_user");
    assert.equal(buildAutoTagBase("!!!", "!!!@example.com"), "user");

    const baseCandidate = generateAutoTagCandidate("Alex Rivera", "alex@example.com", false);
    const suffixedCandidate = generateAutoTagCandidate("Alex Rivera", "alex@example.com", true);
    assert.equal(validateTag(baseCandidate).valid, true);
    assert.equal(validateTag(suffixedCandidate).valid, true);
    assert.ok(suffixedCandidate.length <= TAG_MAX_LENGTH);
  });

  await t.test("isDuplicateKeyError identifies Mongo E11000 errors optionally scoped to a field", () => {
    const err = Object.assign(new Error("E11000 duplicate key"), {
      code: 11000,
      keyPattern: { tag: 1 },
    });
    assert.equal(isDuplicateKeyError(err), true);
    assert.equal(isDuplicateKeyError(err, "tag"), true);
    assert.equal(isDuplicateKeyError(err, "email"), false);
    assert.equal(isDuplicateKeyError(new Error("other")), false);

    // Ensure a tag value containing "email_1" does not misclassify a tag race as an email error
    const trickyTagRace = Object.assign(
      new Error('E11000 duplicate key error index: tag_1 dup key: { tag: "email_1" }'),
      {
        code: 11000,
        keyPattern: { tag: 1 },
        keyValue: { tag: "email_1" },
      }
    );
    assert.equal(isDuplicateKeyError(trickyTagRace, "tag"), true);
    assert.equal(isDuplicateKeyError(trickyTagRace, "email"), false);
  });
});

test("User schema preserves legacy compatibility and defines partial unique tag index", () => {
  const tagPath = User.schema.path("tag");
  assert.ok(tagPath, "User schema must define tag path");
  assert.equal(tagPath.options.default, undefined, "tag must NOT default to null");
  assert.equal(tagPath.options.lowercase, true);
  assert.equal(tagPath.options.trim, true);

  const indexes = User.schema.indexes();
  const tagIndex = indexes.find(([fields]) => fields.tag === 1);
  assert.ok(tagIndex, "User schema must define index on { tag: 1 }");
  const [, indexOptions] = tagIndex;
  assert.equal(indexOptions.unique, true);
  assert.deepEqual(indexOptions.partialFilterExpression, {
    tag: { $type: "string" },
  });
});

test("getSafeUser filters secrets and formats tag safely for tagged and legacy users", () => {
  const tagged = getSafeUser({
    _id: "507f1f77bcf86cd799439011",
    name: "Rishi",
    email: "rishi@example.com",
    password: "$2b$10$hashedpassword",
    tag: "rishi",
    lastActiveSessionId: "sess_1",
  });
  assert.deepEqual(tagged, {
    id: "507f1f77bcf86cd799439011",
    name: "Rishi",
    email: "rishi@example.com",
    tag: "rishi",
    displayTag: "@rishi",
    lastActiveSessionId: "sess_1",
  });
  assert.equal(tagged.password, undefined);

  const legacy = getSafeUser({
    _id: "507f1f77bcf86cd799439012",
    name: "Legacy User",
    email: "legacy@example.com",
    password: "$2b$10$hashedpassword",
    lastActiveSessionId: null,
  });
  assert.deepEqual(legacy, {
    id: "507f1f77bcf86cd799439012",
    name: "Legacy User",
    email: "legacy@example.com",
    tag: null,
    displayTag: null,
    lastActiveSessionId: null,
  });
  assert.equal(legacy.password, undefined);
});

test("Auth identity routes: register, tag claim authorization, concurrency conflicts, and legacy compatibility", async (t) => {
  await t.test("POST /api/auth/register creates account with normalized explicit tag", async () => {
    let createdPayload = null;
    const restoreUser = stubMethods(User, {
      findOne: async () => null,
      create: async (doc) => {
        createdPayload = doc;
        return {
          _id: "507f1f77bcf86cd799439021",
          ...doc,
          lastActiveSessionId: null,
          async save() {
            return this;
          },
        };
      },
    });
    const restoreSession = stubMethods(Session, {
      create: async (doc) => ({ _id: "507f1f77bcf86cd799439050", ...doc }),
    });
    const restorePrefs = stubMethods(AiCallPreferences, {
      findOneAndUpdate: (filter, update) => ({
        lean: async () => ({
          _id: "507f1f77bcf86cd799439060",
          userId: filter.userId,
          ...(update?.$setOnInsert || {}),
        }),
      }),
    });

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/auth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Rishi",
            email: "Rishi@Example.com",
            password: "Password123",
            tag: " @Rishi_Dev ",
          }),
        });
        const data = await res.json();
        assert.equal(res.status, 201);
        assert.equal(createdPayload.tag, "rishi_dev");
        assert.equal(data.user.tag, "rishi_dev");
        assert.equal(data.user.displayTag, "@rishi_dev");
        assert.equal(data.user.password, undefined);
        assert.equal(typeof data.token, "string");
      });
    } finally {
      restorePrefs();
      restoreSession();
      restoreUser();
    }
  });

  await t.test("POST /api/auth/register rejects invalid, reserved, and duplicate explicit tags", async () => {
    const restore = stubMethods(User, {
      findOne: async (query) => {
        if (query.tag === "taken_tag") {
          return { _id: "existing_user_id", tag: "taken_tag" };
        }
        return null;
      },
    });

    try {
      await withServer(async (baseUrl) => {
        const invalidRes = await fetch(`${baseUrl}/api/auth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Test",
            email: "badtag@example.com",
            password: "Password123",
            tag: "x!",
          }),
        });
        assert.equal(invalidRes.status, 400);

        const reservedRes = await fetch(`${baseUrl}/api/auth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Test",
            email: "reservedtag@example.com",
            password: "Password123",
            tag: "@ADMIN",
          }),
        });
        assert.equal(reservedRes.status, 400);

        const dupRes = await fetch(`${baseUrl}/api/auth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Test",
            email: "newuser@example.com",
            password: "Password123",
            tag: "TAKEN_TAG",
          }),
        });
        assert.equal(dupRes.status, 409);
      });
    } finally {
      restore();
    }
  });

  await t.test("POST /api/auth/register handles E11000 race on explicit tag with 409 and retries auto-tag collisions", async () => {
    let restore = stubMethods(User, {
      findOne: async () => null,
      create: async () => {
        throw Object.assign(new Error("E11000 duplicate key error collection"), {
          code: 11000,
          keyPattern: { tag: 1 },
        });
      },
    });

    try {
      await withServer(async (baseUrl) => {
        const raceRes = await fetch(`${baseUrl}/api/auth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Race User",
            email: "race@example.com",
            password: "Password123",
            tag: "racetag",
          }),
        });
        assert.equal(raceRes.status, 409);
      });
    } finally {
      restore();
    }

    let attempts = 0;
    restore = stubMethods(User, {
      findOne: async () => null,
      create: async (doc) => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("E11000 duplicate key error collection"), {
            code: 11000,
            keyPattern: { tag: 1 },
          });
        }
        return {
          _id: "507f1f77bcf86cd799439022",
          ...doc,
          lastActiveSessionId: null,
          async save() {
            return this;
          },
        };
      },
    });
    const restoreSession = stubMethods(Session, {
      create: async (doc) => ({ _id: "507f1f77bcf86cd799439051", ...doc }),
    });
    const restorePrefs = stubMethods(AiCallPreferences, {
      findOneAndUpdate: (filter, update) => ({
        lean: async () => ({
          _id: "507f1f77bcf86cd799439061",
          userId: filter.userId,
          ...(update?.$setOnInsert || {}),
        }),
      }),
    });

    try {
      await withServer(async (baseUrl) => {
        const autoRes = await fetch(`${baseUrl}/api/auth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Alex Doe",
            email: "alex@example.com",
            password: "Password123",
          }),
        });
        const data = await autoRes.json();
        assert.equal(autoRes.status, 201);
        assert.equal(attempts, 2);
        assert.equal(validateTag(data.user.tag).valid, true);
        assert.equal(data.user.displayTag, `@${data.user.tag}`);
      });
    } finally {
      restorePrefs();
      restoreSession();
      restore();
    }
  });

  await t.test("PATCH /api/auth/tag enforces authentication, ownership via req.userId, validation, and uniqueness", async () => {
    const userId = "507f1f77bcf86cd799439031";
    const otherUserId = "507f1f77bcf86cd799439099";
    const token = createToken(userId);
    const lookedUpIds = [];

    const userRecord = {
      _id: userId,
      name: "Legacy User",
      email: "legacy@example.com",
      tag: undefined,
      lastActiveSessionId: null,
      async save() {
        return this;
      },
    };

    const restore = stubMethods(User, {
      findById: async (id) => {
        lookedUpIds.push(id);
        return id === userId ? userRecord : null;
      },
      findOne: async (query) => {
        if (query.tag === "alex") {
          return { _id: otherUserId, tag: "alex" };
        }
        return null;
      },
    });

    try {
      await withServer(async (baseUrl) => {
        const unauthRes = await fetch(`${baseUrl}/api/auth/tag`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tag: "newtag" }),
        });
        assert.equal(unauthRes.status, 401);

        const invalidRes = await fetch(`${baseUrl}/api/auth/tag`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ tag: "ai" }),
        });
        assert.equal(invalidRes.status, 400);

        const conflictRes = await fetch(`${baseUrl}/api/auth/tag`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ tag: "@ALEX" }),
        });
        assert.equal(conflictRes.status, 409);

        // Attempt to tamper with another user's tag by passing userId/targetUserId in body
        const claimRes = await fetch(`${baseUrl}/api/auth/tag`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            userId: otherUserId,
            targetUserId: otherUserId,
            tag: "@Legacy_Claim",
          }),
        });
        const claimData = await claimRes.json();
        assert.equal(claimRes.status, 200);
        assert.equal(claimData.user.id, userId);
        assert.equal(claimData.user.tag, "legacy_claim");
        assert.equal(claimData.user.displayTag, "@legacy_claim");
        assert.equal(lookedUpIds.every((id) => id === userId), true);

        // Idempotent update to same tag succeeds without conflict
        const idemRes = await fetch(`${baseUrl}/api/auth/tag`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ tag: "@LEGACY_CLAIM" }),
        });
        assert.equal(idemRes.status, 200);
      });
    } finally {
      restore();
    }

    const raceRecord = {
      _id: userId,
      name: "Race Claim",
      email: "raceclaim@example.com",
      tag: "old_tag",
      lastActiveSessionId: null,
      async save() {
        throw Object.assign(new Error("E11000 duplicate key error collection"), {
          code: 11000,
          keyPattern: { tag: 1 },
        });
      },
    };
    const restoreRace = stubMethods(User, {
      findById: async () => raceRecord,
      findOne: async () => null,
    });
    try {
      await withServer(async (baseUrl) => {
        const raceRes = await fetch(`${baseUrl}/api/auth/tag`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ tag: "contested_tag" }),
        });
        assert.equal(raceRes.status, 409);
      });
    } finally {
      restoreRace();
    }
  });

  await t.test("Legacy user without tag can log in and restore session via /api/auth/me", async () => {
    const legacyId = "507f1f77bcf86cd799439041";
    const sessionId = "507f1f77bcf86cd799439052";
    const passwordHash = await bcrypt.hash("Password123", 4);
    const legacyDoc = {
      _id: legacyId,
      name: "Legacy Account",
      email: "old@example.com",
      password: passwordHash,
      lastActiveSessionId: sessionId,
      async save() {
        return this;
      },
    };

    const restoreUser = stubMethods(User, {
      findOne: async (query) => (query.email === "old@example.com" ? legacyDoc : null),
      findById: async (id) => (id === legacyId ? legacyDoc : null),
    });
    const restoreSession = stubMethods(Session, {
      findOne: () => {
        const result = {
          _id: sessionId,
          userId: legacyId,
          title: "Legacy Session",
          messages: [],
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        const q = Promise.resolve(result);
        q.sort = async () => result;
        return q;
      },
    });

    try {
      await withServer(async (baseUrl) => {
        const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: "old@example.com", password: "Password123" }),
        });
        const loginData = await loginRes.json();
        assert.equal(loginRes.status, 200);
        assert.equal(loginData.user.tag, null);
        assert.equal(loginData.user.displayTag, null);
        assert.equal(loginData.user.password, undefined);

        const meRes = await fetch(`${baseUrl}/api/auth/me`, {
          headers: { Authorization: `Bearer ${loginData.token}` },
        });
        const meData = await meRes.json();
        assert.equal(meRes.status, 200);
        assert.equal(meData.user.id, legacyId);
        assert.equal(meData.user.tag, null);
        assert.equal(meData.user.displayTag, null);
        assert.equal(meData.user.lastActiveSessionId, sessionId);
      });
    } finally {
      restoreSession();
      restoreUser();
    }
  });
});
