import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "bb-plugin-you-should-know",
    include: ["**/*.test.{ts,tsx}"],
    exclude: ["dist/**", "node_modules/**"],
    setupFiles: ["./test-setup.ts"],
  },
});
