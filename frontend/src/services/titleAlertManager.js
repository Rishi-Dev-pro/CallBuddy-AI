export function createIncomingCallTitleManager({
  doc = typeof document !== "undefined" ? document : null,
  matchMediaFn = typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? (query) => window.matchMedia(query)
    : null,
  intervalMs = 1100,
  setIntervalFn = (...args) => globalThis.setInterval(...args),
  clearIntervalFn = (...args) => globalThis.clearInterval(...args),
} = {}) {
  let baseTitle = null;
  let active = false;
  let destroyed = false;
  let timerId = null;
  let showingAlert = true;
  let alertTitle = "";

  function prefersReducedMotion() {
    if (typeof matchMediaFn !== "function") return false;
    try {
      return Boolean(matchMediaFn("(prefers-reduced-motion: reduce)")?.matches);
    } catch {
      return false;
    }
  }

  function clearFlashTimer() {
    if (timerId !== null) {
      clearIntervalFn(timerId);
      timerId = null;
    }
  }

  function start({ callerType = "human" } = {}) {
    if (destroyed || !doc) return;

    if (!active) {
      baseTitle = typeof doc.title === "string" ? doc.title : "";
    }

    clearFlashTimer();

    // Never display private AI instructions or sensitive metadata in document.title
    const prefix = callerType === "ai" ? "Incoming AI Call" : "Incoming Call";
    alertTitle = baseTitle ? `${prefix} - ${baseTitle}` : prefix;

    active = true;
    showingAlert = true;
    doc.title = alertTitle;

    if (!prefersReducedMotion()) {
      timerId = setIntervalFn(() => {
        if (!active || destroyed || !doc) return;
        showingAlert = !showingAlert;
        doc.title = showingAlert ? alertTitle : baseTitle;
      }, intervalMs);
    }
  }

  function stop() {
    clearFlashTimer();
    if (active && doc && baseTitle !== null) {
      doc.title = baseTitle;
    }
    active = false;
    baseTitle = null;
    alertTitle = "";
    showingAlert = true;
  }

  function destroy() {
    stop();
    destroyed = true;
  }

  function isActive() {
    return active;
  }

  return {
    start,
    stop,
    destroy,
    isActive,
  };
}
