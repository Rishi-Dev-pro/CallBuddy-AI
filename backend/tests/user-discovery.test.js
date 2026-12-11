process.env.JWT_SECRET =
  process.env.JWT_SECRET || "test_jwt_secret_for_discovery_suite_32!";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const jwt = require("jsonwebtoken");

const User = require("../models/User");
const {
  app,
  createToken,
  createRoomToken,
  JWT_SECRET,
  getDiscoveryUser,
} = require("../server");
const {
  SEARCH_QUERY_MIN_LENGTH,
  SEARCH_QUERY_MAX_LENGTH,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
  escapeRegex,
  validateSearchQuery,
  buildTagSearchPrefixRegex,
  parseSearchLimit,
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

function buildMockUserQuery(records, recorder = null) {
  let capturedSelect = null;
  let capturedSort = null;
  let capturedLimit = SEARCH_DEFAULT_LIMIT;
  let usedLean = false;

  const chain = {
    select(fields) {
      capturedSelect = fields;
      return chain;
    },
    sort(sortSpec) {
      capturedSort = sortSpec;
      return chain;
    },
    limit(value) {
      capturedLimit = value;
      return chain;
    },
    lean() {
      usedLean = true;
      return chain;
    },
    async exec() {
      if (recorder) {
        recorder.select = capturedSelect;
        recorder.sort = capturedSort;
        recorder.limit = capturedLimit;
        recorder.lean = usedLean;
      }
      return records.slice(0, capturedLimit);
    },
    then(resolve, reject) {
      return this.exec().then(resolve, reject);
    },
  };

  return chain;
}

function filterMockDataset(dataset, mongoFilter) {
  const excludedId = mongoFilter?._id?.$ne ? String(mongoFilter._id.$ne) : null;
  const tagRegex = mongoFilter?.tag?.$regex;
  const requireStringTag = mongoFilter?.tag?.$type === "string";

  return dataset
    .filter((doc) => {
      if (excludedId && String(doc._id) === excludedId) return false;
      if (requireStringTag && typeof doc.tag !== "string") return false;
      if (tagRegex instanceof RegExp && !tagRegex.test(doc.tag)) return false;
      return true;
    })
    .sort((a, b) => a.tag.localeCompare(b.tag));
}

test("User discovery helpers: normalization, regex safety, and bounded limits", async (t) => {
  await t.test("validateSearchQuery normalizes @ prefix, case, and accepts boundary lengths", () => {
    assert.deepEqual(validateSearchQuery("al"), { valid: true, query: "al" });
    assert.deepEqual(validateSearchQuery("  @ALEX_01  "), {
      valid: true,
      query: "alex_01",
    });
    const maxValid = "a".repeat(SEARCH_QUERY_MAX_LENGTH);
    assert.deepEqual(validateSearchQuery(maxValid), {
      valid: true,
      query: maxValid,
    });
  });

  await t.test("validateSearchQuery rejects empty, too short, too long, and malformed queries", () => {
    const tooShort = "a".repeat(SEARCH_QUERY_MIN_LENGTH - 1);
    const tooLong = "a".repeat(SEARCH_QUERY_MAX_LENGTH + 1);

    for (const invalid of [
      undefined,
      null,
      "",
      "   ",
      "@",
      tooShort,
      `@${tooShort}`,
      tooLong,
      "al.*",
      "alex$",
      "bad tag",
      "user[1]",
      "@@alex",
      "__",
      "___",
      ["alex", "bob"],
      { $ne: "" },
    ]) {
      const res = validateSearchQuery(invalid);
      assert.equal(res.valid, false, `Expected query ${JSON.stringify(invalid)} to fail`);
      assert.equal(typeof res.error, "string");
    }
  });

  await t.test("escapeRegex and buildTagSearchPrefixRegex neutralize regex metacharacters", () => {
    const dangerous = "a.*+?^${}()|[]\\";
    assert.equal(escapeRegex(dangerous), "a\\.\\*\\+\\?\\^\\$\\{\\}\\(\\)\\|\\[\\]\\\\");

    const regex = buildTagSearchPrefixRegex(dangerous);
    assert.equal(regex.test("a.*+?^${}()|[]\\tail"), true);
    assert.equal(regex.test("axxx"), false);
    assert.equal(regex.test("prefix_a.*+?^${}()|[]\\"), false);
  });

  await t.test("parseSearchLimit enforces default, clamping, and integer validation", () => {
    assert.deepEqual(parseSearchLimit(undefined), {
      valid: true,
      limit: SEARCH_DEFAULT_LIMIT,
    });
    assert.deepEqual(parseSearchLimit(""), {
      valid: true,
      limit: SEARCH_DEFAULT_LIMIT,
    });
    assert.deepEqual(parseSearchLimit("5"), { valid: true, limit: 5 });
    assert.deepEqual(parseSearchLimit("500"), {
      valid: true,
      limit: SEARCH_MAX_LIMIT,
    });

    for (const bad of ["0", "-3", "abc", "2.5", ["5"]]) {
      const res = parseSearchLimit(bad);
      assert.equal(res.valid, false, `Expected limit ${JSON.stringify(bad)} to be rejected`);
    }
  });
});

test("getDiscoveryUser serializes minimal public profile without secrets or fabricated presence", () => {
  const sanitized = getDiscoveryUser({
    _id: "507f1f77bcf86cd799439011",
    name: "Alex Rivera",
    email: "alex@example.com",
    password: "$2b$12$secretpasswordhash",
    tag: "alex",
    lastActiveSessionId: "507f1f77bcf86cd799439099",
    __v: 0,
  });

  assert.deepEqual(Object.keys(sanitized).sort(), ["displayTag", "id", "name", "tag"]);
  assert.deepEqual(sanitized, {
    id: "507f1f77bcf86cd799439011",
    tag: "alex",
    displayTag: "@alex",
    name: "Alex Rivera",
  });
  assert.equal(sanitized.email, undefined);
  assert.equal(sanitized.password, undefined);
  assert.equal(sanitized.online, undefined);
  assert.equal(sanitized.available, undefined);
  assert.equal(sanitized.availability, undefined);
});

test("GET /api/users/search endpoint security, matching, bounds, legacy compatibility, and rate limits", async (t) => {
  const callerId = "507f1f77bcf86cd799439010";
  const secondCallerId = "507f1f77bcf86cd799439099";
  const callerToken = createToken(callerId);
  const secondCallerToken = createToken(secondCallerId);

  const mockUsers = [
    {
      _id: callerId,
      name: "Caller Alex",
      email: "caller@example.com",
      password: "$2b$12$hashcaller",
      tag: "alex_caller",
    },
    {
      _id: "507f1f77bcf86cd799439011",
      name: "Alex Rivera",
      email: "alex@example.com",
      password: "$2b$12$hash1",
      tag: "alex",
      lastActiveSessionId: "507f1f77bcf86cd799439081",
    },
    {
      _id: "507f1f77bcf86cd799439012",
      name: "Alexander Chen",
      email: "alexander@example.com",
      password: "$2b$12$hash2",
      tag: "alexander",
    },
    {
      _id: "507f1f77bcf86cd799439013",
      name: "Alexa Park",
      email: "alexa@example.com",
      password: "$2b$12$hash3",
      tag: "alexa_01",
    },
    {
      _id: "507f1f77bcf86cd799439014",
      name: "Mochi Kim",
      email: "mochi@example.com",
      password: "$2b$12$hash4",
      tag: "mochi",
    },
    {
      _id: "507f1f77bcf86cd799439015",
      name: "Legacy User Without Tag",
      email: "legacy@example.com",
      password: "$2b$12$hash5",
    },
    {
      _id: "507f1f77bcf86cd799439016",
      name: "Null Tag Edge Case",
      email: "nulltag@example.com",
      password: "$2b$12$hash6",
      tag: null,
    },
  ];

  await t.test("rejects unauthenticated, forged, expired, roomToken, and malformed-userId tokens", async () => {
    const expiredToken = jwt.sign({ userId: callerId }, JWT_SECRET, { expiresIn: "-1s" });
    const wrongSecretToken = jwt.sign({ userId: callerId }, "wrong_secret_123456");
    const guestRoomToken = createRoomToken({
      participantId: "part_guest",
      roomId: "507f1f77bcf86cd799439055",
    });
    const invalidIdToken = createToken("not-an-object-id");

    await withServer(async (baseUrl) => {
      for (const headers of [
        {},
        { Authorization: `Bearer ${expiredToken}` },
        { Authorization: `Bearer ${wrongSecretToken}` },
        { Authorization: `Bearer ${guestRoomToken}` },
        { Authorization: `Bearer ${invalidIdToken}` },
      ]) {
        const res = await fetch(`${baseUrl}/api/users/search?q=alex`, { headers });
        assert.equal(res.status, 401);
      }
    });
  });

  await t.test("supports @-prefixed, bare, partial, case-insensitive matching while excluding self & legacy tagless docs", async () => {
    const capturedQueries = [];
    const originalFind = User.find;
    User.find = (filter) => {
      const recorder = { filter };
      capturedQueries.push(recorder);
      const filtered = filterMockDataset(mockUsers, filter);
      return buildMockUserQuery(filtered, recorder);
    };

    try {
      await withServer(async (baseUrl) => {
        const plainRes = await fetch(`${baseUrl}/api/users/search?q=alex`, {
          headers: { Authorization: `Bearer ${callerToken}` },
        });
        const plainData = await plainRes.json();
        assert.equal(plainRes.status, 200);
        assert.equal(plainData.query, "alex");
        assert.equal(plainData.count, 3);
        assert.deepEqual(
          plainData.users.map((u) => u.tag),
          ["alex", "alexa_01", "alexander"]
        );

        const atRes = await fetch(`${baseUrl}/api/users/search?q=%40ALEX`, {
          headers: { Authorization: `Bearer ${callerToken}` },
        });
        const atData = await atRes.json();
        assert.equal(atRes.status, 200);
        assert.deepEqual(atData, plainData);

        const partialRes = await fetch(`${baseUrl}/api/users/search?q=ale`, {
          headers: { Authorization: `Bearer ${callerToken}` },
        });
        const partialData = await partialRes.json();
        assert.equal(partialRes.status, 200);
        assert.equal(partialData.query, "ale");
        assert.equal(partialData.count, 3);

        // Caller identity cannot be spoofed via query parameters
        const spoofRes = await fetch(
          `${baseUrl}/api/users/search?q=alex&userId=507f1f77bcf86cd799439011&excludeUserId=none`,
          { headers: { Authorization: `Bearer ${callerToken}` } }
        );
        const spoofData = await spoofRes.json();
        assert.equal(spoofRes.status, 200);
        assert.equal(
          spoofData.users.some((u) => u.id === callerId),
          false,
          "Requester own account must always be excluded"
        );
        assert.equal(
          spoofData.users.some((u) => u.email !== undefined || u.password !== undefined),
          false,
          "Sensitive fields must never appear in discovery results"
        );
        assert.equal(
          spoofData.users.some((u) => u.online !== undefined || u.available !== undefined),
          false,
          "Must not fabricate presence fields"
        );
      });

      assert.equal(capturedQueries.length, 4);
      const qMeta = capturedQueries[0];
      assert.equal(String(qMeta.filter._id.$ne), callerId);
      assert.equal(qMeta.filter.tag.$type, "string");
      assert.ok(qMeta.filter.tag.$regex instanceof RegExp);
      assert.equal(qMeta.filter.tag.$regex.flags, "");
      assert.equal(qMeta.select, "_id name tag");
      assert.deepEqual(qMeta.sort, { tag: 1 });
      assert.equal(qMeta.limit, SEARCH_DEFAULT_LIMIT);
      assert.equal(qMeta.lean, true);
    } finally {
      User.find = originalFind;
    }
  });

  await t.test("returns empty list cleanly when no users match and ignores legacy tagless accounts", async () => {
    const originalFind = User.find;
    User.find = (filter) => buildMockUserQuery(filterMockDataset(mockUsers, filter));

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/users/search?q=nonexistent_tag`, {
          headers: { Authorization: `Bearer ${callerToken}` },
        });
        const data = await res.json();
        assert.equal(res.status, 200);
        assert.deepEqual(data, {
          query: "nonexistent_tag",
          count: 0,
          users: [],
        });

        // Verify prefix of legacy account's name/email does not match without tag
        const legRes = await fetch(`${baseUrl}/api/users/search?q=legacy`, {
          headers: { Authorization: `Bearer ${callerToken}` },
        });
        const legData = await legRes.json();
        assert.equal(legRes.status, 200);
        assert.equal(legData.count, 0);
      });
    } finally {
      User.find = originalFind;
    }
  });

  await t.test("rejects empty, invalid, regex-metacharacter, and overly long queries with 400 before hitting DB", async () => {
    let findCallCount = 0;
    const originalFind = User.find;
    User.find = () => {
      findCallCount += 1;
      return buildMockUserQuery([]);
    };

    try {
      await withServer(async (baseUrl) => {
        const badUrls = [
          "/api/users/search",
          "/api/users/search?q=",
          "/api/users/search?q=%20%20%20",
          "/api/users/search?q=%40",
          "/api/users/search?q=a",
          `/api/users/search?q=${"x".repeat(SEARCH_QUERY_MAX_LENGTH + 1)}`,
          "/api/users/search?q=alex.*&",
          "/api/users/search?q=%24ne",
          "/api/users/search?q=___",
          "/api/users/search?q=al&q=bo",
          "/api/users/search?q=alex&limit=-1",
          "/api/users/search?q=alex&limit=abc",
        ];

        for (const pathUrl of badUrls) {
          const res = await fetch(`${baseUrl}${pathUrl}`, {
            headers: { Authorization: `Bearer ${callerToken}` },
          });
          assert.equal(res.status, 400, `Expected 400 for ${pathUrl}`);
        }
      });
      assert.equal(findCallCount, 0, "Invalid queries must be rejected before querying MongoDB");
    } finally {
      User.find = originalFind;
    }
  });

  await t.test("enforces bounded result counts for large datasets and oversized limit params", async () => {
    const manyUsers = Array.from({ length: 30 }, (_, i) => ({
      _id: `507f1f77bcf86cd799439${String(100 + i).slice(-3)}`,
      name: `User ${i}`,
      email: `user${i}@example.com`,
      tag: `user_${String(i).padStart(2, "0")}`,
    }));

    const capturedLimits = [];
    const originalFind = User.find;
    User.find = (filter) => {
      const recorder = {};
      capturedLimits.push(recorder);
      return buildMockUserQuery(filterMockDataset(manyUsers, filter), recorder);
    };

    try {
      await withServer(async (baseUrl) => {
        const defaultRes = await fetch(`${baseUrl}/api/users/search?q=user`, {
          headers: { Authorization: `Bearer ${callerToken}` },
        });
        const defaultData = await defaultRes.json();
        assert.equal(defaultRes.status, 200);
        assert.equal(defaultData.count, SEARCH_DEFAULT_LIMIT);
        assert.equal(capturedLimits[0].limit, SEARCH_DEFAULT_LIMIT);

        const clampedRes = await fetch(`${baseUrl}/api/users/search?q=user&limit=999`, {
          headers: { Authorization: `Bearer ${callerToken}` },
        });
        const clampedData = await clampedRes.json();
        assert.equal(clampedRes.status, 200);
        assert.equal(clampedData.count, SEARCH_MAX_LIMIT);
        assert.equal(capturedLimits[1].limit, SEARCH_MAX_LIMIT);

        const explicitRes = await fetch(`${baseUrl}/api/users/search?q=user&limit=3`, {
          headers: { Authorization: `Bearer ${callerToken}` },
        });
        const explicitData = await explicitRes.json();
        assert.equal(explicitRes.status, 200);
        assert.equal(explicitData.count, 3);
      });
    } finally {
      User.find = originalFind;
    }
  });

  await t.test("enforces per-user search rate limit (429 after 30 requests in window)", async () => {
    const rateCallerToken = createToken("507f1f77bcf86cd799439077");
    const originalFind = User.find;
    User.find = (filter) => buildMockUserQuery(filterMockDataset(mockUsers, filter));

    try {
      await withServer(async (baseUrl) => {
        for (let i = 0; i < 30; i += 1) {
          const res = await fetch(`${baseUrl}/api/users/search?q=alex`, {
            headers: { Authorization: `Bearer ${rateCallerToken}` },
          });
          assert.equal(res.status, 200, `Expected 200 on request ${i + 1} of 30`);
        }

        const limitedRes = await fetch(`${baseUrl}/api/users/search?q=alex`, {
          headers: { Authorization: `Bearer ${rateCallerToken}` },
        });
        assert.equal(limitedRes.status, 429);
        const errBody = await limitedRes.json();
        assert.match(errBody.error, /too many/i);

        // Second distinct authenticated user remains unaffected
        const otherRes = await fetch(`${baseUrl}/api/users/search?q=alex`, {
          headers: { Authorization: `Bearer ${secondCallerToken}` },
        });
        assert.equal(otherRes.status, 200);
      });
    } finally {
      User.find = originalFind;
    }
  });
});
