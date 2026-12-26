const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  parseAllowedOrigins,
  isOriginAllowed,
  resolveServerTlsOptions,
} = require("../server");

test("LAN CORS origin allowlist permits localhost & configured LAN origin without wildcard exposure", () => {
  const allowed = parseAllowedOrigins("http://localhost:5173, https://10.166.54.134:5173");
  assert.deepEqual(allowed, ["http://localhost:5173", "https://10.166.54.134:5173"]);

  assert.equal(isOriginAllowed("http://localhost:5173", allowed), true);
  assert.equal(isOriginAllowed("https://localhost:5173", allowed), true);
  assert.equal(isOriginAllowed("http://127.0.0.1:5173", allowed), true);
  assert.equal(isOriginAllowed("https://10.166.54.134:5173", allowed), true);

  // Reject unconfigured external origins and HTTP version if only HTTPS LAN origin is configured
  assert.equal(isOriginAllowed("https://evil.example.com", allowed), false);
  assert.equal(isOriginAllowed("http://10.166.54.134:5173", allowed), false);
  assert.equal(isOriginAllowed("https://192.168.1.99:5173", allowed), false);
});

test("resolveServerTlsOptions keeps HTTP by default and validates TLS cert/key pairs safely", () => {
  assert.equal(resolveServerTlsOptions({}), null);

  assert.throws(
    () => resolveServerTlsOptions({ SSL_CERT_FILE: "only-cert.crt" }),
    /Both SSL_CERT_FILE and SSL_KEY_FILE/i
  );

  assert.throws(
    () =>
      resolveServerTlsOptions({
        SSL_CERT_FILE: "/nonexistent/cert.crt",
        SSL_KEY_FILE: "/nonexistent/key.key",
      }),
    /does not exist/i
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "callbuddy-tls-"));
  try {
    const certPath = path.join(tmpDir, "cert.pem");
    const keyPath = path.join(tmpDir, "key.pem");
    fs.writeFileSync(certPath, "CERT_BYTES", "utf8");
    fs.writeFileSync(keyPath, "KEY_BYTES", "utf8");

    const loaded = resolveServerTlsOptions({
      SSL_CERT_FILE: certPath,
      SSL_KEY_FILE: keyPath,
    });
    assert.equal(loaded.cert.toString("utf8"), "CERT_BYTES");
    assert.equal(loaded.key.toString("utf8"), "KEY_BYTES");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
