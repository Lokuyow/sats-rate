#!/usr/bin/env node
// Worker デプロイスクリプト: workers/ の Cloudflare Worker（osats-ogp）を本番へ公開する。
//
// 使い方: main ブランチ上で、作業ツリーがクリーンな状態で `npm run deploy:worker` を実行する。
// アプリ本体（GitHub Pages）のリリースは `npm run release` で、こちらとは別の操作。
// 事前に `npm install` と `npx wrangler login` が必要。
// `npm run deploy:worker -- --dry-run` でアップロードせずにビルドだけ確認できる。
import { execFileSync, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(repoRoot);

function fail(message) {
  console.error(`deploy:worker: エラー: ${message}`);
  process.exit(1);
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function run(command) {
  return spawnSync(command, { shell: true, stdio: "inherit" }).status === 0;
}

// --- ガード: 本番には origin/main と同じ内容だけを出す -----------------------
const branch = git(["branch", "--show-current"]);
if (branch !== "main") {
  fail(`main ブランチで実行してください（現在のブランチ: ${branch || "(detached HEAD)"}）`);
}

if (git(["status", "--porcelain"]) !== "") {
  fail("作業ツリーに未コミットの変更があります。コミットするか退避してから実行してください");
}

git(["fetch", "origin"]);

if (git(["rev-parse", "main"]) !== git(["rev-parse", "origin/main"])) {
  fail("ローカル main が origin/main と一致しません。pull / push してから実行してください");
}

// --- テスト ---------------------------------------------------------------
if (!run("npm test")) {
  fail("テストが失敗しました。デプロイは行いません");
}

// --- デプロイ --------------------------------------------------------------
const extraArgs = process.argv.slice(2);
const dryRun = extraArgs.includes("--dry-run");
const command = ["npx --no-install wrangler deploy --config workers/wrangler.toml", ...extraArgs].join(" ");
if (!run(command)) {
  fail("wrangler deploy が失敗しました。`npm install` と `npx wrangler login` を確認してください");
}

console.log("");
console.log(
  dryRun
    ? "deploy:worker: dry-run が完了しました（デプロイはしていません）"
    : `deploy:worker: 完了しました（${git(["rev-parse", "--short", "HEAD"])}）。反映には数分かかることがあります`,
);
