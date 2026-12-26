#!/usr/bin/env node
/**
 * Development-only helper for local LAN + HTTPS Android device testing.
 *
 * Usage:
 *   node scripts/dev-lan.mjs info [--ip <ipv4>]
 *   node scripts/dev-lan.mjs certs [--ip <ipv4>] [--force]
 *   node scripts/dev-lan.mjs start [--ip <ipv4>] [--http]
 *   node scripts/dev-lan.mjs doctor [--ip <ipv4>]
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const BACKEND_DIR = path.join(REPO_ROOT, "backend");
const FRONTEND_DIR = path.join(REPO_ROOT, "frontend");
const CERTS_DIR = path.join(REPO_ROOT, ".certs");

const CA_KEY_PATH = path.join(CERTS_DIR, "callbuddy-dev-ca.key");
const CA_CERT_PATH = path.join(CERTS_DIR, "callbuddy-dev-ca.crt");
const SERVER_KEY_PATH = path.join(CERTS_DIR, "callbuddy-dev-server.key");
const SERVER_CERT_PATH = path.join(CERTS_DIR, "callbuddy-dev-server.crt");
const SERVER_CSR_PATH = path.join(CERTS_DIR, "callbuddy-dev-server.csr");
const CA_EXT_PATH = path.join(CERTS_DIR, "ca-ext.cnf");
const SERVER_EXT_PATH = path.join(CERTS_DIR, "server-ext.cnf");

function parseCliArgs(argv) {
  const args = argv.slice(2);
  const command = args[0] && !args[0].startsWith("-") ? args[0] : "info";
  let ipOverride = "";
  let forceCerts = false;
  let useHttp = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--ip" && args[i + 1]) {
      ipOverride = args[i + 1].trim();
      i += 1;
    } else if (token.startsWith("--ip=")) {
      ipOverride = token.slice(5).trim();
    } else if (token === "--force") {
      forceCerts = true;
    } else if (token === "--http") {
      useHttp = true;
    }
  }

  return { command, ipOverride, forceCerts, useHttp };
}

function isPrivateIPv4(ip) {
  const parts = String(ip || "").split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  return false;
}

function prefixToSubnetCidr(ip, netmask) {
  const ipParts = ip.split(".").map(Number);
  const maskParts = (netmask || "255.255.255.0").split(".").map(Number);
  const network = ipParts.map((octet, idx) => octet & maskParts[idx]).join(".");
  const prefixLen = maskParts.reduce(
    (sum, octet) => sum + octet.toString(2).replace(/0/g, "").length,
    0
  );
  return `${network}/${prefixLen}`;
}

function detectPrivateLanInterface(ipOverride = "") {
  if (ipOverride) {
    if (!isPrivateIPv4(ipOverride)) {
      throw new Error(`--ip "${ipOverride}" must be a valid private IPv4 address (10.x, 172.16-31.x, or 192.168.x).`);
    }
    return { interfaceName: "manual-override", ip: ipOverride, subnetCidr: `${ipOverride}/32` };
  }

  if (process.env.CALLBUDDY_LAN_IP) {
    const envIp = process.env.CALLBUDDY_LAN_IP.trim();
    if (!isPrivateIPv4(envIp)) {
      throw new Error(`CALLBUDDY_LAN_IP="${envIp}" is not a valid private IPv4 address.`);
    }
    return { interfaceName: "CALLBUDDY_LAN_IP", ip: envIp, subnetCidr: `${envIp}/32` };
  }

  const interfaces = os.networkInterfaces();
  const candidates = [];
  const ignoredAdapterPattern = /(loopback|vethernet|wsl|docker|virtual|vmware|vbox|bluetooth|tailscale|wireguard)/i;

  for (const [name, addrs] of Object.entries(interfaces)) {
    if (ignoredAdapterPattern.test(name)) continue;
    for (const addr of addrs || []) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (!isPrivateIPv4(addr.address)) continue;

      let priority = 2;
      if (/wi-fi|wifi|wlan|wireless/i.test(name)) priority = 0;
      else if (/ethernet/i.test(name)) priority = 1;

      candidates.push({
        priority,
        interfaceName: name,
        ip: addr.address,
        subnetCidr: prefixToSubnetCidr(addr.address, addr.netmask),
      });
    }
  }

  candidates.sort((a, b) => a.priority - b.priority);
  if (candidates.length === 0) {
    throw new Error("No active private LAN IPv4 adapter found. Connect to Wi-Fi or pass --ip <LAN_IP>.");
  }
  return candidates[0];
}

function readSafeEnvKeys(envFilePath, allowedKeys) {
  const result = {};
  if (!fs.existsSync(envFilePath)) return result;
  const lines = fs.readFileSync(envFilePath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    const [, key, rawVal] = match;
    if (!allowedKeys.includes(key)) continue;
    result[key] = rawVal.replace(/^['"]|['"]$/g, "").trim();
  }
  return result;
}

function findOpenSslBinary() {
  const candidates = [
    "openssl",
    "C:\\Program Files\\Git\\usr\\bin\\openssl.exe",
    "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe",
  ];
  for (const candidate of candidates) {
    const check = spawnSync(candidate, ["version"], { stdio: "ignore" });
    if (check.status === 0) {
      return candidate;
    }
  }
  return null;
}

function getCertSubjectAltNames(certPath) {
  if (!fs.existsSync(certPath)) return [];
  try {
    const cert = new crypto.X509Certificate(fs.readFileSync(certPath));
    return String(cert.subjectAltName || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function getCertFingerprint(certPath) {
  if (!fs.existsSync(certPath)) return "";
  try {
    const cert = new crypto.X509Certificate(fs.readFileSync(certPath));
    return cert.fingerprint256;
  } catch {
    return "";
  }
}

function validateDevCertPair(lanIp) {
  if (
    !fs.existsSync(CA_KEY_PATH) ||
    !fs.existsSync(CA_CERT_PATH) ||
    !fs.existsSync(SERVER_KEY_PATH) ||
    !fs.existsSync(SERVER_CERT_PATH)
  ) {
    return { valid: false, reason: "Missing CA or server certificate/key files." };
  }

  try {
    const caCert = new crypto.X509Certificate(fs.readFileSync(CA_CERT_PATH));
    const serverCert = new crypto.X509Certificate(fs.readFileSync(SERVER_CERT_PATH));
    const now = Date.now();

    if (Date.parse(caCert.validTo) <= now || Date.parse(serverCert.validTo) <= now) {
      return { valid: false, reason: "CA or server certificate is expired." };
    }
    if (!serverCert.verify(caCert.publicKey)) {
      return { valid: false, reason: "Server certificate is not signed by the current dev Root CA." };
    }

    const sans = String(serverCert.subjectAltName || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const hasRequiredSans =
      sans.includes("DNS:localhost") &&
      sans.includes("IP Address:127.0.0.1") &&
      sans.includes(`IP Address:${lanIp}`);
    if (!hasRequiredSans) {
      return { valid: false, reason: `Server certificate SANs do not match ${lanIp}.` };
    }

    return { valid: true, sans };
  } catch (err) {
    return { valid: false, reason: err?.message || "Could not parse dev certificates." };
  }
}

function ensureDevCertificates(lanIp, { force = false } = {}) {
  const opensslBin = findOpenSslBinary();
  if (!opensslBin) {
    throw new Error("OpenSSL was not found on PATH or inside Git for Windows. Install OpenSSL or Git for Windows.");
  }

  fs.mkdirSync(CERTS_DIR, { recursive: true });

  const caExists = fs.existsSync(CA_KEY_PATH) && fs.existsSync(CA_CERT_PATH);
  let caValid = false;
  if (caExists) {
    try {
      const caCert = new crypto.X509Certificate(fs.readFileSync(CA_CERT_PATH));
      caValid = Date.parse(caCert.validTo) > Date.now();
    } catch {
      caValid = false;
    }
  }

  const caRegenerated = !caExists || !caValid || force;
  if (caRegenerated) {
    fs.writeFileSync(
      CA_EXT_PATH,
      [
        "basicConstraints=critical,CA:TRUE,pathlen:0",
        "keyUsage=critical,keyCertSign,cRLSign",
        "subjectKeyIdentifier=hash",
      ].join("\n"),
      "utf8"
    );

    execFileSync(opensslBin, ["genrsa", "-out", CA_KEY_PATH, "2048"], { stdio: "pipe" });
    execFileSync(
      opensslBin,
      [
        "req",
        "-x509",
        "-new",
        "-nodes",
        "-key",
        CA_KEY_PATH,
        "-sha256",
        "-days",
        "825",
        "-out",
        CA_CERT_PATH,
        "-subj",
        "/C=US/ST=Dev/L=Local/O=CallBuddy-AI Dev/CN=CallBuddy Local Dev Root CA",
        "-extensions",
        "v3_ca",
        "-config",
        createOpenSslTempConfig(CA_EXT_PATH, "v3_ca"),
      ],
      { stdio: "pipe" }
    );
  }

  const currentCheck = validateDevCertPair(lanIp);
  const needsServerCert = force || caRegenerated || !currentCheck.valid;

  if (needsServerCert) {
    const extContent = [
      "authorityKeyIdentifier=keyid,issuer",
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      `subjectAltName=DNS:localhost,IP:127.0.0.1,IP:${lanIp}`,
    ].join("\n");
    fs.writeFileSync(SERVER_EXT_PATH, extContent, "utf8");

    execFileSync(opensslBin, ["genrsa", "-out", SERVER_KEY_PATH, "2048"], { stdio: "pipe" });
    execFileSync(
      opensslBin,
      [
        "req",
        "-new",
        "-key",
        SERVER_KEY_PATH,
        "-out",
        SERVER_CSR_PATH,
        "-subj",
        `/C=US/ST=Dev/L=Local/O=CallBuddy-AI Dev/CN=${lanIp}`,
      ],
      { stdio: "pipe" }
    );
    execFileSync(
      opensslBin,
      [
        "x509",
        "-req",
        "-in",
        SERVER_CSR_PATH,
        "-CA",
        CA_CERT_PATH,
        "-CAkey",
        CA_KEY_PATH,
        "-CAcreateserial",
        "-out",
        SERVER_CERT_PATH,
        "-days",
        "365",
        "-sha256",
        "-extfile",
        SERVER_EXT_PATH,
      ],
      { stdio: "pipe" }
    );
  }

  return {
    opensslBin,
    caCertPath: CA_CERT_PATH,
    serverCertPath: SERVER_CERT_PATH,
    serverKeyPath: SERVER_KEY_PATH,
    sans: getCertSubjectAltNames(SERVER_CERT_PATH),
    caFingerprint256: getCertFingerprint(CA_CERT_PATH),
    regenerated: needsServerCert,
  };
}

function createOpenSslTempConfig(extPath, sectionName) {
  const cfgPath = path.join(CERTS_DIR, "ca-req.cnf");
  const extLines = fs.readFileSync(extPath, "utf8");
  fs.writeFileSync(
    cfgPath,
    [
      "[req]",
      "distinguished_name=dn",
      `x509_extensions=${sectionName}`,
      "prompt=no",
      "",
      "[dn]",
      "CN=CallBuddy Local Dev Root CA",
      "",
      `[${sectionName}]`,
      extLines,
    ].join("\n"),
    "utf8"
  );
  return cfgPath;
}

function checkPortReachable(host, port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port, timeout: 1200 });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function probeOrigin(urlString, originHeader = "", caPath = "") {
  return new Promise((resolve) => {
    const target = new URL(urlString);
    const client = target.protocol === "https:" ? https : http;
    const options = {
      hostname: target.hostname,
      port: target.port,
      path: target.pathname || "/",
      method: "GET",
      headers: originHeader ? { Origin: originHeader } : {},
      timeout: 2500,
      ...(target.protocol === "https:" && caPath && fs.existsSync(caPath)
        ? { ca: fs.readFileSync(caPath) }
        : {}),
    };

    const req = client.request(options, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 400,
          statusCode: res.statusCode,
          corsOrigin: res.headers["access-control-allow-origin"] || null,
          bodyPreview: body.slice(0, 120),
        });
      });
    });

    req.on("error", (err) => {
      resolve({ ok: false, error: err.message });
    });
    req.on("timeout", () => {
      req.destroy(new Error("Request timed out"));
    });
    req.end();
  });
}

function getRuntimePorts() {
  const backendEnv = readSafeEnvKeys(path.join(BACKEND_DIR, ".env"), ["PORT", "CORS_ORIGINS"]);
  const frontendEnv = readSafeEnvKeys(path.join(FRONTEND_DIR, ".env"), ["VITE_PORT"]);
  return {
    backendPort: Number(backendEnv.PORT || 5000),
    frontendPort: Number(frontendEnv.VITE_PORT || 5173),
    existingCorsOrigins: (backendEnv.CORS_ORIGINS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

function printInfo(netInfo, ports, certStatus) {
  console.log("=== CallBuddy LAN & Android Dev Info ===");
  console.log(`Adapter       : ${netInfo.interfaceName}`);
  console.log(`LAN IPv4      : ${netInfo.ip}`);
  console.log(`Subnet CIDR   : ${netInfo.subnetCidr}`);
  console.log(`Backend Port  : ${ports.backendPort}`);
  console.log(`Frontend Port : ${ports.frontendPort}`);
  console.log(`Android URL   : https://${netInfo.ip}:${ports.frontendPort}`);
  console.log(`Backend URL   : https://${netInfo.ip}:${ports.backendPort}`);
  console.log(`CA Cert File  : ${CA_CERT_PATH} (copy ONLY this public .crt to Android)`);
  if (certStatus) {
    console.log(`Server SANs   : ${certStatus.sans.join(", ") || "not generated yet"}`);
    if (certStatus.caFingerprint256) {
      console.log(`CA SHA-256    : ${certStatus.caFingerprint256}`);
    }
  }
}

async function runDoctor(netInfo, ports) {
  console.log("=== CallBuddy LAN Diagnostics ===");
  console.log(`[1/5] Active LAN IP: ${netInfo.ip} (${netInfo.interfaceName}, ${netInfo.subnetCidr})`);

  const opensslBin = findOpenSslBinary();
  console.log(`[2/5] OpenSSL binary: ${opensslBin ? `FOUND (${opensslBin})` : "MISSING"}`);

  const certCheck = validateDevCertPair(netInfo.ip);
  console.log(
    `[3/5] Local Dev HTTPS Certs: ${
      certCheck.valid
        ? `VALID (${certCheck.sans.join(", ")})`
        : `MISSING OR INVALID (${certCheck.reason}) — run 'node scripts/dev-lan.mjs certs'`
    }`
  );

  const backendUp = await checkPortReachable(netInfo.ip, ports.backendPort);
  const frontendUp = await checkPortReachable(netInfo.ip, ports.frontendPort);
  console.log(
    `[4/5] LAN Port Reachability: backend(${ports.backendPort})=${backendUp ? "LISTENING" : "STOPPED"}, frontend(${ports.frontendPort})=${frontendUp ? "LISTENING" : "STOPPED"}`
  );

  if (backendUp) {
    const lanOrigin = `https://${netInfo.ip}:${ports.frontendPort}`;
    const httpsCheck = await probeOrigin(`https://${netInfo.ip}:${ports.backendPort}/`, lanOrigin, CA_CERT_PATH);
    console.log(
      `      Backend HTTPS + CORS probe: ${
        httpsCheck.ok
          ? `HTTP ${httpsCheck.statusCode}, Access-Control-Allow-Origin=${httpsCheck.corsOrigin}`
          : `FAILED (${httpsCheck.error || httpsCheck.statusCode})`
      }`
    );
  }
  if (frontendUp) {
    const feCheck = await probeOrigin(`https://${netInfo.ip}:${ports.frontendPort}/`, "", CA_CERT_PATH);
    console.log(
      `      Frontend HTTPS probe: ${feCheck.ok ? `HTTP ${feCheck.statusCode}` : `FAILED (${feCheck.error || feCheck.statusCode})`}`
    );
  }

  if (process.platform === "win32") {
    const psCheck = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "Get-NetConnectionProfile | Select-Object Name,InterfaceAlias,NetworkCategory | ConvertTo-Json -Compress",
      ],
      { encoding: "utf8" }
    );
    console.log(`[5/5] Windows Network Profile: ${(psCheck.stdout || "").trim() || "unavailable"}`);
  }
}

function startLanServers(netInfo, ports, { useHttp = false, forceCerts = false } = {}) {
  let tlsInfo = null;
  if (!useHttp) {
    tlsInfo = ensureDevCertificates(netInfo.ip, { force: forceCerts });
  }

  const proto = useHttp ? "http" : "https";
  const lanFrontendOrigin = `${proto}://${netInfo.ip}:${ports.frontendPort}`;
  const lanBackendOrigin = `${proto}://${netInfo.ip}:${ports.backendPort}`;

  const mergedCors = Array.from(
    new Set([
      ...ports.existingCorsOrigins,
      `http://localhost:${ports.frontendPort}`,
      `https://localhost:${ports.frontendPort}`,
      lanFrontendOrigin,
    ])
  ).join(",");

  const backendEnv = {
    ...process.env,
    HOST: "0.0.0.0",
    PORT: String(ports.backendPort),
    CORS_ORIGINS: mergedCors,
    ...(tlsInfo
      ? {
          SSL_CERT_FILE: tlsInfo.serverCertPath,
          SSL_KEY_FILE: tlsInfo.serverKeyPath,
        }
      : {
          SSL_CERT_FILE: "",
          SSL_KEY_FILE: "",
        }),
  };

  const frontendEnv = {
    ...process.env,
    VITE_HOST: "0.0.0.0",
    VITE_PORT: String(ports.frontendPort),
    VITE_API_URL: lanBackendOrigin,
    VITE_PUBLIC_APP_URL: lanFrontendOrigin,
    ...(tlsInfo
      ? {
          VITE_HTTPS_CERT: tlsInfo.serverCertPath,
          VITE_HTTPS_KEY: tlsInfo.serverKeyPath,
        }
      : {
          VITE_HTTPS_CERT: "",
          VITE_HTTPS_KEY: "",
        }),
  };

  printInfo(netInfo, ports, tlsInfo);
  console.log(`CORS Allowlist: ${mergedCors}`);
  console.log("Starting backend and Vite frontend (Ctrl+C to stop both)...");

  const backendProc = spawn(process.execPath, ["server.js"], {
    cwd: BACKEND_DIR,
    env: backendEnv,
    stdio: "inherit",
  });

  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const frontendProc = spawn(npmCmd, ["run", "dev"], {
    cwd: FRONTEND_DIR,
    env: frontendEnv,
    shell: process.platform === "win32",
    stdio: "inherit",
  });

  let shuttingDown = false;
  function shutdown(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const child of [backendProc, frontendProc]) {
      if (!child || child.killed) continue;
      if (process.platform === "win32" && child.pid) {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        child.kill("SIGTERM");
      }
    }
    process.exit(exitCode);
  }

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  backendProc.on("exit", (code) => {
    if (!shuttingDown) shutdown(code ?? 1);
  });
  frontendProc.on("exit", (code) => {
    if (!shuttingDown) shutdown(code ?? 1);
  });
}

async function main() {
  const { command, ipOverride, forceCerts, useHttp } = parseCliArgs(process.argv);
  const netInfo = detectPrivateLanInterface(ipOverride);
  const ports = getRuntimePorts();

  if (command === "info" || command === "ip") {
    const sans = getCertSubjectAltNames(SERVER_CERT_PATH);
    printInfo(netInfo, ports, {
      sans,
      caFingerprint256: getCertFingerprint(CA_CERT_PATH),
    });
    return;
  }

  if (command === "certs") {
    const tlsInfo = ensureDevCertificates(netInfo.ip, { force: forceCerts });
    printInfo(netInfo, ports, tlsInfo);
    console.log(tlsInfo.regenerated ? "Generated/updated dev certificates cleanly." : "Existing dev certificates already match LAN IP.");
    return;
  }

  if (command === "doctor" || command === "check") {
    await runDoctor(netInfo, ports);
    return;
  }

  if (command === "start") {
    startLanServers(netInfo, ports, { useHttp, forceCerts });
    return;
  }

  console.error(`Unknown command "${command}". Use: info | certs | start | doctor`);
  process.exit(1);
}

main().catch((err) => {
  console.error(`dev-lan error: ${err.message}`);
  process.exit(1);
});
