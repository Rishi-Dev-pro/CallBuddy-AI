const {
  INTELLIGENCE_CHANNELS,
  hasUnsafeKeysRecursive,
  isPlainObjectStrict,
} = require("../intelligence/contracts");
const {
  redactSecrets,
  stripBoundaryTags,
  stripControlChars,
  truncateUtf16Safe,
} = require("../intelligence/safetyGuard");

const TOOL_NAME_REGEX = /^[a-z][a-z0-9_]{1,47}$/;
const TOOL_VERSION_REGEX = /^\d+\.\d+\.\d+$/;
const PERMISSION_NAME_REGEX = /^[a-z][a-z0-9_.:-]{1,63}$/;

const TOOL_CATEGORIES = Object.freeze([
  "profile",
  "conversation",
  "memory",
  "system",
  "utility",
  "ai_calls",
]);
const TOOL_CATEGORY_SET = new Set(TOOL_CATEGORIES);

const TOOL_RISK_LEVELS = Object.freeze(["low", "medium", "high", "critical"]);
const TOOL_RISK_LEVEL_SET = new Set(TOOL_RISK_LEVELS);
const TOOL_CHANNEL_SET = new Set(INTELLIGENCE_CHANNELS);

const ALLOWED_DEFINITION_KEYS = new Set([
  "name",
  "description",
  "version",
  "inputSchema",
  "outputSchema",
  "category",
  "riskLevel",
  "allowedChannels",
  "requiredPermissions",
  "requiresConfirmation",
  "timeoutMs",
  "maxOutputBytes",
  "enabled",
  "handler",
  "preflight",
]);

const ALLOWED_SCHEMA_KEYS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "minItems",
  "maxItems",
  "pattern",
  "description",
]);

const ALLOWED_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
]);

const DEFAULT_TOOL_TIMEOUT_MS = 3000;
const MIN_TOOL_TIMEOUT_MS = 50;
const MAX_TOOL_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_OUTPUT_BYTES = 4096;
const MAX_OUTPUT_BYTES_CEILING = 16_384;
const MAX_SCHEMA_DEPTH = 4;
const MAX_SCHEMA_PROPERTIES = 24;
const MAX_OUTPUT_ARRAY_ITEMS = 50;
const MAX_OUTPUT_STRING_CHARS = 1000;
const MAX_PATTERN_INPUT_CHARS = 512;
const COMPILED_SAFE_PATTERNS = new Map();

/**
 * Validates and compiles a string-field regex while blocking known ReDoS constructs:
 * nested quantifiers, quantified alternations, adjacent unbounded repeats, lookarounds,
 * numbered/named backreferences, and >100 repeat bounds.
 */
function assertSafeRegexPattern(pattern) {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > 128) {
    throw createToolValidationError("INVALID_TOOL_SCHEMA", "Invalid regex pattern (1..128 chars).");
  }

  const cached = COMPILED_SAFE_PATTERNS.get(pattern);
  if (cached) {
    return cached;
  }

  const stack = [
    {
      isRoot: true,
      hasInnerRepeat: false,
      hasAlternation: false,
      atomEndUnbounded: false,
      precededByUnbounded: false,
    },
  ];
  let inClass = false;
  let lastPoppedRisky = false;
  let justConsumedQuantifier = false;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    const frame = stack[stack.length - 1];

    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) {
        throw createToolValidationError("INVALID_TOOL_SCHEMA", "Trailing escape in regex pattern.");
      }
      if (!inClass && ((next >= "1" && next <= "9") || next === "k")) {
        throw createToolValidationError(
          "INVALID_TOOL_SCHEMA",
          "Backreferences are not allowed in tool schema regex patterns."
        );
      }
      if (!inClass) {
        frame.precededByUnbounded = frame.atomEndUnbounded;
        frame.atomEndUnbounded = false;
        lastPoppedRisky = false;
        justConsumedQuantifier = false;
      }
      i += 1;
      continue;
    }

    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }

    if (ch === "[") {
      inClass = true;
      frame.precededByUnbounded = frame.atomEndUnbounded;
      frame.atomEndUnbounded = false;
      lastPoppedRisky = false;
      justConsumedQuantifier = false;
      continue;
    }

    if (ch === "(") {
      if (pattern[i + 1] === "?") {
        const lookahead = pattern.slice(i, i + 4);
        if (
          lookahead.startsWith("(?=") ||
          lookahead.startsWith("(?!") ||
          lookahead.startsWith("(?<=") ||
          lookahead.startsWith("(?<!")
        ) {
          throw createToolValidationError(
            "INVALID_TOOL_SCHEMA",
            "Lookaround assertions are not allowed in tool schema regex patterns."
          );
        }
        if (pattern.startsWith("(?:", i)) {
          i += 2;
        } else if (pattern.startsWith("(?<", i)) {
          const gtIdx = pattern.indexOf(">", i + 3);
          if (gtIdx === -1) {
            throw createToolValidationError("INVALID_TOOL_SCHEMA", "Malformed named capture group.");
          }
          i = gtIdx;
        } else {
          const modifierMatch = pattern.slice(i).match(/^\(\?[ims-]+:/);
          if (modifierMatch) {
            i += modifierMatch[0].length - 1;
          } else {
            throw createToolValidationError(
              "INVALID_TOOL_SCHEMA",
              "Unsupported regex group syntax in tool schema."
            );
          }
        }
      }
      frame.precededByUnbounded = frame.atomEndUnbounded;
      frame.atomEndUnbounded = false;
      stack.push({
        isRoot: false,
        hasInnerRepeat: false,
        hasAlternation: false,
        atomEndUnbounded: false,
        precededByUnbounded: false,
      });
      lastPoppedRisky = false;
      justConsumedQuantifier = false;
      continue;
    }

    if (ch === ")") {
      if (stack.length <= 1) {
        throw createToolValidationError("INVALID_TOOL_SCHEMA", "Malformed regex pattern.");
      }
      const popped = stack.pop();
      const parent = stack[stack.length - 1];
      lastPoppedRisky = popped.hasInnerRepeat || popped.hasAlternation;
      if (lastPoppedRisky && !parent.isRoot) {
        parent.hasInnerRepeat = true;
      }
      justConsumedQuantifier = false;
      continue;
    }

    if (ch === "|") {
      if (!frame.isRoot) {
        frame.hasAlternation = true;
      }
      frame.atomEndUnbounded = false;
      frame.precededByUnbounded = false;
      lastPoppedRisky = false;
      justConsumedQuantifier = false;
      continue;
    }

    // Lazy quantifier modifier (`*?`, `+?`, `??`, `{m,n}?`) does not create a second repetition layer
    if (ch === "?" && justConsumedQuantifier) {
      justConsumedQuantifier = false;
      continue;
    }

    let isQuantifier = false;
    let isRepeatingQuantifier = false;
    let isUnboundedQuantifier = false;

    if (ch === "*" || ch === "+") {
      isQuantifier = true;
      isRepeatingQuantifier = true;
      isUnboundedQuantifier = true;
    } else if (ch === "?") {
      isQuantifier = true;
      isRepeatingQuantifier = false;
      isUnboundedQuantifier = false;
    } else if (ch === "{") {
      const tail = pattern.slice(i);
      const braceMatch = tail.match(/^\{(\d+)(,(\d*))?\}/);
      if (braceMatch) {
        const minRep = Number(braceMatch[1]);
        const hasComma = braceMatch[2] !== undefined;
        const maxStr = braceMatch[3];
        const maxRep = !hasComma ? minRep : maxStr === "" ? Infinity : Number(maxStr);
        if (
          !Number.isFinite(minRep) ||
          minRep > 100 ||
          (Number.isFinite(maxRep) && (maxRep > 100 || maxRep < minRep))
        ) {
          throw createToolValidationError(
            "INVALID_TOOL_SCHEMA",
            "Regex repeat count cannot exceed 100 in tool schemas."
          );
        }
        isQuantifier = true;
        isRepeatingQuantifier = !Number.isFinite(maxRep) || maxRep > 1;
        isUnboundedQuantifier = !Number.isFinite(maxRep);
        i += braceMatch[0].length - 1;
      }
    }

    if (isQuantifier) {
      if (lastPoppedRisky && isRepeatingQuantifier) {
        throw createToolValidationError(
          "INVALID_TOOL_SCHEMA",
          "Nested quantifiers or quantified alternations are rejected for ReDoS safety."
        );
      }
      if (isUnboundedQuantifier && frame.precededByUnbounded) {
        throw createToolValidationError(
          "INVALID_TOOL_SCHEMA",
          "Adjacent unbounded quantifiers are rejected for ReDoS safety."
        );
      }
      if (!frame.isRoot) {
        frame.hasInnerRepeat = true;
      }
      frame.atomEndUnbounded = isUnboundedQuantifier;
      frame.precededByUnbounded = false;
      lastPoppedRisky = false;
      justConsumedQuantifier = true;
      continue;
    }

    if (ch === "^" || ch === "$") {
      lastPoppedRisky = false;
      justConsumedQuantifier = false;
      continue;
    }

    frame.precededByUnbounded = frame.atomEndUnbounded;
    frame.atomEndUnbounded = false;
    lastPoppedRisky = false;
    justConsumedQuantifier = false;
  }

  if (inClass || stack.length !== 1) {
    throw createToolValidationError("INVALID_TOOL_SCHEMA", "Malformed regex pattern.");
  }

  let compiled;
  try {
    compiled = new RegExp(pattern);
  } catch {
    throw createToolValidationError("INVALID_TOOL_SCHEMA", "Malformed regex pattern.");
  }
  if (COMPILED_SAFE_PATTERNS.size >= 256) {
    const oldestKey = COMPILED_SAFE_PATTERNS.keys().next().value;
    if (oldestKey !== undefined) COMPILED_SAFE_PATTERNS.delete(oldestKey);
  }
  COMPILED_SAFE_PATTERNS.set(pattern, compiled);
  return compiled;
}

function createToolValidationError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function assertNoUnsafeAccessors(obj, code = "UNSAFE_OBJECT") {
  if (!isPlainObjectStrict(obj)) {
    throw createToolValidationError(code, "Value must be a plain object.");
  }
  if (Object.getOwnPropertySymbols(obj).length > 0) {
    throw createToolValidationError(code, "Symbol properties are not allowed.");
  }
  for (const key of Object.getOwnPropertyNames(obj)) {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc || typeof desc.get === "function" || typeof desc.set === "function") {
      throw createToolValidationError(code, `Accessor properties are not allowed (${key}).`);
    }
  }
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
    return Object.freeze(value);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    deepFreeze(value[key]);
  }
  return Object.freeze(value);
}

/**
 * Validates and deep-clones a restricted JSON-Schema object for tool inputs/outputs.
 */
function validateAndCloneSchemaNode(node, depth = 0, { isRoot = false } = {}) {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw createToolValidationError("INVALID_TOOL_SCHEMA", "Tool schema exceeds max nesting depth.");
  }
  if (!isPlainObjectStrict(node) || hasUnsafeKeysRecursive(node)) {
    throw createToolValidationError("INVALID_TOOL_SCHEMA", "Tool schema node must be a safe plain object.");
  }

  for (const key of Object.getOwnPropertyNames(node)) {
    if (!ALLOWED_SCHEMA_KEYS.has(key)) {
      throw createToolValidationError(
        "INVALID_TOOL_SCHEMA",
        `Unsupported schema field "${key}".`
      );
    }
  }

  const type = node.type;
  if (typeof type !== "string" || !ALLOWED_SCHEMA_TYPES.has(type)) {
    throw createToolValidationError("INVALID_TOOL_SCHEMA", "Schema node requires a valid type.");
  }
  if (isRoot && type !== "object") {
    throw createToolValidationError("INVALID_TOOL_SCHEMA", "Root tool schema type must be 'object'.");
  }

  const cloned = { type };
  if (node.description !== undefined) {
    if (typeof node.description !== "string" || node.description.length > 240) {
      throw createToolValidationError("INVALID_TOOL_SCHEMA", "Schema description must be <= 240 chars.");
    }
    cloned.description = stripControlChars(node.description, { preserveNewlines: false }).trim();
  }

  if (type === "object") {
    const props = node.properties === undefined ? {} : node.properties;
    if (!isPlainObjectStrict(props)) {
      throw createToolValidationError("INVALID_TOOL_SCHEMA", "Object schema properties must be a plain object.");
    }
    const propKeys = Object.getOwnPropertyNames(props);
    if (propKeys.length > MAX_SCHEMA_PROPERTIES) {
      throw createToolValidationError("INVALID_TOOL_SCHEMA", "Too many schema properties.");
    }
    const clonedProps = {};
    for (const propName of propKeys) {
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(propName)) {
        throw createToolValidationError(
          "INVALID_TOOL_SCHEMA",
          `Invalid schema property name "${propName}".`
        );
      }
      clonedProps[propName] = validateAndCloneSchemaNode(props[propName], depth + 1);
    }
    cloned.properties = clonedProps;

    if (node.required !== undefined) {
      if (!Array.isArray(node.required)) {
        throw createToolValidationError("INVALID_TOOL_SCHEMA", "Schema required must be an array.");
      }
      const seenReq = new Set();
      for (const reqKey of node.required) {
        if (typeof reqKey !== "string" || !Object.prototype.hasOwnProperty.call(clonedProps, reqKey)) {
          throw createToolValidationError(
            "INVALID_TOOL_SCHEMA",
            `Required field "${String(reqKey)}" must exist in properties.`
          );
        }
        seenReq.add(reqKey);
      }
      cloned.required = [...seenReq];
    } else {
      cloned.required = [];
    }

    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== "boolean") {
      throw createToolValidationError("INVALID_TOOL_SCHEMA", "additionalProperties must be boolean.");
    }
    if (node.additionalProperties === true) {
      throw createToolValidationError(
        "INVALID_TOOL_SCHEMA",
        "Object tool schemas must disallow undeclared additionalProperties (set false)."
      );
    }
    cloned.additionalProperties = false;
  } else if (type === "array") {
    if (!node.items) {
      throw createToolValidationError("INVALID_TOOL_SCHEMA", "Array schema requires items.");
    }
    cloned.items = validateAndCloneSchemaNode(node.items, depth + 1);
    if (node.minItems !== undefined) {
      if (!Number.isInteger(node.minItems) || node.minItems < 0) {
        throw createToolValidationError("INVALID_TOOL_SCHEMA", "Invalid minItems.");
      }
      cloned.minItems = node.minItems;
    }
    if (node.maxItems !== undefined) {
      if (!Number.isInteger(node.maxItems) || node.maxItems < 0 || node.maxItems > 200) {
        throw createToolValidationError("INVALID_TOOL_SCHEMA", "Invalid maxItems (0..200).");
      }
      cloned.maxItems = node.maxItems;
    }
    if (cloned.minItems !== undefined && cloned.maxItems !== undefined && cloned.minItems > cloned.maxItems) {
      throw createToolValidationError("INVALID_TOOL_SCHEMA", "minItems cannot exceed maxItems.");
    }
  } else if (type === "string") {
    if (node.minLength !== undefined) {
      if (!Number.isInteger(node.minLength) || node.minLength < 0) {
        throw createToolValidationError("INVALID_TOOL_SCHEMA", "Invalid minLength.");
      }
      cloned.minLength = node.minLength;
    }
    if (node.maxLength !== undefined) {
      if (!Number.isInteger(node.maxLength) || node.maxLength < 1 || node.maxLength > 4000) {
        throw createToolValidationError("INVALID_TOOL_SCHEMA", "Invalid maxLength (1..4000).");
      }
      cloned.maxLength = node.maxLength;
    }
    if (cloned.minLength !== undefined && cloned.maxLength !== undefined && cloned.minLength > cloned.maxLength) {
      throw createToolValidationError("INVALID_TOOL_SCHEMA", "minLength cannot exceed maxLength.");
    }
    if (node.pattern !== undefined) {
      assertSafeRegexPattern(node.pattern);
      if (cloned.maxLength === undefined || cloned.maxLength > MAX_PATTERN_INPUT_CHARS) {
        throw createToolValidationError(
          "INVALID_TOOL_SCHEMA",
          `Pattern-validated string fields must specify maxLength <= ${MAX_PATTERN_INPUT_CHARS}.`
        );
      }
      cloned.pattern = node.pattern;
    }
  } else if (type === "number" || type === "integer") {
    if (node.minimum !== undefined) {
      if (typeof node.minimum !== "number" || !Number.isFinite(node.minimum)) {
        throw createToolValidationError("INVALID_TOOL_SCHEMA", "Invalid minimum.");
      }
      cloned.minimum = node.minimum;
    }
    if (node.maximum !== undefined) {
      if (typeof node.maximum !== "number" || !Number.isFinite(node.maximum)) {
        throw createToolValidationError("INVALID_TOOL_SCHEMA", "Invalid maximum.");
      }
      cloned.maximum = node.maximum;
    }
    if (cloned.minimum !== undefined && cloned.maximum !== undefined && cloned.minimum > cloned.maximum) {
      throw createToolValidationError("INVALID_TOOL_SCHEMA", "minimum cannot exceed maximum.");
    }
  }

  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length === 0 || node.enum.length > 32) {
      throw createToolValidationError("INVALID_TOOL_SCHEMA", "Schema enum must have 1..32 values.");
    }
    for (const val of node.enum) {
      if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") {
        throw createToolValidationError("INVALID_TOOL_SCHEMA", "Schema enum entries must be primitives.");
      }
      if (type === "string" && typeof val !== "string") {
        throw createToolValidationError("INVALID_TOOL_SCHEMA", "String enum entries must be strings.");
      }
      if (type === "boolean" && typeof val !== "boolean") {
        throw createToolValidationError("INVALID_TOOL_SCHEMA", "Boolean enum entries must be booleans.");
      }
      if ((type === "number" || type === "integer") && (typeof val !== "number" || !Number.isFinite(val) || (type === "integer" && !Number.isInteger(val)))) {
        throw createToolValidationError("INVALID_TOOL_SCHEMA", "Numeric enum entries must match schema type.");
      }
    }
    cloned.enum = [...node.enum];
  }

  return cloned;
}

/**
 * Validates and normalizes a complete Phase 7 tool definition supplied by trusted server code.
 */
function validateToolDefinition(rawDef) {
  assertNoUnsafeAccessors(rawDef, "INVALID_TOOL_DEFINITION");

  for (const key of Object.getOwnPropertyNames(rawDef)) {
    if (!ALLOWED_DEFINITION_KEYS.has(key)) {
      throw createToolValidationError(
        "INVALID_TOOL_DEFINITION",
        `Unexpected tool definition field "${key}".`
      );
    }
  }

  const name = typeof rawDef.name === "string" ? rawDef.name.trim() : "";
  if (!TOOL_NAME_REGEX.test(name)) {
    throw createToolValidationError(
      "INVALID_TOOL_NAME",
      "Tool name must match ^[a-z][a-z0-9_]{1,47}$."
    );
  }

  const description =
    typeof rawDef.description === "string"
      ? stripControlChars(rawDef.description, { preserveNewlines: false }).trim()
      : "";
  if (!description || description.length > 400) {
    throw createToolValidationError(
      "INVALID_TOOL_DEFINITION",
      "Tool description must be 1..400 chars."
    );
  }

  const version = typeof rawDef.version === "string" ? rawDef.version.trim() : "";
  if (!TOOL_VERSION_REGEX.test(version)) {
    throw createToolValidationError(
      "INVALID_TOOL_DEFINITION",
      "Tool version must match semver x.y.z."
    );
  }

  const category = typeof rawDef.category === "string" ? rawDef.category.trim().toLowerCase() : "";
  if (!TOOL_CATEGORY_SET.has(category)) {
    throw createToolValidationError(
      "INVALID_TOOL_DEFINITION",
      `Unsupported tool category "${String(rawDef.category || "")}".`
    );
  }

  const riskLevel = typeof rawDef.riskLevel === "string" ? rawDef.riskLevel.trim().toLowerCase() : "";
  if (!TOOL_RISK_LEVEL_SET.has(riskLevel)) {
    throw createToolValidationError(
      "INVALID_TOOL_DEFINITION",
      `Unsupported risk level "${String(rawDef.riskLevel || "")}".`
    );
  }

  if (typeof rawDef.requiresConfirmation !== "boolean") {
    throw createToolValidationError(
      "INVALID_TOOL_DEFINITION",
      "requiresConfirmation must be a boolean."
    );
  }
  if (riskLevel === "high" && rawDef.requiresConfirmation !== true) {
    throw createToolValidationError(
      "INVALID_TOOL_DEFINITION",
      "High-risk tools must enforce requiresConfirmation: true."
    );
  }

  if (typeof rawDef.enabled !== "boolean") {
    throw createToolValidationError("INVALID_TOOL_DEFINITION", "enabled must be a boolean.");
  }
  if (riskLevel === "critical" && rawDef.enabled === true) {
    throw createToolValidationError(
      "INVALID_TOOL_DEFINITION",
      "Critical-risk tools cannot be enabled in Phase 7."
    );
  }

  if (!Array.isArray(rawDef.allowedChannels) || rawDef.allowedChannels.length === 0) {
    throw createToolValidationError(
      "INVALID_TOOL_DEFINITION",
      "allowedChannels must be a non-empty array."
    );
  }
  const channelSet = new Set();
  for (const ch of rawDef.allowedChannels) {
    if (typeof ch !== "string" || !TOOL_CHANNEL_SET.has(ch) || channelSet.has(ch)) {
      throw createToolValidationError(
        "INVALID_TOOL_DEFINITION",
        `Invalid or duplicate channel "${String(ch)}".`
      );
    }
    channelSet.add(ch);
  }

  if (!Array.isArray(rawDef.requiredPermissions) || rawDef.requiredPermissions.length > 16) {
    throw createToolValidationError(
      "INVALID_TOOL_DEFINITION",
      "requiredPermissions must be an array of at most 16 permission strings."
    );
  }
  const permSet = new Set();
  for (const perm of rawDef.requiredPermissions) {
    if (typeof perm !== "string" || !PERMISSION_NAME_REGEX.test(perm) || permSet.has(perm)) {
      throw createToolValidationError(
        "INVALID_TOOL_DEFINITION",
        `Invalid or duplicate permission "${String(perm)}".`
      );
    }
    permSet.add(perm);
  }

  const timeoutMs =
    rawDef.timeoutMs === undefined ? DEFAULT_TOOL_TIMEOUT_MS : rawDef.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TOOL_TIMEOUT_MS || timeoutMs > MAX_TOOL_TIMEOUT_MS) {
    throw createToolValidationError(
      "INVALID_TOOL_DEFINITION",
      `timeoutMs must be an integer between ${MIN_TOOL_TIMEOUT_MS} and ${MAX_TOOL_TIMEOUT_MS}.`
    );
  }

  const maxOutputBytes =
    rawDef.maxOutputBytes === undefined ? DEFAULT_MAX_OUTPUT_BYTES : rawDef.maxOutputBytes;
  if (
    !Number.isInteger(maxOutputBytes) ||
    maxOutputBytes < 256 ||
    maxOutputBytes > MAX_OUTPUT_BYTES_CEILING
  ) {
    throw createToolValidationError(
      "INVALID_TOOL_DEFINITION",
      `maxOutputBytes must be an integer between 256 and ${MAX_OUTPUT_BYTES_CEILING}.`
    );
  }

  if (typeof rawDef.handler !== "function") {
    throw createToolValidationError("INVALID_TOOL_DEFINITION", "Tool handler must be a function.");
  }
  if (rawDef.preflight !== undefined && typeof rawDef.preflight !== "function") {
    throw createToolValidationError("INVALID_TOOL_DEFINITION", "Tool preflight must be a function when provided.");
  }

  const inputSchema = validateAndCloneSchemaNode(rawDef.inputSchema, 0, { isRoot: true });
  const outputSchema = validateAndCloneSchemaNode(rawDef.outputSchema, 0, { isRoot: true });

  const metadata = deepFreeze({
    name,
    description,
    version,
    category,
    riskLevel,
    allowedChannels: [...channelSet],
    requiredPermissions: [...permSet],
    requiresConfirmation: rawDef.requiresConfirmation,
    timeoutMs,
    maxOutputBytes,
    enabled: rawDef.enabled,
    inputSchema,
    outputSchema,
  });

  return {
    metadata,
    handler: rawDef.handler,
    preflight: rawDef.preflight || null,
  };
}

/**
 * Validates runtime input arguments or handler output values strictly against a validated schema node.
 */
function validateAgainstSchema(value, schema, path = "$") {
  if (value === undefined) {
    return { valid: false, error: `${path} is required.` };
  }

  const type = schema.type;
  if (type === "object") {
    if (!isPlainObjectStrict(value) || hasUnsafeKeysRecursive(value)) {
      return { valid: false, error: `${path} must be a safe plain object.` };
    }
    const props = schema.properties || {};
    const required = schema.required || [];

    for (const reqField of required) {
      if (!Object.prototype.hasOwnProperty.call(value, reqField) || value[reqField] === undefined) {
        return { valid: false, error: `${path}.${reqField} is required.` };
      }
    }

    for (const key of Object.getOwnPropertyNames(value)) {
      const hasDeclared = Object.prototype.hasOwnProperty.call(props, key);
      if (!hasDeclared) {
        if (schema.additionalProperties === false) {
          return { valid: false, error: `${path}.${key} is not allowed.` };
        }
        continue;
      }
      const subRes = validateAgainstSchema(value[key], props[key], `${path}.${key}`);
      if (!subRes.valid) return subRes;
    }
    return { valid: true, error: null };
  }

  if (type === "array") {
    if (!Array.isArray(value)) {
      return { valid: false, error: `${path} must be an array.` };
    }
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      return { valid: false, error: `${path} has fewer than ${schema.minItems} items.` };
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      return { valid: false, error: `${path} exceeds ${schema.maxItems} items.` };
    }
    for (let i = 0; i < value.length; i += 1) {
      const itemRes = validateAgainstSchema(value[i], schema.items, `${path}[${i}]`);
      if (!itemRes.valid) return itemRes;
    }
    return { valid: true, error: null };
  }

  if (type === "string") {
    if (typeof value !== "string") {
      return { valid: false, error: `${path} must be a string.` };
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      return { valid: false, error: `${path} shorter than ${schema.minLength}.` };
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      return { valid: false, error: `${path} longer than ${schema.maxLength}.` };
    }
    if (schema.pattern !== undefined) {
      if (value.length > MAX_PATTERN_INPUT_CHARS) {
        return { valid: false, error: `${path} exceeds pattern length cap (${MAX_PATTERN_INPUT_CHARS}).` };
      }
      const re = assertSafeRegexPattern(schema.pattern);
      if (!re.test(value)) {
        return { valid: false, error: `${path} failed pattern check.` };
      }
    }
  } else if (type === "integer" || type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return { valid: false, error: `${path} must be a finite number.` };
    }
    if (type === "integer" && !Number.isInteger(value)) {
      return { valid: false, error: `${path} must be an integer.` };
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      return { valid: false, error: `${path} below minimum ${schema.minimum}.` };
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      return { valid: false, error: `${path} exceeds maximum ${schema.maximum}.` };
    }
  } else if (type === "boolean") {
    if (typeof value !== "boolean") {
      return { valid: false, error: `${path} must be a boolean.` };
    }
  }

  if (schema.enum && !schema.enum.includes(value)) {
    return { valid: false, error: `${path} must match one of enum values.` };
  }

  return { valid: true, error: null };
}

function sanitizeToolValueRecursive(value, depth = 0) {
  if (depth > MAX_SCHEMA_DEPTH + 1) return "[TRUNCATED]";
  if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
    return value;
  }
  if (typeof value === "string") {
    const boundedRaw = truncateUtf16Safe(value, MAX_OUTPUT_STRING_CHARS * 4);
    const clean = stripBoundaryTags(
      redactSecrets(stripControlChars(boundedRaw, { preserveNewlines: true }))
    )
      .replace(/\r\n|\r/g, "\n")
      .trim();
    return truncateUtf16Safe(clean, MAX_OUTPUT_STRING_CHARS);
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_OUTPUT_ARRAY_ITEMS)
      .map((item) => sanitizeToolValueRecursive(item, depth + 1));
  }
  if (isPlainObjectStrict(value)) {
    const out = {};
    for (const key of Object.getOwnPropertyNames(value).slice(0, MAX_SCHEMA_PROPERTIES)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || typeof desc.get === "function" || typeof desc.set === "function") continue;
      Object.defineProperty(out, key, {
        value: sanitizeToolValueRecursive(desc.value, depth + 1),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out;
  }
  return null;
}

/**
 * Sanitizes tool output payloads and enforces serialized UTF-8 byte limits.
 */
function sanitizeAndBoundToolOutput(rawOutput, { maxBytes = DEFAULT_MAX_OUTPUT_BYTES } = {}) {
  const sanitized = sanitizeToolValueRecursive(rawOutput, 0);
  const effectiveMax = Math.max(256, Math.min(MAX_OUTPUT_BYTES_CEILING, Number(maxBytes) || DEFAULT_MAX_OUTPUT_BYTES));
  const serialized = JSON.stringify(sanitized);
  const byteLen = Buffer.byteLength(serialized, "utf8");
  if (byteLen > effectiveMax) {
    return {
      ok: false,
      error: `Tool output (${byteLen} bytes) exceeded maximum allowed ${effectiveMax} bytes.`,
      data: null,
      serialized: "",
      byteLen,
    };
  }
  return {
    ok: true,
    error: null,
    data: sanitized,
    serialized,
    byteLen,
  };
}

module.exports = {
  TOOL_NAME_REGEX,
  TOOL_CATEGORIES,
  TOOL_RISK_LEVELS,
  DEFAULT_TOOL_TIMEOUT_MS,
  MAX_TOOL_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  MAX_OUTPUT_BYTES_CEILING,
  validateToolDefinition,
  validateAgainstSchema,
  sanitizeAndBoundToolOutput,
  createToolValidationError,
  deepFreeze,
};
