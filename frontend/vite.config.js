import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

function resolveViteHttpsConfig(env, cwd) {
  const certRaw = (env.VITE_HTTPS_CERT || "").trim();
  const keyRaw = (env.VITE_HTTPS_KEY || "").trim();

  if (!certRaw && !keyRaw) {
    return undefined;
  }

  if (!certRaw || !keyRaw) {
    throw new Error("Both VITE_HTTPS_CERT and VITE_HTTPS_KEY must be set together.");
  }

  const certPath = path.resolve(cwd, certRaw);
  const keyPath = path.resolve(cwd, keyRaw);
  if (!fs.existsSync(certPath)) {
    throw new Error(`Configured Vite HTTPS cert file not found: ${certPath}`);
  }
  if (!fs.existsSync(keyPath)) {
    throw new Error(`Configured Vite HTTPS key file not found: ${keyPath}`);
  }

  return {
    cert: fs.readFileSync(certPath),
    key: fs.readFileSync(keyPath),
  };
}

export default defineConfig(({ mode }) => {
  const cwd = process.cwd();
  const loadedEnv = loadEnv(mode, cwd, "");
  const env = { ...loadedEnv, ...process.env };
  const host = (env.VITE_HOST || "0.0.0.0").trim();
  const port = Number(env.VITE_PORT || 5173);
  const https = resolveViteHttpsConfig(env, cwd);

  return {
    plugins: [react()],
    server: {
      host,
      port,
      strictPort: true,
      ...(https ? { https } : {}),
      allowedHosts: [".trycloudflare.com"],
    },
  };
});
