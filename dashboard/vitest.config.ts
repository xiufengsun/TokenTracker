import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { copyRegistryPlugin } from "./scripts/copy-registry-plugin.mjs";
import { wrappedRuntimePlugin } from "./scripts/wrapped-runtime-plugin.mjs";
import { glassShaderSources } from "./scripts/glass-shader-sources.mjs";

export default defineConfig({
  resolve: {
    alias: {
      "@/components/liquid-glass": fileURLToPath(new URL("./vendor/components/liquid-glass", import.meta.url)),
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  plugins: [glassShaderSources(), copyRegistryPlugin(), wrappedRuntimePlugin(), react()],
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setupTests.ts"],
    include: ["src/**/*.test.{js,jsx,ts,tsx}"],
    globals: true,
  },
});
