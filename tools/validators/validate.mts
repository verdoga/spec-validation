#!/usr/bin/env node
import { constants } from "node:os";
import { main } from "./spec_validation/cli.mjs";

// Выполнить обработчики exit, в том числе для отдельной группы процессов Java.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => process.exit(128 + constants.signals[signal]));
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
