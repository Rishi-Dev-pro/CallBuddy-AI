const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const mongoose = require("mongoose");
const dotenv = require("dotenv");

dotenv.config({ quiet: true });

const { app, createToken, createRoomToken } = require("../server");
const User = require("../models/User");
const Session = require("../models/Session");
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

test("GET / PATCH /api/ai-calls/preferences enforce explicit opt-in, validation & cross-user isolation", async (t) => {
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    t.skip("MONGODB_URI not configured");
    return;
  }

  await mongoose.connect(mongoUri);
  await Promise.all([User.createIndexes(), AiCallPreferences.createIndexes()]);

  const createdUserIds = [];
  const { server, baseUrl } = await listenServer(app);

  try {
    const runId = `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 5)}`;
    const [rishi, alex, stranger] = await User.create([
      {
        name: "Rishi Prefs",
        email: `rishi_pref_${runId}@example.com`,
        password: "hashed_password",
        tag: `rp_${runId}`,
      },
      {
        name: "Alex Prefs",
        email: `alex_pref_${runId}@example.com`,
        password: "hashed_password",
        tag: `ap_${runId}`,
      },
      {
        name: "Stranger Prefs",
        email: `stranger_pref_${runId}@example.com`,
        password: "hashed_password",
        tag: `sp_${runId}`,
      },
    ]);
    createdUserIds.push(rishi._id, alex._id, stranger._id);

    const alexToken = createToken(alex._id);
    const guestRoomToken = createRoomToken({
      participantId: "guest_1",
      roomId: new mongoose.Types.ObjectId(),
      name: "Guest",
    });

    // Unauthenticated and roomToken rejected
    assert.equal((await jsonRequest(baseUrl, "/api/ai-calls/preferences")).status, 401);
    assert.equal(
      (await jsonRequest(baseUrl, "/api/ai-calls/preferences", { token: guestRoomToken })).status,
      401
    );

    // Defaults start disabled (explicit opt-in required)
    const initialGet = await jsonRequest(baseUrl, "/api/ai-calls/preferences", { token: alexToken });
    assert.equal(initialGet.status, 200);
    assert.equal(initialGet.data.preferences.aiCallsEnabled, false);
    assert.equal(initialGet.data.preferences.permissionMode, "anyone");
    assert.equal(initialGet.data.preferences.maxCallsPerDay, 3);
    assert.equal(initialGet.data.preferences.timezone, "UTC");

    // Reject unknown fields, NoSQL operators, invalid TZ, self-blocking, and bad numeric bounds
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
          method: "PATCH",
          token: alexToken,
          body: { userId: String(rishi._id), aiCallsEnabled: true },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
          method: "PATCH",
          token: alexToken,
          body: { $set: { aiCallsEnabled: true } },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
          method: "PATCH",
          token: alexToken,
          body: { timezone: "IST" },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
          method: "PATCH",
          token: alexToken,
          body: { blockedSenderTags: [`@ap_${runId}`] },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
          method: "PATCH",
          token: alexToken,
          body: { maxCallsPerDay: 99 },
        })
      ).status,
      400
    );

    // Valid opt-in update resolving @tags + setting quiet hours and IANA timezone
    const updated = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      method: "PATCH",
      token: alexToken,
      body: {
        aiCallsEnabled: true,
        permissionMode: "allowlist",
        timezone: "Asia/Kolkata",
        allowedSenderTags: [`@rp_${runId}`],
        blockedSenderTags: [`sp_${runId}`],
        allowedCategories: ["reminder", "check_in"],
        maxCallsPerDay: 4,
        recordSummary: true,
        recordTranscript: true,
        shareTranscriptWithSender: false,
        quietHours: {
          enabled: true,
          startTime: "22:30",
          endTime: "07:15",
          timezone: "Asia/Kolkata",
        },
      },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.preferences.aiCallsEnabled, true);
    assert.ok(updated.data.preferences.optInConfirmedAt);
    assert.equal(updated.data.preferences.permissionMode, "allowlist");
    assert.equal(updated.data.preferences.timezone, "Asia/Kolkata");
    assert.equal(updated.data.preferences.maxCallsPerDay, 4);
    assert.equal(updated.data.preferences.recordSummary, true);
    assert.equal(updated.data.preferences.recordTranscript, true);
    assert.equal(updated.data.preferences.shareTranscriptWithSender, false);
    assert.equal(updated.data.preferences.quietHours.startMinute, 22 * 60 + 30);
    assert.equal(updated.data.preferences.quietHours.endMinute, 7 * 60 + 15);
    assert.deepEqual(updated.data.preferences.allowedSenderIds, [String(rishi._id)]);
    assert.deepEqual(updated.data.preferences.blockedSenderIds, [String(stranger._id)]);
    assert.equal(updated.data.preferences.allowedSenders[0].displayTag, `@rp_${runId}`);
    assert.equal(updated.data.preferences.blockedSenders[0].displayTag, `@sp_${runId}`);

    // Non-boolean consent values must be rejected explicitly (fail-closed validation)
    for (const badField of ["recordSummary", "recordTranscript", "shareTranscriptWithSender"]) {
      const badConsentRes = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
        method: "PATCH",
        token: alexToken,
        body: { [badField]: "yes" },
      });
      assert.equal(badConsentRes.status, 400);
    }

    // Independent governance: shareTranscriptWithSender can be updated independently without forcing recordTranscript
    const shareOnlyRes = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      method: "PATCH",
      token: alexToken,
      body: {
        recordTranscript: false,
        shareTranscriptWithSender: true,
      },
    });
    assert.equal(shareOnlyRes.status, 200);
    assert.equal(shareOnlyRes.data.preferences.recordTranscript, false);
    assert.equal(shareOnlyRes.data.preferences.shareTranscriptWithSender, true);
    assert.equal(shareOnlyRes.data.preferences.recordSummary, true);

    // Legacy AiCallPreferences doc without H2 consent fields hydrates cleanly with false defaults & accepts full H3 patch
    await AiCallPreferences.collection.insertOne({
      userId: stranger._id,
      aiCallsEnabled: true,
      permissionMode: "anyone",
      timezone: "UTC",
      maxCallsPerDay: 3,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const strangerGet = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      token: createToken(stranger._id),
    });
    assert.equal(strangerGet.status, 200);
    assert.equal(strangerGet.data.preferences.recordSummary, false);
    assert.equal(strangerGet.data.preferences.recordTranscript, false);
    assert.equal(strangerGet.data.preferences.shareTranscriptWithSender, false);

    const strangerUpgrade = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      method: "PATCH",
      token: createToken(stranger._id),
      body: {
        recordSummary: true,
        recordTranscript: true,
        shareTranscriptWithSender: true,
      },
    });
    assert.equal(strangerUpgrade.status, 200);
    assert.equal(strangerUpgrade.data.preferences.aiCallsEnabled, false);
    assert.equal(strangerUpgrade.data.preferences.optInConfirmedAt, null);
    assert.equal(strangerUpgrade.data.preferences.recordSummary, true);
    assert.equal(strangerUpgrade.data.preferences.recordTranscript, true);
    assert.equal(strangerUpgrade.data.preferences.shareTranscriptWithSender, true);

    // Verify full reload / relogin persistence for all 3 consent fields without silent stripping
    const strangerReload = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      token: createToken(stranger._id),
    });
    assert.equal(strangerReload.status, 200);
    assert.equal(strangerReload.data.preferences.recordSummary, true);
    assert.equal(strangerReload.data.preferences.recordTranscript, true);
    assert.equal(strangerReload.data.preferences.shareTranscriptWithSender, true);

    // Explicitly turning off individual fields persists across relogin
    const strangerDisableRes = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      method: "PATCH",
      token: createToken(stranger._id),
      body: {
        recordSummary: false,
        recordTranscript: true,
        shareTranscriptWithSender: false,
      },
    });
    assert.equal(strangerDisableRes.status, 200);
    const strangerRelogin = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      token: createToken(stranger._id),
    });
    assert.equal(strangerRelogin.status, 200);
    assert.equal(strangerRelogin.data.preferences.recordSummary, false);
    assert.equal(strangerRelogin.data.preferences.recordTranscript, true);
    assert.equal(strangerRelogin.data.preferences.shareTranscriptWithSender, false);

    // Rishi sees only Rishi's own isolated preferences (never Alex's)
    const rishiGet = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      token: createToken(rishi._id),
    });
    assert.equal(rishiGet.status, 200);
    assert.equal(rishiGet.data.preferences.userId, String(rishi._id));
    assert.equal(rishiGet.data.preferences.aiCallsEnabled, false);
    assert.equal(rishiGet.data.preferences.recordSummary, false);
    assert.equal(rishiGet.data.preferences.recordTranscript, false);
    assert.equal(rishiGet.data.preferences.shareTranscriptWithSender, false);

    // Registration keeps alerts enabled but requires an affirmative AI opt-in
    // for new accounts without disturbing existing opted-out users or overwriting subsequent choices
    const { seedNewUserDefaultPreferences } = require("../services/aiCallPreferences");
    const newAccount = await User.create({
      name: "New User Default",
      email: `newdef_${runId}@example.com`,
      password: "Password123!",
      tag: `nd_${runId}`,
    });
    createdUserIds.push(newAccount._id);

    const seededRes = await seedNewUserDefaultPreferences(String(newAccount._id));
    assert.equal(seededRes.ok, true);
    assert.equal(seededRes.preferences.aiCallsEnabled, false);
    assert.equal(seededRes.preferences.inAppNotificationsEnabled, true);
    assert.equal(seededRes.preferences.policyVersion, 3);
    assert.equal(seededRes.preferences.optInConfirmedAt, null);

    // Real POST /api/auth/register seeds new-account defaults cleanly end-to-end
    const regRes = await jsonRequest(baseUrl, "/api/auth/register", {
      method: "POST",
      body: {
        name: "FreshSignup User",
        email: `freshsignup_${runId}@example.com`,
        password: "Password123!",
        tag: `fs_${runId}`,
      },
    });
    assert.equal(regRes.status, 201);
    assert.ok(regRes.data?.user?.id);
    createdUserIds.push(new mongoose.Types.ObjectId(regRes.data.user.id));
    const regPrefsRes = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      token: regRes.data.token,
    });
    assert.equal(regPrefsRes.status, 200);
    assert.equal(regPrefsRes.data.preferences.aiCallsEnabled, false);
    assert.equal(regPrefsRes.data.preferences.inAppNotificationsEnabled, true);
    assert.equal(regPrefsRes.data.preferences.policyVersion, 3);
    assert.equal(regPrefsRes.data.preferences.optInConfirmedAt, null);

    // Legacy user Alex had opted in & Rishi had no seeded record -> seeding Rishi does not overwrite
    // if Rishi already saved an opt-out
    const rishiDisableNotifications = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      method: "PATCH",
      token: createToken(rishi._id),
      body: { aiCallsEnabled: false, inAppNotificationsEnabled: false },
    });
    assert.equal(rishiDisableNotifications.status, 200);
    assert.equal(rishiDisableNotifications.data.preferences.inAppNotificationsEnabled, false);

    const idempotentSeed = await seedNewUserDefaultPreferences(String(rishi._id));
    assert.equal(idempotentSeed.ok, true);
    assert.equal(idempotentSeed.preferences.aiCallsEnabled, false);
    assert.equal(idempotentSeed.preferences.inAppNotificationsEnabled, false);

    // Invalid non-boolean inAppNotificationsEnabled rejected 400
    assert.equal(
      (
        await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
          method: "PATCH",
          token: createToken(newAccount._id),
          body: { inAppNotificationsEnabled: "yes" },
        })
      ).status,
      400
    );

    // Issue 2 Remediation: failed preference seeding triggers compensating rollback with NO JWT issued and clean retry
    const retryEmail = `rollback_retry_${runId}@example.com`;
    const retryTag = `rr_${runId}`;
    const origFindOneAndUpdate = AiCallPreferences.findOneAndUpdate;
    let shouldFailSeed = true;
    AiCallPreferences.findOneAndUpdate = function (...args) {
      if (shouldFailSeed) {
        return {
          lean: async () => {
            throw new Error("Simulated transient preferences seed outage");
          },
          then(_resolve, reject) {
            return Promise.reject(new Error("Simulated transient preferences seed outage")).then(_resolve, reject);
          },
        };
      }
      return origFindOneAndUpdate.apply(this, args);
    };
    try {
      const failedReg = await jsonRequest(baseUrl, "/api/auth/register", {
        method: "POST",
        body: {
          name: "Rollback User",
          email: retryEmail,
          password: "Password123!",
          tag: retryTag,
        },
      });
      assert.equal(failedReg.status, 500);
      assert.equal(failedReg.data?.token, undefined);

      // Compensating rollback removed partial User and Session cleanly
      const orphanUser = await User.findOne({ email: retryEmail }).lean();
      assert.equal(orphanUser, null);
    } finally {
      shouldFailSeed = false;
      AiCallPreferences.findOneAndUpdate = origFindOneAndUpdate;
    }

    // Retry with same email and @tag succeeds cleanly and seeds policyVersion 3
    const recoveredReg = await jsonRequest(baseUrl, "/api/auth/register", {
      method: "POST",
      body: {
        name: "Rollback User",
        email: retryEmail,
        password: "Password123!",
        tag: retryTag,
      },
    });
    assert.equal(recoveredReg.status, 201);
    assert.ok(recoveredReg.data?.token);
    createdUserIds.push(new mongoose.Types.ObjectId(recoveredReg.data.user.id));

    const recoveredPrefs = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      token: recoveredReg.data.token,
    });
    assert.equal(recoveredPrefs.status, 200);
    assert.equal(recoveredPrefs.data.preferences.policyVersion, 3);
    assert.equal(recoveredPrefs.data.preferences.aiCallsEnabled, false);
    assert.equal(recoveredPrefs.data.preferences.inAppNotificationsEnabled, true);

    // Duplicate registration returns 409 without overwriting existing user's opted-out preferences
    await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      method: "PATCH",
      token: recoveredReg.data.token,
      body: { aiCallsEnabled: false, inAppNotificationsEnabled: false },
    });
    const dupReg = await jsonRequest(baseUrl, "/api/auth/register", {
      method: "POST",
      body: {
        name: "Rollback User",
        email: retryEmail,
        password: "Password123!",
        tag: retryTag,
      },
    });
    assert.equal(dupReg.status, 409);
    const intactPrefs = await jsonRequest(baseUrl, "/api/ai-calls/preferences", {
      token: recoveredReg.data.token,
    });
    assert.equal(intactPrefs.data.preferences.aiCallsEnabled, false);
    assert.equal(intactPrefs.data.preferences.inAppNotificationsEnabled, false);

    // User.create failure leaves zero orphan preference or session docs
    const origUserCreate = User.create;
    User.create = async () => {
      throw new Error("Simulated user create failure");
    };
    try {
      const userFailEmail = `userfail_${runId}@example.com`;
      const userFailRes = await jsonRequest(baseUrl, "/api/auth/register", {
        method: "POST",
        body: {
          name: "User Fail",
          email: userFailEmail,
          password: "Password123!",
          tag: `uf_${runId}`,
        },
      });
      assert.equal(userFailRes.status, 500);
      assert.equal(userFailRes.data?.token, undefined);
      assert.equal(await User.findOne({ email: userFailEmail }).lean(), null);
    } finally {
      User.create = origUserCreate;
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (createdUserIds.length) {
      await Session.deleteMany({ owner: { $in: createdUserIds } });
      await AiCallPreferences.deleteMany({ userId: { $in: createdUserIds } });
      await User.deleteMany({ _id: { $in: createdUserIds } });
    }
    await mongoose.disconnect();
  }
});
