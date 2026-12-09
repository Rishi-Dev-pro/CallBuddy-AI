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
      error: `Configured AI model "${model}" is unavailable or unsupported. Update LLM_MODEL in backend/.env.`,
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
    error: fallbackMessage,
  };
}

module.exports = {
  DEFAULT_LLM_MODEL,
  getLlmModel,
  formatLlmError,
};
