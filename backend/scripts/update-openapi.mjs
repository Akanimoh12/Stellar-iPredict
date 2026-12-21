import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);
const vitest = require.resolve("vitest/vitest.mjs");
const result = spawnSync(process.execPath, [vitest, "run", "src/api/openapi.snapshot.test.ts"], {
  cwd: new URL("..", import.meta.url),
  env: { ...process.env, UPDATE_OPENAPI_SNAPSHOT: "1" },
  stdio: "inherit",
});

if (result.error) throw result.error;
process.exit(result.status ?? 1);
