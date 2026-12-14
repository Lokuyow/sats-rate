// Service Worker のアセットハッシュ（x-osats-asset-hash）の整合性テスト（Issue #100 Step 3）
// 実行: npm test
//
// 差分キャッシュは「キャッシュ済みレスポンスのハッシュ = manifest の期待ハッシュ」なら
// ネットワークに行かずに引き継ぐ。そのためハッシュは manifest から写すのではなく、
// 実際に受け取った内容から計算しなければならない（古い内容が新しい版として固定されるのを防ぐ）。

import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { assetHash, FakeCache, loadServiceWorker } from "./helpers/swHarness.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function copyCaches(fromSw, toSw) {
  for (const [name, cache] of fromSw.caches.store.entries()) {
    const cloned = new FakeCache(toSw.caches.fetchImpl);
    for (const [key, response] of cache.entries.entries()) {
      cloned.entries.set(key, response.clone());
    }
    toSw.caches.store.set(name, cloned);
  }
}

function fetchedPaths(sw) {
  return sw.fetchCalls.map((href) => decodeURIComponent(new URL(href).pathname)).sort();
}

function manifestFor(revision, bodies) {
  return {
    version: "1.0.0",
    revision,
    assets: Object.keys(bodies),
    assetHashes: Object.fromEntries(Object.entries(bodies).map(([path, body]) => [path, assetHash(body)])),
  };
}

function serve(bodies) {
  return (url) => {
    const body = bodies[decodeURIComponent(url.pathname)];
    return body === undefined ? new Response("not found", { status: 404 }) : new Response(body);
  };
}

describe("ハッシュは実際の内容から計算する", () => {
  test("install 時に CDN が古い内容を返したら、次のリリースで引き継がずに取り直す", async () => {
    const v2 = { "/index.html": "index v2", "/main.js": "main v2" };
    // v2 のデプロイ直後、/main.js だけ CDN のエッジに古い内容が残っていた
    const sw2 = loadServiceWorker({
      manifest: manifestFor("rev2", v2),
      network: serve({ ...v2, "/main.js": "main v1 (stale)" }),
    });
    await sw2.install();
    await sw2.activate();

    // v3 では /main.js は変わっていない（期待ハッシュは v2 と同じ）
    const v3 = { ...v2, "/index.html": "index v3" };
    const sw3 = loadServiceWorker({ manifest: manifestFor("rev3", v3), network: serve(v3) });
    copyCaches(sw2, sw3);
    await sw3.install();

    assert.deepEqual(fetchedPaths(sw3), ["/index.html", "/main.js"]);
    sw3.setOnline(false);
    assert.equal(await (await sw3.dispatchFetch("/main.js")).text(), "main v2");
  });

  test("サーバーが返した x-osats-asset-hash ヘッダは信用せず、計算値で上書きする", async () => {
    const bodies = { "/main.js": "main v1" };
    const sw = loadServiceWorker({
      manifest: manifestFor("rev1", bodies),
      network: () => new Response("something else", { headers: { "x-osats-asset-hash": assetHash("main v1") } }),
    });
    await sw.install();
    const cached = await sw.caches.store.get(sw.cacheName).match("/main.js");
    assert.equal(cached.headers.get("x-osats-asset-hash"), assetHash("something else"));
  });

  test("元レスポンスのステータスとヘッダ（Content-Type など）は保持する", async () => {
    const bodies = { "/main.js": "main v1" };
    const sw = loadServiceWorker({
      manifest: manifestFor("rev1", bodies),
      network: () => new Response("main v1", { status: 200, headers: { "content-type": "text/javascript" } }),
    });
    await sw.install();
    const cached = await sw.caches.store.get(sw.cacheName).match("/main.js");
    assert.equal(cached.status, 200);
    assert.equal(cached.headers.get("content-type"), "text/javascript");
    assert.equal(cached.headers.get("x-osats-asset-hash"), assetHash("main v1"));
  });

  test("テキストアセットは CRLF で配信されても LF と同じハッシュになり、引き継がれる", async () => {
    const bodies = { "/index.html": "<p>a</p>\n<p>b</p>\n" };
    const sw1 = loadServiceWorker({
      manifest: manifestFor("rev1", bodies),
      network: () => new Response("<p>a</p>\r\n<p>b</p>\r\n"),
    });
    await sw1.install();

    const sw2 = loadServiceWorker({ manifest: manifestFor("rev2", bodies), network: serve(bodies) });
    copyCaches(sw1, sw2);
    await sw2.install();
    assert.deepEqual(sw2.fetchCalls, []);
  });

  test("バイナリアセットは改行を正規化しない（CR LF のバイト列も内容の一部として扱う）", async () => {
    const lf = new Uint8Array([0x89, 0x50, 0x0a]);
    const crlf = new Uint8Array([0x89, 0x50, 0x0d, 0x0a]);
    const manifest = {
      version: "1.0.0",
      revision: "bin1",
      assets: ["/logo.png"],
      assetHashes: { "/logo.png": assetHash(lf, { text: false }) },
    };
    const sw1 = loadServiceWorker({ manifest, network: () => new Response(crlf) });
    await sw1.install();

    const sw2 = loadServiceWorker({ manifest: { ...manifest, revision: "bin2" }, network: () => new Response(lf) });
    copyCaches(sw1, sw2);
    await sw2.install();
    assert.deepEqual(fetchedPaths(sw2), ["/logo.png"]);
  });
});

describe("fetch ハンドラでの書き戻しと次リリースへの引き継ぎ", () => {
  test("install で取りこぼして fetch 時に書き戻したアセットも、未変更なら次のリリースへ引き継ぐ", async () => {
    const bodies = { "/index.html": "index v1", "/main.js": "main v1" };
    let mainAvailable = false;
    const network = (url) =>
      url.pathname === "/main.js" && !mainAvailable ? new Response("down", { status: 503 }) : serve(bodies)(url);

    const sw1 = loadServiceWorker({ manifest: manifestFor("rev1", bodies), network });
    await sw1.install();
    mainAvailable = true;
    await sw1.dispatchFetch("/main.js");

    const v2 = { ...bodies, "/index.html": "index v2" };
    const sw2 = loadServiceWorker({ manifest: manifestFor("rev2", v2), network: serve(v2) });
    copyCaches(sw1, sw2);
    await sw2.install();
    assert.deepEqual(fetchedPaths(sw2), ["/index.html"]);
  });

  test("ナビゲーションで書き戻した HTML も引き継ぎ対象になる", async () => {
    const bodies = { "/index.html": "index v1" };
    let available = false;
    const network = (url) => (available ? new Response("index v1") : new Response("down", { status: 503 }));

    const sw1 = loadServiceWorker({ manifest: manifestFor("rev1", bodies), network });
    await sw1.install();
    available = true;
    await sw1.dispatchFetch("/", { mode: "navigate" });

    const sw2 = loadServiceWorker({ manifest: manifestFor("rev2", bodies), network: serve(bodies) });
    copyCaches(sw1, sw2);
    await sw2.install();
    assert.deepEqual(sw2.fetchCalls, []);
  });
});

describe("generate-sw-manifest.js と sw.js のハッシュ方式の一致", () => {
  let root;

  function write(relativePath, content) {
    const absolutePath = join(root, relativePath);
    mkdirSync(dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, content);
  }

  function generateManifest() {
    const result = spawnSync(process.execPath, [join(root, "scripts", "generate-sw-manifest.js")], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const sandbox = { self: {} };
    vm.runInNewContext(readFileSync(join(root, "assets", "generated", "sw-manifest.js"), "utf8"), sandbox);
    return JSON.parse(JSON.stringify(sandbox.self.__OSATS_SW_MANIFEST));
  }

  // 実ファイルを配信する。CRLF で配信するオプションは autocrlf な環境からのデプロイを模す
  function serveFiles({ crlf = false } = {}) {
    return (url) => {
      const relativePath = decodeURIComponent(url.pathname).slice(1);
      let body = readFileSync(join(root, relativePath));
      if (crlf && !relativePath.endsWith(".png")) {
        body = Buffer.from(body.toString("latin1").replace(/\r?\n/g, "\r\n"), "latin1");
      }
      return new Response(body);
    };
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "osats-sw-hash-"));
    mkdirSync(join(root, "scripts"));
    copyFileSync(join(repoRoot, "scripts", "generate-sw-manifest.js"), join(root, "scripts", "generate-sw-manifest.js"));
    write("package.json", JSON.stringify({ version: "1.0.0" }));
    write("index.html", "<!doctype html>\n<title>トップ</title>\n");
    write("main.js", "console.log('main');\n");
    write("manifest.json", '{\n  "name": "osats"\n}\n');
    write(join("currencies", "index.html"), "<p>currencies</p>\n");
    write(join("what-are-zaps", "index.html"), "<p>zaps</p>\n");
    write(join("assets", "css", "main.css"), "body {}\n");
    write(join("assets", "images", "icon.svg"), "<svg>\n</svg>\n");
    write(join("assets", "images", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    write(join("assets", "images", "flags", "jp.svg"), "<svg>jp</svg>\n");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  for (const crlf of [false, true]) {
    test(`生成した manifest で install したキャッシュは、内容が同じなら次リリースで全件引き継がれる（配信改行: ${crlf ? "CRLF" : "LF"}）`, async () => {
      const v1 = generateManifest();
      const sw1 = loadServiceWorker({ manifest: v1, network: serveFiles({ crlf }) });
      await sw1.install();
      await sw1.dispatchFetch("/assets/images/flags/jp.svg");
      assert.equal(sw1.warnings.length, 0);

      write("main.js", "console.log('main v2');\n");
      const v2 = generateManifest();
      assert.notEqual(v2.revision, v1.revision);

      const sw2 = loadServiceWorker({ manifest: v2, network: serveFiles({ crlf }) });
      copyCaches(sw1, sw2);
      await sw2.install();
      assert.deepEqual(fetchedPaths(sw2), ["/main.js"]);
      assert.ok(sw2.caches.store.get(sw2.cacheName).paths().includes("/assets/images/flags/jp.svg"));
    });
  }
});
