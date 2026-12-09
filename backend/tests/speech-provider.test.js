const test = require("node:test");
const assert = require("node:assert/strict");

const {
  WhisperProvider,
  sanitizeTranscriptOutput,
  DEFAULT_STT_PROMPT,
} = require("../services/speechProvider");

test("Speech Provider & Whisper Artifact Defense Suite", async (t) => {
  await t.test("DEFAULT_STT_PROMPT contains no imperative instruction sentences", () => {
    assert.ok(!/do not add/i.test(DEFAULT_STT_PROMPT));
    assert.ok(!/transcribe natural/i.test(DEFAULT_STT_PROMPT));
  });

  await t.test("sanitizeTranscriptOutput drops instruction echoes and silence hallucinations", () => {
    assert.equal(sanitizeTranscriptOutput("Do not add filler phrases that were not spoken."), "");
    assert.equal(sanitizeTranscriptOutput("Transcribe natural conversational speech."), "");
    assert.equal(sanitizeTranscriptOutput("Thank you for watching."), "");
    assert.equal(sanitizeTranscriptOutput("Thank you."), "");
    assert.equal(sanitizeTranscriptOutput("   "), "");
  });

  await t.test("sanitizeTranscriptOutput preserves legitimate user speech", () => {
    assert.equal(
      sanitizeTranscriptOutput("  Thank you for explaining WebRTC to the team.  "),
      "Thank you for explaining WebRTC to the team."
    );
    assert.equal(
      sanitizeTranscriptOutput("Hello CallBuddy, how does Socket.IO work?"),
      "Hello CallBuddy, how does Socket.IO work?"
    );
  });

  await t.test("WhisperProvider filters prompt leakage returned by transcription API", async () => {
    const provider = new WhisperProvider({
      client: {
        audio: {
          transcriptions: {
            create: async () => ({
              text: "Natural English, Hindi, and Hinglish conversation.",
            }),
          },
        },
      },
    });

    const result = await provider.transcribe(Buffer.alloc(1024, 0), "audio/wav");
    assert.equal(result, "");
  });
});
