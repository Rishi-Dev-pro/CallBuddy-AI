const { createModelGateway } = require("./modelGateway");
const { createConversationOrchestrator } = require("./conversationOrchestrator");
const { createIntelligenceEngine } = require("./intelligenceEngine");
const { getLlmModel } = require("../llmConfig");

function createCentralIntelligence({
  groqClient = null,
  persistentMemoryStore = null,
  defaultModelResolver = getLlmModel,
  defaultTimeoutMs = 15_000,
} = {}) {
  const modelGateway = createModelGateway({
    groqClient,
    defaultModelResolver,
    defaultTimeoutMs,
  });
  const orchestrator = createConversationOrchestrator({
    modelGateway,
    persistentMemoryStore,
  });
  return createIntelligenceEngine({ orchestrator });
}

module.exports = {
  createCentralIntelligence,
};
