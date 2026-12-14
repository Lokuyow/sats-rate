import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const originalWindow = globalThis.window;
const originalFetch = globalThis.fetch;

function createMockWindow() {
  const listeners = new Map();
  const elements = new Map([
    ["lightning-address-output", { value: "" }],
    ["lightning-address-input", { value: "" }],
  ]);

  return {
    listeners,
    elements,
    document: {
      getElementById: (id) => elements.get(id) ?? null,
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) {
        listeners.set(type, new Set());
      }
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) ?? []) {
        fn(event);
      }
    },
    vanilla_i18n_instance: {
      translate: (key, params = {}) => {
        if (key === "lightningAddress.errors.invalidAmount") {
          return `invalidAmount:${params.min}-${params.max}`;
        }
        return key;
      },
    },
  };
}

let LightningAddress;
let DEFAULT_FETCH_TIMEOUT_MS;
let DEFAULT_METADATA_CACHE_TTL_MS;

describe("LightningAddress", () => {
  let mockWindow;

  beforeEach(async () => {
    mockWindow = createMockWindow();
    globalThis.window = mockWindow;
    ({ LightningAddress, DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_METADATA_CACHE_TTL_MS } = await import(
      "../assets/js/lightning-address.js"
    ));
  });

  afterEach(() => {
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
  });

  test("有効/無効なライトニングアドレスを判定し、DOM更新と dispose でのリスナー解放を行う", () => {
    const valid = new LightningAddress("alice@example.com");
    assert.equal(valid.hasValidAddress(), true);
    assert.equal(valid.toString(), "alice@example.com");
    assert.equal(mockWindow.elements.get("lightning-address-output").value, "alice@example.com");
    assert.equal(mockWindow.elements.get("lightning-address-input").value, "alice@example.com");
    assert.equal(mockWindow.listeners.get("languageChange")?.size, 1);

    valid.dispose();
    assert.equal(mockWindow.listeners.get("languageChange")?.size, 0);
    // 二重 dispose でもエラーにならない
    valid.dispose();

    const invalid = new LightningAddress("invalid-address");
    assert.equal(invalid.hasValidAddress(), false);
    assert.equal(invalid.toString(), "");
    assert.equal(
      mockWindow.elements.get("lightning-address-output").value,
      "lightningAddress.errors.noAddressSet"
    );
    assert.equal(mockWindow.elements.get("lightning-address-input").value, "");
    invalid.dispose();
  });

  test("LNURL メタデータキャッシュ: TTL内は再通信せず、期限切れ・forceRefresh・新インスタンスでは再取得する", async () => {
    let nowMs = 1000;
    let fetchCalls = 0;
    globalThis.fetch = async (url) => {
      fetchCalls += 1;
      assert.equal(String(url), "https://example.com/.well-known/lnurlp/alice");
      return {
        ok: true,
        json: async () => ({
          tag: "payRequest",
          callback: "https://example.com/callback",
          minSendable: 1000,
          maxSendable: 100000,
        }),
      };
    };

    const ln = new LightningAddress("alice@example.com", {
      now: () => nowMs,
      metadataCacheTtlMs: 5000,
    });

    await ln.fetchAddressData();
    assert.equal(fetchCalls, 1);

    // TTL 内はキャッシュヒット
    nowMs = 4000;
    await ln.fetchAddressData();
    assert.equal(fetchCalls, 1);

    // forceRefresh: true なら再取得
    await ln.fetchAddressData({ forceRefresh: true });
    assert.equal(fetchCalls, 2);

    // TTL 経過後は再取得
    nowMs = 9001;
    await ln.fetchAddressData();
    assert.equal(fetchCalls, 3);

    // 新しいインスタンスはキャッシュを共有しない
    const ln2 = new LightningAddress("alice@example.com", { now: () => nowMs, metadataCacheTtlMs: 5000 });
    await ln2.fetchAddressData();
    assert.equal(fetchCalls, 4);

    ln.dispose();
    ln2.dispose();
  });

  test("fetchAddressData が失敗・ERROR応答を返したときはキャッシュしない", async () => {
    let shouldFail = true;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls += 1;
      if (shouldFail) {
        return { ok: false };
      }
      return {
        ok: true,
        json: async () => ({
          tag: "payRequest",
          callback: "https://example.com/callback",
          minSendable: 1000,
          maxSendable: 100000,
        }),
      };
    };

    const ln = new LightningAddress("alice@example.com");
    await assert.rejects(() => ln.fetchAddressData(), /lightningAddress\.errors\.cannotFetchData/);
    assert.equal(ln.hasValidCachedMetadata(), false);

    shouldFail = false;
    await ln.fetchAddressData();
    assert.equal(fetchCalls, 2);
    assert.equal(ln.hasValidCachedMetadata(), true);
    ln.dispose();
  });

  test("Issue #58: fetchAddressData と getInvoice の ERROR 応答で reason を優先表示し、無ければ汎用エラーにする", async () => {
    let mode = "address-reason";
    globalThis.fetch = async () => {
      if (mode === "address-reason") {
        return { ok: true, json: async () => ({ status: "ERROR", reason: "Wallet maintenance" }) };
      }
      if (mode === "address-no-reason") {
        return { ok: true, json: async () => ({ status: "ERROR" }) };
      }
      if (mode === "address-ok") {
        return {
          ok: true,
          json: async () => ({
            tag: "payRequest",
            callback: "https://example.com/callback",
            minSendable: 1000,
            maxSendable: 100000,
          }),
        };
      }
      if (mode === "invoice-reason") {
        return { ok: true, json: async () => ({ status: "ERROR", reason: "Daily limit exceeded" }) };
      }
      return { ok: true, json: async () => ({ status: "ERROR" }) };
    };

    const ln = new LightningAddress("alice@example.com");

    // tag が無くても status==="ERROR" の reason をスローすること
    await assert.rejects(() => ln.fetchAddressData(), (err) => err.message === "Wallet maintenance");

    mode = "address-no-reason";
    await assert.rejects(() => ln.fetchAddressData(), (err) => err.message === "lightningAddress.errors.invalidAddress");

    mode = "address-ok";
    await ln.fetchAddressData();

    mode = "invoice-reason";
    await assert.rejects(() => ln.getInvoice(2000), (err) => err.message === "Daily limit exceeded");

    mode = "invoice-no-reason";
    await assert.rejects(() => ln.getInvoice(2000), (err) => err.message === "lightningAddress.errors.cannotGetInvoice");
    ln.dispose();
  });

  test("Issue #59: callback URL は https と .onion の http のみ許可し、非安全なスキームを拒否する", async () => {
    let fetchCalls = 0;
    globalThis.fetch = async (url) => {
      fetchCalls += 1;
      return { ok: true, json: async () => ({ pr: `lnbc:${String(url)}` }) };
    };

    const ln = new LightningAddress("alice@example.com");

    // 通常の http は拒否し fetch を呼ばない
    ln.data = { tag: "payRequest", callback: "http://example.com/cb", minSendable: 1000, maxSendable: 100000 };
    await assert.rejects(() => ln.getInvoice(1000), /lightningAddress\.errors\.insecureCallback/);
    assert.equal(fetchCalls, 0);

    // javascript: や ftp: も拒否
    ln.data = { tag: "payRequest", callback: "javascript:alert(1)", minSendable: 1000, maxSendable: 100000 };
    await assert.rejects(() => ln.getInvoice(1000), /lightningAddress\.errors\.insecureCallback/);
    assert.equal(fetchCalls, 0);

    // .onion の http は許可
    ln.data = {
      tag: "payRequest",
      callback: "http://exampleonionaddress.onion/cb",
      minSendable: 1000,
      maxSendable: 100000,
    };
    const onionInvoice = await ln.getInvoice(2000);
    assert.equal(onionInvoice.pr, "lnbc:http://exampleonionaddress.onion/cb?amount=2000");
    assert.equal(fetchCalls, 1);

    // https は許可
    ln.data = { tag: "payRequest", callback: "https://example.com/cb", minSendable: 1000, maxSendable: 100000 };
    const httpsInvoice = await ln.getInvoice(3000);
    assert.equal(httpsInvoice.pr, "lnbc:https://example.com/cb?amount=3000");
    assert.equal(fetchCalls, 2);

    ln.dispose();
  });

  test("minSendable / maxSendable の範囲外金額を検証エラーにする", async () => {
    const ln = new LightningAddress("alice@example.com");
    ln.data = { tag: "payRequest", callback: "https://example.com/cb", minSendable: 1000, maxSendable: 50000 };

    await assert.rejects(() => ln.getInvoice(500), /invalidAmount:1-50/);
    await assert.rejects(() => ln.getInvoice(60000), /invalidAmount:1-50/);
    ln.dispose();
  });

  test("タイムアウト時に fetch を中断して TimeoutError を投げ、その後のリトライは成功する", async () => {
    let attempt = 0;
    let abortedByTimeout = false;

    globalThis.fetch = (_url, { signal } = {}) => {
      attempt += 1;
      if (attempt <= 2) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              abortedByTimeout = true;
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            },
            { once: true }
          );
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          tag: "payRequest",
          callback: "https://example.com/cb",
          minSendable: 1000,
          maxSendable: 100000,
          pr: "lnbc1ok",
        }),
      });
    };

    const ln = new LightningAddress("alice@example.com", { timeoutMs: 25 });

    // fetchAddressData のタイムアウト
    await assert.rejects(
      () => ln.fetchAddressData(),
      (err) => err.name === "TimeoutError" && err.message === "lightningAddress.errors.timeout"
    );
    assert.equal(abortedByTimeout, true);

    // getInvoice のタイムアウト
    abortedByTimeout = false;
    ln.data = { tag: "payRequest", callback: "https://example.com/cb", minSendable: 1000, maxSendable: 100000 };
    await assert.rejects(
      () => ln.getInvoice(2000),
      (err) => err.name === "TimeoutError" && err.message === "lightningAddress.errors.timeout"
    );
    assert.equal(abortedByTimeout, true);

    // リトライは成功する
    const fetched = await ln.fetchAddressData({ forceRefresh: true });
    assert.equal(fetched.callback, "https://example.com/cb");
    ln.dispose();
  });

  test("外部 AbortSignal による事前・進行中の中断で AbortError を投げ fetch を中断する", async () => {
    let fetchCalled = 0;
    let innerSignalAborted = false;

    globalThis.fetch = (_url, { signal } = {}) => {
      fetchCalled += 1;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            innerSignalAborted = true;
            reject(new Error("aborted"));
          },
          { once: true }
        );
      });
    };

    const ln = new LightningAddress("alice@example.com", { timeoutMs: 5000 });

    // 事前 abort 済みシグナルは fetch を呼ばずに即中断
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => ln.fetchAddressData({ signal: preAborted.signal }),
      (err) => err.name === "AbortError"
    );
    assert.equal(fetchCalled, 0);

    // 進行中 abort
    const ac = new AbortController();
    const promise = ln.fetchAddressData({ signal: ac.signal });
    ac.abort();
    await assert.rejects(() => promise, (err) => err.name === "AbortError");
    assert.equal(fetchCalled, 1);
    assert.equal(innerSignalAborted, true);

    // デフォルト定数が公開されていることも確認
    assert.equal(DEFAULT_FETCH_TIMEOUT_MS, 10000);
    assert.equal(DEFAULT_METADATA_CACHE_TTL_MS, 5 * 60 * 1000);
    ln.dispose();
  });

  test("signal を無視して応答しない fetch でも、タイムアウト・外部中断で即座に TimeoutError / AbortError を返す", async () => {
    // signal に反応しない（永遠に保留する）fetch 実装
    globalThis.fetch = () => new Promise(() => {});

    const ln = new LightningAddress("alice@example.com", { timeoutMs: 20 });
    await assert.rejects(
      () => ln.fetchAddressData(),
      (err) => err.name === "TimeoutError" && err.message === "lightningAddress.errors.timeout"
    );

    const ac = new AbortController();
    const noTimeout = new LightningAddress("alice@example.com", { timeoutMs: 0 });
    const promise = noTimeout.fetchAddressData({ signal: ac.signal });
    ac.abort();
    await assert.rejects(() => promise, (err) => err.name === "AbortError");

    ln.dispose();
    noTimeout.dispose();
  });

  test("forceRefresh の取得を中断しても有効なキャッシュは破棄しない（中断以外のエラーでは破棄する）", async () => {
    const metadata = { tag: "payRequest", callback: "https://example.com/cb", minSendable: 1000, maxSendable: 100000 };
    let mode = "ok";
    globalThis.fetch = (_url, { signal } = {}) => {
      if (mode === "ok") {
        return Promise.resolve({ ok: true, json: async () => metadata });
      }
      if (mode === "http-error") {
        return Promise.resolve({ ok: false, json: async () => ({}) });
      }
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    };

    const ln = new LightningAddress("alice@example.com", { timeoutMs: 5000 });
    await ln.fetchAddressData();
    assert.equal(ln.hasValidCachedMetadata(), true);

    mode = "hang";
    const ac = new AbortController();
    const promise = ln.fetchAddressData({ signal: ac.signal, forceRefresh: true });
    ac.abort();
    await assert.rejects(() => promise, (err) => err.name === "AbortError");
    assert.equal(ln.hasValidCachedMetadata(), true);
    assert.equal(ln.data.callback, "https://example.com/cb");

    mode = "http-error";
    await assert.rejects(() => ln.fetchAddressData({ forceRefresh: true }), /cannotFetchData/);
    assert.equal(ln.hasValidCachedMetadata(), false);
    ln.dispose();
  });
});
