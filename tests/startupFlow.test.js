import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CurrencyManager, currencyManager } from "../assets/js/currencyManager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const currenciesJsonText = fs.readFileSync(
  path.join(repoRoot, "assets", "data", "currencies.json"),
  "utf8"
);

const ALL_RATE_HOSTS = ["api.coingecko.com", "api.coinlore.net", "mempool.space"];

const activeDeferreds = new Set();

function createDeferred() {
  let resolve;
  let reject;
  let settled = false;
  const promise = new Promise((res, rej) => {
    resolve = (value) => {
      if (settled) return;
      settled = true;
      activeDeferreds.delete(deferred);
      res(value);
    };
    reject = (error) => {
      if (settled) return;
      settled = true;
      activeDeferreds.delete(deferred);
      rej(error);
    };
  });
  const deferred = { promise, resolve, reject };
  activeDeferreds.add(deferred);
  return deferred;
}

function createClassList(onChange) {
  const classes = new Set();
  const sync = () => {
    onChange?.(Array.from(classes).join(" "));
  };
  return {
    add(...tokens) {
      tokens.filter(Boolean).forEach((t) => classes.add(t));
      sync();
    },
    remove(...tokens) {
      tokens.filter(Boolean).forEach((t) => classes.delete(t));
      sync();
    },
    contains(token) {
      return classes.has(token);
    },
    toggle(token, force) {
      if (force === undefined) {
        if (classes.has(token)) {
          classes.delete(token);
          sync();
          return false;
        }
        classes.add(token);
        sync();
        return true;
      }
      if (force) {
        classes.add(token);
        sync();
        return true;
      }
      classes.delete(token);
      sync();
      return false;
    },
    _replaceFromString(str) {
      classes.clear();
      String(str || "")
        .split(/\s+/)
        .filter(Boolean)
        .forEach((t) => classes.add(t));
    },
  };
}

class StubElement {
  constructor(tagName = "div", ownerDocument = null) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.id = "";
    this._className = "";
    this.classList = createClassList((next) => {
      this._className = next;
    });
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.dataset = {};
    this.style = {};
    this.listeners = new Map();
    this._value = "";
    this.textContent = "";
    this.innerText = "";
    this._innerHTML = "";
    this.type = "text";
    this.inputMode = "";
    this.disabled = false;
    this.checked = false;
    this.selectionStart = 0;
    this.selectionEnd = 0;
  }

  get className() {
    return this._className;
  }

  set className(val) {
    this._className = String(val ?? "");
    this.classList._replaceFromString(this._className);
  }

  get value() {
    return this._value;
  }

  set value(v) {
    this._value = String(v ?? "");
    this.selectionStart = this._value.length;
    this.selectionEnd = this._value.length;
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(val) {
    this._innerHTML = String(val ?? "");
    if (this._innerHTML === "") {
      this.children = [];
    }
  }

  appendChild(child) {
    if (!child) return child;
    if (child.isFragment) {
      const moved = [...child.children];
      child.children = [];
      moved.forEach((c) => this.appendChild(c));
      return child;
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "id") this.id = String(value);
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  addEventListener(type, fn, options) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push({ fn, once: Boolean(options?.once) });
  }

  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((entry) => entry.fn === fn);
    if (idx !== -1) list.splice(idx, 1);
  }

  dispatchEvent(event) {
    const evt = typeof event === "string" ? { type: event } : { ...event };
    evt.target = evt.target || this;
    evt.currentTarget = this;
    evt.preventDefault = evt.preventDefault || (() => {});
    evt.stopPropagation = evt.stopPropagation || (() => {});
    evt.stopImmediatePropagation = evt.stopImmediatePropagation || (() => {});
    const list = [...(this.listeners.get(evt.type) || [])];
    for (const entry of list) {
      if (entry.once) {
        this.removeEventListener(evt.type, entry.fn);
      }
      entry.fn.call(this, evt);
    }
  }

  click() {
    this.dispatchEvent({ type: "click" });
  }

  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  focus() {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
    }
  }

  blur() {
    if (this.ownerDocument?.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
  }

  select() {
    this.selectionStart = 0;
    this.selectionEnd = this._value.length;
  }

  checkValidity() {
    return true;
  }

  showModal() {}
  close() {}
  getBoundingClientRect() {
    return { top: 0, bottom: 100, left: 0, right: 100 };
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  querySelectorAll(selector) {
    const results = [];
    const selectors = selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const matches = (el) =>
      selectors.some((sel) => {
        if (sel.startsWith(".")) return el.classList.contains(sel.slice(1));
        if (sel.startsWith("#")) return el.id === sel.slice(1);
        if (sel === "button[data-nzv-id]") return el.tagName === "BUTTON" && el.attributes.has("data-nzv-id");
        if (sel === "svg") return el.tagName === "SVG";
        if (/^[a-z]+\.[\w-]+$/i.test(sel)) {
          const [tag, cls] = sel.split(".");
          return el.tagName.toLowerCase() === tag.toLowerCase() && el.classList.contains(cls);
        }
        return el.tagName.toLowerCase() === sel.toLowerCase();
      });

    const walk = (node) => {
      for (const child of node.children) {
        if (matches(child)) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }
}

function createTestEnvironment({
  search = "",
  storage = {},
  supportsHover = false,
  fetchHandler,
} = {}) {
  const storageMap = new Map();
  for (const [key, value] of Object.entries(storage)) {
    if (value !== undefined && value !== null) {
      storageMap.set(key, typeof value === "string" ? value : JSON.stringify(value));
    }
  }

  const localStorage = {
    getItem(key) {
      return storageMap.has(key) ? storageMap.get(key) : null;
    },
    setItem(key, value) {
      storageMap.set(key, String(value));
    },
    removeItem(key) {
      storageMap.delete(key);
    },
  };

  const docListeners = new Map();
  const winListeners = new Map();
  const body = new StubElement("body");
  const head = new StubElement("head");
  const documentElement = new StubElement("html");
  documentElement.setAttribute("data-theme", "light");

  const document = {
    body,
    head,
    documentElement,
    hidden: false,
    readyState: "complete",
    activeElement: null,
    createElement(tag) {
      return new StubElement(tag, document);
    },
    createDocumentFragment() {
      // querySelector で子要素を引けるよう StubElement を流用する（appendChild 時は子だけが移る）
      const fragment = new StubElement("#document-fragment", document);
      fragment.isFragment = true;
      return fragment;
    },
    getElementById(id) {
      const find = (node) => {
        for (const c of node.children) {
          if (c.id === id) return c;
          const nested = find(c);
          if (nested) return nested;
        }
        return null;
      };
      return find(body);
    },
    querySelector(sel) {
      if (sel === "html") return documentElement;
      return body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return body.querySelectorAll(sel);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      const evt = typeof event === "string" ? { type: event } : { ...event };
      const list = [...(docListeners.get(evt.type) || [])];
      for (const fn of list) {
        fn(evt);
      }
    },
  };
  body.ownerDocument = document;

  const addEl = (parent, tag, id, className = "") => {
    const el = new StubElement(tag, document);
    el.id = id;
    if (className) el.className = className;
    parent.appendChild(el);
    return el;
  };

  const container = addEl(body, "div", "", "currency-inputs-container");
  addEl(container, "div", "", "skeleton-currency-input");
  const updatePrices = addEl(body, "button", "update-prices");
  addEl(updatePrices, "svg", "");
  addEl(body, "div", "last-updated");
  addEl(body, "a", "rate-source");
  addEl(body, "button", "saveDefaultValuesButton");
  addEl(body, "button", "checkForUpdateBtn");
  addEl(body, "span", "buttonLabel");
  addEl(body, "input", "auto-update-toggle");
  const menuToggleButton = addEl(body, "button", "menu-toggle-button");
  menuToggleButton.setAttribute("aria-expanded", "false");
  addEl(body, "aside", "floating-menu");
  addEl(body, "button", "share-results-via-webapi");
  addEl(body, "button", "share-site-via-webapi");
  addEl(body, "button", "copy-site-to-clipboard");
  addEl(body, "input", "themeToggle");
  addEl(body, "output", "lightning-address-output");
  addEl(body, "button", "show-invoice-dialog");
  addEl(body, "button", "show-lightning-address-dialog");
  addEl(body, "dialog", "update-lightning-address-dialog");
  addEl(body, "button", "lightning-address-submit-button");
  addEl(body, "button", "lightning-address-close-button");
  addEl(body, "button", "lightning-address-clear-button");
  addEl(body, "form", "lightning-address-form");
  addEl(body, "dialog", "lightning-invoice-dialog");
  addEl(body, "button", "lightning-invoice-close-button");
  addEl(body, "div", "notification");
  addEl(body, "span", "siteVersion");

  const replaceStateCalls = [];
  const alerts = [];

  const locationObj = {
    search,
    href: `https://osats.money/${search}`,
    origin: "https://osats.money",
    pathname: "/",
    host: "osats.money",
  };

  const windowObj = {
    location: locationObj,
    history: {
      replaceState(state, title, url) {
        replaceStateCalls.push({ state, title, url });
        locationObj.href = url;
        locationObj.search = "";
      },
    },
    localStorage,
    document,
    matchMedia: () => ({ matches: supportsHover }),
    vanilla_i18n_instance: {
      translate(key, params = {}) {
        if (key === "alerts.fetchErrorMissingRates") {
          return `missing:${params.currencies}`;
        }
        if (key === "alerts.sourceMissingRates") {
          return `${params.source} missing:${params.currencies}`;
        }
        return key;
      },
      _translationData: {},
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
  };

  globalThis.window = windowObj;
  globalThis.document = document;
  globalThis.localStorage = localStorage;
  globalThis.isSecureContext = false;
  globalThis.alert = (msg) => {
    alerts.push(msg);
  };
  globalThis.setTheme = (theme) => {
    documentElement.setAttribute("data-theme", theme);
  };

  const originalNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: {
      language: "en-US",
      languages: ["en-US"],
      userAgent: "node-test",
    },
  });

  let currenciesCalls = 0;
  let coingeckoCalls = 0;
  const rateHosts = [];

  globalThis.fetch = async (url, options) => {
    const urlStr = String(url);
    if (urlStr.includes("currencies.json")) {
      currenciesCalls += 1;
      return {
        ok: true,
        json: async () => JSON.parse(currenciesJsonText),
      };
    }

    const { host } = new URL(urlStr);
    rateHosts.push(host);
    if (host === "api.coingecko.com") coingeckoCalls += 1;
    if (fetchHandler) {
      return fetchHandler(urlStr, options, coingeckoCalls);
    }

    throw new Error(`Unexpected fetch URL: ${urlStr}`);
  };

  return {
    document,
    window: windowObj,
    localStorage,
    alerts,
    replaceStateCalls,
    getCalls: () => ({ currenciesCalls, coingeckoCalls, rateHosts }),
    cleanup() {
      document.hidden = true;
      document.dispatchEvent({ type: "visibilitychange" });
      if (originalNavigatorDesc) {
        Object.defineProperty(globalThis, "navigator", originalNavigatorDesc);
      }
    },
  };
}

let caseCounter = 0;
let activeCleanups = [];

async function bootMainApp(envOptions) {
  // 前テストのシングルトン状態が残らないよう初期化
  currencyManager.currencies = [];
  currencyManager.currencySymbols = {};
  currencyManager.currencyRates = {};
  currencyManager.onRatesUpdate = null;
  currencyManager.notifiedUnavailableCurrencies = [];

  const env = createTestEnvironment(envOptions);
  // import が失敗しても環境は必ず後始末する。mod は import 完了後に代入される
  let mod = null;
  activeCleanups.push(async () => {
    try {
      await mod?.getInitialRatesFetchPromise?.()?.catch(() => {});
    } finally {
      env.cleanup();
    }
  });

  caseCounter += 1;
  const mainUrl = `${pathToFileURL(path.join(repoRoot, "main.js")).href}?case=${Date.now()}-${caseCounter}`;
  mod = await import(mainUrl);

  await mod.initializeApp();
  return { env, mod };
}

afterEach(async () => {
  for (const deferred of [...activeDeferreds]) {
    deferred.reject(new Error("Test cleanup aborted pending deferred"));
  }
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop();
    await fn();
  }
});

describe("CurrencyManager キャッシュハイドレーションと取得制御", () => {
  const originalInstance = CurrencyManager.instance;

  afterEach(() => {
    CurrencyManager.instance = originalInstance;
  });

  function createFreshManager() {
    CurrencyManager.instance = null;
    const manager = new CurrencyManager();
    return manager;
  }

  test("有効期限内のキャッシュがある場合は即時反映し、API 取得不要と判定する", () => {
    const now = Math.floor(Date.now() / 1000);
    const rates = { jpy: 15000000, usd: 100000, last_updated_at: now - 60 };
    const env = createTestEnvironment({ storage: { currencyRatesLS: rates } });
    activeCleanups.push(() => env.cleanup());

    const manager = createFreshManager();
    let callbackRates = null;
    manager.setRatesUpdateCallback((next) => {
      callbackRates = next;
    });

    const result = manager.hydrateCachedRates(["sats", "btc", "jpy", "usd"]);
    assert.deepEqual(result, { hasCachedRates: true, needsFetch: false });
    assert.deepEqual(callbackRates, rates);
    assert.deepEqual(manager.currencyRates, rates);
  });

  test("期限切れ（610秒超）キャッシュがある場合は即時反映しつつ needsFetch: true を返す", () => {
    const now = Math.floor(Date.now() / 1000);
    const rates = { jpy: 14000000, usd: 95000, last_updated_at: now - 700 };
    const env = createTestEnvironment({ storage: { currencyRatesLS: rates } });
    activeCleanups.push(() => env.cleanup());

    const manager = createFreshManager();
    let callbackRates = null;
    manager.setRatesUpdateCallback((next) => {
      callbackRates = next;
    });

    const result = manager.hydrateCachedRates(["sats", "jpy", "usd"]);
    assert.deepEqual(result, { hasCachedRates: true, needsFetch: true });
    assert.deepEqual(callbackRates, rates);
  });

  test("キャッシュに無い通貨が追加された場合は needsFetch: true（unavailable 記録済みなら false）", () => {
    const now = Math.floor(Date.now() / 1000);
    const rates = { jpy: 15000000, last_updated_at: now - 30 };

    const envMissing = createTestEnvironment({ storage: { currencyRatesLS: rates } });
    activeCleanups.push(() => envMissing.cleanup());
    const manager1 = createFreshManager();
    assert.deepEqual(manager1.hydrateCachedRates(["sats", "jpy", "eur"]), {
      hasCachedRates: true,
      needsFetch: true,
    });
    envMissing.cleanup();
    activeCleanups.pop();

    const envUnavailable = createTestEnvironment({
      storage: {
        currencyRatesLS: rates,
        unavailableCurrenciesLS: { currencies: ["eur"], last_updated_at: now - 30 },
      },
    });
    activeCleanups.push(() => envUnavailable.cleanup());
    const manager2 = createFreshManager();
    assert.deepEqual(manager2.hydrateCachedRates(["sats", "jpy", "eur"]), {
      hasCachedRates: true,
      needsFetch: false,
    });
  });

  test("キャッシュが無い場合・不正な型・last_updated_at 非有限のケースを安全に扱う", () => {
    const envEmpty = createTestEnvironment({ storage: {} });
    activeCleanups.push(() => envEmpty.cleanup());
    const managerEmpty = createFreshManager();
    assert.deepEqual(managerEmpty.hydrateCachedRates(["sats", "jpy"]), {
      hasCachedRates: false,
      needsFetch: true,
    });
    assert.deepEqual(managerEmpty.currencyRates, {});
    envEmpty.cleanup();
    activeCleanups.pop();

    const envArray = createTestEnvironment({ storage: { currencyRatesLS: [1, 2, 3] } });
    activeCleanups.push(() => envArray.cleanup());
    const managerArray = createFreshManager();
    assert.deepEqual(managerArray.hydrateCachedRates(["sats", "jpy"]), {
      hasCachedRates: false,
      needsFetch: true,
    });
    envArray.cleanup();
    activeCleanups.pop();

    const envBadTimestamp = createTestEnvironment({
      storage: { currencyRatesLS: { jpy: 15000000, last_updated_at: null } },
    });
    activeCleanups.push(() => envBadTimestamp.cleanup());
    const managerBadTs = createFreshManager();
    assert.deepEqual(managerBadTs.hydrateCachedRates(["sats", "jpy"]), {
      hasCachedRates: true,
      needsFetch: true,
    });
  });

  test("sats / btc のみの場合はキャッシュ有無にかかわらず外部 API を呼ばない（Issue #11）", async () => {
    const env = createTestEnvironment({
      storage: {},
      fetchHandler: () => {
        throw new Error("Should not call external API");
      },
    });
    activeCleanups.push(() => env.cleanup());

    const manager = createFreshManager();
    assert.deepEqual(manager.hydrateCachedRates(["sats", "btc"]), {
      hasCachedRates: false,
      needsFetch: false,
    });

    const fetchResult = await manager.fetchCurrencyData(["sats", "btc"]);
    assert.deepEqual(fetchResult, { status: "skipped-no-external" });
    assert.equal(env.getCalls().coingeckoCalls, 0);
  });

  test("同時実行中の fetchCurrencyData は二重リクエストしない", async () => {
    const deferred = createDeferred();
    const now = Math.floor(Date.now() / 1000);
    const env = createTestEnvironment({
      storage: {},
      fetchHandler: async () => {
        await deferred.promise;
        return {
          ok: true,
          json: async () => ({ bitcoin: { jpy: 15000000, last_updated_at: now } }),
        };
      },
    });
    activeCleanups.push(() => env.cleanup());

    const manager = createFreshManager();
    const p1 = manager.fetchCurrencyData(["sats", "jpy"]);
    const p2 = manager.fetchCurrencyData(["sats", "jpy"]);
    assert.equal(p1, p2);

    deferred.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1, { status: "fetched" });
    assert.deepEqual(r2, { status: "fetched" });
    assert.equal(env.getCalls().coingeckoCalls, 1);
  });
});

describe("起動時の非同期レート取得と Stale-While-Revalidate フロー（Issue #96）", () => {
  test("期限切れキャッシュあり: API 応答前に入力欄・キャッシュ値・UI 操作が即時有効になり、到着後に最新レートで更新される", async () => {
    const now = Math.floor(Date.now() / 1000);
    const staleTimestamp = now - 3600;
    const freshTimestamp = now;
    const apiDeferred = createDeferred();

    const { env, mod } = await bootMainApp({
      storage: {
        selectedCurrenciesLS: ["sats", "btc", "jpy", "usd", "eur"],
        currencyRatesLS: {
          jpy: 10000000,
          usd: 100000,
          eur: 90000,
          last_updated_at: staleTimestamp,
        },
      },
      fetchHandler: async () => {
        await apiDeferred.promise;
        return {
          ok: true,
          json: async () => ({
            bitcoin: {
              jpy: 20000000,
              usd: 120000,
              eur: 110000,
              last_updated_at: freshTimestamp,
            },
          }),
        };
      },
    });

    // API 応答を待たずに初期化が完了し、スケルトンが入力欄へ置き換わっている
    assert.equal(env.document.querySelectorAll(".skeleton-currency-input").length, 0);
    assert.equal(env.document.querySelectorAll(".currency-input").length, 5);
    assert.equal(env.getCalls().coingeckoCalls, 1);

    // キャッシュレート（1 BTC = 10,000,000 JPY）で 100 sats = 10 JPY が即時計算・表示されている
    assert.equal(env.document.getElementById("sats").value, "100");
    assert.equal(env.document.getElementById("btc").value, "0.000001");
    assert.equal(env.document.getElementById("jpy").value, "10");

    // 更新ボタンは背景取得中の表示（updating / rotated）になっている
    const updatePrices = env.document.getElementById("update-prices");
    assert.equal(updatePrices.classList.contains("updating"), true);
    assert.equal(updatePrices.querySelector("svg").classList.contains("rotated"), true);

    // API 応答前でもテーマ切替とメニュー開閉が即座に操作できる
    env.document.getElementById("themeToggle").dispatchEvent({ type: "change" });
    assert.equal(env.document.documentElement.getAttribute("data-theme"), "dark");

    const menuBtn = env.document.getElementById("menu-toggle-button");
    const floatingMenu = env.document.getElementById("floating-menu");
    menuBtn.click();
    assert.equal(floatingMenu.classList.contains("open"), true);
    assert.equal(menuBtn.getAttribute("aria-expanded"), "true");

    // 最新レート到着
    apiDeferred.resolve();
    await mod.getInitialRatesFetchPromise();

    // 最新レート（1 BTC = 20,000,000 JPY）で再計算され、更新ボタンの状態も recent に戻る
    assert.equal(env.document.getElementById("jpy").value, "20");
    assert.equal(updatePrices.classList.contains("updating"), false);
    assert.equal(updatePrices.querySelector("svg").classList.contains("rotated"), false);
    assert.equal(updatePrices.classList.contains("recent"), true);
    assert.equal(env.document.getElementById("last-updated").classList.contains("recent"), true);
  });

  test("有効期限内のキャッシュあり: 外部 API を呼ばずに即時描画・recent 表示になる", async () => {
    const now = Math.floor(Date.now() / 1000);
    const { env, mod } = await bootMainApp({
      storage: {
        selectedCurrenciesLS: ["sats", "btc", "jpy"],
        currencyRatesLS: { jpy: 15000000, last_updated_at: now - 30 },
      },
      fetchHandler: () => {
        throw new Error("Should not call external API when cache is fresh");
      },
    });

    await mod.getInitialRatesFetchPromise();
    assert.equal(env.getCalls().coingeckoCalls, 0);
    assert.equal(env.document.getElementById("jpy").value, "15");
    assert.equal(env.document.getElementById("update-prices").classList.contains("recent"), true);
    assert.equal(env.document.getElementById("update-prices").classList.contains("updating"), false);
  });

  test("初回訪問（キャッシュなし）: API 応答前に sats⇄BTC 換算と UI 操作が可能で、応答後に法定通貨が反映される", async () => {
    const now = Math.floor(Date.now() / 1000);
    const apiDeferred = createDeferred();

    const { env, mod } = await bootMainApp({
      storage: {},
      fetchHandler: async () => {
        await apiDeferred.promise;
        return {
          ok: true,
          json: async () => ({
            bitcoin: { jpy: 15000000, usd: 100000, eur: 90000, last_updated_at: now },
          }),
        };
      },
    });

    assert.equal(env.document.getElementById("sats").value, "100");
    assert.equal(env.document.getElementById("btc").value, "0.000001");
    assert.equal(env.document.getElementById("jpy").value, "—");
    assert.equal(env.document.getElementById("usd").value, "—");
    assert.equal(env.document.getElementById("eur").value, "—");

    // テーマ切替など非レート依存 UI は即座に動作する
    env.document.getElementById("themeToggle").dispatchEvent({ type: "change" });
    assert.equal(env.document.documentElement.getAttribute("data-theme"), "dark");

    // API 応答後はデフォルト値（100 sats）から法定通貨が算出される
    apiDeferred.resolve();
    await mod.getInitialRatesFetchPromise();
    assert.equal(env.document.getElementById("jpy").value, "15");
    assert.equal(env.document.getElementById("usd").value, "0.1");
    assert.equal(env.document.getElementById("eur").value, "0.09");
  });

  test("制約1: API 応答前にユーザーが金額を編集した場合、初期値で上書きせず編集後の値で再計算する", async () => {
    const now = Math.floor(Date.now() / 1000);
    const apiDeferred = createDeferred();

    const { env, mod } = await bootMainApp({
      storage: {
        selectedCurrenciesLS: ["sats", "btc", "jpy"],
        currencyRatesLS: { jpy: 10000000, last_updated_at: now - 3600 },
      },
      fetchHandler: async () => {
        await apiDeferred.promise;
        return {
          ok: true,
          json: async () => ({
            bitcoin: { jpy: 20000000, last_updated_at: now },
          }),
        };
      },
    });

    // API 到着前にユーザーが sats を 100 -> 500 へ編集
    const satsInput = env.document.getElementById("sats");
    satsInput.focus();
    satsInput.value = "500";
    satsInput.dispatchEvent({ type: "input" });

    assert.equal(env.document.getElementById("btc").value, "0.000005");
    assert.equal(env.document.getElementById("jpy").value, "50");

    // API 到着後も 500 sats が維持され、最新レートで 100 JPY に再計算される
    apiDeferred.resolve();
    await mod.getInitialRatesFetchPromise();

    assert.equal(satsInput.value, "500");
    assert.equal(env.document.getElementById("btc").value, "0.000005");
    assert.equal(env.document.getElementById("jpy").value, "100");
  });

  test("制約1: API 応答前に Tab でフォーカス移動しただけ（keyup のみ・未編集）の場合は、起動時の基準値で再計算し 0 で上書きしない", async () => {
    const now = Math.floor(Date.now() / 1000);
    const apiDeferred = createDeferred();

    const { env, mod } = await bootMainApp({
      storage: { selectedCurrenciesLS: ["sats", "btc", "jpy"] },
      fetchHandler: async () => {
        await apiDeferred.promise;
        return {
          ok: true,
          json: async () => ({
            bitcoin: { jpy: 15000000, last_updated_at: now },
          }),
        };
      },
    });

    // キャッシュなしで「—」表示の JPY 欄へ Tab で移動（keyup のみ発火し、値は変わらない）
    const jpyInput = env.document.getElementById("jpy");
    assert.equal(jpyInput.value, "—");
    jpyInput.focus();
    jpyInput.dispatchEvent({ type: "keyup", key: "Tab" });

    apiDeferred.resolve();
    await mod.getInitialRatesFetchPromise();

    // 起動時の 100 sats を基準に法定通貨が算出され、全欄 0 にはならない
    assert.equal(env.document.getElementById("sats").value, "100");
    assert.equal(env.document.getElementById("btc").value, "0.000001");
    assert.equal(jpyInput.value, "15");
  });

  test("制約1: API 応答前にユーザーが基準通貨を切り替えて入力した場合、その基準通貨と金額で再計算する", async () => {
    const now = Math.floor(Date.now() / 1000);
    const apiDeferred = createDeferred();

    const { env, mod } = await bootMainApp({
      storage: {},
      fetchHandler: async () => {
        await apiDeferred.promise;
        return {
          ok: true,
          json: async () => ({
            bitcoin: { jpy: 15000000, usd: 100000, eur: 90000, last_updated_at: now },
          }),
        };
      },
    });

    // 初回訪問でレート未取得のまま jpy に 1500 を入力
    const jpyInput = env.document.getElementById("jpy");
    jpyInput.focus();
    jpyInput.value = "1500";
    jpyInput.dispatchEvent({ type: "input" });

    assert.equal(jpyInput.classList.contains("last-input-field"), true);
    assert.equal(env.document.getElementById("sats").value, "—");

    // API 到着後は jpy=1,500 を基準に sats / btc / usd が再計算される
    apiDeferred.resolve();
    await mod.getInitialRatesFetchPromise();

    assert.equal(jpyInput.value, "1,500");
    assert.equal(jpyInput.classList.contains("last-input-field"), true);
    assert.equal(env.document.getElementById("sats").value, "10,000");
    assert.equal(env.document.getElementById("btc").value, "0.0001");
    assert.equal(env.document.getElementById("usd").value, "10");
  });

  test("制約2: URL クエリパラメータ優先・URL 除去（history.replaceState）・Issue #60 の引き継ぎ・小数の精度保持を維持する", async () => {
    const now = Math.floor(Date.now() / 1000);
    const apiDeferred1 = createDeferred();

    // Case A: URL クエリ優先 + currencies に無い基準通貨（chf）の先頭追加 + 微小金額の精度保持 + URL 除去
    const runA = await bootMainApp({
      search: "?currencies=sats-jpy&chf=0.00012345&d=p",
      storage: {
        selectedCurrenciesLS: ["sats", "btc", "jpy"],
        baseCurrencyValueLS: { sats: 999 },
      },
      fetchHandler: async () => {
        await apiDeferred1.promise;
        return {
          ok: true,
          json: async () => ({
            bitcoin: { jpy: 15000000, chf: 100, last_updated_at: now },
          }),
        };
      },
    });

    assert.deepEqual(
      runA.env.document.querySelectorAll(".currency-input").map((el) => el.id),
      ["chf", "sats", "jpy"]
    );
    assert.equal(runA.env.replaceStateCalls.length, 1);
    assert.equal(runA.env.replaceStateCalls[0].url, "https://osats.money/");
    assert.equal(runA.env.document.getElementById("chf").classList.contains("last-input-field"), true);
    assert.equal(runA.env.document.getElementById("chf").value, "0");

    apiDeferred1.resolve();
    await runA.mod.getInitialRatesFetchPromise();

    // 初期描画時に表示が "0" へ丸められていても、API 到着後は元の 0.00012345 を基準に計算される
    assert.equal(runA.env.document.getElementById("chf").value, "0.00012345");
    assert.equal(runA.env.document.getElementById("sats").value, "123");

    // クリーンアップしてから Case B（Issue #60）を実行
    runA.env.cleanup();
    activeCleanups.pop();

    const runB = await bootMainApp({
      search: "",
      storage: {
        selectedCurrenciesLS: ["sats", "btc", "jpy"],
        baseCurrencyValueLS: { eur: 250 },
        currencyRatesLS: { jpy: 15000000, last_updated_at: now - 10 },
      },
      fetchHandler: () => {
        throw new Error("Should not fetch");
      },
    });

    await runB.mod.getInitialRatesFetchPromise();
    // 保存済み基準通貨 eur が表示対象外のため、数値 250 だけ先頭通貨 sats に引き継がれる
    assert.equal(runB.env.document.getElementById("sats").value, "250");
    assert.equal(runB.env.document.getElementById("sats").classList.contains("last-input-field"), true);
    assert.equal(runB.env.document.getElementById("btc").value, "0.0000025");
  });

  test("制約3: 取得失敗時（キャッシュあり・一部通貨欠損）に「—」表示と上部の閉じるボタン付き通知を出し、再試行ループしない（Issue #14, #90）", async () => {
    const now = Math.floor(Date.now() / 1000);
    const apiDeferred = createDeferred();

    const { env, mod } = await bootMainApp({
      storage: {
        autoUpdateEnabledLS: true,
        selectedCurrenciesLS: ["sats", "btc", "jpy", "eur"],
        currencyRatesLS: { jpy: 15000000, last_updated_at: now - 3600 },
      },
      fetchHandler: async () => {
        await apiDeferred.promise;
        throw new Error("Network failure");
      },
    });

    // キャッシュ済みの jpy は計算され、キャッシュに無い eur は「—」
    assert.equal(env.document.getElementById("jpy").value, "15");
    assert.equal(env.document.getElementById("eur").value, "—");

    apiDeferred.reject(new Error("Network failure"));
    const result = await mod.getInitialRatesFetchPromise();
    assert.equal(result.status, "error");

    const notification = env.document.getElementById("notification");
    assert.equal(notification.style.visibility, "visible");
    assert.equal(notification.style.top, "12px");
    assert.equal(notification.classList.contains("has-close"), true);
    assert.equal(notification.innerHTML.includes("alerts.fetchErrorWithData"), true);
    assert.equal(notification.innerHTML.includes("missing:EUR"), true);
    const closeBtn = notification.querySelector(".notification-close");
    assert.ok(closeBtn);
    closeBtn.click();
    assert.equal(notification.style.visibility, "hidden");

    const updatePrices = env.document.getElementById("update-prices");
    assert.equal(updatePrices.classList.contains("outdated"), true);
    assert.equal(updatePrices.classList.contains("updating"), false);
    // autoUpdateEnabled=true でも失敗直後に再取得ループしない（各取得元に1回のみ）
    assert.deepEqual(env.getCalls().rateHosts, ALL_RATE_HOSTS);
  });

  test("制約3: 取得失敗時（キャッシュなし）にエラーダイアログを出し、法定通貨は「—」のままで再試行ループしない", async () => {
    const apiDeferred = createDeferred();

    const { env, mod } = await bootMainApp({
      storage: {
        autoUpdateEnabledLS: true,
        selectedCurrenciesLS: ["sats", "btc", "jpy"],
      },
      fetchHandler: async () => {
        await apiDeferred.promise;
        throw new Error("Offline");
      },
    });

    apiDeferred.reject(new Error("Offline"));
    const result = await mod.getInitialRatesFetchPromise();
    assert.equal(result.status, "error");

    assert.deepEqual(env.alerts, ["alerts.fetchErrorNoData"]);
    assert.equal(env.document.getElementById("sats").value, "100");
    assert.equal(env.document.getElementById("btc").value, "0.000001");
    assert.equal(env.document.getElementById("jpy").value, "—");
    assert.equal(env.document.getElementById("update-prices").classList.contains("outdated"), true);
    assert.equal(env.document.getElementById("update-prices").classList.contains("updating"), false);
    assert.deepEqual(env.getCalls().rateHosts, ALL_RATE_HOSTS);
  });

  test("制約4: sats / btc のみ選択時はキャッシュ有無にかかわらず外部 API を呼ばず即時換算できる（Issue #11）", async () => {
    const staleTimestamp = Math.floor(Date.now() / 1000) - 3600;

    for (const storageCase of [
      { selectedCurrenciesLS: ["sats", "btc"] },
      {
        selectedCurrenciesLS: ["sats", "btc"],
        currencyRatesLS: { jpy: 15000000, last_updated_at: staleTimestamp },
      },
    ]) {
      const { env, mod } = await bootMainApp({
        storage: storageCase,
        fetchHandler: () => {
          throw new Error("Should never call external API for sats/btc only");
        },
      });

      await mod.getInitialRatesFetchPromise();
      assert.equal(env.getCalls().coingeckoCalls, 0);
      assert.equal(env.document.getElementById("sats").value, "100");
      assert.equal(env.document.getElementById("btc").value, "0.000001");

      const satsInput = env.document.getElementById("sats");
      satsInput.focus();
      satsInput.value = "250000";
      satsInput.dispatchEvent({ type: "input" });
      assert.equal(env.document.getElementById("btc").value, "0.0025");

      env.cleanup();
      activeCleanups.pop();
    }
  });
});

describe("レート取得元の切り替え（CoinGecko → CoinLore → mempool.space）", () => {
  const jsonResponse = (body) => ({ ok: true, status: 200, json: async () => body });
  const refused = { ok: false, status: 429, json: async () => ({}) };
  const nowSec = () => Math.floor(Date.now() / 1000);

  // ホストごとの応答を返す。指定のないホストは 429 を返す
  const respondByHost = (bodies) => async (url) => {
    const body = bodies[new URL(url).host];
    return body ? jsonResponse(body) : refused;
  };

  const coinloreBody = (prices, updatedSec) => ({
    data: { 90: { prices } },
    meta: { synced_at: new Date(updatedSec * 1000).toISOString() },
  });

  test("CoinGecko に断られたら CoinLore のレートを使い、フッターの出典と保存データも合わせる", async () => {
    const now = nowSec();
    const { env, mod } = await bootMainApp({
      storage: { selectedCurrenciesLS: ["sats", "btc", "jpy"] },
      fetchHandler: respondByHost({ "api.coinlore.net": coinloreBody({ JPY: "15000000.00" }, now - 60) }),
    });
    assert.deepEqual(await mod.getInitialRatesFetchPromise(), { status: "fetched" });

    assert.equal(env.document.getElementById("jpy").value, "15");
    assert.equal(env.document.getElementById("rate-source").textContent, "CoinLore");
    assert.equal(env.document.getElementById("rate-source").href, "https://www.coinlore.com/");
    assert.deepEqual(JSON.parse(env.localStorage.getItem("currencyRatesLS")), {
      jpy: 15000000,
      last_updated_at: now - 60,
      source_id: "coinlore",
    });
    assert.deepEqual(env.alerts, []);
    assert.deepEqual(env.getCalls().rateHosts, ["api.coingecko.com", "api.coinlore.net"]);
  });

  test("source_id のない保存データ（以前の版）はそのまま使い、出典を CoinGecko とする", async () => {
    const { env } = await bootMainApp({
      storage: {
        selectedCurrenciesLS: ["sats", "btc", "jpy"],
        currencyRatesLS: { jpy: 15000000, last_updated_at: nowSec() - 60 },
      },
    });

    assert.equal(env.document.getElementById("jpy").value, "15");
    assert.equal(env.document.getElementById("rate-source").textContent, "CoinGecko");
    assert.deepEqual(env.getCalls().rateHosts, []);
  });

  test("予備の取得元で保存したデータは、再訪時も source_id を通貨と誤らず出典を引き継ぐ", async () => {
    const { env } = await bootMainApp({
      storage: {
        selectedCurrenciesLS: ["sats", "btc", "jpy"],
        currencyRatesLS: { jpy: 15000000, last_updated_at: nowSec() - 60, source_id: "mempool" },
      },
    });

    assert.equal(env.document.getElementById("jpy").value, "15");
    assert.equal(env.document.getElementById("rate-source").textContent, "mempool.space");
    assert.deepEqual(env.getCalls().rateHosts, []);
  });

  test("mempool.space にない通貨は「—」にして通貨名を知らせ、更新のたびに同じ通知を繰り返さない", async () => {
    const now = nowSec();
    const { env, mod } = await bootMainApp({
      storage: { selectedCurrenciesLS: ["sats", "btc", "jpy", "krw"], autoUpdateEnabledLS: false },
      fetchHandler: respondByHost({ "mempool.space": { time: now - 700, JPY: 15000000 } }),
    });
    await mod.getInitialRatesFetchPromise();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(env.document.getElementById("jpy").value, "15");
    assert.equal(env.document.getElementById("krw").value, "—");
    assert.equal(env.document.getElementById("rate-source").textContent, "mempool.space");
    const notification = env.document.getElementById("notification");
    assert.match(notification.innerHTML, /mempool\.space missing:KRW/);

    notification.innerHTML = "";
    assert.deepEqual(await currencyManager.fetchCurrencyData(["sats", "btc", "jpy", "krw"]), { status: "fetched" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(notification.innerHTML, "");
  });

  test("予備の取得元にない通貨があるときは、開き直すたびに取り直し、表示できなければ通貨名を知らせる", async () => {
    const now = nowSec();
    const storage = {
      selectedCurrenciesLS: ["sats", "btc", "jpy", "krw"],
      currencyRatesLS: { jpy: 15000000, last_updated_at: now - 60, source_id: "mempool" },
      unavailableCurrenciesLS: { currencies: ["krw"], last_updated_at: now - 60 },
    };
    const mempool = { "mempool.space": { time: now - 60, JPY: 15000000 } };

    const still = await bootMainApp({ storage, fetchHandler: respondByHost(mempool) });
    await still.mod.getInitialRatesFetchPromise();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.match(still.env.document.getElementById("notification").innerHTML, /mempool\.space missing:KRW/);

    const recovered = await bootMainApp({
      storage,
      fetchHandler: respondByHost({
        ...mempool,
        "api.coingecko.com": { bitcoin: { jpy: 15000000, krw: 140000000, last_updated_at: now - 30 } },
      }),
    });
    await recovered.mod.getInitialRatesFetchPromise();
    assert.equal(recovered.env.document.getElementById("krw").value, "140");
    assert.equal(recovered.env.document.getElementById("rate-source").textContent, "CoinGecko");
  });

  test("取得元の時刻が古くても、起動時に続けて2回は問い合わせない", async () => {
    const { env, mod } = await bootMainApp({
      storage: { selectedCurrenciesLS: ["sats", "btc", "jpy"], autoUpdateEnabledLS: true },
      fetchHandler: respondByHost({ "mempool.space": { time: nowSec() - 1800, JPY: 15000000 } }),
    });
    await mod.getInitialRatesFetchPromise();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(env.document.getElementById("jpy").value, "15");
    assert.equal(env.document.getElementById("update-prices").classList.contains("outdated"), true);
    assert.deepEqual(env.getCalls().rateHosts, ALL_RATE_HOSTS);
  });

  test("予備の取得元では通貨が欠けるとき、90分以内の保存データがあればそれを表示し続ける", async () => {
    const now = nowSec();
    const stored = { jpy: 15000000, krw: 140000000, last_updated_at: now - 1200 };
    const { env, mod } = await bootMainApp({
      storage: { selectedCurrenciesLS: ["sats", "btc", "jpy", "krw"], currencyRatesLS: stored },
      fetchHandler: respondByHost({ "mempool.space": { time: now - 60, JPY: 16000000 } }),
    });
    const result = await mod.getInitialRatesFetchPromise();

    assert.equal(result.status, "error");
    assert.equal(env.document.getElementById("krw").value, "140");
    assert.equal(env.document.getElementById("rate-source").textContent, "CoinGecko");
    assert.match(env.document.getElementById("notification").innerHTML, /alerts\.fetchErrorWithData/);
    assert.deepEqual(JSON.parse(env.localStorage.getItem("currencyRatesLS")), stored);
  });
});
