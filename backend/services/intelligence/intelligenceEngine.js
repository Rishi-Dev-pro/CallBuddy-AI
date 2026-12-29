function createIntelligenceEngine({ orchestrator }) {
  return {
    generateTurn: (request) => orchestrator.executeTurn(request),
  };
}

module.exports = {
  createIntelligenceEngine,
};
