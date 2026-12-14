import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const i18nSource = fs.readFileSync(path.join(projectRoot, "lib", "vanilla-i18n.min.js"), "utf8");
const jaTranslations = JSON.parse(fs.readFileSync(path.join(projectRoot, "assets", "vanilla-i18n", "日本語.json"), "utf8"));
const enTranslations = JSON.parse(fs.readFileSync(path.join(projectRoot, "assets", "vanilla-i18n", "English.json"), "utf8"));

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeElement {
  constructor(tagName = "div", id = null) {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.value = "";
    this.disabled = false;
    this.textContent = "";
    this.innerHTML = "";
    this.style = {};
    this.attributes = new Map();
    this.children = [];
    this.offsetWidth = 200;
    this.listeners = new Map();
    const classSet = new Set();
    this.classList = {
      add: (...names) => names.forEach((n) => classSet.add(n)),
      remove: (...names) => names.forEach((n) => classSet.delete(n)),
      contains: (name) => classSet.has(name),
    };
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }

  querySelector() {
    return this._spinner || null;
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, []);
    }
    this.listeners.get(type).push(listener);
  }
}

function createFakeLocalStorage() {
  const store = new Map();
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

const savedGlobals = {
  window: Object.getOwnPropertyDescriptor(globalThis, "window"),
  document: Object.getOwnPropertyDescriptor(globalThis, "document"),
  localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
  alert: Object.getOwnPropertyDescriptor(globalThis, "alert"),
  CustomEvent: Object.getOwnPropertyDescriptor(globalThis, "CustomEvent"),
  fetch: Object.getOwnPropertyDescriptor(globalThis, "fetch"),
};

function restoreGlobals() {
  for (const [key, desc] of Object.entries(savedGlobals)) {
    if (desc) {
      Object.defineProperty(globalThis, key, desc);
    } else {
      delete globalThis[key];
    }
  }
}

const elementRegistry = new Map();
const fakeLocalStorage = createFakeLocalStorage();
let alertCalls = [];
let fakeReadyState = "complete";

class FakeCustomEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.detail = init.detail;
  }
}

const fakeDocument = {
  get readyState() {
    return fakeReadyState;
  },
  documentElement: { lang: "ja" },
  addEventListener() {},
  getElementById(id) {
    return elementRegistry.get(id) || null;
  },
  querySelectorAll() {
    return [];
  },
  createElement(tagName) {
    return new FakeElement(tagName);
  },
};

const fakeWindow = {
  location: { host: "osats.money", search: "" },
  localStorage: fakeLocalStorage,
  document: fakeDocument,
  scrollX: 0,
  innerWidth: 1024,
  addEventListener() {},
  dispatchEvent() {
    return true;
  },
};

globalThis.window = fakeWindow;
globalThis.document = fakeDocument;
globalThis.localStorage = fakeLocalStorage;
globalThis.CustomEvent = FakeCustomEvent;
globalThis.alert = (msg) => {
  alertCalls.push(msg);
};

const { CurrencyManager } = await import("../assets/js/currencyManager.js");
const { updateLightningUiPlaceholder, getTranslatedUpdateButtonText, updateUpdateButtonState } = await import("../main.js");

function createRealI18nInstance({ language = "English", fetchImpl } = {}) {
  fakeLocalStorage.setItem("osats.money-vanilla-i18n", language);
  const context = {
    window: fakeWindow,
    document: fakeDocument,
    navigator: { language: "ja-JP" },
    fetch:
      fetchImpl ||
      (async (url) => {
        const data = url.includes("English.json") ? enTranslations : jaTranslations;
        return {
          ok: true,
          status: 200,
          async json() {
            return structuredClone(data);
          },
        };
      }),
    CustomEvent: FakeCustomEvent,
    console: { info() {}, warn() {}, error() {}, log() {} },
    Map,
    Promise,
    RegExp,
    Object,
    String,
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(`${i18nSource}\nthis.vanilla_i18n = vanilla_i18n;`, context);
  const instance = new context.vanilla_i18n(["日本語", "English"], {
    path: "./assets/vanilla-i18n",
    toggler_id: null,
    default_language: "日本語",
  });
  fakeWindow.vanilla_i18n_instance = instance;
  return instance;
}

describe("main.js / currencyManager.js の i18n ロード待機連携", () => {
  beforeEach(() => {
    elementRegistry.clear();
    fakeLocalStorage.clear();
    alertCalls = [];
    fakeReadyState = "complete";
    fakeWindow.vanilla_i18n_instance = null;
    CurrencyManager.instance = null;
    globalThis.fetch = undefined;
  });

  after(() => {
    restoreGlobals();
  });

  test("updateLightningUiPlaceholder: 翻訳未ロードでも ready を待機し空文字にならない", async () => {
    const outputEl = new FakeElement("input", "lightning-address-output");
    const showInvoiceBtn = new FakeElement("button", "show-invoice-dialog");
    elementRegistry.set("lightning-address-output", outputEl);
    elementRegistry.set("show-invoice-dialog", showInvoiceBtn);

    const fetchDeferred = createDeferred();
    const i18n = createRealI18nInstance({
      language: "English",
      fetchImpl: () => fetchDeferred.promise,
    });
    const runPromise = i18n.run();

    // 未ロード状態で呼び出し（ボタンは無効化され、出力値は ready 後に英語文言になる）
    const placeholderPromise = updateLightningUiPlaceholder();
    assert.equal(showInvoiceBtn.disabled, true);
    assert.equal(outputEl.value, "");

    fetchDeferred.resolve({
      ok: true,
      status: 200,
      async json() {
        return structuredClone(enTranslations);
      },
    });
    await Promise.all([runPromise, placeholderPromise]);

    assert.equal(outputEl.value, "No Lightning address set");
    assert.equal(showInvoiceBtn.disabled, true);
  });

  test("updateLightningUiPlaceholder: 保存済みアドレスがあれば待機せず即時反映し、待機中に保存された場合も上書きしない", async () => {
    const outputEl = new FakeElement("input", "lightning-address-output");
    const showInvoiceBtn = new FakeElement("button", "show-invoice-dialog");
    elementRegistry.set("lightning-address-output", outputEl);
    elementRegistry.set("show-invoice-dialog", showInvoiceBtn);

    const fetchDeferred = createDeferred();
    const i18n = createRealI18nInstance({
      language: "English",
      fetchImpl: () => fetchDeferred.promise,
    });
    i18n.run();

    // Case 1: すでにアドレスがある場合は ready 前でも即反映
    fakeLocalStorage.setItem("POS:LnAddress", "alice@getalby.com");
    await updateLightningUiPlaceholder();
    assert.equal(outputEl.value, "alice@getalby.com");
    assert.equal(showInvoiceBtn.disabled, false);

    // Case 2: 待機中に別の操作でアドレスが保存された場合は保存値を優先
    fakeLocalStorage.removeItem("POS:LnAddress");
    outputEl.value = "";
    const pendingPlaceholder = updateLightningUiPlaceholder();
    assert.equal(showInvoiceBtn.disabled, true);

    fakeLocalStorage.setItem("POS:LnAddress", "bob@walletofsatoshi.com");
    fetchDeferred.resolve({
      ok: true,
      status: 200,
      async json() {
        return structuredClone(enTranslations);
      },
    });
    await pendingPlaceholder;

    assert.equal(outputEl.value, "bob@walletofsatoshi.com");
    assert.equal(showInvoiceBtn.disabled, false);
  });

  test("updateLightningUiPlaceholder: 翻訳取得に失敗してもフォールバック文言を表示する", async () => {
    const outputEl = new FakeElement("input", "lightning-address-output");
    const showInvoiceBtn = new FakeElement("button", "show-invoice-dialog");
    elementRegistry.set("lightning-address-output", outputEl);
    elementRegistry.set("show-invoice-dialog", showInvoiceBtn);

    const i18n = createRealI18nInstance({
      language: "English",
      fetchImpl: async () => {
        throw new Error("Offline");
      },
    });
    const runPromise = i18n.run();
    await Promise.all([runPromise, updateLightningUiPlaceholder()]);

    assert.equal(outputEl.value, "ライトニングアドレス未設定");
    assert.equal(showInvoiceBtn.disabled, true);
  });

  test("updateUpdateButtonState / getTranslatedUpdateButtonText: 未ロード時はフォールバックを返し、ready 後に最新状態の翻訳を反映する", async () => {
    const buttonEl = new FakeElement("button", "checkForUpdateBtn");
    const labelEl = new FakeElement("span", "buttonLabel");
    const spinnerEl = new FakeElement("div");
    buttonEl._spinner = spinnerEl;
    elementRegistry.set("checkForUpdateBtn", buttonEl);
    elementRegistry.set("buttonLabel", labelEl);

    const fetchDeferred = createDeferred();
    const i18n = createRealI18nInstance({
      language: "English",
      fetchImpl: () => fetchDeferred.promise,
    });
    const runPromise = i18n.run();

    assert.equal(getTranslatedUpdateButtonText("settings.update", "更新をチェック"), "更新をチェック");
    updateUpdateButtonState(false, false);
    assert.equal(labelEl.textContent, "更新をチェック");

    // ready 前に別状態（updateUI.textContent）へ遷移した場合は古い状態に上書きされない
    updateUpdateButtonState(true, true);
    assert.equal(labelEl.textContent, "更新があります");
    assert.equal(buttonEl.disabled, true);
    assert.equal(spinnerEl.style.display, "block");

    fetchDeferred.resolve({
      ok: true,
      status: 200,
      async json() {
        return structuredClone(enTranslations);
      },
    });
    await runPromise;
    await i18n.ready;
    // ready.then のマイクロタスクを消化
    await Promise.resolve();

    assert.equal(labelEl.getAttribute("vanilla-i18n"), "updateUI.textContent");
    assert.equal(labelEl.textContent, "Updates available");
    assert.equal(getTranslatedUpdateButtonText("settings.update", "更新をチェック"), "Check for Updates");
  });

  test("CurrencyManager.handleFetchError (storedData あり): レートを即時反映し、i18n ready 後に英語通知と欠損通貨を表示する", async () => {
    const notificationEl = new FakeElement("div", "notification");
    elementRegistry.set("notification", notificationEl);

    const fetchDeferred = createDeferred();
    const i18n = createRealI18nInstance({
      language: "English",
      fetchImpl: () => fetchDeferred.promise,
    });
    const runPromise = i18n.run();

    const manager = new CurrencyManager();
    let ratesUpdatedImmediately = false;
    manager.setRatesUpdateCallback((rates) => {
      ratesUpdatedImmediately = rates.jpy === 15000000;
    });

    const storedData = { jpy: 15000000, last_updated_at: 100 };
    const handlePromise = manager.handleFetchError(storedData, ["jpy", "usd"]);

    // キャッシュレートは i18n 完了を待たず即時反映される
    assert.equal(ratesUpdatedImmediately, true);
    assert.equal(notificationEl.innerHTML, "");

    fetchDeferred.resolve({
      ok: true,
      status: 200,
      async json() {
        return structuredClone(enTranslations);
      },
    });
    await Promise.all([runPromise, handlePromise]);

    assert.match(notificationEl.innerHTML, /Failed to fetch the latest currency rates\. Displaying cached data\./);
    assert.match(notificationEl.innerHTML, /USD/);
    assert.equal(notificationEl.children[0].getAttribute("aria-label"), "Close notification");
  });

  test("CurrencyManager.fetchCurrencyData (storedData なし・API 失敗): i18n ready 後に英語 alert を表示し空文字にならない", async () => {
    const fetchDeferred = createDeferred();
    const i18n = createRealI18nInstance({
      language: "English",
      fetchImpl: () => fetchDeferred.promise,
    });
    const runPromise = i18n.run();

    globalThis.fetch = async () => {
      throw new Error("CoinGecko unreachable");
    };

    const manager = new CurrencyManager();
    const fetchPromise = manager.fetchCurrencyData(["sats", "btc", "jpy"]);

    // i18n 完了前は alert されない
    await Promise.resolve();
    assert.equal(alertCalls.length, 0);

    fetchDeferred.resolve({
      ok: true,
      status: 200,
      async json() {
        return structuredClone(enTranslations);
      },
    });
    await Promise.all([runPromise, fetchPromise]);

    assert.equal(alertCalls.length, 1);
    assert.equal(alertCalls[0], "Failed to fetch currency rates. Please reload the page after some time.");
  });

  test("CurrencyManager.handleFetchError: 翻訳ロード失敗時もフォールバック文言を表示する", async () => {
    const notificationEl = new FakeElement("div", "notification");
    elementRegistry.set("notification", notificationEl);

    const i18n = createRealI18nInstance({
      language: "English",
      fetchImpl: async () => {
        throw new Error("Offline");
      },
    });
    const runPromise = i18n.run();
    const manager = new CurrencyManager();

    await Promise.all([runPromise, manager.handleFetchError({ jpy: 15000000 }, ["jpy", "eur"])]);
    assert.match(notificationEl.innerHTML, /最新価格レートの取得に失敗しました/);
    assert.match(notificationEl.innerHTML, /EUR/);

    await manager.handleFetchError(null, ["jpy"]);
    assert.equal(alertCalls.at(-1), "価格レートの取得に失敗しました。時間をおいてリロードをして下さい。");
  });
});
