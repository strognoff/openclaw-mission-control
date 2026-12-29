import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      // The "server-only" package throws when imported outside a React
      // Server Component bundle. The route handlers under test import it as
      // a guard, so tests get an inert stub instead.
      "server-only": path.resolve(here, "tests/stubs/server-only.ts"),
      "@": path.resolve(here, "src"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
