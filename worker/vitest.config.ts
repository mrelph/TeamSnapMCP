import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Test-only values. Outbound requests to GitHub and TeamSnap are mocked.
        bindings: {
          PUBLIC_URL: "https://mcp.example.test",
          ALLOWED_GITHUB_ID: "4242",
          GITHUB_LOGIN_HINT: "allowed-user",
          GITHUB_CLIENT_ID: "gh-client-id",
          GITHUB_CLIENT_SECRET: "gh-client-secret",
          TEAMSNAP_CLIENT_ID: "ts-client-id",
          TEAMSNAP_CLIENT_SECRET: "ts-client-secret",
          // 32 bytes of 0x01, base64. Test-only.
          TOKEN_ENCRYPTION_KEY: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
