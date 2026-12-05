import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./src/index.ts",
      singleWorker: true,
      miniflare: {
        compatibilityDate: "2025-12-01",
        compatibilityFlags: ["nodejs_compat"],
        d1Databases: ["DB"],
        kvNamespaces: ["KV"],
        bindings: {
          KAI_CHANNEL: "test",
          AGREEMENT_VERSION: "2026-11-01",
          TG_PROXY: "",
          INLINE_MAX_BYTES: "65536",
          CHUNK_BYTES: "8388608",
          SYNC_QUOTA_BYTES: "52428800",
          PROXY_KEY: "test-proxy-key",
          TG_BOT_TOKEN: "000000:TEST-TOKEN-NOT-REAL",
          TG_CHAT_ID: "-1000000000000",
          SYNC_PRIV_KEY_B64: "",
          STORAGE_BACKEND: "mock",
          RATE_LIMIT_OFF: "1",
          ADMIN_TOKEN: "test-admin-token",
        },
      },
    }),
  ],
  test: {},
});
