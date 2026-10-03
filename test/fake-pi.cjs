#!/usr/bin/env node
const { appendFileSync } = require("node:fs");

const task = process.argv.at(-1);
const log = process.env.PI_WORKSPACE_TEST_LOG;
if (log) appendFileSync(log, `start ${task} ${process.pid}\n`);
if (log) {
  const extensions = process.argv.flatMap((arg, index) => arg === "--extension" ? [process.argv[index + 1]] : []);
  appendFileSync(log, `sampling ${task} ${process.env.PI_WORKSPACE_TEMPLATE_SAMPLING ?? "(none)"} extensions=${JSON.stringify(extensions)} noExtensions=${process.argv.includes("--no-extensions")}\n`);
}

process.on("SIGTERM", () => {
  if (log) appendFileSync(log, `cancel ${task} ${process.pid}\n`);
  process.exit(143);
});

setTimeout(() => {
  if (task === "fail") {
    process.stderr.write("test failure\n");
    process.exitCode = 2;
  } else {
    process.stdout.write(`result ${task}\n`);
  }
  if (log) appendFileSync(log, `finish ${task} ${process.pid}\n`);
}, task.startsWith("slow:") ? 500 : 10);
