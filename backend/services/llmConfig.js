const {
  redactSecrets,
  stripControlChars,
  truncateUtf16Safe,
} = require("./intelligence/safetyGuard");

const DEFAULT_LLM_MODEL = "qwen/qwen3.8-27b";

function getLlmModel() {
  const configured = (process.env.LLM_MODEL || "").trim();
  return configured || DEFAULT_LLM_MODEL;
}

function formatLlmError(
  error,
  model = getLlmModel(),
  fallbackMessage = "Something went wrong while talking to CallBuddy AI."
) {
  const safeModel = truncateUtf16Safe(
    redactSecrets(
      stripControlChars(truncateUtf16Safe(String(model || ""), 512), {
        preserveNewlines: false,
      })
    ).trim(),
    120
  ).trim();
  const status = error?.status || error?.statusCode;
  const code = error?.code || error?.error?.code;
  const rawMessage = String(error?.error?.message || error?.message || "");

  if (status === 401 || /api key|authentication|unauthorized/i.test(rawMessage)) {
    return {
      status: 502,
      error: "AI provider authentication failed. Check GROQ_API_KEY configuration.",
    };
  }

  if (
    code === "model_not_found" ||
    status === 404 ||
    /model.*not.*found|does not exist|decommissioned|not supported/i.test(rawMessage)
  ) {
    return {
      status: 502,
      error: `Configured AI model "${safeModel}" is unavailable or unsupported. Update LLM_MODEL in backend/.env.`,
    };
  }

  if (code === "LLM_TIMEOUT" || status === 504) {
    return {
      status: 504,
      error: "CallBuddy AI timed out while generating a response. Please try again.",
    };
  }

  if (status === 429) {
    return {
      status: 429,
      error: "AI provider rate limit reached. Please wait a moment and try again.",
    };
  }

  return {
    status: 500,
    error: redactSecrets(fallbackMessage),
  };
}

module.exports = {
  DEFAULT_LLM_MODEL,
  getLlmModel,
  formatLlmError,
};
