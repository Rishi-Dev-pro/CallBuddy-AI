const test = require("node:test");
const assert = require("node:assert/strict");

const {
  DEFAULT_LLM_MODEL,
  getLlmModel,
  formatLlmError,
} = require("../services/llmConfig");
const { createVoiceRoomAiReply } = require("../services/voiceRoomAi");

test("Groq LLM Configuration & Error Formatting Suite", async (t) => {
  await t.test("getLlmModel falls back to DEFAULT_LLM_MODEL when env is unset or blank", () => {
    const prev = process.env.LLM_MODEL;
    try {
      delete process.env.LLM_MODEL;
      assert.equal(getLlmModel(), DEFAULT_LLM_MODEL);

      process.env.LLM_MODEL = "   ";
      assert.equal(getLlmModel(), DEFAULT_LLM_MODEL);
    } finally {
      if (prev === undefined) delete process.env.LLM_MODEL;
      else process.env.LLM_MODEL = prev;
    }
  });

  await t.test("getLlmModel respects configured LLM_MODEL environment variable", () => {
    const prev = process.env.LLM_MODEL;
    try {
      process.env.LLM_MODEL = "openai/gpt-oss-120b";
      assert.equal(getLlmModel(), "openai/gpt-oss-120b");
    } finally {
      if (prev === undefined) delete process.env.LLM_MODEL;
      else process.env.LLM_MODEL = prev;
    }
  });

  await t.test("formatLlmError formats model_not_found cleanly without leaking secrets", () => {
    const formatted = formatLlmError(
      {
        status: 400,
        code: "model_not_found",
        message: "The model `bad-model` does not exist",
      },
      "bad-model"
    );

    assert.equal(formatted.status, 502);
    assert.match(formatted.error, /bad-model/);
    assert.match(formatted.error, /LLM_MODEL/);
  });

  await t.test("formatLlmError maps 401 and 429 errors cleanly", () => {
    const authErr = formatLlmError({ status: 401, message: "Invalid API key sk-secret" });
    assert.equal(authErr.status, 502);
    assert.ok(!authErr.error.includes("sk-secret"));

    const rateErr = formatLlmError({ status: 429, message: "Rate limit" });
    assert.equal(rateErr.status, 429);
  });

  await t.test("createVoiceRoomAiReply sends configured LLM_MODEL to Groq client", async () => {
    const prev = process.env.LLM_MODEL;
    let capturedModel = null;

    try {
      process.env.LLM_MODEL = "qwen/qwen3.8-27b";
      const mockClient = {
        chat: {
          completions: {
            create: async (params) => {
              capturedModel = params.model;
              return {
                choices: [{ message: { content: "Short voice reply." } }],
              };
            },
          },
        },
      };

      const reply = await createVoiceRoomAiReply({
        client: mockClient,
        room: { transcript: [] },
        currentLine: { speakerName: "Alex", content: "Hello CallBuddy" },
      });

      assert.equal(capturedModel, "qwen/qwen3.8-27b");
      assert.equal(reply, "Short voice reply.");
    } finally {
      if (prev === undefined) delete process.env.LLM_MODEL;
      else process.env.LLM_MODEL = prev;
    }
  });
});
