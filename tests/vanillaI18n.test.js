import { describe, test } from "node:test";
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
  constructor(tagName, { id = null, attributes = {}, innerHTML = "", value = "" } = {}) {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.attributes = new Map(Object.entries(attributes));
    if (id !== null) {
      this.attributes.set("id", id);
    }
    this.innerHTML = innerHTML;
    this.value = value;
    this.listeners = new Map();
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

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, []);
    }
    this.listeners.get(type).push(listener);
  }

  async dispatch(type, event = {}) {
    const handlers = this.listeners.get(type) || [];
    for (const handler of handlers) {
      await handler({ target: this, ...event });
    }
  }
}

function createFakeLocalStorage(initialEntries = {}) {
  const store = new Map(Object.entries(initialEntries));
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
  };
}

function createI18nTestEnv({
  host = "osats.money",
  navigatorLanguage = "ja-JP",
  readyState = "complete",
  initialStorage = {},
  elements = [],
  fetchImpl,
  attachHtmlLangSync = false,
} = {}) {
  let currentReadyState = readyState;
  const documentListeners = new Map();
  const windowListeners = new Map();
  const dispatchedEvents = [];
  const queryCalls = [];
  const fetchCalls = [];
  const localStorage = createFakeLocalStorage(initialStorage);
  const documentElement = { lang: "ja" };

  const document = {
    get readyState() {
      return currentReadyState;
    },
    documentElement,
    addEventListener(type, listener, options = {}) {
      if (!documentListeners.has(type)) {
        documentListeners.set(type, []);
      }
      documentListeners.get(type).push({ listener, once: Boolean(options?.once) });
    },
    querySelectorAll(selector) {
      queryCalls.push({ selector, readyState: currentReadyState });
      return elements.filter((el) =>
        ["vanilla-i18n", "vanilla-i18n-title", "vanilla-i18n-placeholder", "vanilla-i18n-aria-label"].some((attr) =>
          el.hasAttribute(attr)
        )
      );
    },
    getElementById(id) {
      return elements.find((el) => el.id === id) || null;
    },
  };

  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const windowObj = {
    location: { host },
    localStorage,
    document,
    addEventListener(type, listener) {
      if (!windowListeners.has(type)) {
        windowListeners.set(type, []);
      }
      windowListeners.get(type).push(listener);
    },
    dispatchEvent(event) {
      dispatchedEvents.push(event);
      const listeners = windowListeners.get(event.type) || [];
      for (const listener of listeners) {
        listener(event);
      }
      return true;
    },
  };

  const defaultFetch = async (url) => {
    const data = url.includes("English.json") ? enTranslations : jaTranslations;
    return {
      ok: true,
      status: 200,
      async json() {
        return structuredClone(data);
      },
    };
  };

  const trackedFetch = async (url) => {
    fetchCalls.push(url);
    return (fetchImpl || defaultFetch)(url);
  };

  const context = {
    window: windowObj,
    document,
    navigator: { language: navigatorLanguage },
    fetch: trackedFetch,
    CustomEvent: FakeCustomEvent,
    console: {
      info() {},
      warn() {},
      error() {},
      log() {},
    },
    Map,
    Promise,
    RegExp,
    Object,
    String,
  };
  context.globalThis = context;

  vm.createContext(context);
  vm.runInContext(`${i18nSource}\nthis.vanilla_i18n = vanilla_i18n;`, context);

  if (attachHtmlLangSync) {
    const htmlLangByLanguage = { "日本語": "ja", "English": "en" };
    const syncHtmlLang = (language) => {
      const htmlLang = htmlLangByLanguage[language];
      if (htmlLang) {
        document.documentElement.lang = htmlLang;
      }
    };
    syncHtmlLang(localStorage.getItem(`${host}-vanilla-i18n`));
    windowObj.addEventListener("languageChange", (event) => {
      syncHtmlLang(event.detail.language);
    });
  }

  function addElements(...newElements) {
    elements.push(...newElements);
  }

  function fireDomContentLoaded() {
    currentReadyState = "interactive";
    const entries = [...(documentListeners.get("DOMContentLoaded") || [])];
    const remaining = [];
    for (const entry of entries) {
      if (!entry.once) {
        remaining.push(entry);
      }
    }
    documentListeners.set("DOMContentLoaded", remaining);
    for (const entry of entries) {
      entry.listener();
    }
  }

  return {
    vanilla_i18n: context.vanilla_i18n,
    window: windowObj,
    document,
    localStorage,
    dispatchedEvents,
    queryCalls,
    fetchCalls,
    addElements,
    fireDomContentLoaded,
  };
}

describe("vanilla-i18n: 既存仕様と制約", () => {
  test("localStorage キー・デフォルト言語・ブラウザ言語判定を維持する", () => {
    const envJa = createI18nTestEnv({ host: "osats.money", navigatorLanguage: "ja-JP" });
    new envJa.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      toggler_id: null,
      default_language: "English",
    });
    assert.equal(envJa.localStorage.getItem("osats.money-vanilla-i18n"), "日本語");

    const envEnDefault = createI18nTestEnv({ host: "example.test", navigatorLanguage: "en-US" });
    new envEnDefault.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      toggler_id: null,
      default_language: "日本語",
    });
    assert.equal(envEnDefault.localStorage.getItem("example.test-vanilla-i18n"), "日本語");

    const envSaved = createI18nTestEnv({
      host: "osats.money",
      navigatorLanguage: "ja-JP",
      initialStorage: { "osats.money-vanilla-i18n": "English" },
    });
    new envSaved.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      toggler_id: null,
      default_language: "日本語",
    });
    assert.equal(envSaved.localStorage.getItem("osats.money-vanilla-i18n"), "English");
  });

  test("4属性を翻訳し、input/textarea は innerHTML を上書きしない", async () => {
    const titleEl = new FakeElement("i18n", {
      attributes: { "vanilla-i18n": "title" },
      innerHTML: "おいくらサッツ",
    });
    const attrTitleEl = new FakeElement("span", {
      attributes: { "vanilla-i18n-title": "lightning.title" },
    });
    const inputEl = new FakeElement("input", {
      attributes: {
        "vanilla-i18n": "lightning.address",
        "vanilla-i18n-placeholder": "lightning.address",
      },
      innerHTML: "keep-me",
    });
    const textareaEl = new FakeElement("textarea", {
      attributes: {
        "vanilla-i18n": "title",
        "vanilla-i18n-placeholder": "title",
      },
      innerHTML: "keep-textarea",
    });
    const buttonEl = new FakeElement("button", {
      id: "vanilla-i18n-button",
      attributes: { "vanilla-i18n-aria-label": "ariaLabels.changeLanguage" },
    });

    const env = createI18nTestEnv({
      initialStorage: { "osats.money-vanilla-i18n": "English" },
      elements: [titleEl, attrTitleEl, inputEl, textareaEl, buttonEl],
    });
    const instance = new env.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      toggler_id: "vanilla-i18n-button",
      default_language: "日本語",
    });
    await instance.run();

    assert.equal(titleEl.innerHTML, "OikuraSats");
    assert.equal(attrTitleEl.getAttribute("title"), "Please enter in the format of a Lightning address");
    assert.equal(inputEl.getAttribute("placeholder"), "Lightning Address for Receiving");
    assert.equal(inputEl.innerHTML, "keep-me");
    assert.equal(textareaEl.getAttribute("placeholder"), "OikuraSats");
    assert.equal(textareaEl.innerHTML, "keep-textarea");
    assert.equal(buttonEl.getAttribute("aria-label"), "Change language");
  });

  test("translate() はネストキー・欠損/nullキー・{var}プレースホルダー置換を正しく処理する", async () => {
    const env = createI18nTestEnv({
      initialStorage: { "osats.money-vanilla-i18n": "English" },
    });
    const instance = new env.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      default_language: "日本語",
    });
    assert.equal(instance.translate("title"), "");

    await instance.run();
    assert.equal(
      instance.translate("lightningAddress.errors.invalidAmount", { min: 10, max: 1000 }),
      "Invalid amount. Make sure the amount is between 10 sats and 1000 sats."
    );
    assert.equal(
      instance.translate("alerts.fetchErrorMissingRates", { currencies: "$&, $$" }),
      "Rates for the following currencies are not in the cached data, so their amounts cannot be displayed: $&, $$"
    );
    assert.equal(instance.translate("nonexistent.nested.key"), "");
  });

  test("ボタン/selectトグラーの言語切替と <html lang>・languageChange イベントが連動する", async () => {
    const toggleBtn = new FakeElement("button", {
      id: "vanilla-i18n-button",
      attributes: { "vanilla-i18n-aria-label": "ariaLabels.changeLanguage" },
    });
    const titleEl = new FakeElement("i18n", {
      attributes: { "vanilla-i18n": "title" },
      innerHTML: "おいくらサッツ",
    });

    const env = createI18nTestEnv({
      initialStorage: { "osats.money-vanilla-i18n": "日本語" },
      elements: [toggleBtn, titleEl],
      attachHtmlLangSync: true,
    });
    const instance = new env.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      toggler_id: "vanilla-i18n-button",
      default_language: "日本語",
    });
    await instance.run();
    assert.equal(env.document.documentElement.lang, "ja");

    await toggleBtn.dispatch("click");
    assert.equal(env.localStorage.getItem("osats.money-vanilla-i18n"), "English");
    assert.equal(titleEl.innerHTML, "OikuraSats");
    assert.equal(env.document.documentElement.lang, "en");
    assert.equal(env.dispatchedEvents.at(-1).detail.language, "English");

    // select トグラーの初期化と change イベントも維持される
    const selectEl = new FakeElement("select", { id: "lang-select" });
    const titleEl2 = new FakeElement("i18n", { attributes: { "vanilla-i18n": "title" } });
    const envSelect = createI18nTestEnv({
      initialStorage: { "osats.money-vanilla-i18n": "English" },
      elements: [selectEl, titleEl2],
    });
    const instance2 = new envSelect.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      toggler_id: "lang-select",
      default_language: "日本語",
    });
    await instance2.run();
    assert.equal(selectEl.value, "English");
    selectEl.value = "日本語";
    await selectEl.dispatch("change");
    assert.equal(titleEl2.innerHTML, "おいくらサッツ");
    assert.equal(envSelect.dispatchedEvents.at(-1).detail.language, "日本語");
  });
});

describe("vanilla-i18n: DOM パース前完了競合の解消", () => {
  test("readyState=loading 中に fetch が即完了しても DOMContentLoaded まで翻訳適用を待機し、全要素を翻訳する", async () => {
    const env = createI18nTestEnv({
      readyState: "loading",
      initialStorage: { "osats.money-vanilla-i18n": "English" },
      elements: [],
    });

    const instance = new env.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      toggler_id: "vanilla-i18n-button",
      default_language: "日本語",
    });

    assert.equal(instance.isReady, false);
    const runPromise = instance.run();

    // <head> 時点で先行 fetch は開始されている
    assert.equal(env.fetchCalls.length, 1);
    assert.equal(env.fetchCalls[0], "/./assets/vanilla-i18n/English.json");

    // マイクロタスクを十分に消化して fetch を完了させる（DOM はまだ loading）
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
    assert.equal(env.queryCalls.length, 0);
    assert.equal(instance.isReady, false);
    assert.equal(instance.translate("title"), "OikuraSats");

    // <body> の要素がパースされ DOMContentLoaded が発火する
    const titleEl = new FakeElement("i18n", {
      attributes: { "vanilla-i18n": "title" },
      innerHTML: "おいくらサッツ",
    });
    const buttonEl = new FakeElement("button", {
      id: "vanilla-i18n-button",
      attributes: { "vanilla-i18n-aria-label": "ariaLabels.changeLanguage" },
    });
    env.addElements(titleEl, buttonEl);
    env.fireDomContentLoaded();

    await Promise.all([runPromise, instance.ready]);
    assert.equal(instance.isReady, true);
    assert.equal(env.queryCalls.length, 1);
    assert.notEqual(env.queryCalls[0].readyState, "loading");
    assert.equal(titleEl.innerHTML, "OikuraSats");
    assert.equal(buttonEl.getAttribute("aria-label"), "Change language");

    // DOMContentLoaded 後にトグラーも問題なく機能する
    await buttonEl.dispatch("click");
    assert.equal(titleEl.innerHTML, "おいくらサッツ");
  });

  test("DOMContentLoaded 後に fetch が完了した場合も正しく翻訳され ready が解決する", async () => {
    const enDeferred = createDeferred();
    const env = createI18nTestEnv({
      readyState: "loading",
      initialStorage: { "osats.money-vanilla-i18n": "English" },
      fetchImpl: () => enDeferred.promise,
    });

    const instance = new env.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      default_language: "日本語",
    });
    const runPromise = instance.run();

    const titleEl = new FakeElement("i18n", {
      attributes: { "vanilla-i18n": "title" },
      innerHTML: "おいくらサッツ",
    });
    env.addElements(titleEl);
    env.fireDomContentLoaded();
    assert.equal(instance.isReady, false);

    enDeferred.resolve({
      ok: true,
      status: 200,
      async json() {
        return structuredClone(enTranslations);
      },
    });

    await Promise.all([runPromise, instance.ready]);
    assert.equal(instance.isReady, true);
    assert.equal(titleEl.innerHTML, "OikuraSats");
  });
});

describe("vanilla-i18n: ready Promise・キャッシュ・世代ガード", () => {
  test("翻訳ファイル取得失敗（ネットワークエラー・HTTP 500）でも ready が解決し、失敗はキャッシュされず再試行できる", async () => {
    let attempt = 0;
    const env = createI18nTestEnv({
      initialStorage: { "osats.money-vanilla-i18n": "English" },
      elements: [new FakeElement("i18n", { attributes: { "vanilla-i18n": "title" }, innerHTML: "おいくらサッツ" })],
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error("Network error");
        }
        if (attempt === 2) {
          return { ok: false, status: 500, async json() { return {}; } };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return structuredClone(enTranslations);
          },
        };
      },
    });

    const instance = new env.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      default_language: "日本語",
    });

    await instance.run();
    await instance.ready;
    assert.equal(instance.isReady, true);
    assert.equal(instance.translate("title"), "");

    // 2回目: HTTP 500（キャッシュされず fetch される）
    const ok2 = await instance.run();
    assert.equal(ok2, false);
    assert.equal(env.fetchCalls.length, 2);

    // 3回目: 成功
    const ok3 = await instance.run();
    assert.equal(ok3, true);
    assert.equal(env.fetchCalls.length, 3);
    assert.equal(instance.translate("title"), "OikuraSats");
  });

  test("未サポート言語が localStorage にある場合も ready がハングせず解決する", async () => {
    const env = createI18nTestEnv({
      initialStorage: { "osats.money-vanilla-i18n": "Français" },
    });
    const instance = new env.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      default_language: "日本語",
    });
    const ok = await instance.run();
    await instance.ready;
    assert.equal(ok, false);
    assert.equal(instance.isReady, true);
    assert.equal(env.fetchCalls.length, 0);
  });

  test("言語切替を繰り返してもメモリキャッシュにより各言語 1 回しか fetch しない", async () => {
    const titleEl = new FakeElement("i18n", {
      attributes: { "vanilla-i18n": "title" },
      innerHTML: "おいくらサッツ",
    });
    const env = createI18nTestEnv({
      initialStorage: { "osats.money-vanilla-i18n": "日本語" },
      elements: [titleEl],
    });
    const instance = new env.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      default_language: "日本語",
    });
    await instance.run();

    for (let i = 0; i < 10; i++) {
      await instance._runOnChange(i % 2 === 0 ? "English" : "日本語");
    }

    assert.equal(env.fetchCalls.length, 2);
    assert.equal(titleEl.innerHTML, "おいくらサッツ");
  });

  test("トグル連打（遅い English → 速い 日本語）でも古い応答で上書きされず、localStorage と表示言語が一致する", async () => {
    const enDeferred = createDeferred();
    const titleEl = new FakeElement("i18n", {
      attributes: { "vanilla-i18n": "title" },
      innerHTML: "おいくらサッツ",
    });
    const buttonEl = new FakeElement("button", {
      id: "vanilla-i18n-button",
      attributes: { "vanilla-i18n-aria-label": "ariaLabels.changeLanguage" },
    });

    const env = createI18nTestEnv({
      initialStorage: { "osats.money-vanilla-i18n": "日本語" },
      elements: [titleEl, buttonEl],
      attachHtmlLangSync: true,
      fetchImpl: async (url) => {
        if (url.includes("English.json")) {
          return enDeferred.promise;
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return structuredClone(jaTranslations);
          },
        };
      },
    });
    const instance = new env.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      toggler_id: "vanilla-i18n-button",
      default_language: "日本語",
    });
    await instance.run();

    // 1回目: English（遅延中）
    const p1 = buttonEl.dispatch("click");
    // 2回目: すぐ日本語に戻す（キャッシュ済み）
    const p2 = buttonEl.dispatch("click");
    await p2;

    assert.equal(env.localStorage.getItem("osats.money-vanilla-i18n"), "日本語");
    assert.equal(titleEl.innerHTML, "おいくらサッツ");
    assert.equal(env.document.documentElement.lang, "ja");

    // 後から 1回目の English 応答が返っても適用・イベント発火されない
    enDeferred.resolve({
      ok: true,
      status: 200,
      async json() {
        return structuredClone(enTranslations);
      },
    });
    await p1;

    assert.equal(env.localStorage.getItem("osats.money-vanilla-i18n"), "日本語");
    assert.equal(titleEl.innerHTML, "おいくらサッツ");
    assert.equal(instance.translate("title"), "おいくらサッツ");
    assert.equal(env.document.documentElement.lang, "ja");
    assert.deepEqual(
      env.dispatchedEvents.map((e) => e.detail.language),
      ["日本語"]
    );
  });

  test("3連打（日本語 → English → 日本語 → English）で in-flight fetch を共有し、最終言語のみが反映される", async () => {
    const enDeferred = createDeferred();
    const titleEl = new FakeElement("i18n", {
      attributes: { "vanilla-i18n": "title" },
      innerHTML: "おいくらサッツ",
    });
    const buttonEl = new FakeElement("button", { id: "vanilla-i18n-button" });

    const env = createI18nTestEnv({
      initialStorage: { "osats.money-vanilla-i18n": "日本語" },
      elements: [titleEl, buttonEl],
      fetchImpl: async (url) => {
        if (url.includes("English.json")) {
          return enDeferred.promise;
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return structuredClone(jaTranslations);
          },
        };
      },
    });
    const instance = new env.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      toggler_id: "vanilla-i18n-button",
      default_language: "日本語",
    });
    await instance.run();

    const p1 = buttonEl.dispatch("click"); // English
    const p2 = buttonEl.dispatch("click"); // 日本語
    const p3 = buttonEl.dispatch("click"); // English (in-flight を再利用)

    // 日本語 (1) + English (1) のみ
    assert.equal(env.fetchCalls.length, 2);

    enDeferred.resolve({
      ok: true,
      status: 200,
      async json() {
        return structuredClone(enTranslations);
      },
    });
    await Promise.all([p1, p2, p3]);

    assert.equal(env.localStorage.getItem("osats.money-vanilla-i18n"), "English");
    assert.equal(titleEl.innerHTML, "OikuraSats");
    assert.deepEqual(
      env.dispatchedEvents.map((e) => e.detail.language),
      ["English"]
    );
  });

  test("初回 run() の完了前に _runOnChange() が呼ばれた場合、古い初回応答は無視され新しい言語で ready が解決する", async () => {
    const jaDeferred = createDeferred();
    const titleEl = new FakeElement("i18n", {
      attributes: { "vanilla-i18n": "title" },
      innerHTML: "おいくらサッツ",
    });
    const env = createI18nTestEnv({
      initialStorage: { "osats.money-vanilla-i18n": "日本語" },
      elements: [titleEl],
      fetchImpl: async (url) => {
        if (url.includes("English.json")) {
          return {
            ok: true,
            status: 200,
            async json() {
              return structuredClone(enTranslations);
            },
          };
        }
        return jaDeferred.promise;
      },
    });
    const instance = new env.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      default_language: "日本語",
    });

    const initialRun = instance.run();
    const switchRun = instance._runOnChange("English");
    await switchRun;
    await instance.ready;

    assert.equal(instance.isReady, true);
    assert.equal(titleEl.innerHTML, "OikuraSats");

    jaDeferred.resolve({
      ok: true,
      status: 200,
      async json() {
        return structuredClone(jaTranslations);
      },
    });
    await initialRun;

    assert.equal(titleEl.innerHTML, "OikuraSats");
    assert.equal(env.localStorage.getItem("osats.money-vanilla-i18n"), "English");
  });

  test("_runOnChange() で翻訳ロードに失敗した場合は元の言語へロールバックし languageChange を発行しない", async () => {
    const selectEl = new FakeElement("select", { id: "lang-select" });
    const env = createI18nTestEnv({
      initialStorage: { "osats.money-vanilla-i18n": "日本語" },
      elements: [selectEl],
      fetchImpl: async (url) => {
        if (url.includes("English.json")) {
          return { ok: false, status: 503, async json() { return {}; } };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return structuredClone(jaTranslations);
          },
        };
      },
    });
    const instance = new env.vanilla_i18n(["日本語", "English"], {
      path: "./assets/vanilla-i18n",
      toggler_id: "lang-select",
      default_language: "日本語",
    });
    await instance.run();

    selectEl.value = "English";
    await selectEl.dispatch("change");

    assert.equal(env.localStorage.getItem("osats.money-vanilla-i18n"), "日本語");
    assert.equal(selectEl.value, "日本語");
    assert.equal(env.dispatchedEvents.length, 0);
  });
});
