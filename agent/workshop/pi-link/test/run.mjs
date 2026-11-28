#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const suites = [
  "cli-flags-test.mjs",
  "connection-ownership-test.mjs",
  "inbox-fixed-window-test.mjs",
  "lifecycle-compact-test.mjs",
  "message-renderer-test.mjs",
];

for (const suite of suites) {
  console.log(`\n=== ${suite} ===`);
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL(suite, import.meta.url))],
    { stdio: "inherit" },
  );
  if (result.status !== 0) {
    console.error(`${suite} failed:`, result.error ?? result.signal ?? `exit ${result.status}`);
    process.exitCode = 1;
  }
}
