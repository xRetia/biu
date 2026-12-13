import { execSync } from "node:child_process";

const expected = [
  "cookie",
  "electron-is-dev",
  "electron-log",
  "electron-store",
  "electron-updater",
  "es-toolkit",
  "fluent-ffmpeg",
  "font-list",
  "got",
  "kuromoji",
  "kuroshiro",
  "kuroshiro-analyzer-kuromoji",
  "music-metadata",
  "p-queue",
];

const raw = execSync("pnpm list --prod --depth=0 --json", { encoding: "utf8" });
const [root] = JSON.parse(raw);
const actual = Object.keys(root?.dependencies ?? {});
const missing = expected.filter(name => !actual.includes(name));
const unexpected = actual.filter(name => !expected.includes(name));

if (actual.length !== expected.length || missing.length > 0 || unexpected.length > 0) {
  console.error(`Expected exactly ${expected.length} production dependencies, found ${actual.length}.`);
  if (missing.length) console.error(`Missing: ${missing.join(", ")}`);
  if (unexpected.length) console.error(`Unexpected: ${unexpected.join(", ")}`);
  console.error("检查 package.json 依赖归属和 lockfile 是否同步");
  process.exit(1);
}

console.log(`Production dependency check passed (${actual.length}): ${actual.join(", ")}`);
