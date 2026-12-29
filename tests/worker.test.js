// workers/worker.js の単体テスト（Issue #101）
// 実行: npm test （Node 標準の node --test を使用、追加の依存なし）

import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../workers/worker.js";
import { parseInput } from "../assets/js/numberUtils.js";

const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const SAMPLE_UUID_1 = "11111111-1111-4111-8111-111111111111";
const SAMPLE_UUID_2 = "22222222-2222-4222-8222-222222222222";

const TOP_HTML = `<!DOCTYPE html>
<html lang="ja">
<head>
  <title>おいくらサッツ</title>
  <meta property="og:site_name" content="おいくらサッツ" />
  <meta property="og:title" content="おいくらサッツ" />
  <meta property="og:url" content="https://osats.money/" />
  <meta property="og:image" content="https://osats.money/og-image" />
  <meta property="og:description" content="ビットコイン、サッツ、日本円、米ドルなど複数通貨間換算ツール" />
  <meta property="og:locale" content="ja_JP" />
  <meta property="og:locale:alternate" content="en_US" />
  <meta name="twitter:card" content="summary_large_image" />
</head>
<body>Top</body>
</html>`;

const SUBPAGE_HTML = `<!DOCTYPE html>
<html lang="ja">
<head>
  <title>おいくらサッツ - 通貨</title>
  <meta property="og:title" content="おいくらサッツ - 通貨" />
</head>
<body>Currencies</body>
</html>`;

function escapeHtmlAttr(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlText(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Cloudflare HTMLRewriter の挙動（setAttribute / setInnerContent の自動エスケープと append の html オプション）を再現するモック
class MockHTMLRewriter {
  constructor() {
    this.handlers = [];
  }

  on(selector, handler) {
    this.handlers.push({ selector, handler });
    return this;
  }

  transform(response) {
    const transformAsync = async () => {
      let html = await response.text();

      for (const { selector, handler } of this.handlers) {
        const attrMatch = selector.match(/^meta\[(property|name)="([^"]+)"\]$/);
        if (attrMatch) {
          const [, attrName, attrVal] = attrMatch;
          const tagRe = new RegExp(
            `<meta\\b[^>]*\\b${attrName}="${attrVal}"[^>]*>`,
            "i"
          );
          html = html.replace(tagRe, (tag) => {
            let updatedTag = tag;
            const el = {
              setAttribute(name, value) {
                const escaped = escapeHtmlAttr(value);
                const attrRe = new RegExp(`\\b${name}="[^"]*"`, "i");
                if (attrRe.test(updatedTag)) {
                  updatedTag = updatedTag.replace(attrRe, `${name}="${escaped}"`);
                } else {
                  updatedTag = updatedTag.replace(/\s*\/?>$/, ` ${name}="${escaped}"$&`);
                }
              },
            };
            handler.element(el);
            return updatedTag;
          });
          continue;
        }

        if (selector === "title") {
          html = html.replace(/<title>([\s\S]*?)<\/title>/i, () => {
            let content = "";
            const el = {
              setInnerContent(value, options = {}) {
                content = options.html ? String(value) : escapeHtmlText(value);
              },
            };
            handler.element(el);
            return `<title>${content}</title>`;
          });
          continue;
        }

        if (selector === "head") {
          html = html.replace(/<\/head>/i, (closing) => {
            let appended = "";
            const el = {
              append(value, options = {}) {
                appended += options.html ? String(value) : escapeHtmlText(value);
              },
            };
            handler.element(el);
            return `${appended}${closing}`;
          });
        }
      }

      const headers = new Headers(response.headers);
      headers.delete("content-length");
      return new Response(html, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    };

    // Workers の HTMLRewriter.transform は同期で Response を返すが、
    // テストでは text() 呼び出し時に変換を完了できる Response 互換を返す
    const transformedPromise = transformAsync();
    return {
      get status() {
        return response.status;
      },
      get headers() {
        return response.headers;
      },
      async text() {
        const res = await transformedPromise;
        return res.text();
      },
      async arrayBuffer() {
        const res = await transformedPromise;
        return res.arrayBuffer();
      },
    };
  }
}

function createMockCache() {
  const store = new Map();
  const matchCalls = [];
  const putCalls = [];
  let matchError = null;
  let putError = null;

  return {
    store,
    matchCalls,
    putCalls,
    setMatchError(err) {
      matchError = err;
    },
    setPutError(err) {
      putError = err;
    },
    async match(request) {
      const req = typeof request === "string" ? new Request(request) : request;
      matchCalls.push({ url: req.url, method: req.method });
      if (matchError) throw matchError;
      if (req.method !== "GET") return undefined;
      const entry = store.get(req.url);
      if (!entry) return undefined;
      return new Response(entry.body.slice(), {
        status: entry.status,
        statusText: entry.statusText,
        headers: new Headers(entry.headers),
      });
    },
    async put(request, response) {
      const req = typeof request === "string" ? new Request(request) : request;
      putCalls.push({ url: req.url, method: req.method });
      if (putError) throw putError;
      if (req.method !== "GET") {
        throw new TypeError("Cannot put non-GET request into cache");
      }
      const body = new Uint8Array(await response.arrayBuffer());
      store.set(req.url, {
        body,
        status: response.status,
        statusText: response.statusText,
        headers: Array.from(response.headers.entries()),
      });
    },
  };
}

function createMockR2() {
  const objects = new Map();
  const getCalls = [];
  const headCalls = [];
  const putCalls = [];
  let getError = null;
  let headError = null;

  return {
    objects,
    getCalls,
    headCalls,
    putCalls,
    setGetError(err) {
      getError = err;
    },
    setHeadError(err) {
      headError = err;
    },
    seed(key, bodyBytes, metadata = {}) {
      const bytes = bodyBytes instanceof Uint8Array
        ? bodyBytes.slice()
        : new TextEncoder().encode(String(bodyBytes));
      objects.set(key, {
        bodyBytes: bytes,
        size: bytes.byteLength,
        httpMetadata: metadata.httpMetadata || {},
        customMetadata: metadata.customMetadata || {},
      });
    },
    async get(key) {
      getCalls.push(key);
      if (getError) throw getError;
      const item = objects.get(key);
      if (!item) return null;
      const bytes = item.bodyBytes.slice();
      return {
        key,
        size: item.size,
        httpMetadata: item.httpMetadata,
        customMetadata: item.customMetadata,
        body: new ReadableStream({
          start(controller) {
            if (bytes.byteLength > 0) controller.enqueue(bytes);
            controller.close();
          },
        }),
      };
    },
    async head(key) {
      headCalls.push(key);
      if (headError) throw headError;
      const item = objects.get(key);
      if (!item) return null;
      return {
        key,
        size: item.size,
        httpMetadata: item.httpMetadata,
        customMetadata: item.customMetadata,
      };
    },
    async put(key, value, options = {}) {
      putCalls.push({ key, options });
      const bytes = value instanceof Uint8Array
        ? value.slice()
        : new TextEncoder().encode(String(value));
      objects.set(key, {
        bodyBytes: bytes,
        size: bytes.byteLength,
        httpMetadata: options.httpMetadata || {},
        customMetadata: options.customMetadata || {},
      });
    },
  };
}

function createMockCtx() {
  const promises = [];
  const ctx = {
    waitUntil(promise) {
      // ctx.waitUntil の this バインディング破壊（分割代入）を検出する
      if (this !== ctx) {
        throw new TypeError("Illegal invocation");
      }
      promises.push(Promise.resolve(promise));
    },
    async flush() {
      await Promise.allSettled(promises.splice(0));
    },
  };
  return ctx;
}

describe("workers/worker.js", () => {
  const originalFetch = globalThis.fetch;
  const originalCachesDescriptor = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const originalHTMLRewriter = globalThis.HTMLRewriter;

  let mockCache;
  let mockR2;
  let mockCtx;
  let env;
  let fetchCalls;
  let customFetchHandler;

  beforeEach(() => {
    mockCache = createMockCache();
    mockR2 = createMockR2();
    mockCtx = createMockCtx();
    env = { OGP_IMAGES: mockR2 };
    fetchCalls = [];
    customFetchHandler = null;

    Object.defineProperty(globalThis, "caches", {
      value: { default: mockCache },
      configurable: true,
      writable: true,
    });
    globalThis.HTMLRewriter = MockHTMLRewriter;

    globalThis.fetch = async (input, init = {}) => {
      const urlStr = typeof input === "string" ? input : input.url;
      const method = init.method || (typeof input === "object" && input.method) || "GET";
      const headers = new Headers(
        init.headers || (typeof input === "object" ? input.headers : undefined)
      );
      fetchCalls.push({ url: urlStr, method, headers });

      if (customFetchHandler) {
        const res = await customFetchHandler(urlStr, { method, headers });
        if (res) return res;
      }

      const { pathname } = new URL(urlStr);
      if (pathname === "/assets/images/ogp.png") {
        const bytes = new Uint8Array([...VALID_PNG_BYTES, 0x01]);
        return new Response(method === "HEAD" ? null : bytes, {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Content-Length": String(bytes.byteLength),
          },
        });
      }
      if (pathname === "/assets/images/ogp_en.png") {
        const bytes = new Uint8Array([...VALID_PNG_BYTES, 0x02, 0x03]);
        return new Response(method === "HEAD" ? null : bytes, {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Content-Length": String(bytes.byteLength),
          },
        });
      }
      if (pathname === "/assets/js/main.js") {
        return new Response("console.log('ok');", {
          status: 200,
          headers: { "Content-Type": "application/javascript" },
        });
      }
      if (pathname === "/api/save-ogp") {
        return new Response("Not Found", { status: 404 });
      }
      if (pathname === "/currencies/" || pathname === "/what-are-zaps/") {
        return new Response(SUBPAGE_HTML, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      if (pathname === "/" || pathname === "/index.html") {
        return new Response(TOP_HTML, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.HTMLRewriter = originalHTMLRewriter;
    if (originalCachesDescriptor) {
      Object.defineProperty(globalThis, "caches", originalCachesDescriptor);
    } else {
      delete globalThis.caches;
    }
  });

  describe("OGP 画像配信とエッジキャッシュ（handleOgImage）", () => {
    test("GET 初回は R2.get() と cache.put() が各1回呼ばれ、2回目はキャッシュヒットで R2 読み取り 0 回になる", async () => {
      mockR2.seed(`${SAMPLE_UUID_1}.png`, VALID_PNG_BYTES);

      const req1 = new Request(`https://osats.money/og-image/${SAMPLE_UUID_1}.png`);
      const res1 = await worker.fetch(req1, env, mockCtx);
      await mockCtx.flush();

      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get("Content-Type"), "image/png");
      assert.equal(res1.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
      assert.equal(res1.headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(res1.headers.get("X-Image-Id"), SAMPLE_UUID_1);
      assert.equal(res1.headers.get("Content-Length"), String(VALID_PNG_BYTES.byteLength));
      assert.deepEqual(new Uint8Array(await res1.arrayBuffer()), VALID_PNG_BYTES);
      assert.equal(mockR2.getCalls.length, 1);
      assert.equal(mockCache.putCalls.length, 1);

      const req2 = new Request(`https://osats.money/og-image/${SAMPLE_UUID_1}.png`);
      const res2 = await worker.fetch(req2, env, mockCtx);

      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get("X-Image-Id"), SAMPLE_UUID_1);
      assert.deepEqual(new Uint8Array(await res2.arrayBuffer()), VALID_PNG_BYTES);
      assert.equal(mockR2.getCalls.length, 1);
      assert.equal(mockCache.matchCalls.length, 2);
    });

    test("クエリ形式（/og-image?img_id=...）や余分なクエリ付きでも同一キャッシュキーを共有する", async () => {
      mockR2.seed(`${SAMPLE_UUID_1}.png`, VALID_PNG_BYTES);

      const res1 = await worker.fetch(
        new Request(`https://osats.money/og-image?img_id=${SAMPLE_UUID_1}`),
        env,
        mockCtx
      );
      await mockCtx.flush();
      assert.equal(res1.status, 200);
      assert.equal(mockR2.getCalls.length, 1);

      const res2 = await worker.fetch(
        new Request(`https://osats.money/og-image/${SAMPLE_UUID_1}.png?utm_source=x`),
        env,
        mockCtx
      );
      assert.equal(res2.status, 200);
      assert.deepEqual(new Uint8Array(await res2.arrayBuffer()), VALID_PNG_BYTES);
      assert.equal(mockR2.getCalls.length, 1);
    });

    test("HEAD キャッシュミス時は R2.head() のみ使い、GET キャッシュを空ボディで汚染しない", async () => {
      mockR2.seed(`${SAMPLE_UUID_1}.png`, VALID_PNG_BYTES);

      const headRes = await worker.fetch(
        new Request(`https://osats.money/og-image/${SAMPLE_UUID_1}.png`, { method: "HEAD" }),
        env,
        mockCtx
      );
      await mockCtx.flush();

      assert.equal(headRes.status, 200);
      assert.equal(headRes.body, null);
      assert.equal(headRes.headers.get("Content-Type"), "image/png");
      assert.equal(headRes.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
      assert.equal(headRes.headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(headRes.headers.get("X-Image-Id"), SAMPLE_UUID_1);
      assert.equal(headRes.headers.get("Content-Length"), String(VALID_PNG_BYTES.byteLength));
      assert.equal(mockR2.headCalls.length, 1);
      assert.equal(mockR2.getCalls.length, 0);
      assert.equal(mockCache.putCalls.length, 0);

      // 直後の GET がキャッシュ汚染されず本体を返せること
      const getRes = await worker.fetch(
        new Request(`https://osats.money/og-image/${SAMPLE_UUID_1}.png`),
        env,
        mockCtx
      );
      await mockCtx.flush();
      assert.equal(getRes.status, 200);
      assert.deepEqual(new Uint8Array(await getRes.arrayBuffer()), VALID_PNG_BYTES);
      assert.equal(mockR2.getCalls.length, 1);
      assert.equal(mockCache.putCalls.length, 1);
    });

    test("GET でキャッシュ済みの画像は HEAD でもキャッシュヒットし R2 を呼ばない", async () => {
      mockR2.seed(`${SAMPLE_UUID_1}.png`, VALID_PNG_BYTES);

      await worker.fetch(
        new Request(`https://osats.money/og-image/${SAMPLE_UUID_1}.png`),
        env,
        mockCtx
      );
      await mockCtx.flush();

      const headRes = await worker.fetch(
        new Request(`https://osats.money/og-image/${SAMPLE_UUID_1}.png`, { method: "HEAD" }),
        env,
        mockCtx
      );
      await mockCtx.flush();

      assert.equal(headRes.status, 200);
      assert.equal(headRes.body, null);
      assert.equal(headRes.headers.get("X-Image-Id"), SAMPLE_UUID_1);
      assert.equal(headRes.headers.get("Content-Length"), String(VALID_PNG_BYTES.byteLength));
      assert.equal(mockR2.headCalls.length, 0);
      assert.equal(mockR2.getCalls.length, 1);
    });

    test("キャッシュ match / put が失敗しても R2 からの画像配信は正常に成功する", async () => {
      mockR2.seed(`${SAMPLE_UUID_1}.png`, VALID_PNG_BYTES);
      mockCache.setMatchError(new Error("cache match unavailable"));
      mockCache.setPutError(new Error("cache put quota"));

      const res = await worker.fetch(
        new Request(`https://osats.money/og-image/${SAMPLE_UUID_1}.png`),
        env,
        mockCtx
      );
      await mockCtx.flush();

      assert.equal(res.status, 200);
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), VALID_PNG_BYTES);
    });

    test("GET/HEAD 以外のメソッドでも Cache API エラーを起こさず配信する", async () => {
      mockR2.seed(`${SAMPLE_UUID_1}.png`, VALID_PNG_BYTES);

      const res = await worker.fetch(
        new Request(`https://osats.money/og-image/${SAMPLE_UUID_1}.png`, { method: "POST" }),
        env,
        mockCtx
      );
      await mockCtx.flush();

      assert.equal(res.status, 200);
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), VALID_PNG_BYTES);
      assert.equal(mockCache.matchCalls.length, 0);
      assert.equal(mockCache.putCalls.length, 0);
    });
  });

  describe("静的 OGP フォールバック（Twitterbot 非リダイレクト仕様・エッジキャッシュ）", () => {
    test("img_id 無し・無効 UUID・R2 欠損・R2 例外時はリダイレクトせず 200 で静的 PNG を直接返す", async () => {
      // 1. img_id 無し
      const resNoId = await worker.fetch(new Request("https://osats.money/og-image"), env, mockCtx);
      await mockCtx.flush();
      assert.equal(resNoId.status, 200);
      assert.equal(resNoId.headers.get("Content-Type"), "image/png");
      assert.equal(resNoId.headers.get("Cache-Control"), "public, max-age=86400");
      assert.equal((await resNoId.arrayBuffer()).byteLength, VALID_PNG_BYTES.byteLength + 1);

      // 2. 2回目以降（無効 UUID 時）はキャッシュヒットしオリジン fetch が増えない
      const resInvalid = await worker.fetch(
        new Request("https://osats.money/og-image?img_id=not-a-uuid"),
        env,
        mockCtx
      );
      assert.equal(resInvalid.status, 200);
      assert.equal(fetchCalls.length, 1);

      // 3. R2 に存在しない UUID（lang=en は ogp_en.png に分離してキャッシュ）
      const resMissingEn = await worker.fetch(
        new Request(`https://osats.money/og-image/${SAMPLE_UUID_2}.png?lang=en`),
        env,
        mockCtx
      );
      await mockCtx.flush();
      assert.equal(resMissingEn.status, 200);
      assert.equal((await resMissingEn.arrayBuffer()).byteLength, VALID_PNG_BYTES.byteLength + 2);
      assert.equal(fetchCalls.length, 2);
      assert.ok(fetchCalls[1].url.endsWith("/assets/images/ogp_en.png"));

      // 4. R2 例外時
      mockR2.setGetError(new Error("R2 transient failure"));
      const resR2Err = await worker.fetch(
        new Request(`https://osats.money/og-image/${SAMPLE_UUID_1}.png`),
        env,
        mockCtx
      );
      assert.equal(resR2Err.status, 200);
      // 既に ogp.png がキャッシュ済みなので追加 fetch は発生しない
      assert.equal(fetchCalls.length, 2);
    });

    test("HEAD の静的フォールバックは GET キャッシュを汚染せず、キャッシュ済みなら fetch 0 回で返す", async () => {
      const headCold = await worker.fetch(
        new Request("https://osats.money/og-image", { method: "HEAD" }),
        env,
        mockCtx
      );
      await mockCtx.flush();

      assert.equal(headCold.status, 200);
      assert.equal(headCold.body, null);
      assert.equal(fetchCalls.length, 1);
      assert.equal(fetchCalls[0].method, "HEAD");
      assert.equal(mockCache.putCalls.length, 0);

      // 直後の GET でオリジンから取得してキャッシュへ格納
      const getWarm = await worker.fetch(new Request("https://osats.money/og-image"), env, mockCtx);
      await mockCtx.flush();
      assert.equal(getWarm.status, 200);
      assert.equal((await getWarm.arrayBuffer()).byteLength, VALID_PNG_BYTES.byteLength + 1);
      assert.equal(fetchCalls.length, 2);

      // キャッシュ済み後の HEAD はオリジン fetch 0 回
      const headWarm = await worker.fetch(
        new Request("https://osats.money/og-image", { method: "HEAD" }),
        env,
        mockCtx
      );
      assert.equal(headWarm.status, 200);
      assert.equal(headWarm.body, null);
      assert.equal(fetchCalls.length, 2);
    });

    test("オリジン fetch が !ok または例外のときのみ 302 リダイレクトにフォールバックしキャッシュしない", async () => {
      customFetchHandler = async () => new Response("Not Found", { status: 404 });
      const res404 = await worker.fetch(new Request("https://osats.money/og-image"), env, mockCtx);
      await mockCtx.flush();
      assert.equal(res404.status, 302);
      assert.equal(res404.headers.get("Location"), "https://osats.money/assets/images/ogp.png");
      assert.equal(mockCache.putCalls.length, 0);

      customFetchHandler = async () => {
        throw new Error("network down");
      };
      const resErr = await worker.fetch(
        new Request("https://osats.money/og-image?lang=en"),
        env,
        mockCtx
      );
      await mockCtx.flush();
      assert.equal(resErr.status, 302);
      assert.equal(resErr.headers.get("Location"), "https://osats.money/assets/images/ogp_en.png");
      assert.equal(mockCache.putCalls.length, 0);
    });
  });

  describe("OGP 画像保存 API（POST /api/save-ogp）と R2.head() 重複検出", () => {
    function buildUploadRequest(bytes, { origin = "https://osats.money", type = "image/png", fieldName = "file" } = {}) {
      const form = new FormData();
      if (bytes !== null) {
        form.append(fieldName, new Blob([bytes], { type }), "ogp.png");
      }
      const headers = {};
      if (origin !== null) headers.origin = origin;
      return new Request("https://osats.money/api/save-ogp", {
        method: "POST",
        headers,
        body: form,
      });
    }

    test("新規 PNG をアップロードすると R2.head() で未存在を確認し、画像とハッシュマッピングの 2 件を put して UUID を返す", async () => {
      const res = await worker.fetch(buildUploadRequest(VALID_PNG_BYTES), env, mockCtx);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("Access-Control-Allow-Origin"), "https://osats.money");

      const json = await res.json();
      assert.match(
        json.img_id,
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      );
      assert.equal(mockR2.headCalls.length, 1);
      assert.equal(mockR2.getCalls.length, 0);
      assert.equal(mockR2.putCalls.length, 2);
      assert.ok(mockR2.objects.has(`${json.img_id}.png`));

      // 同一 PNG の再アップロードは R2.head() のみで既存 img_id を再利用し、get/put を行わない
      const dupRes = await worker.fetch(buildUploadRequest(VALID_PNG_BYTES), env, mockCtx);
      assert.equal(dupRes.status, 200);
      const dupJson = await dupRes.json();
      assert.equal(dupJson.img_id, json.img_id);
      assert.equal(mockR2.headCalls.length, 2);
      assert.equal(mockR2.getCalls.length, 0);
      assert.equal(mockR2.putCalls.length, 2);
    });

    test("オリジン検証（Issue #18）: localhost 完全一致と許可オリジンのみ通し、部分一致の偽装ドメインや Origin 無しを 403 拒否する", async () => {
      const allowedOrigins = [
        "https://osats.money",
        "https://www.osats.money",
        "http://localhost:8080",
        "http://127.0.0.1:3000",
        "http://[::1]:3000",
      ];
      for (const origin of allowedOrigins) {
        const res = await worker.fetch(buildUploadRequest(VALID_PNG_BYTES, { origin }), env, mockCtx);
        assert.equal(res.status, 200, `expected 200 for ${origin}`);
        assert.equal(res.headers.get("Access-Control-Allow-Origin"), origin);
      }

      const forbiddenOrigins = [
        null,
        "https://localhost.example.com",
        "https://127.0.0.1.example.com",
        "https://evil.example",
        "not-a-url",
      ];
      for (const origin of forbiddenOrigins) {
        const res = await worker.fetch(buildUploadRequest(VALID_PNG_BYTES, { origin }), env, mockCtx);
        assert.equal(res.status, 403, `expected 403 for ${origin}`);
        assert.equal(res.headers.get("Access-Control-Allow-Origin"), "null");
      }
    });

    test("バリデーション制約: Content-Type・サイズ上限・file 欠損・PNG マジックバイト・R2 未設定", async () => {
      // 非 multipart
      const nonMultipart = await worker.fetch(
        new Request("https://osats.money/api/save-ogp", {
          method: "POST",
          headers: { origin: "https://osats.money", "content-type": "application/json" },
          body: "{}",
        }),
        env,
        mockCtx
      );
      assert.equal(nonMultipart.status, 415);

      // Content-Length 事前チェック（> 2MB + 64KB）
      const oversizedHeader = await worker.fetch(
        new Request("https://osats.money/api/save-ogp", {
          method: "POST",
          headers: {
            origin: "https://osats.money",
            "content-type": "multipart/form-data; boundary=---x",
            "content-length": String(2 * 1024 * 1024 + 64 * 1024 + 1),
          },
          body: "x",
        }),
        env,
        mockCtx
      );
      assert.equal(oversizedHeader.status, 413);

      // 実サイズ > 2MB
      const tooLargeBytes = new Uint8Array(2 * 1024 * 1024 + 1);
      tooLargeBytes.set(VALID_PNG_BYTES, 0);
      const oversizedBody = await worker.fetch(buildUploadRequest(tooLargeBytes), env, mockCtx);
      assert.equal(oversizedBody.status, 413);

      // file 欠損（文字列フィールド）
      const strForm = new FormData();
      strForm.append("file", "not-a-file");
      const missingFile = await worker.fetch(
        new Request("https://osats.money/api/save-ogp", {
          method: "POST",
          headers: { origin: "https://osats.money" },
          body: strForm,
        }),
        env,
        mockCtx
      );
      assert.equal(missingFile.status, 400);

      // file.type が image/svg+xml
      const badMime = await worker.fetch(
        buildUploadRequest(VALID_PNG_BYTES, { type: "image/svg+xml" }),
        env,
        mockCtx
      );
      assert.equal(badMime.status, 415);

      // PNG マジックバイト不一致（SVG 偽装）
      const fakePng = new TextEncoder().encode("<svg></svg>");
      const badMagic = await worker.fetch(
        buildUploadRequest(fakePng, { type: "image/png" }),
        env,
        mockCtx
      );
      assert.equal(badMagic.status, 415);

      // R2 バインディング未設定
      const noR2 = await worker.fetch(buildUploadRequest(VALID_PNG_BYTES), {}, mockCtx);
      assert.equal(noR2.status, 500);
    });
  });

  describe("ルーティング・CORS プリフライト・パススルー", () => {
    test("OPTIONS プリフライトは 204 と CORS ヘッダーを返す", async () => {
      const okOpt = await worker.fetch(
        new Request("https://osats.money/api/save-ogp", {
          method: "OPTIONS",
          headers: { origin: "https://osats.money" },
        }),
        env,
        mockCtx
      );
      assert.equal(okOpt.status, 204);
      assert.equal(okOpt.headers.get("Access-Control-Allow-Origin"), "https://osats.money");
      assert.equal(okOpt.headers.get("Access-Control-Allow-Methods"), "POST, OPTIONS");
      assert.equal(okOpt.headers.get("Access-Control-Max-Age"), "86400");

      const badOpt = await worker.fetch(
        new Request("https://osats.money/api/save-ogp", {
          method: "OPTIONS",
          headers: { origin: "https://evil.example" },
        }),
        env,
        mockCtx
      );
      assert.equal(badOpt.status, 204);
      assert.equal(badOpt.headers.get("Access-Control-Allow-Origin"), "null");
    });

    test("GET /api/save-ogp、静的アセット、非 HTML レスポンスはそのままパススルーされる", async () => {
      const getSave = await worker.fetch(
        new Request("https://osats.money/api/save-ogp"),
        env,
        mockCtx
      );
      assert.equal(getSave.status, 404);

      const jsRes = await worker.fetch(
        new Request("https://osats.money/assets/js/main.js"),
        env,
        mockCtx
      );
      assert.equal(jsRes.status, 200);
      assert.equal(await jsRes.text(), "console.log('ok');");

      const jsonRes = await worker.fetch(
        new Request("https://osats.money/api/health"),
        env,
        mockCtx
      );
      assert.equal(jsonRes.status, 200);
      assert.deepEqual(await jsonRes.json(), { ok: true });
    });
  });

  describe("OGP メタタグ書き換えと二重エスケープ解消", () => {
    test("特殊文字を含む入力が二重エスケープされず、HTMLRewriter で 1 回だけ安全にエスケープされる", async () => {
      // raw 文字列に &, ", ', <, > を含める（通貨コードは [a-z]{2,4} なので値側に含める）
      const maliciousValue = `100&"'><script>alert(1)</script>`;
      const url = new URL("https://osats.money/");
      url.searchParams.set("usd", maliciousValue);
      url.searchParams.set("currencies", "usd-jpy");

      const res = await worker.fetch(new Request(url.toString()), env, mockCtx);
      const html = await res.text();

      // 二重エスケープの痕跡が無いこと
      assert.equal(html.includes("&amp;amp;"), false);
      assert.equal(html.includes("&amp;quot;"), false);
      assert.equal(html.includes("&amp;#039;"), false);
      assert.equal(html.includes("&amp;lt;"), false);

      // 生の <script> タグが埋め込まれず 1 回エスケープされていること
      assert.equal(html.includes("<script>alert(1)</script>"), false);
      assert.ok(
        html.includes(
          `<meta property="og:title" content="100&amp;&quot;'&gt;&lt;script&gt;alert(1)&lt;/script&gt; USD | おいくらサッツ" />`
        )
      );
      assert.ok(
        html.includes(
          `<title>100&amp;"'&gt;&lt;script&gt;alert(1)&lt;/script&gt; USD | おいくらサッツ</title>`
        )
      );
      // HeadInjector の固定 3 タグが出力されていること
      assert.ok(html.includes(`<meta property="og:image:type" content="image/png">`));
      assert.ok(html.includes(`<meta property="og:image:width" content="1200">`));
      assert.ok(html.includes(`<meta property="og:image:height" content="630">`));
    });

    test("MAX_TEXT_LENGTH（200文字）での切り詰めが維持される", async () => {
      const longValue = "9".repeat(250);
      const res = await worker.fetch(
        new Request(`https://osats.money/?usd=${longValue}&currencies=usd-jpy`),
        env,
        mockCtx
      );
      const html = await res.text();
      const titleMatch = html.match(/<title>([^<]*)<\/title>/);
      assert.ok(titleMatch);
      assert.equal(titleMatch[1].length, 200);
    });

    test("トップページ（/ と /index.html）のみ書き換え、サブページは固有タイトルを保持する（Issue #19）", async () => {
      const topRes = await worker.fetch(
        new Request(`https://osats.money/index.html?jpy=1000&currencies=jpy-sats&img_id=${SAMPLE_UUID_1}`),
        env,
        mockCtx
      );
      const topHtml = await topRes.text();
      assert.ok(topHtml.includes("<title>1,000 JPY | おいくらサッツ</title>"));
      assert.ok(
        topHtml.includes(
          `<meta property="og:image" content="https://osats.money/og-image/${SAMPLE_UUID_1}.png" />`
        )
      );

      for (const path of ["/currencies/", "/what-are-zaps/"]) {
        const subRes = await worker.fetch(
          new Request(`https://osats.money${path}?jpy=1000&currencies=jpy-sats&img_id=invalid`),
          env,
          mockCtx
        );
        const subHtml = await subRes.text();
        assert.ok(subHtml.includes("<title>おいくらサッツ - 通貨</title>"));
        assert.equal(subHtml.includes("og:image:width"), false);
      }
    });

    test("共有リンクの桁区切りと小数点をアプリ本体と同じ解釈でタイトルに出す", async () => {
      const cases = [
        { value: "1.234,56", d: "c", title: "1.234,56" },
        { value: "1.234", d: "c", title: "1.234" },
        { value: "1.234.567,8", d: "c", title: "1.234.567,8" },
        { value: "1,234.56", d: "p", title: "1,234.56" },
        { value: "1,234", d: null, title: "1,234" },
        { value: "1,5", d: null, title: "15" },
        { value: "１．２３４，５", d: "c", title: "1.234,5" },
      ];

      for (const { value, d, title } of cases) {
        const params = new URLSearchParams({ usd: value, currencies: "usd-jpy" });
        if (d) params.set("d", d);
        const res = await worker.fetch(
          new Request(`https://osats.money/?${params}`),
          env,
          mockCtx
        );
        const html = await res.text();
        assert.ok(html.includes(`<title>${title} USD | おいくらサッツ</title>`), `${value} d=${d}`);

        // タイトルの数値が、アプリが同じ URL から読み取る値と一致すること
        const locale = d === "c" ? "de-DE" : "en-US";
        assert.equal(parseInput(title, locale), parseInput(value, locale), `${value} d=${d}`);
      }
    });

    test("旧式クエリ（カンマ区切り）・無効 img_id・lang=en・d=c・ts スキップ（Issue #52）が正しく動作する", async () => {
      // 旧式クエリは有効な img_id が付いていても静的 OGP へフォールバック
      const legacyRes = await worker.fetch(
        new Request(
          `https://osats.money/?sats=1000&currencies=sats,jpy&img_id=${SAMPLE_UUID_1}`
        ),
        env,
        mockCtx
      );
      const legacyHtml = await legacyRes.text();
      assert.ok(
        legacyHtml.includes(`<meta property="og:image" content="https://osats.money/assets/images/ogp.png" />`)
      );

      // ts スキップ + lang=en + d=c（ドイツ語フォーマット）+ 無効 img_id
      const enRes = await worker.fetch(
        new Request(
          "https://osats.money/?ts=1700000000&btc=1,25&currencies=btc-usd-eur&lang=en&d=c&img_id=bad"
        ),
        env,
        mockCtx
      );
      const enHtml = await enRes.text();
      assert.ok(enHtml.includes("<title>1,25 BTC | OikuraSats</title>"));
      assert.ok(
        enHtml.includes(
          `<meta property="og:description" content="1,25 BTC across 3 currencies" />`
        )
      );
      assert.ok(
        enHtml.includes(`<meta property="og:image" content="https://osats.money/assets/images/ogp_en.png" />`)
      );
      assert.ok(enHtml.includes(`<meta property="og:locale" content="en_US" />`));
      assert.ok(enHtml.includes(`<meta property="og:locale:alternate" content="ja_JP" />`));
    });
  });
});
