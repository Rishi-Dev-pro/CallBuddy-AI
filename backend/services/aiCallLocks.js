const mongoose = require("mongoose");

const scheduleMutexQueues = new Map();

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasDangerousKeys(obj) {
  if (!isPlainObject(obj)) return false;
  return Object.keys(obj).some((k) => k.startsWith("$") || k.includes("."));
}

function validateObjectId(rawId) {
  if (rawId instanceof mongoose.Types.ObjectId) {
    return rawId.toString();
  }
  if (typeof rawId !== "string") return null;
  const str = rawId.trim();
  return /^[a-f0-9]{24}$/i.test(str) && mongoose.Types.ObjectId.isValid(str)
    ? str.toLowerCase()
    : null;
}

/**
 * Serializes async operations on sorted resource keys inside a single Node process
 * so concurrent check-then-act quota updates cannot interleave without risking deadlocks.
 */
async function withScheduleLocks(keys, fn) {
  const uniqueKeys = [...new Set(keys.filter(Boolean))].sort();
  if (uniqueKeys.length === 0) {
    return fn();
  }

  let releaseCurrent;
  const currentGate = new Promise((resolve) => {
    releaseCurrent = resolve;
  });

  const previousChains = [];
  const tails = [];
  for (const key of uniqueKeys) {
    const prev = scheduleMutexQueues.get(key) || Promise.resolve();
    previousChains.push(prev);
    const tail = prev.then(() => currentGate);
    tails.push(tail);
    scheduleMutexQueues.set(key, tail);
  }

  await Promise.all(previousChains);
  try {
    return await fn();
  } finally {
    releaseCurrent();
    for (let i = 0; i < uniqueKeys.length; i += 1) {
      const key = uniqueKeys[i];
      if (scheduleMutexQueues.get(key) === tails[i]) {
        scheduleMutexQueues.delete(key);
      }
    }
  }
}

module.exports = {
  isPlainObject,
  hasDangerousKeys,
  validateObjectId,
  withScheduleLocks,
};
