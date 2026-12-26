const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function stripTrailingSlashes(url) {
  return String(url || "").replace(/\/+$/, "");
}

function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Resolves the backend REST and Socket.IO base URL cleanly for localhost,
 * LAN mobile browsers, and deployed origins without leaving localhost stuck
 * when a LAN page is opened from another device.
 */
export function resolveApiBaseUrl({
  envApiUrl = import.meta.env?.VITE_API_URL,
  locationObj = globalThis.window?.location,
} = {}) {
  const configured = typeof envApiUrl === "string" ? stripTrailingSlashes(envApiUrl.trim()) : "";
  const pageHostname = locationObj?.hostname ? String(locationObj.hostname).toLowerCase() : "";
  const pageProtocol = locationObj?.protocol === "https:" ? "https:" : "http:";

  if (configured) {
    if (pageHostname && !LOOPBACK_HOSTS.has(pageHostname) && isLoopbackUrl(configured)) {
      try {
        const parsed = new URL(configured);
        const portSuffix = parsed.port ? `:${parsed.port}` : ":5000";
        return `${pageProtocol}//${locationObj.hostname}${portSuffix}`;
      } catch {
        // Fall through to dynamic host resolution below
      }
    }
    return configured;
  }

  if (locationObj?.hostname) {
    return `${pageProtocol}//${locationObj.hostname}:5000`;
  }

  return "http://localhost:5000";
}

/**
 * Resolves the public frontend app origin used for shareable Voice Room links.
 */
export function resolvePublicAppUrl({
  envPublicAppUrl = import.meta.env?.VITE_PUBLIC_APP_URL,
  locationObj = globalThis.window?.location,
} = {}) {
  const configured =
    typeof envPublicAppUrl === "string" ? stripTrailingSlashes(envPublicAppUrl.trim()) : "";
  const pageOrigin = locationObj?.origin ? stripTrailingSlashes(locationObj.origin) : "";
  const pageHostname = locationObj?.hostname ? String(locationObj.hostname).toLowerCase() : "";

  if (configured) {
    if (pageOrigin && pageHostname && !LOOPBACK_HOSTS.has(pageHostname) && isLoopbackUrl(configured)) {
      return pageOrigin;
    }
    return configured;
  }

  return pageOrigin || "http://localhost:5173";
}

export const API_URL = resolveApiBaseUrl();
export const PUBLIC_APP_URL = resolvePublicAppUrl();
