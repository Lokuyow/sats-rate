import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

const originalWindow = globalThis.window;
const originalFetch = globalThis.fetch;
const originalFormData = globalThis.FormData;

function createMockDom() {
  const listeners = new Map();
  const storage = new Map();
  const appendedQrCodes = [];
  const headScripts = [];

  const makeBox = () => {
    let html = "";
    return {
      get innerHTML() {
        return html;
      },
      set innerHTML(val) {
        html = val;
        if (val === "") {
          this.children = [];
        }
      },
      innerText: "",
      value: "",
      disabled: false,
      hidden: false,
      children: [],
      appendChild(child) {
        this.children.push(child);
      },
      append(item) {
        appendedQrCodes.push(item);
      },
    };
  };

  const elements = new Map([
    ["lightning-pos-qr-box", makeBox()],
    ["pos-message", makeBox()],
    ["show-invoice-dialog", makeBox()],
    ["lightning-address-output", makeBox()],
    ["lightning-address-input", makeBox()],
    ["sats", { value: "1,000" }],
    ["jpy", { value: "150" }],
    ["current-sats", makeBox()],
    ["current-base", makeBox()],
    ["base-unit", makeBox()],
  ]);
  const loader = { hidden: false };

  class MockQRCodeStyling {
    constructor(config) {
      this.config = config;
    }
    append(target) {
      target.append(this.config.data);
    }
  }

  const mockWindow = {
    listeners,
    elements,
    loader,
    appendedQrCodes,
    headScripts,
    storage,
    MockQRCodeStyling,
    selectedLocale: "en-US",
    currencyRates: { jpy: 15000000 },
    baseCurrencyValue: { jpy: 150 },
    navigator: { language: "en-US", languages: ["en-US"] },
    QRCodeStyling: MockQRCodeStyling,
    vanilla_i18n_instance: {
      translate: (key, params = {}) => {
        if (key === "lightningAddress.errors.invalidAmount") {
          return `invalidAmount:${params.min}-${params.max}`;
        }
        return key;
      },
    },
    localStorage: {
      getItem(k) {
        return storage.get(k) ?? null;
      },
      setItem(k, v) {
        storage.set(k, String(v));
      },
      removeItem(k) {
        storage.delete(k);
      },
    },
    document: {
      head: {
        appendChild(el) {
          headScripts.push(el);
        },
      },
      getElementById: (id) => elements.get(id) ?? null,
      querySelector: (selector) => (selector === "#lightning-invoice-dialog .loader" ? loader : null),
      createElement: (tag) => ({
        tagName: tag.toUpperCase(),
        innerText: "",
        dataset: {},
        remove() {
          const idx = headScripts.indexOf(this);
          if (idx !== -1) headScripts.splice(idx, 1);
        },
      }),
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
  };

  return mockWindow;
}

class MockFormData {
  constructor(form) {
    this.fields = form?._fields ?? new Map();
  }
  get(key) {
    return this.fields.get(key) ?? null;
  }
}

let Pos;
let QR_CODE_STYLING_SCRIPT_URL;
let QR_CODE_STYLING_INTEGRITY;

describe("Pos", () => {
  let mockWindow;

  beforeEach(async () => {
    mockWindow = createMockDom();
    mockWindow.storage.set("POS:LnAddress", "alice@example.com");
    globalThis.window = mockWindow;
    globalThis.FormData = MockFormData;
    ({ Pos, QR_CODE_STYLING_SCRIPT_URL, QR_CODE_STYLING_INTEGRITY } = await import("../assets/js/pos.js"));
  });

  afterEach(() => {
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
    globalThis.FormData = originalFormData;
  });

  test("競合1: 1000 sats リクエスト中に中断し 2000 sats で再オープンしても旧金額の QR が描画されない", async () => {
    const pendingRequests = [];
    globalThis.fetch = (url, { signal } = {}) => {
      const u = String(url);
      if (u.includes("/.well-known/lnurlp/")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            tag: "payRequest",
            callback: "https://example.com/cb",
            minSendable: 1000,
            maxSendable: 100000000,
          }),
        });
      }
      return new Promise((resolve, reject) => {
        const entry = { url: u, signal, resolve, reject };
        pendingRequests.push(entry);
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    };

    const pos = new Pos();
    pos.initialize();

    // 1回目: 1000 sats で開始し、callback 応答待ちで止める
    mockWindow.elements.get("sats").value = "1,000";
    const firstPromise = pos.showInvoice();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pendingRequests.length, 1);
    assert.equal(pendingRequests[0].url, "https://example.com/cb?amount=1000000");

    // ダイアログを閉じて中断し、金額を 2000 sats に変えて再度開く
    pos.cancelInvoiceRequest();
    assert.equal(pendingRequests[0].signal.aborted, true);

    mockWindow.elements.get("sats").value = "2,000";
    const secondPromise = pos.showInvoice();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pendingRequests.length, 2);
    assert.equal(pendingRequests[1].url, "https://example.com/cb?amount=2000000");

    // 新リクエストのみ解決し、両方の Promise 完了を待つ
    pendingRequests[1].resolve({ ok: true, json: async () => ({ pr: "lnbc2000_new" }) });
    await Promise.all([firstPromise, secondPromise]);

    assert.equal(mockWindow.elements.get("current-sats").innerText, "2,000");
    assert.deepEqual(mockWindow.appendedQrCodes, ["lnbc2000_new"]);
    assert.equal(mockWindow.elements.get("pos-message").children.length, 0);
    assert.equal(pos.isRequesting, false);
    assert.equal(mockWindow.loader.hidden, true);
  });

  test("競合2: リクエスト中に showInvoice() を連続呼び出しすると最新世代のみ有効になり状態が壊れない", async () => {
    const callbacks = [];
    globalThis.fetch = (url, { signal } = {}) => {
      const u = String(url);
      if (u.includes("/.well-known/lnurlp/")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            tag: "payRequest",
            callback: "https://example.com/cb",
            minSendable: 1000,
            maxSendable: 100000000,
          }),
        });
      }
      return new Promise((resolve, reject) => {
        callbacks.push({ u, signal, resolve, reject });
      });
    };

    const pos = new Pos();
    pos.initialize();

    mockWindow.elements.get("sats").value = "1,000";
    const p1 = pos.showInvoice();
    await new Promise((r) => setTimeout(r, 10));

    // 中断せず即座に 2 回目を呼び出す
    mockWindow.elements.get("sats").value = "3,000";
    const p2 = pos.showInvoice();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(callbacks.length, 2);
    assert.equal(callbacks[0].signal.aborted, true);
    assert.equal(callbacks[1].signal.aborted, false);

    // 1回目がエラーで終わったとしても、2回目の isRequesting / loader を破壊しない
    callbacks[0].reject(new Error("aborted"));
    await p1;
    assert.equal(pos.isRequesting, true);
    assert.equal(mockWindow.loader.hidden, false);

    callbacks[1].resolve({ ok: true, json: async () => ({ pr: "lnbc3000" }) });
    await p2;
    assert.deepEqual(mockWindow.appendedQrCodes, ["lnbc3000"]);
    assert.equal(pos.isRequesting, false);
    assert.equal(mockWindow.loader.hidden, true);
  });

  test("競合3: getInvoice 完了後・QR ライブラリ読み込み完了前にキャンセルされたら QR を描画しない", async () => {
    globalThis.fetch = (url) => {
      const u = String(url);
      if (u.includes("/.well-known/lnurlp/")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            tag: "payRequest",
            callback: "https://example.com/cb",
            minSendable: 1000,
            maxSendable: 100000000,
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ pr: "lnbc_late" }) });
    };

    // QRCodeStyling 未読み込み状態をシミュレート
    mockWindow.QRCodeStyling = undefined;
    const pos = new Pos();
    pos.initialize();

    const showPromise = pos.showInvoice();
    await new Promise((r) => setTimeout(r, 15));

    // fetch は終わったが script.onload はまだ呼ばれていない時点でキャンセル
    assert.equal(mockWindow.headScripts.length, 1);
    pos.cancelInvoiceRequest();

    // その後スクリプトが読み込まれても QR は描画されない
    mockWindow.QRCodeStyling = mockWindow.MockQRCodeStyling;
    mockWindow.headScripts[0].onload();
    await showPromise;

    assert.deepEqual(mockWindow.appendedQrCodes, []);
    assert.equal(pos.isRequesting, false);
  });

  test("タイムアウト復帰: 無応答サーバーでエラー表示・isRequesting 解除され、次のリクエストが成功する", async () => {
    let callNum = 0;
    globalThis.fetch = (url, { signal } = {}) => {
      callNum += 1;
      if (callNum === 1) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      if (String(url).includes("/.well-known/lnurlp/")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            tag: "payRequest",
            callback: "https://example.com/cb",
            minSendable: 1000,
            maxSendable: 100000000,
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ pr: "lnbc_recovered" }) });
    };

    const pos = new Pos({ lightningAddressOptions: { timeoutMs: 25 } });
    pos.initialize();

    await pos.showInvoice();
    assert.equal(pos.isRequesting, false);
    assert.equal(mockWindow.loader.hidden, true);
    assert.match(
      mockWindow.elements.get("pos-message").children[0].innerText,
      /pos\.errors\.invoiceCreationFailed error: lightningAddress\.errors\.timeout/
    );

    await pos.showInvoice();
    assert.equal(pos.isRequesting, false);
    assert.equal(mockWindow.elements.get("pos-message").children.length, 0);
    assert.deepEqual(mockWindow.appendedQrCodes, ["lnbc_recovered"]);
  });

  test("メタデータキャッシュとアドレス変更・削除時のキャッシュ破棄および dispose によるリスナー解放", async () => {
    let lnurlpCount = 0;
    let cbCount = 0;
    globalThis.fetch = (url) => {
      const u = String(url);
      if (u.includes("/.well-known/lnurlp/")) {
        lnurlpCount += 1;
        return Promise.resolve({
          ok: true,
          json: async () => ({
            tag: "payRequest",
            callback: "https://example.com/cb",
            minSendable: 1000,
            maxSendable: 100000000,
          }),
        });
      }
      cbCount += 1;
      return Promise.resolve({ ok: true, json: async () => ({ pr: `lnbc_${cbCount}` }) });
    };

    const pos = new Pos();
    pos.initialize();
    assert.equal(mockWindow.listeners.get("languageChange")?.size, 1);

    // 1回目: lnurlp + callback = 2回
    await pos.showInvoice();
    assert.equal(lnurlpCount, 1);
    assert.equal(cbCount, 1);

    // 2回目: キャッシュが効くため callback のみ
    await pos.showInvoice();
    assert.equal(lnurlpCount, 1);
    assert.equal(cbCount, 2);

    // アドレス変更で新インスタンスに切り替わり、旧リスナーは解放され、キャッシュも破棄される
    pos.setLnAddress({ _fields: new Map([["lightning-address", "bob@example.com"]]) });
    assert.equal(mockWindow.listeners.get("languageChange")?.size, 1);
    await pos.showInvoice();
    assert.equal(lnurlpCount, 2);
    assert.equal(cbCount, 3);

    // 削除でキャッシュ・ボタン状態・リスナーが更新される
    pos.clearLnAddress();
    assert.equal(mockWindow.listeners.get("languageChange")?.size, 1);
    assert.equal(mockWindow.elements.get("show-invoice-dialog").disabled, true);
    assert.equal(mockWindow.storage.has("POS:LnAddress"), false);
  });

  test("calculateSatsValue が null の場合（「—」・空欄・レート欠落）にエラー表示しローダーを止め通信しない", async () => {
    let fetchCalls = 0;
    globalThis.fetch = () => {
      fetchCalls += 1;
      return Promise.resolve({});
    };

    const pos = new Pos();
    pos.initialize();

    for (const invalidValue of ["—", "", "abc"]) {
      mockWindow.elements.get("sats").value = invalidValue;
      mockWindow.elements.get("current-sats").innerText = "stale";
      mockWindow.elements.get("current-base").innerText = "stale";
      mockWindow.elements.get("base-unit").innerText = "JPY";

      await pos.showInvoice();
      assert.equal(fetchCalls, 0);
      assert.equal(mockWindow.loader.hidden, true);
      assert.equal(mockWindow.elements.get("current-sats").innerText, "");
      assert.equal(mockWindow.elements.get("current-base").innerText, "");
      assert.equal(mockWindow.elements.get("base-unit").innerText, "");
      assert.equal(
        mockWindow.elements.get("pos-message").children[0].innerText,
        "pos.errors.invalidAmount"
      );
    }

    // #sats が無くレートが欠落している場合も null 扱い
    mockWindow.elements.delete("sats");
    mockWindow.baseCurrencyValue = { xyz: 100 };
    await pos.showInvoice();
    assert.equal(fetchCalls, 0);
    assert.equal(mockWindow.loader.hidden, true);
    assert.equal(
      mockWindow.elements.get("pos-message").children[0].innerText,
      "pos.errors.invalidAmount"
    );
  });

  test("sats 入力要素が無いとき #showCurrentAmounts が selectedLocale（例: de-DE）で整形する", async () => {
    mockWindow.elements.delete("sats");
    mockWindow.selectedLocale = "de-DE";
    mockWindow.baseCurrencyValue = { jpy: 150 };
    mockWindow.currencyRates = { jpy: 15000000 }; // 150 / (15000000 / 1e8) = 1000 sats

    globalThis.fetch = (url) => {
      if (String(url).includes("/.well-known/lnurlp/")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            tag: "payRequest",
            callback: "https://example.com/cb",
            minSendable: 1000,
            maxSendable: 100000000,
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ pr: "lnbc_de" }) });
    };

    const pos = new Pos();
    pos.initialize();
    await pos.showInvoice();

    assert.equal(mockWindow.elements.get("current-sats").innerText, "1.000");
    assert.equal(mockWindow.elements.get("current-base").innerText, "150");
    assert.equal(mockWindow.elements.get("base-unit").innerText, "JPY");
  });

  test("Issue #54: qr-code-styling は遅延読み込みされ、正しい URL・SRI integrity・crossOrigin を持ち、失敗後に再試行できる", async () => {
    mockWindow.QRCodeStyling = undefined;
    let fetchCalls = 0;
    globalThis.fetch = (url) => {
      fetchCalls += 1;
      if (String(url).includes("/.well-known/lnurlp/")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            tag: "payRequest",
            callback: "https://example.com/cb",
            minSendable: 1000,
            maxSendable: 100000000,
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ pr: "lnbc_sri" }) });
    };

    const pos = new Pos();
    pos.initialize();
    // 初期化時点ではまだスクリプトは差し込まれない
    assert.equal(mockWindow.headScripts.length, 0);

    // 1回目: ロード失敗時に script が除去され再試行できること
    const failPromise = pos.showInvoice();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(mockWindow.headScripts.length, 1);
    const firstScript = mockWindow.headScripts[0];
    assert.equal(firstScript.src, QR_CODE_STYLING_SCRIPT_URL);
    assert.equal(firstScript.integrity, QR_CODE_STYLING_INTEGRITY);
    assert.equal(firstScript.crossOrigin, "anonymous");
    assert.equal(firstScript.async, true);
    assert.equal(firstScript.dataset.osatsExternal, "qr-code-styling");

    firstScript.onerror();
    await failPromise;
    assert.equal(mockWindow.headScripts.length, 0);
    assert.match(mockWindow.elements.get("pos-message").children[0].innerText, /Failed to load QRCodeStyling/);

    // 2回目: 成功すると QR が描画される
    const okPromise = pos.showInvoice();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(mockWindow.headScripts.length, 1);
    mockWindow.QRCodeStyling = mockWindow.MockQRCodeStyling;
    mockWindow.headScripts[0].onload();
    await okPromise;

    assert.deepEqual(mockWindow.appendedQrCodes, ["lnbc_sri"]);
    assert.ok(fetchCalls >= 2);
  });
});
