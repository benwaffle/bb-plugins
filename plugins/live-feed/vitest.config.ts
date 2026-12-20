import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "bb-plugin-live-feed",
    include: ["**/*.test.ts"],
    exclude: ["dist/**", "node_modules/**"],
  },
});
