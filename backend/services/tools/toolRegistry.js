const {
  createToolValidationError,
  deepFreeze,
  validateToolDefinition,
} = require("./toolSchema");

const REGISTRY_RECORDS = new WeakMap();

/**
 * Private module-internal executable resolver so exported `toolRegistry` surfaces never leak raw handlers.
 */
function resolveExecutableTool(toolRegistry, name) {
  if (!toolRegistry || typeof name !== "string") return null;
  const records = REGISTRY_RECORDS.get(toolRegistry);
  return records ? records.get(name.trim()) || null : null;
}

/**
 * Centralized, immutable server-owned Tool Registry.
 * Stores handler references in module-private storage while exposing frozen metadata snapshots to callers.
 */
function createToolRegistry() {
  const recordsByName = new Map();
  let frozen = false;

  function registerTool(rawDefinition) {
    if (frozen) {
      throw createToolValidationError(
        "TOOL_REGISTRY_FROZEN",
        "Cannot register tools after registry has been frozen."
      );
    }

    const { metadata, handler, preflight } = validateToolDefinition(rawDefinition);
    if (recordsByName.has(metadata.name)) {
      throw createToolValidationError(
        "DUPLICATE_TOOL",
        `Tool "${metadata.name}" is already registered.`
      );
    }

    recordsByName.set(
      metadata.name,
      Object.freeze({
        metadata,
        handler,
        preflight: preflight || null,
      })
    );

    return metadata;
  }

  function registerTools(definitions = []) {
    if (!Array.isArray(definitions)) {
      throw createToolValidationError("INVALID_TOOL_DEFINITION", "Tools list must be an array.");
    }
    return definitions.map((def) => registerTool(def));
  }

  function freeze() {
    frozen = true;
    return api;
  }

  function isFrozen() {
    return frozen;
  }

  function hasTool(name) {
    if (typeof name !== "string") return false;
    return recordsByName.has(name.trim());
  }

  function getToolMetadata(name) {
    if (typeof name !== "string") return null;
    const record = recordsByName.get(name.trim());
    return record ? record.metadata : null;
  }

  function listToolsMetadata({ includeDisabled = true, channel = null } = {}) {
    const out = [];
    for (const record of recordsByName.values()) {
      const meta = record.metadata;
      if (!includeDisabled && !meta.enabled) continue;
      if (channel && !meta.allowedChannels.includes(channel)) continue;
      out.push(meta);
    }
    return deepFreeze(out);
  }

  function buildModelToolSpecs(allowedToolNames = []) {
    if (!Array.isArray(allowedToolNames) || allowedToolNames.length === 0) {
      return [];
    }
    const specs = [];
    const seen = new Set();
    for (const rawName of allowedToolNames) {
      const toolName = typeof rawName === "string" ? rawName.trim() : "";
      if (!toolName || seen.has(toolName)) continue;
      const record = recordsByName.get(toolName);
      if (!record || !record.metadata.enabled) continue;
      seen.add(toolName);
      const { name, description, inputSchema } = record.metadata;
      specs.push({
        type: "function",
        function: {
          name,
          description,
          parameters: inputSchema,
        },
      });
    }
    return specs;
  }

  const api = Object.freeze({
    registerTool,
    registerTools,
    freeze,
    isFrozen,
    hasTool,
    getToolMetadata,
    listToolsMetadata,
    buildModelToolSpecs,
  });

  REGISTRY_RECORDS.set(api, recordsByName);

  return api;
}

module.exports = {
  createToolRegistry,
  resolveExecutableTool,
};
