// scripts/generate-sw-manifest.js の単体テスト（Issue #100）
// 実行: npm test
//
// スクリプトは projectRoot を自身の位置（scripts/..）から決めるため、
// 一時ディレクトリに最小構成のプロジェクトを作り、そこへスクリプトをコピーして
// 子プロセスで実行する（`npm run sw:generate` / `sw:check` と同じ呼び出し方）。
// release.mjs が依存する出力形式（"revision": "..." の行）もここで固定する。

import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(repoRoot, "scripts", "generate-sw-manifest.js");
const OUTPUT = join("assets", "generated", "sw-manifest.js");

let root;

function write(relativePath, content) {
  const absolutePath = join(root, relativePath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content);
}

function run(...args) {
  const result = spawnSync(process.execPath, [join(root, "scripts", "generate-sw-manifest.js"), ...args], {
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function readManifest() {
  const sandbox = { self: {} };
  vm.runInNewContext(readFileSync(join(root, OUTPUT), "utf8"), sandbox);
  return JSON.parse(JSON.stringify(sandbox.self.__OSATS_SW_MANIFEST));
}

function generate() {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  return readManifest();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "osats-sw-manifest-"));
  mkdirSync(join(root, "scripts"));
  copyFileSync(SCRIPT, join(root, "scripts", "generate-sw-manifest.js"));
  write("package.json", JSON.stringify({ version: "1.2.3" }));
  write("index.html", "<!doctype html>\n<title>top</title>\n");
  write("main.js", "console.log('main');\n");
  write("manifest.json", "{}\n");
  write(join("currencies", "index.html"), "<p>currencies</p>\n");
  write(join("what-are-zaps", "index.html"), "<p>zaps</p>\n");
  write(join("assets", "css", "main.css"), "body {}\n");
  write(join("assets", "images", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  write(join("lib", "vendor.js"), "export {};\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("アセット一覧", () => {
  test("必須ファイルと assets/・lib/ 配下を Web パスでソートして列挙する", () => {
    const manifest = generate();
    assert.deepEqual(manifest.assets, [
      "/assets/css/main.css",
      "/assets/images/logo.png",
      "/currencies/index.html",
      "/index.html",
      "/lib/vendor.js",
      "/main.js",
      "/manifest.json",
      "/what-are-zaps/index.html",
    ]);
  });

  test("Windows でも区切り文字は / になり、先頭は / で始まる", () => {
    const manifest = generate();
    for (const assetPath of manifest.assets) {
      assert.match(assetPath, /^\/[^\\]+$/);
    }
  });

  test("対象外の拡張子・sw-manifest.js 自身・その他のディレクトリは含めない", () => {
    write(join("assets", "notes.md"), "# memo\n");
    write(join("assets", "images", "source.psd"), "psd");
    write(join("scripts", "other.js"), "1;\n");
    write(join("tests", "a.test.js"), "1;\n");
    write("sw.js", "1;\n");
    const manifest = generate();
    assert.ok(!manifest.assets.includes("/assets/notes.md"));
    assert.ok(!manifest.assets.includes("/assets/images/source.psd"));
    assert.ok(!manifest.assets.includes("/assets/generated/sw-manifest.js"));
    assert.ok(!manifest.assets.some((assetPath) => assetPath.startsWith("/scripts/") || assetPath.startsWith("/tests/")));
    assert.ok(!manifest.assets.includes("/sw.js"));
  });

  test("深い階層のサブディレクトリも再帰的に含める", () => {
    write(join("assets", "a", "b", "c", "deep.svg"), "<svg/>");
    assert.ok(generate().assets.includes("/assets/a/b/c/deep.svg"));
  });

  test("lib/ が無くても生成できる", () => {
    rmSync(join(root, "lib"), { recursive: true });
    const manifest = generate();
    assert.ok(!manifest.assets.some((assetPath) => assetPath.startsWith("/lib/")));
  });

  test("必須ファイルが欠けていたら失敗する", () => {
    rmSync(join(root, "what-are-zaps"), { recursive: true });
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Missing required file: what-are-zaps/);
  });
});

describe("version / revision", () => {
  test("version は package.json の version（前後空白除去）", () => {
    write("package.json", JSON.stringify({ version: " 2.0.0 " }));
    assert.equal(generate().version, "2.0.0");
  });

  test("package.json の version が空なら失敗する", () => {
    write("package.json", JSON.stringify({ version: "  " }));
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /non-empty version/);
  });

  test("revision は 12 桁の 16 進数で、内容が同じなら毎回同じ", () => {
    const first = generate().revision;
    assert.match(first, /^[0-9a-f]{12}$/);
    assert.equal(generate().revision, first);
  });

  test("アセットの内容が 1 バイト変わると revision が変わる", () => {
    const before = generate().revision;
    write("main.js", "console.log('main!');\n");
    assert.notEqual(generate().revision, before);
  });

  test("アセットの追加・リネームでも revision が変わる", () => {
    const before = generate().revision;
    write(join("assets", "css", "extra.css"), "body {}\n");
    const added = generate().revision;
    assert.notEqual(added, before);

    rmSync(join(root, "assets", "css", "extra.css"));
    write(join("assets", "css", "renamed.css"), "body {}\n");
    assert.notEqual(generate().revision, added);
  });

  test("version だけ変えても revision は変わらない", () => {
    const before = generate().revision;
    write("package.json", JSON.stringify({ version: "9.0.0" }));
    assert.equal(generate().revision, before);
  });

  test("テキストアセットの改行が CRLF でも revision は LF と同じ（Windows の core.autocrlf 対策）", () => {
    const lf = generate().revision;
    write("index.html", "<!doctype html>\r\n<title>top</title>\r\n");
    write("main.js", "console.log('main');\r\n");
    write(join("assets", "css", "main.css"), "body {}\r\n");
    assert.equal(generate().revision, lf);
  });

  test("バイナリアセットは改行正規化の対象外（CRLF バイトの違いを検出する）", () => {
    const before = generate().revision;
    write(join("assets", "images", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0a, 0x1a, 0x0a]));
    assert.notEqual(generate().revision, before);
  });
});

describe("出力形式と --check", () => {
  test("release.mjs が読む `\"revision\": \"...\"` 行を含み、LF 改行で終わる", () => {
    generate();
    const content = readFileSync(join(root, OUTPUT), "utf8");
    assert.ok(content.startsWith("self.__OSATS_SW_MANIFEST = {"));
    assert.ok(content.endsWith("};\n"));
    assert.ok(!content.includes("\r"));
    const match = content.match(/"revision": "([^"]*)"/);
    assert.ok(match);
    assert.equal(match[1], readManifest().revision);
  });

  test("生成直後の --check は成功する", () => {
    generate();
    const result = run("--check");
    assert.equal(result.status, 0);
    assert.match(result.stdout, /up to date/);
  });

  test("manifest が無ければ --check は失敗し、ファイルを書き出さない", () => {
    const result = run("--check");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /out of date/);
    assert.throws(() => readFileSync(join(root, OUTPUT)));
  });

  test("アセット変更後の --check は失敗し、manifest は書き換えない", () => {
    generate();
    const before = readFileSync(join(root, OUTPUT), "utf8");
    write("main.js", "changed();\n");
    assert.equal(run("--check").status, 1);
    assert.equal(readFileSync(join(root, OUTPUT), "utf8"), before);
  });

  test("manifest とアセットが CRLF でチェックアウトされていても --check は成功する", () => {
    generate();
    const manifestPath = join(root, OUTPUT);
    writeFileSync(manifestPath, readFileSync(manifestPath, "utf8").replace(/\n/g, "\r\n"));
    write("index.html", "<!doctype html>\r\n<title>top</title>\r\n");
    const result = run("--check");
    assert.equal(result.status, 0, result.stderr);
  });
});
