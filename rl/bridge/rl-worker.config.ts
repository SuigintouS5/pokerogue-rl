import { defineConfig } from "vitest/config";
import { sharedConfig } from "../../vite.config.ts";

// biome-ignore lint/style/noDefaultExport: required for vitest
export default defineConfig(async config => ({
  ...(await sharedConfig(config)),
  test: {
    environment: "jsdom",
    environmentOptions: { jsdom: { resources: "usable" } },
    setupFiles: ["./test/setup/font-face.setup.ts", "./test/setup/vitest.setup.ts"],
    include: ["./rl/bridge/worker.runner.test.ts"],
    testTimeout: 0,
    hookTimeout: 0,
    disableConsoleIntercept: true,
    restoreMocks: false,
  },
}));
