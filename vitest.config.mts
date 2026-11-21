// Local safety tests only. Do not connect the real D1 or Workers AI bindings in unit tests.
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.test.jsonc" } })],
  test: { exclude: ["**/node_modules/**", "**/.git/**", "test/**/*.node.spec.ts", "test/editorial-preparation.spec.ts"] },
});
