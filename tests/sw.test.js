// sw.js（Service Worker のキャッシュ戦略）の単体テスト（Issue #100）
// 実行: npm test
//
// Service Worker のグローバルは tests/helpers/swHarness.js のフェイクで置き換え、
// install / activate / fetch / message の各イベントを直接発火して検証する。
// Issue #100 の最適化（差分キャッシュ化など）後も守るべき仕様をここで固定する。

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { loadServiceWorker, ORIGIN } from "./helpers/swHarness.js";

const MANIFEST = Object.freeze({
  version: "9.9.9",
  revision: "abc123def456",
  assets: [
    "/assets/css/common.css",
    "/assets/js/app.js",
    "/currencies/index.html",
    "/index.html",
    "/main.js",
    "/what-are-zaps/index.html",
  ],
});

async function textOf(response) {
  return response.text();
}

describe("キャッシュ名", () => {
  test("version と revision からリリース用キャッシュ名を作る", () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    assert.equal(sw.cacheName, "osats-release-9.9.9-abc123def456");
  });

  test("revision が無い manifest でも version で代用してインストールできる", async () => {
    const sw = loadServiceWorker({ manifest: { version: "1.0.0", assets: ["/index.html"] } });
    await sw.install();
    assert.deepEqual(await sw.caches.keys(), ["osats-release-1.0.0-1.0.0"]);
  });
});

describe("install", () => {
  test("manifest の全アセットをリリース用キャッシュに保存する", async () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    await sw.install();
    const cache = sw.caches.store.get(sw.cacheName);
    assert.deepEqual(cache.paths(), [...MANIFEST.assets].sort());
    assert.equal(sw.warnings.length, 0);
  });

  test("一部アセットの取得失敗（404）で install 全体を失敗させない（Issue #15）", async () => {
    const sw = loadServiceWorker({
      manifest: MANIFEST,
      network: (url) =>
        url.pathname === "/main.js" ? new Response("not found", { status: 404 }) : new Response(`ok:${url.pathname}`),
    });
    await sw.install();
    const cache = sw.caches.store.get(sw.cacheName);
    assert.ok(!cache.paths().includes("/main.js"));
    assert.equal(cache.paths().length, MANIFEST.assets.length - 1);
    assert.equal(sw.warnings.length, 1);
    assert.deepEqual(sw.warnings[0][1], ["/main.js"]);
  });

  test("ネットワーク例外（オフライン）でも install は reject しない", async () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    sw.setOnline(false);
    await sw.install();
    assert.deepEqual(sw.caches.store.get(sw.cacheName).paths(), []);
    assert.deepEqual(sw.warnings[0][1], MANIFEST.assets);
  });

  test("アセットが 0 件の manifest でも install が完了する", async () => {
    const sw = loadServiceWorker({ manifest: { ...MANIFEST, assets: [] } });
    await sw.install();
    assert.deepEqual(sw.caches.store.get(sw.cacheName).paths(), []);
    assert.equal(sw.warnings.length, 0);
  });

  test("旧形式キャッシュ（osats-caches-*）があるときだけ skipWaiting する", async () => {
    const legacy = loadServiceWorker({ manifest: MANIFEST });
    await legacy.caches.open("osats-caches-v1");
    await legacy.install();
    assert.equal(legacy.state.skipWaitingCalls, 1);

    const modern = loadServiceWorker({ manifest: MANIFEST });
    await modern.caches.open("osats-release-9.9.8-oldrev");
    await modern.install();
    assert.equal(modern.state.skipWaitingCalls, 0);
  });
});

describe("activate", () => {
  test("旧リリース・旧形式の管理キャッシュを削除し、現行と管理外キャッシュは残す", async () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    for (const name of [
      "osats-caches-v1",
      "osats-caches-v2",
      "osats-release-9.9.8-oldrev",
      "osats-release-9.9.9-otherrev",
      "third-party-cache",
    ]) {
      await sw.caches.open(name);
    }
    await sw.install();
    await sw.activate();
    assert.deepEqual((await sw.caches.keys()).sort(), [sw.cacheName, "third-party-cache"].sort());
    assert.equal(sw.state.claimCalls, 1);
  });

  test("現行キャッシュの中身は activate 後も保持される", async () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    await sw.install();
    await sw.activate();
    assert.equal(sw.caches.store.get(sw.cacheName).paths().length, MANIFEST.assets.length);
  });
});

describe("fetch: キャッシュヒット", () => {
  test("manifest に含まれるアセットはネットワークに行かずキャッシュから返す", async () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    await sw.install();
    sw.fetchCalls.length = 0;
    sw.setOnline(false);
    const response = await sw.dispatchFetch("/main.js");
    assert.equal(await textOf(response), "body:/main.js");
    assert.deepEqual(sw.fetchCalls, []);
  });

  test("クエリ文字列付きでも pathname でキャッシュを引く", async () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    await sw.install();
    sw.setOnline(false);
    const response = await sw.dispatchFetch("/main.js?v=123");
    assert.equal(await textOf(response), "body:/main.js");
  });

  for (const [routePath, assetPath] of [
    ["/", "/index.html"],
    ["/index.html", "/index.html"],
    ["/currencies", "/currencies/index.html"],
    ["/currencies/", "/currencies/index.html"],
    ["/currencies/index.html", "/currencies/index.html"],
    ["/what-are-zaps", "/what-are-zaps/index.html"],
    ["/what-are-zaps/", "/what-are-zaps/index.html"],
    ["/what-are-zaps/index.html", "/what-are-zaps/index.html"],
  ]) {
    test(`オフラインのナビゲーション ${routePath} は ${assetPath} を返す`, async () => {
      const sw = loadServiceWorker({ manifest: MANIFEST });
      await sw.install();
      sw.setOnline(false);
      const response = await sw.dispatchFetch(routePath, { mode: "navigate" });
      assert.equal(await textOf(response), `body:${assetPath}`);
    });
  }
});

describe("fetch: キャッシュ対象外", () => {
  test("別オリジンのリクエストはそのままネットワークへ流す", async () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    const response = await sw.dispatchFetch("https://api.example.com/rates");
    assert.equal(await textOf(response), "body:/rates");
    assert.deepEqual(sw.fetchCalls, ["https://api.example.com/rates"]);
  });

  test("manifest 外の同一オリジン（非ナビゲーション）はネットワークへ流し、キャッシュに保存しない", async () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    await sw.install();
    const response = await sw.dispatchFetch("/unknown.json");
    assert.equal(await textOf(response), "body:/unknown.json");
    assert.ok(!sw.caches.store.get(sw.cacheName).paths().includes("/unknown.json"));
  });

  test("manifest 外の非ナビゲーションがオフラインで失敗したらエラーを伝播する", async () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    await sw.install();
    sw.setOnline(false);
    await assert.rejects(sw.dispatchFetch("/unknown.json"), TypeError);
  });

  test("ナビゲーションでもアセット扱いのパス（/main.js）はルート外としてネットワークを優先する", async () => {
    const sw = loadServiceWorker({
      manifest: MANIFEST,
      network: (url) => new Response(`fresh:${url.pathname}`),
    });
    await sw.install();
    const response = await sw.dispatchFetch("/main.js", { mode: "navigate" });
    assert.equal(await textOf(response), "fresh:/main.js");
  });
});

describe("fetch: NAVIGATION_ROUTES 外のナビゲーション（Issue #50）", () => {
  test("オンラインならネットワークの応答（404 含む）をそのまま返す", async () => {
    const sw = loadServiceWorker({
      manifest: MANIFEST,
      network: (url) =>
        url.pathname === "/no-such-page" ? new Response("404 page", { status: 404 }) : new Response(`ok:${url.pathname}`),
    });
    await sw.install();
    const response = await sw.dispatchFetch("/no-such-page", { mode: "navigate" });
    assert.equal(response.status, 404);
    assert.equal(await textOf(response), "404 page");
  });

  test("オフラインならトップ（/index.html）にフォールバックする", async () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    await sw.install();
    sw.setOnline(false);
    const response = await sw.dispatchFetch("/some/deep/path", { mode: "navigate" });
    assert.equal(await textOf(response), "body:/index.html");
  });

  test("オフラインかつトップもキャッシュに無ければ元のエラーを投げる", async () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    sw.setOnline(false);
    await assert.rejects(sw.dispatchFetch("/some/deep/path", { mode: "navigate" }), /Failed to fetch/);
  });
});

describe("fetch: キャッシュミス時の補完", () => {
  test("install で取りこぼしたアセットは fetch 時にネットワークから返す", async () => {
    let failMain = true;
    const sw = loadServiceWorker({
      manifest: MANIFEST,
      network: (url) => {
        if (url.pathname === "/main.js" && failMain) throw new TypeError("Failed to fetch");
        return new Response(`body:${url.pathname}`);
      },
    });
    await sw.install();
    failMain = false;
    const response = await sw.dispatchFetch("/main.js");
    assert.equal(await textOf(response), "body:/main.js");
  });

  test("取りこぼしたアセットを正常取得したらキャッシュへ書き戻し、以後オフラインでも返せる", async () => {
    let failMain = true;
    const sw = loadServiceWorker({
      manifest: MANIFEST,
      network: (url) => {
        if (url.pathname === "/main.js" && failMain) throw new TypeError("Failed to fetch");
        return new Response(`body:${url.pathname}`);
      },
    });
    await sw.install();
    failMain = false;
    await sw.dispatchFetch("/main.js?v=2");

    const cache = sw.caches.store.get(sw.cacheName);
    assert.ok(cache.paths().includes("/main.js"));
    // クエリ付きで取得してもキャッシュキーは pathname に揃える
    assert.ok(cache.entries.has(`${ORIGIN}/main.js`));

    sw.setOnline(false);
    const offline = await sw.dispatchFetch("/main.js");
    assert.equal(await textOf(offline), "body:/main.js");
  });

  test("取りこぼしたナビゲーション先も書き戻し、以後オフラインで表示できる", async () => {
    let failCurrencies = true;
    const sw = loadServiceWorker({
      manifest: MANIFEST,
      network: (url) => {
        if (url.pathname.startsWith("/currencies") && failCurrencies) throw new TypeError("Failed to fetch");
        return new Response(`body:${url.pathname}`);
      },
    });
    await sw.install();
    failCurrencies = false;
    await sw.dispatchFetch("/currencies/index.html", { mode: "navigate" });

    sw.setOnline(false);
    const offline = await sw.dispatchFetch("/currencies/", { mode: "navigate" });
    assert.equal(await textOf(offline), "body:/currencies/index.html");
  });

  test("エラー応答（404/500）はキャッシュへ書き戻さない", async () => {
    const sw = loadServiceWorker({
      manifest: MANIFEST,
      network: (url) => (url.pathname === "/main.js" ? new Response("boom", { status: 500 }) : new Response("ok")),
    });
    await sw.install();
    const response = await sw.dispatchFetch("/main.js");
    assert.equal(response.status, 500);
    assert.ok(!sw.caches.store.get(sw.cacheName).paths().includes("/main.js"));
  });

  test("リダイレクトを経た応答はキャッシュへ書き戻さない（ナビゲーションで再利用すると失敗するため）", async () => {
    let first = true;
    const sw = loadServiceWorker({
      manifest: MANIFEST,
      network: (url) => {
        if (url.pathname === "/currencies/index.html" && first) throw new TypeError("Failed to fetch");
        const response = new Response(`body:${url.pathname}`);
        if (url.pathname === "/currencies") Object.defineProperty(response, "redirected", { value: true });
        return response;
      },
    });
    await sw.install();
    first = false;
    const response = await sw.dispatchFetch("/currencies", { mode: "navigate" });
    assert.equal(await textOf(response), "body:/currencies");
    assert.ok(!sw.caches.store.get(sw.cacheName).paths().includes("/currencies/index.html"));
  });

  test("キャッシュ書き戻しが失敗してもレスポンスは返す", async () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    sw.setOnline(false);
    await sw.install();
    sw.setOnline(true);
    const cache = sw.caches.store.get(sw.cacheName);
    cache.put = async () => {
      throw new Error("QuotaExceededError");
    };
    const response = await sw.dispatchFetch("/main.js");
    assert.equal(await textOf(response), "body:/main.js");
  });
});

describe("fetch: GET 以外", () => {
  test("POST はキャッシュを返さずネットワークへ流し、キャッシュにも保存しない", async () => {
    const sw = loadServiceWorker({
      manifest: MANIFEST,
      network: (url, request) => new Response(`${request.method}:${url.pathname}`),
    });
    await sw.install();
    const response = await sw.dispatchFetch("/index.html", { mode: "navigate", method: "POST" });
    assert.equal(await textOf(response), "POST:/index.html");
  });
});

describe("message", () => {
  test("skipWaiting / SKIP_WAITING で skipWaiting する", () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    sw.dispatchMessage({ data: "skipWaiting" });
    sw.dispatchMessage({ data: { type: "SKIP_WAITING" } });
    assert.equal(sw.state.skipWaitingCalls, 2);
  });

  test("GET_VERSION / getVersion で manifest の version を返す", () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    for (const data of [{ type: "GET_VERSION" }, { action: "getVersion" }]) {
      const posted = [];
      sw.dispatchMessage({ data, ports: [{ postMessage: (message) => posted.push({ ...message }) }] });
      assert.deepEqual(posted, [{ version: "9.9.9" }]);
    }
  });

  test("CHECK_UPDATE_STATUS: waiting があれば NEW_VERSION_INSTALLED、無ければ NO_UPDATE_FOUND", () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    const posted = [];
    const source = { postMessage: (message) => posted.push({ ...message }) };

    sw.dispatchMessage({ data: "CHECK_UPDATE_STATUS", source });
    sw.registration.waiting = {};
    sw.dispatchMessage({ data: "CHECK_UPDATE_STATUS", source });
    assert.deepEqual(posted, [{ type: "NO_UPDATE_FOUND" }, { type: "NEW_VERSION_INSTALLED" }]);
  });

  test("CHECK_UPDATE_STATUS: installing 中なら installed への遷移時に通知する", () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    const posted = [];
    const handlers = [];
    const worker = { state: "installing", addEventListener: (_type, handler) => handlers.push(handler) };
    sw.registration.installing = worker;
    sw.dispatchMessage({ data: "CHECK_UPDATE_STATUS", source: { postMessage: (message) => posted.push({ ...message }) } });
    assert.deepEqual(posted, []);
    worker.state = "installed";
    handlers.forEach((handler) => handler());
    assert.deepEqual(posted, [{ type: "NEW_VERSION_INSTALLED" }]);
  });

  test("無関係なメッセージでは何もしない", () => {
    const sw = loadServiceWorker({ manifest: MANIFEST });
    sw.dispatchMessage({ data: null });
    sw.dispatchMessage({ data: { type: "UNKNOWN" } });
    assert.equal(sw.state.skipWaitingCalls, 0);
  });
});
