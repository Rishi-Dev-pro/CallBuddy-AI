import test from "node:test";
import assert from "node:assert/strict";
import { resolveApiBaseUrl, resolvePublicAppUrl } from "../src/config/api.js";

test("resolveApiBaseUrl preserves localhost dev and rewrites loopback env when accessed via LAN IP", () => {
  assert.equal(
    resolveApiBaseUrl({
      envApiUrl: "http://localhost:5000",
      locationObj: { protocol: "http:", hostname: "localhost", origin: "http://localhost:5173" },
    }),
    "http://localhost:5000"
  );

  // If frontend/.env still has localhost while phone visits https://10.166.54.134:5173,
  // Android must NEVER attempt to call localhost
  assert.equal(
    resolveApiBaseUrl({
      envApiUrl: "http://localhost:5000/",
      locationObj: { protocol: "https:", hostname: "10.166.54.134", origin: "https://10.166.54.134:5173" },
    }),
    "https://10.166.54.134:5000"
  );

  // Explicit LAN URL is preserved verbatim
  assert.equal(
    resolveApiBaseUrl({
      envApiUrl: "https://10.166.54.134:5000/",
      locationObj: { protocol: "https:", hostname: "10.166.54.134", origin: "https://10.166.54.134:5173" },
    }),
    "https://10.166.54.134:5000"
  );

  // Explicit production or tunnel URL is never rewritten
  assert.equal(
    resolveApiBaseUrl({
      envApiUrl: "https://api.callbuddy.example.com/",
      locationObj: { protocol: "https:", hostname: "app.callbuddy.example.com", origin: "https://app.callbuddy.example.com" },
    }),
    "https://api.callbuddy.example.com"
  );

  // Unset env derives dynamically from window.location
  assert.equal(
    resolveApiBaseUrl({
      envApiUrl: "",
      locationObj: { protocol: "https:", hostname: "10.166.54.134", origin: "https://10.166.54.134:5173" },
    }),
    "https://10.166.54.134:5000"
  );

  // Bracketed IPv6 loopback URL is also rewritten on LAN browsers
  assert.equal(
    resolveApiBaseUrl({
      envApiUrl: "http://[::1]:5000",
      locationObj: { protocol: "https:", hostname: "10.166.54.134", origin: "https://10.166.54.134:5173" },
    }),
    "https://10.166.54.134:5000"
  );
});

test("resolvePublicAppUrl supports LAN Voice Room share links without breaking localhost or production", () => {
  assert.equal(
    resolvePublicAppUrl({
      envPublicAppUrl: "http://localhost:5173",
      locationObj: { protocol: "https:", hostname: "10.166.54.134", origin: "https://10.166.54.134:5173" },
    }),
    "https://10.166.54.134:5173"
  );

  assert.equal(
    resolvePublicAppUrl({
      envPublicAppUrl: "https://demo.trycloudflare.com/",
      locationObj: { protocol: "https:", hostname: "demo.trycloudflare.com", origin: "https://demo.trycloudflare.com" },
    }),
    "https://demo.trycloudflare.com"
  );
});
