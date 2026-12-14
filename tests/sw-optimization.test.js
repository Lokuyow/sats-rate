// Issue #100 Step 2（差分キャッシュ引き継ぎ・オンデマンド分離・並列数制御・fetch 早期リターン）の単体テスト
// 実行: npm test

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { assetHash, FakeCache, loadServiceWorker, ORIGIN } from "./helpers/swHarness.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_SCRIPT = join(repoRoot, "scripts", "generate-sw-manifest.js");
const MANIFEST_OUTPUT = join("assets", "generated", "sw-manifest.js");

function copyCaches(fromSw, toSw) {
  for (const [name, cache] of fromSw.caches.store.entries()) {
    const cloned = new FakeCache(toSw.caches.fetchImpl);
    for (const [key, response] of cache.entries.entries()) {
      cloned.entries.set(key, response.clone());
    }
    toSw.caches.store.set(name, cloned);
  }
}

async function textOf(response) {
  return response.text();
}

function makeManifest({ version = "2.41.0", revision, assets, onDemandAssets = [], assetHashes }) {
  return { version, revision, assets, onDemandAssets, assetHashes };
}

describe("差分キャッシュ引き継ぎ（release v1 → v2）", () => {
  const V1_MANIFEST = makeManifest({
    revision: "rev000000001",
    assets: ["/assets/css/common.css", "/assets/vanilla-i18n/日本語.json", "/index.html", "/main.js"],
    assetHashes: {
      "/assets/css/common.css": assetHash("v1:/assets/css/common.css"),
      "/assets/vanilla-i18n/日本語.json": assetHash("v1:/assets/vanilla-i18n/日本語.json"),
      "/index.html": assetHash("v1:/index.html"),
      "/main.js": assetHash("v1:/main.js"),
    },
  });

  test("未変更アセットは旧キャッシュから引き継ぎ、変更・新規追加分だけネットワーク取得する", async () => {
    const sw1 = loadServiceWorker({
      manifest: V1_MANIFEST,
      network: (url) => new Response(`v1:${decodeURIComponent(url.pathname)}`, { status: 200 }),
    });
    await sw1.install();
    await sw1.activate();
    assert.equal(sw1.fetchCalls.length, 4);

    const v2Manifest = makeManifest({
      revision: "rev000000002",
      assets: [
        "/assets/css/common.css",
        "/assets/js/new-module.js",
        "/assets/vanilla-i18n/日本語.json",
        "/index.html",
        "/main.js",
      ],
      assetHashes: {
        "/assets/css/common.css": assetHash("v1:/assets/css/common.css"),
        "/assets/js/new-module.js": assetHash("v2:/assets/js/new-module.js"),
        "/assets/vanilla-i18n/日本語.json": assetHash("v1:/assets/vanilla-i18n/日本語.json"),
        "/index.html": assetHash("v1:/index.html"),
        "/main.js": assetHash("v2:/main.js"),
      },
    });

    const sw2 = loadServiceWorker({
      manifest: v2Manifest,
      network: (url) => new Response(`v2:${decodeURIComponent(url.pathname)}`, { status: 200 }),
    });
    copyCaches(sw1, sw2);

    await sw2.install();
    assert.deepEqual(
      sw2.fetchCalls.map((href) => new URL(href).pathname).sort(),
      ["/assets/js/new-module.js", "/main.js"]
    );

    await sw2.activate();
    assert.deepEqual(await sw2.caches.keys(), [sw2.cacheName]);

    sw2.setOnline(false);
    assert.equal(await textOf(await sw2.dispatchFetch("/assets/css/common.css")), "v1:/assets/css/common.css");
    assert.equal(await textOf(await sw2.dispatchFetch("/assets/vanilla-i18n/日本語.json")), "v1:/assets/vanilla-i18n/日本語.json");
    assert.equal(await textOf(await sw2.dispatchFetch("/index.html")), "v1:/index.html");
    assert.equal(await textOf(await sw2.dispatchFetch("/main.js")), "v2:/main.js");
    assert.equal(await textOf(await sw2.dispatchFetch("/assets/js/new-module.js")), "v2:/assets/js/new-module.js");
  });

  test("旧キャッシュに x-osats-asset-hash ヘッダが無い場合（移行前 SW から）は安全にネットワーク再取得する", async () => {
    const legacyManifest = {
      version: "2.41.0",
      revision: "legacy000001",
      assets: ["/index.html", "/main.js"],
    };
    const sw1 = loadServiceWorker({
      manifest: legacyManifest,
      network: (url) => new Response(`legacy:${url.pathname}`, { status: 200 }),
    });
    await sw1.install();
    await sw1.activate();

    const v2Manifest = makeManifest({
      revision: "rev000000002",
      assets: ["/index.html", "/main.js"],
      assetHashes: {
        "/index.html": assetHash("v2:/index.html"),
        "/main.js": assetHash("v2:/main.js"),
      },
    });
    const sw2 = loadServiceWorker({
      manifest: v2Manifest,
      network: (url) => new Response(`v2:${url.pathname}`, { status: 200 }),
    });
    copyCaches(sw1, sw2);
    await sw2.install();

    assert.deepEqual(sw2.fetchCalls.map((href) => new URL(href).pathname).sort(), ["/index.html", "/main.js"]);
    sw2.setOnline(false);
    assert.equal(await textOf(await sw2.dispatchFetch("/main.js")), "v2:/main.js");
  });

  test("旧キャッシュの読み取りが失敗してもネットワーク取得へフォールバックする", async () => {
    const sw1 = loadServiceWorker({
      manifest: V1_MANIFEST,
      network: (url) => new Response(`v1:${decodeURIComponent(url.pathname)}`, { status: 200 }),
    });
    await sw1.install();

    const v2Manifest = makeManifest({
      revision: "rev000000002",
      assets: ["/index.html", "/main.js"],
      assetHashes: {
        "/index.html": assetHash("v1:/index.html"),
        "/main.js": assetHash("v1:/main.js"),
      },
    });
    const sw2 = loadServiceWorker({
      manifest: v2Manifest,
      network: (url) => new Response(`fresh:${url.pathname}`, { status: 200 }),
    });
    copyCaches(sw1, sw2);
    const oldCache = sw2.caches.store.get(sw1.cacheName);
    oldCache.match = async () => {
      throw new Error("Cache read error");
    };

    await sw2.install();
    assert.deepEqual(sw2.fetchCalls.map((href) => new URL(href).pathname).sort(), ["/index.html", "/main.js"]);
    sw2.setOnline(false);
    assert.equal(await textOf(await sw2.dispatchFetch("/index.html")), "fresh:/index.html");
  });
});

describe("オンデマンドアセット（onDemandAssets）", () => {
  const MANIFEST_V1 = makeManifest({
    revision: "ondemand0001",
    assets: ["/index.html", "/currencies/index.html"],
    onDemandAssets: [
      "/assets/images/flags/emoji_u1f1ef_1f1f5.svg",
      "/assets/images/flags/emoji_u1f1fa_1f1f8.svg",
    ],
    assetHashes: {
      "/index.html": assetHash("v1:/index.html"),
      "/currencies/index.html": assetHash("v1:/currencies/index.html"),
      "/assets/images/flags/emoji_u1f1ef_1f1f5.svg": assetHash("v1:/assets/images/flags/emoji_u1f1ef_1f1f5.svg"),
      "/assets/images/flags/emoji_u1f1fa_1f1f8.svg": assetHash("v1:/assets/images/flags/emoji_u1f1fa_1f1f8.svg"),
    },
  });

  test("初回 install では取得せず、fetch 時に取得・書き戻しして次リリースで未変更分のみ引き継ぐ", async () => {
    const sw1 = loadServiceWorker({
      manifest: MANIFEST_V1,
      network: (url) => new Response(`v1:${url.pathname}`, { status: 200 }),
    });
    await sw1.install();
    await sw1.activate();

    assert.deepEqual(sw1.fetchCalls.map((href) => new URL(href).pathname).sort(), ["/currencies/index.html", "/index.html"]);
    assert.deepEqual(sw1.caches.store.get(sw1.cacheName).paths(), ["/currencies/index.html", "/index.html"]);

    // 片方のオンデマンドアセットだけ fetch する
    sw1.fetchCalls.length = 0;
    const jpResponse = await sw1.dispatchFetch("/assets/images/flags/emoji_u1f1ef_1f1f5.svg");
    assert.equal(await textOf(jpResponse), "v1:/assets/images/flags/emoji_u1f1ef_1f1f5.svg");
    assert.deepEqual(sw1.fetchCalls, [`${ORIGIN}/assets/images/flags/emoji_u1f1ef_1f1f5.svg`]);

    // 書き戻されたためオフラインでも返る
    sw1.setOnline(false);
    assert.equal(
      await textOf(await sw1.dispatchFetch("/assets/images/flags/emoji_u1f1ef_1f1f5.svg")),
      "v1:/assets/images/flags/emoji_u1f1ef_1f1f5.svg"
    );

    // v2: jp は未変更、us はハッシュ変更（ただし v1 で未キャッシュ。さらに別アセットはハッシュ変更テスト用にも追加）
    const manifestV2 = makeManifest({
      revision: "ondemand0002",
      assets: ["/index.html", "/currencies/index.html"],
      onDemandAssets: [
        "/assets/images/flags/emoji_u1f1ef_1f1f5.svg",
        "/assets/images/flags/emoji_u1f1fa_1f1f8.svg",
      ],
      assetHashes: {
        "/index.html": assetHash("v1:/index.html"),
        "/currencies/index.html": assetHash("v1:/currencies/index.html"),
        "/assets/images/flags/emoji_u1f1ef_1f1f5.svg": assetHash("v1:/assets/images/flags/emoji_u1f1ef_1f1f5.svg"),
        "/assets/images/flags/emoji_u1f1fa_1f1f8.svg": assetHash("v2:/assets/images/flags/emoji_u1f1fa_1f1f8.svg"),
      },
    });

    const sw2 = loadServiceWorker({
      manifest: manifestV2,
      network: (url) => new Response(`v2:${url.pathname}`, { status: 200 }),
    });
    copyCaches(sw1, sw2);
    await sw2.install();
    await sw2.activate();

    // install 時はオンデマンドアセットを 1 件も fetch しない（かつプリキャッシュも引き継ぎで 0 件）
    assert.deepEqual(sw2.fetchCalls, []);
    sw2.setOnline(false);
    assert.equal(
      await textOf(await sw2.dispatchFetch("/assets/images/flags/emoji_u1f1ef_1f1f5.svg")),
      "v1:/assets/images/flags/emoji_u1f1ef_1f1f5.svg"
    );
    await assert.rejects(sw2.dispatchFetch("/assets/images/flags/emoji_u1f1fa_1f1f8.svg"), TypeError);
  });

  test("キャッシュ済みオンデマンドアセットのハッシュが変わった場合は引き継がず、次回 fetch で最新版を取得する", async () => {
    const sw1 = loadServiceWorker({
      manifest: MANIFEST_V1,
      network: (url) => new Response(`v1:${url.pathname}`, { status: 200 }),
    });
    await sw1.install();
    await sw1.dispatchFetch("/assets/images/flags/emoji_u1f1fa_1f1f8.svg");

    const manifestV2 = makeManifest({
      revision: "ondemand0003",
      assets: ["/index.html", "/currencies/index.html"],
      onDemandAssets: [
        "/assets/images/flags/emoji_u1f1ef_1f1f5.svg",
        "/assets/images/flags/emoji_u1f1fa_1f1f8.svg",
      ],
      assetHashes: {
        "/index.html": assetHash("v1:/index.html"),
        "/currencies/index.html": assetHash("v1:/currencies/index.html"),
        "/assets/images/flags/emoji_u1f1ef_1f1f5.svg": assetHash("v1:/assets/images/flags/emoji_u1f1ef_1f1f5.svg"),
        "/assets/images/flags/emoji_u1f1fa_1f1f8.svg": assetHash("v2:/assets/images/flags/emoji_u1f1fa_1f1f8.svg"),
      },
    });

    const sw2 = loadServiceWorker({
      manifest: manifestV2,
      network: (url) => new Response(`v2:${url.pathname}`, { status: 200 }),
    });
    copyCaches(sw1, sw2);
    await sw2.install();
    await sw2.activate();

    assert.equal(sw2.fetchCalls.length, 0);
    assert.ok(!sw2.caches.store.get(sw2.cacheName).paths().includes("/assets/images/flags/emoji_u1f1fa_1f1f8.svg"));

    const updated = await sw2.dispatchFetch("/assets/images/flags/emoji_u1f1fa_1f1f8.svg");
    assert.equal(await textOf(updated), "v2:/assets/images/flags/emoji_u1f1fa_1f1f8.svg");
  });
});

describe("install 同時並列数の制御", () => {
  test("24 件のアセットをインストールしても同時 fetch 数のピークが上限（6）を超えない", async () => {
    const assets = Array.from({ length: 24 }, (_, index) => `/assets/item-${String(index).padStart(2, "0")}.js`);
    const assetHashes = Object.fromEntries(assets.map((assetPath, index) => [assetPath, `hash_${index}`]));

    let active = 0;
    let peak = 0;
    const sw = loadServiceWorker({
      manifest: makeManifest({ revision: "concurrency01", assets, assetHashes }),
      network: async (url) => {
        active += 1;
        if (active > peak) peak = active;
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return new Response(`ok:${url.pathname}`, { status: 200 });
      },
    });

    await sw.install();
    assert.equal(sw.fetchCalls.length, 24);
    assert.ok(peak <= 6, `Expected peak concurrency <= 6, got ${peak}`);
    assert.equal(peak, 6);
    assert.equal(sw.caches.store.get(sw.cacheName).paths().length, 24);
  });

  test("並列数制御下で一部アセットが失敗しても残りはキャッシュされ、失敗一覧は manifest 順で警告される", async () => {
    const assets = Array.from({ length: 12 }, (_, index) => `/assets/item-${String(index).padStart(2, "0")}.js`);
    const sw = loadServiceWorker({
      manifest: makeManifest({ revision: "partialfail01", assets }),
      network: async (url) => {
        await new Promise((resolve) => setTimeout(resolve, url.pathname.endsWith("02.js") ? 8 : 2));
        if (url.pathname === "/assets/item-02.js" || url.pathname === "/assets/item-09.js") {
          return new Response("not found", { status: 404 });
        }
        return new Response(`ok:${url.pathname}`, { status: 200 });
      },
    });

    await sw.install();
    assert.equal(sw.caches.store.get(sw.cacheName).paths().length, 10);
    assert.equal(sw.warnings.length, 1);
    assert.deepEqual(sw.warnings[0][1], ["/assets/item-02.js", "/assets/item-09.js"]);
  });
});

describe("fetch ハンドラの早期リターン（不要な caches.open() 削減）", () => {
  const MANIFEST = makeManifest({
    revision: "earlyreturn1",
    assets: ["/index.html", "/main.js"],
    assetHashes: {
      "/index.html": "h1",
      "/main.js": "h2",
    },
  });

  test("別オリジン・非 GET・manifest 外の非ナビゲーションでは caches.open() を呼ばない", async () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    await sw.install();
    sw.caches.openCalls.length = 0;

    await sw.dispatchFetch("https://api.example.com/rates");
    await sw.dispatchFetch("/main.js", { method: "POST" });
    await sw.dispatchFetch("/unknown.json");
    await sw.dispatchFetch("/api/ping");

    assert.deepEqual(sw.caches.openCalls, []);
  });

  test("NAVIGATION_ROUTES 外のオンラインナビゲーションでは caches.open() を呼ばず、オフライン時のみフォールバックのため開く", async () => {
    const sw = loadServiceWorker({
      manifest: MANIFEST,
      network: (url) =>
        url.pathname === "/no-such-page" ? new Response("404", { status: 404 }) : new Response(`ok:${url.pathname}`),
    });
    await sw.install();
    sw.caches.openCalls.length = 0;

    const onlineRes = await sw.dispatchFetch("/no-such-page", { mode: "navigate" });
    assert.equal(onlineRes.status, 404);
    assert.deepEqual(sw.caches.openCalls, []);

    sw.setOnline(false);
    const offlineRes = await sw.dispatchFetch("/no-such-page", { mode: "navigate" });
    assert.equal(await textOf(offlineRes), "ok:/index.html");
    assert.deepEqual(sw.caches.openCalls, [sw.cacheName]);
  });
});

describe("generate-sw-manifest.js の差分キャッシュ対応出力", () => {
  test("クローラー/未参照ファイルを除外し、/currencies/ 専用アイコンを onDemandAssets に分離し、assetHashes を生成する", () => {
    const root = mkdtempSync(join(tmpdir(), "osats-sw-opt-"));
    try {
      const write = (relativePath, content) => {
        const abs = join(root, relativePath);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content);
      };
      mkdirSync(join(root, "scripts"));
      copyFileSync(MANIFEST_SCRIPT, join(root, "scripts", "generate-sw-manifest.js"));
      write("package.json", JSON.stringify({ version: "2.41.0" }));
      write("index.html", "<!doctype html>\n");
      write("main.js", "console.log(1);\n");
      write("manifest.json", "{}\n");
      write(join("currencies", "index.html"), "<p>c</p>\n");
      write(join("what-are-zaps", "index.html"), "<p>z</p>\n");
      write(join("assets", "css", "common.css"), "body{}\n");
      write(join("assets", "images", "ogp.png"), Buffer.from([1, 2, 3]));
      write(join("assets", "images", "ogp_en.png"), Buffer.from([4, 5, 6]));
      write(join("assets", "favicons", "android-chrome-192x192.png"), Buffer.from([7, 8]));
      write(join("assets", "favicons", "android-chrome-512x512.png"), Buffer.from([9, 10]));
      write(join("assets", "images", "flags", "jp.svg"), "<svg>jp</svg>\n");
      write(join("assets", "images", "cryptocurrency-icons", "btc.svg"), "<svg>btc</svg>\n");

      const res1 = spawnSync(process.execPath, [join(root, "scripts", "generate-sw-manifest.js")], { encoding: "utf8" });
      assert.equal(res1.status, 0, res1.stderr);

      const read = () => {
        const sb = { self: {} };
        vm.runInNewContext(readFileSync(join(root, MANIFEST_OUTPUT), "utf8"), sb);
        return JSON.parse(JSON.stringify(sb.self.__OSATS_SW_MANIFEST));
      };

      const m1 = read();
      assert.ok(!m1.assets.includes("/assets/images/ogp.png"));
      assert.ok(!m1.assets.includes("/assets/images/ogp_en.png"));
      assert.ok(!m1.assets.includes("/assets/favicons/android-chrome-192x192.png"));
      assert.ok(!m1.assets.includes("/assets/favicons/android-chrome-512x512.png"));
      assert.ok(!m1.assets.includes("/assets/images/flags/jp.svg"));
      assert.ok(!m1.assets.includes("/assets/images/cryptocurrency-icons/btc.svg"));
      assert.deepEqual(m1.onDemandAssets, [
        "/assets/images/cryptocurrency-icons/btc.svg",
        "/assets/images/flags/jp.svg",
      ]);

      for (const assetPath of [...m1.assets, ...m1.onDemandAssets]) {
        assert.match(m1.assetHashes[assetPath], /^[0-9a-f]{12}$/);
      }

      // 改行 CRLF 化してもハッシュが変わらないこと
      write("main.js", "console.log(1);\r\n");
      write(join("assets", "images", "flags", "jp.svg"), "<svg>jp</svg>\r\n");
      const resCrlf = spawnSync(process.execPath, [join(root, "scripts", "generate-sw-manifest.js"), "--check"], {
        encoding: "utf8",
      });
      assert.equal(resCrlf.status, 0, resCrlf.stderr);

      // 1 ファイルだけ変更したら、そのファイルのハッシュと revision だけが変わり他は不変
      write("main.js", "console.log(2);\n");
      const res2 = spawnSync(process.execPath, [join(root, "scripts", "generate-sw-manifest.js")], { encoding: "utf8" });
      assert.equal(res2.status, 0, res2.stderr);
      const m2 = read();
      assert.notEqual(m2.revision, m1.revision);
      assert.notEqual(m2.assetHashes["/main.js"], m1.assetHashes["/main.js"]);
      assert.equal(m2.assetHashes["/index.html"], m1.assetHashes["/index.html"]);
      assert.equal(m2.assetHashes["/assets/images/flags/jp.svg"], m1.assetHashes["/assets/images/flags/jp.svg"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
