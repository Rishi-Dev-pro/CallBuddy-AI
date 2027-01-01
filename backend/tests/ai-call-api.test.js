const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const mongoose = require("mongoose");
const dotenv = require("dotenv");

dotenv.config({ quiet: true });

const { app, createToken, createRoomToken } = require("../server");
const User = require("../models/User");
const ScheduledAiCall = require("../models/ScheduledAiCall");
const AiCallPreferences = require("../models/AiCallPreferences");

function listenServer(expressApp) {
  return new Promise((resolve) => {
    const server = http.createServer(expressApp);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function jsonRequest(baseUrl, path, { method = "GET", token, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

function futureDateStr(daysAhead = 7) {
  const dt = new Date(Date.now() + daysAhead * 86_400_000);
  const yyyy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

test("Scheduled AI Call REST APIs enforce auth, opt-in consent, validation, idempotency & isolation", async (t) => {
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
  const { server, baseUrl } = await listenServer(app);

  try {
    const runId = `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 5)}`;
    const [rishi, alex, stranger] = await User.create([
      {
        name: "Rishi Api",
        email: `rishi_api_${runId}@example.com`,
        password: "hashed_password",
        tag: `rishi_a_${runId}`,
      },
      {
        name: "Alex Api",
        email: `alex_api_${runId}@example.com`,
        password: "hashed_password",
        tag: `alex_a_${runId}`,
      },
      {
        name: "Stranger Api",
        email: `stranger_a_${runId}@example.com`,
        password: "hashed_password",
        tag: `str_a_${runId}`,
      },
    ]);
    createdUserIds.push(rishi._id, alex._id, stranger._id);

    const rishiToken = createToken(rishi._id);
    const alexToken = createToken(alex._id);
    const strangerToken = createToken(stranger._id);
    const guestToken = createRoomToken({
      participantId: "guest_api_1",
      roomId: new mongoose.Types.ObjectId(),
      name: "Guest",
    });

    const targetDate = futureDateStr(5);
    const validPayload = {
      recipientTag: `@alex_a_${runId}`,
      scheduledLocalDateTime: `${targetDate}T10:30:00`,
      timezone: "Asia/Kolkata",
      instructions: "Remind Alex about tomorrow's project presentation and ask whether slides are ready.",
      mode: "scripted_reminder",
      category: "reminder",
      idempotencyKey: `api_idem_${runId}_1`,
    };

    // 1. Auth & mass-assignment / injection guards
    assert.equal((await jsonRequest(baseUrl, "/api/ai-calls", { method: "POST", body: validPayload })).status, 401);
    assert.equal(
      (await jsonRequest(baseUrl, "/api/ai-calls", { method: "POST", token: guestToken, body: validPayload })).status,
      401
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls", {
          method: "POST",
          token: rishiToken,
          body: { ...validPayload, senderId: String(stranger._id) },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls", {
          method: "POST",
          token: rishiToken,
          body: { ...validPayload, $where: "1==1" },
        })
      ).status,
      400
    );

    // 2. Fails with 403 AI_CALLS_DISABLED before recipient explicitly opts in
    const disabledAttempt = await jsonRequest(baseUrl, "/api/ai-calls", {
      method: "POST",
      token: rishiToken,
      body: validPayload,
    });
    assert.equal(disabledAttempt.status, 403);
    assert.equal(disabledAttempt.data.code, "AI_CALLS_DISABLED");

    // 3. Target validation: invalid tag, unknown user, self-schedule
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls", {
          method: "POST",
          token: rishiToken,
          body: { ...validPayload, recipientTag: "x" },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls", {
          method: "POST",
          token: rishiToken,
          body: { ...validPayload, recipientTag: `@nobody_${runId}` },
        })
      ).status,
      404
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls", {
          method: "POST",
          token: rishiToken,
          body: { ...validPayload, recipientTag: `@rishi_a_${runId}` },
        })
      ).status,
      400
    );

    // 4. Alex opts in with category, quiet-hours & daily limit controls
    const prefRes = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      method: "PATCH",
      token: alexToken,
      body: {
        aiCallsEnabled: true,
        permissionMode: "allowlist",
        timezone: "Asia/Kolkata",
        allowedSenderTags: [`@rishi_a_${runId}`, `@str_a_${runId}`],
        blockedSenderTags: [`@str_a_${runId}`], // blocklist must win over allowlist
        allowedCategories: ["reminder"],
        maxCallsPerDay: 1,
        quietHours: { enabled: true, startTime: "22:00", endTime: "07:00", timezone: "Asia/Kolkata" },
      },
    });
    assert.equal(prefRes.status, 200);

    // Stranger is blocked even though also listed in allowedSenderTags
    const blockedRes = await jsonRequest(baseUrl, "/api/ai-calls", {
      method: "POST",
      token: strangerToken,
      body: validPayload,
    });
    assert.equal(blockedRes.status, 403);
    assert.equal(blockedRes.data.code, "RECIPIENT_BLOCKED_SENDER");

    for (const expectedRecipientId of [String(stranger._id), null, { invalid: true }]) {
      const changed = await jsonRequest(baseUrl, "/api/ai-calls", {
        method: "POST", token: rishiToken, body: { ...validPayload, expectedRecipientId },
      });
      assert.equal(changed.status, 400);
      assert.equal(changed.data.code, "INVALID_TARGET");
    }

    // Category rejection
    const badCat = await jsonRequest(baseUrl, "/api/ai-calls", {
      method: "POST",
      token: rishiToken,
      body: { ...validPayload, category: "custom" },
    });
    assert.equal(badCat.status, 403);
    assert.equal(badCat.data.code, "CATEGORY_NOT_ALLOWED");

    // Quiet hours rejection (23:30 Asia/Kolkata)
    const quietRes = await jsonRequest(baseUrl, "/api/ai-calls", {
      method: "POST",
      token: rishiToken,
      body: { ...validPayload, scheduledLocalDateTime: `${targetDate}T23:30:00` },
    });
    assert.equal(quietRes.status, 403);
    assert.equal(quietRes.data.code, "RECIPIENT_QUIET_HOURS");

    // 5. Validation checks: bad timezone, bad date, past, >365d horizon, >2000 raw instructions, invalid mode
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls", {
          method: "POST",
          token: rishiToken,
          body: { ...validPayload, timezone: "IST" },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls", {
          method: "POST",
          token: rishiToken,
          body: { ...validPayload, scheduledLocalDateTime: "2026-02-30T10:30:00" },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls", {
          method: "POST",
          token: rishiToken,
          body: { ...validPayload, scheduledLocalDateTime: "2025-01-01T10:30:00" },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls", {
          method: "POST",
          token: rishiToken,
          body: { ...validPayload, scheduledLocalDateTime: `${futureDateStr(400)}T10:30:00` },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls", {
          method: "POST",
          token: rishiToken,
          body: { ...validPayload, instructions: "a".repeat(2001) },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls", {
          method: "POST",
          token: rishiToken,
          body: { ...validPayload, mode: "bad_mode" },
        })
      ).status,
      400
    );

    // 6. Successful creation (201) + idempotent duplicate (200)
    const created = await jsonRequest(baseUrl, "/api/ai-calls", {
      method: "POST",
      token: rishiToken,
      body: validPayload,
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.deduplicated, false);
    assert.equal(created.data.scheduledCall.status, "scheduled");
    assert.equal(created.data.scheduledCall.aiAgent.displayName, "CallBuddy AI");
    assert.equal("leaseOwner" in created.data.scheduledCall, false);
    assert.equal("idempotencyKey" in created.data.scheduledCall, false);
    createdCallIds.push(created.data.scheduledCall.id);

    const dupCreated = await jsonRequest(baseUrl, "/api/ai-calls", {
      method: "POST",
      token: rishiToken,
      body: validPayload,
    });
    assert.equal(dupCreated.status, 200);
    assert.equal(dupCreated.data.deduplicated, true);
    assert.equal(dupCreated.data.scheduledCall.id, created.data.scheduledCall.id);

    // Daily limit (429) on second distinct call for same date
    const dailyCapRes = await jsonRequest(baseUrl, "/api/ai-calls", {
      method: "POST",
      token: rishiToken,
      body: {
        ...validPayload,
        scheduledLocalDateTime: `${targetDate}T11:30:00`,
        idempotencyKey: `api_idem_${runId}_2`,
      },
    });
    assert.equal(dailyCapRes.status, 429);
    assert.equal(dailyCapRes.data.code, "RECIPIENT_DAILY_LIMIT");

    // 7. Listing, NoSQL query guard, detail isolation, and cancel workflow
    const listRishi = await jsonRequest(baseUrl, "/api/ai-calls?status=scheduled&limit=10", {
      token: rishiToken,
    });
    assert.equal(listRishi.status, 200);
    assert.equal(listRishi.data.items.length, 1);
    assert.equal(listRishi.data.items[0].instructions, validPayload.instructions);

    // Alex (recipient) & Stranger see empty list of their own sent calls and 404 on scheduled detail
    const listStranger = await jsonRequest(baseUrl, "/api/ai-calls", { token: strangerToken });
    assert.equal(listStranger.status, 200);
    assert.equal(listStranger.data.items.length, 0);

    assert.equal(
      (await jsonRequest(baseUrl, `/api/ai-calls/${created.data.scheduledCall.id}`, { token: strangerToken })).status,
      404
    );
    assert.equal(
      (await jsonRequest(baseUrl, `/api/ai-calls/${created.data.scheduledCall.id}`, { token: alexToken })).status,
      404
    );
    assert.equal(
      (await jsonRequest(baseUrl, "/api/ai-calls/not-an-id", { token: rishiToken })).status,
      400
    );
    assert.equal(
      (await jsonRequest(baseUrl, "/api/ai-calls?status[$ne]=cancelled", { token: rishiToken })).status,
      400
    );

    const detailRishi = await jsonRequest(baseUrl, `/api/ai-calls/${created.data.scheduledCall.id}`, {
      token: rishiToken,
    });
    assert.equal(detailRishi.status, 200);
    assert.equal(detailRishi.data.viewerRole, "sender");

    // Unauthorized cancellation blocked (returns 404)
    assert.equal(
      (
        await jsonRequest(baseUrl, `/api/ai-calls/${created.data.scheduledCall.id}`, {
          method: "DELETE",
          token: alexToken,
        })
      ).status,
      404
    );

    // Authorized owner cancellation succeeds -> then repeat cancel fails cleanly with 409
    const cancelledRes = await jsonRequest(baseUrl, `/api/ai-calls/${created.data.scheduledCall.id}`, {
      method: "DELETE",
      token: rishiToken,
      body: { reason: "Rescheduling manually" },
    });
    assert.equal(cancelledRes.status, 200);
    assert.equal(cancelledRes.data.scheduledCall.status, "cancelled");

    const repeatCancel = await jsonRequest(baseUrl, `/api/ai-calls/${created.data.scheduledCall.id}`, {
      method: "DELETE",
      token: rishiToken,
    });
    assert.equal(repeatCancel.status, 409);

    // Reject injection/unknown fields on DELETE body
    const badDeleteBody = await jsonRequest(baseUrl, `/api/ai-calls/${created.data.scheduledCall.id}`, {
      method: "DELETE",
      token: rishiToken,
      body: { $set: { status: "completed" } },
    });
    assert.equal(badDeleteBody.status, 400);

    // Header x-idempotency-key deduplication & recipient-visible redacted detail once waiting_for_media_agent
    const headerKey = `hdr_${runId}_1`;
    const nextDate = futureDateStr(6);
    const hdrRes1 = await fetch(`${baseUrl}/api/ai-calls`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rishiToken}`,
        "Content-Type": "application/json",
        "x-idempotency-key": headerKey,
      },
      body: JSON.stringify({
        recipientTag: `@alex_a_${runId}`,
        scheduledLocalDateTime: `${nextDate}T10:30:00`,
        timezone: "Asia/Kolkata",
        instructions: "Secret instructions that Alex must NOT read via GET detail.",
      }),
    });
    const hdrJson1 = await hdrRes1.json();
    assert.equal(hdrRes1.status, 201);
    createdCallIds.push(hdrJson1.scheduledCall.id);

    const hdrRes2 = await fetch(`${baseUrl}/api/ai-calls`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rishiToken}`,
        "Content-Type": "application/json",
        "x-idempotency-key": headerKey,
      },
      body: JSON.stringify({
        recipientTag: `@alex_a_${runId}`,
        scheduledLocalDateTime: `${nextDate}T10:30:00`,
        timezone: "Asia/Kolkata",
        instructions: "Secret instructions that Alex must NOT read via GET detail.",
      }),
    });
    const hdrJson2 = await hdrRes2.json();
    assert.equal(hdrRes2.status, 200);
    assert.equal(hdrJson2.deduplicated, true);

    await ScheduledAiCall.updateOne(
      { _id: hdrJson1.scheduledCall.id },
      { $set: { status: "waiting_for_media_agent" } }
    );
    const recipView = await jsonRequest(baseUrl, `/api/ai-calls/${hdrJson1.scheduledCall.id}`, {
      token: alexToken,
    });
    assert.equal(recipView.status, 200);
    assert.equal(recipView.data.viewerRole, "recipient");
    assert.equal("instructions" in recipView.data.scheduledCall, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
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
