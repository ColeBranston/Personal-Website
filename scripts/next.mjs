#!/usr/bin/env node
/**
 * Runs `next <command>` on the port named by PORT, read from .env.
 *
 * Next.js only honours PORT from the real environment: it binds the server
 * before it loads .env files. This loads them first (with Next's own loader,
 * so .env, .env.local, .env.development etc. behave exactly as in the app),
 * then starts Next with `-p $PORT`. A PORT already set in the environment
 * wins over .env. Defaults to 3000.
 *
 *   node scripts/next.mjs dev     # npm run dev
 *   node scripts/next.mjs start   # npm start
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// Resolve @next/env through next itself so we use the copy Next ships with.
const nextPkg = require.resolve("next/package.json");
const { loadEnvConfig } = createRequire(nextPkg)("@next/env");
const nextBin = require.resolve("next/dist/bin/next");

const [command = "dev", ...rest] = process.argv.slice(2);
loadEnvConfig(process.cwd(), command === "dev");

const port = process.env.PORT || "3000";
const child = spawn(process.execPath, [nextBin, command, "-p", port, ...rest], {
  stdio: "inherit",
  env: process.env,
});

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
