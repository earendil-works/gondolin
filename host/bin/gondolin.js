#!/usr/bin/env node
// Entry point for the `gondolin` bin. A source checkout runs the TypeScript
// CLI directly (Node strips the types), so `npx @earendil-works/gondolin` in
// the repo works without a build and never runs a stale `dist/`. Published
// packages ship no `.ts` sources and run the compiled CLI from `dist/`.
import fs from "node:fs";

const source = new URL("./gondolin.ts", import.meta.url);
const entry = fs.existsSync(source)
  ? source
  : new URL("../dist/bin/gondolin.js", import.meta.url);
const { run } = await import(entry.href);
run();
