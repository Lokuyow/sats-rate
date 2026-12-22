import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function createFakeElement(tagName = "div", { id = "", className = "", dataset = {}, value = "" } = {}) {
  const classes = new Set(className.split(/\s+/).filter(Boolean));
  const listeners = new Map();
  const children = [];

  const el = {
    tagName: tagName.toUpperCase(),
    id,
    dataset: { ...dataset },
    value,
    innerHTML: "",
    textContent: "",
    offsetWidth: 120,
    style: {},
    parentElement: null,
    children,
    get isConnected() {
      return Boolean(globalThis.document?.body?.contains?.(el));
    },
    classList: {
      add(...names) {
        names.forEach((n) => classes.add(n));
      },
      remove(...names) {
        names.forEach((n) => classes.delete(n));
      },
      contains(name) {
        return classes.has(name);
      },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) {
          classes.add(name);
          return true;
        }
        classes.delete(name);
        return false;
      },
    },
    get className() {
      return Array.from(classes).join(" ");
    },
    set className(val) {
      classes.clear();
      String(val || "")
        .split(/\s+/)
        .filter(Boolean)
        .forEach((n) => classes.add(n));
    },
    appendChild(child) {
      child.parentElement = el;
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx === -1) {
        throw new Error("NotFoundError: child not found");
      }
      children.splice(idx, 1);
      child.parentElement = null;
      return child;
    },
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    matches(selector) {
      const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
      return parts.some((part) => {
        if (part.startsWith(".")) {
          return classes.has(part.slice(1));
        }
        if (part.startsWith("#")) {
          return el.id === part.slice(1);
        }
        return el.tagName.toLowerCase() === part.toLowerCase();
      });
    },
    closest(selector) {
      let cur = el;
      while (cur) {
        if (typeof cur.matches === "function" && cur.matches(selector)) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) {
        listeners.set(type, []);
      }
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    getListeners(type) {
      return listeners.get(type) || [];
    },
    select() {
      el._selected = true;
    },
    setAttribute() {},
    getAttribute() {
      return null;
    },
    dispatchClick(eventOverrides = {}) {
      const event = {
        type: "click",
        target: el,
        currentTarget: el,
        pageX: 200,
        pageY: 150,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.propagationStopped = true;
        },
        ...eventOverrides,
      };
      // バブリングを再現（target から親へ）
      let cur = event.target?.nodeType === 3 ? event.target.parentElement : event.target;
      while (cur) {
        const clickListeners = cur.getListeners?.("click") || [];
        for (const handler of [...clickListeners]) {
          handler({ ...event, currentTarget: cur, preventDefault: () => event.preventDefault(), stopPropagation: () => event.stopPropagation() });
        }
        if (event.propagationStopped) break;
        cur = cur.parentElement;
      }
      return event;
    },
  };

  return el;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setupBrowserEnv() {
  const elementsById = new Map();
  const createdTextareas = [];
  const execCommands = [];
  let execCommandThrows = false;
  const alerts = [];

  const body = createFakeElement("body");
  const notification = createFakeElement("div", { id: "notification" });
  notification.style = { visibility: "hidden" };
  elementsById.set("notification", notification);
  body.appendChild(notification);

  const container = createFakeElement("div", { className: "currency-inputs-container" });
  body.appendChild(container);

  const shareResultsButton = createFakeElement("button", { id: "share-results-via-webapi" });
  const shareSiteButton = createFakeElement("button", { id: "share-site-via-webapi" });
  const copySiteButton = createFakeElement("button", { id: "copy-site-to-clipboard" });
  elementsById.set(shareResultsButton.id, shareResultsButton);
  elementsById.set(shareSiteButton.id, shareSiteButton);
  elementsById.set(copySiteButton.id, copySiteButton);
  body.appendChild(shareResultsButton);
  body.appendChild(shareSiteButton);
  body.appendChild(copySiteButton);

  const storageMap = new Map();
  const localStorageMock = {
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

  const translations = {
    "showNotification.copy": "コピーしました",
    "alerts.shareNotSupported": "お使いのブラウザはWeb共有APIをサポートしていません",
    "alerts.ogpGenerationFailed": "共有リンク用画像の生成に失敗しました。",
    "shareSite.text": "おいくらサッツ",
    "ariaLabels.closeNotification": "通知を閉じる",
  };

  const documentMock = {
    body,
    head: createFakeElement("head"),
    addEventListener() {},
    removeEventListener() {},
    getElementById(id) {
      return elementsById.get(id) || null;
    },
    querySelector(selector) {
      if (selector === ".currency-inputs-container") {
        return container;
      }
      return null;
    },
    createElement(tag) {
      const el = createFakeElement(tag);
      if (tag.toLowerCase() === "textarea") {
        createdTextareas.push(el);
      }
      return el;
    },
    execCommand(cmd) {
      execCommands.push(cmd);
      if (execCommandThrows) {
        throw new Error("execCommand failed");
      }
      return true;
    },
  };

  const windowMock = {
    location: { host: "osats.money", href: "https://osats.money/", origin: "https://osats.money", pathname: "/", search: "" },
    localStorage: localStorageMock,
    scrollX: 0,
    pageXOffset: 0,
    innerWidth: 1024,
    vanilla_i18n_instance: {
      translate(key) {
        return translations[key] ?? key;
      },
    },
  };

  function addCurrencyRow(currency, initialValue = "1000") {
    const pasteBtn = createFakeElement("button", {
      id: `paste-${currency}`,
      className: "currency-icons normal-btn",
      dataset: { currency },
    });
    const iconSpan = createFakeElement("span", { className: "currency-icon-span" });
    const iconInner = createFakeElement("div", { className: "bitcoin-icon" });
    iconSpan.appendChild(iconInner);
    pasteBtn.appendChild(iconSpan);

    const input = createFakeElement("input", {
      id: currency,
      className: "currency-input",
      value: initialValue,
    });

    const copyBtn = createFakeElement("button", {
      id: `copy-${currency}`,
      className: "currency-units dark-btn",
      dataset: { currency },
    });
    copyBtn.textContent = currency === "sats" ? "sats" : currency.toUpperCase();

    container.appendChild(pasteBtn);
    container.appendChild(input);
    container.appendChild(copyBtn);

    elementsById.set(pasteBtn.id, pasteBtn);
    elementsById.set(input.id, input);
    elementsById.set(copyBtn.id, copyBtn);

    return { pasteBtn, iconSpan, iconInner, input, copyBtn };
  }

  return {
    elementsById,
    createdTextareas,
    execCommands,
    setExecCommandThrows(val) {
      execCommandThrows = val;
    },
    alerts,
    body,
    notification,
    container,
    shareResultsButton,
    shareSiteButton,
    copySiteButton,
    localStorageMock,
    documentMock,
    windowMock,
    addCurrencyRow,
  };
}

let savedDescriptors = {};
function installGlobals(env, { secureContext = true, navigatorOverrides = {} } = {}) {
  const keys = ["window", "document", "localStorage", "isSecureContext", "navigator", "alert"];
  savedDescriptors = {};
  for (const key of keys) {
    savedDescriptors[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  }

  Object.defineProperty(globalThis, "window", { value: env.windowMock, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: env.documentMock, configurable: true, writable: true });
  Object.defineProperty(globalThis, "localStorage", { value: env.localStorageMock, configurable: true, writable: true });
  Object.defineProperty(globalThis, "isSecureContext", { value: secureContext, configurable: true, writable: true });
  Object.defineProperty(globalThis, "alert", {
    value: (msg) => env.alerts.push(msg),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: {
      language: "ja-JP",
      languages: ["ja-JP"],
      ...navigatorOverrides,
    },
    configurable: true,
    writable: true,
  });
}

function restoreGlobals() {
  for (const [key, desc] of Object.entries(savedDescriptors)) {
    if (desc) {
      Object.defineProperty(globalThis, key, desc);
    } else {
      delete globalThis[key];
    }
  }
  savedDescriptors = {};
}

// モジュールロード前に初期グローバルを用意してインポートできるようにする
const bootstrapEnv = setupBrowserEnv();
installGlobals(bootstrapEnv);
const clipboardShare = await import("../assets/js/clipboardShare.js");
const mainModule = await import("../main.js");
restoreGlobals();

describe("Issue #103: 静的制約とデッドコード整理", () => {
  test("main.js に clipboardShare.js / ogpGenerator.js の静的 import と不要関数が存在しない", () => {
    const mainSource = fs.readFileSync(path.join(repoRoot, "main.js"), "utf8");
    assert.doesNotMatch(mainSource, /^\s*import\b(?!\s*\()[^;]*?["']\.\/assets\/js\/clipboardShare\.js["']/m);
    assert.doesNotMatch(mainSource, /^\s*import\b(?!\s*\()[^;]*?["']\.\/assets\/js\/ogpGenerator\.js["']/m);
    assert.match(mainSource, /import\(["']\.\/assets\/js\/clipboardShare\.js["']\)/);

    assert.equal(mainSource.includes("fallbackCopyTextToClipboard"), false);
    assert.equal(mainSource.includes("copyTextToClipboard"), false);
    assert.equal(mainSource.includes("ensureClipboardButtonHandlers"), false);
    assert.equal(mainSource.includes("handleClipboardButtonAfterLoad"), false);
  });

  test("clipboardShare.js に ogpGenerator.js の静的 import がなく、execCommand('copy') フォールバックが 1 か所に統合されている", () => {
    const source = fs.readFileSync(path.join(repoRoot, "assets/js/clipboardShare.js"), "utf8");
    assert.doesNotMatch(source, /^\s*import\b(?!\s*\()[^;]*?["']\.\/ogpGenerator\.js["']/m);
    assert.match(source, /import\(["']\.\/ogpGenerator\.js["']\)/);

    const execMatches = source.match(/document\.execCommand\(\s*["']copy["']\s*\)/g) || [];
    assert.equal(execMatches.length, 1);
  });
});

describe("Issue #103: イベント委譲と遅延読み込みの競合防止", () => {
  let env;

  beforeEach(() => {
    env = setupBrowserEnv();
    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        clipboard: {
          writeText: async () => {},
          readText: async () => "42",
        },
      },
    });
    clipboardShare.resetClipboardShareState();
  });

  afterEach(() => {
    restoreGlobals();
  });

  test("60通貨（120ボタン）でもコンテナに click リスナー 1 本のみ登録され、ボタン個別には登録されない", () => {
    const rows = [];
    for (let i = 0; i < 60; i++) {
      rows.push(env.addCurrencyRow(`cur${i}`, `${i * 1000}`));
    }

    mainModule.setupLazyLoadedClipboardHandlers({ container: env.container });

    assert.equal(env.container.getListeners("click").length, 1);
    for (const row of rows) {
      assert.equal(row.copyBtn.getListeners("click").length, 0);
      assert.equal(row.pasteBtn.getListeners("click").length, 0);
    }
  });

  test("入力欄やコンテナ余白のクリックでは clipboardShare の遅延ロードが走らない", () => {
    const { input } = env.addCurrencyRow("sats", "1000");
    let loadCalls = 0;

    mainModule.setupLazyLoadedClipboardHandlers({
      container: env.container,
      loadClipboardShare: () => {
        loadCalls += 1;
        return Promise.resolve(clipboardShare);
      },
    });

    input.dispatchClick({ target: input });
    env.container.dispatchClick({ target: env.container });

    assert.equal(loadCalls, 0);
  });

  test("通貨コピーボタンクリックで各ロケールの桁区切りを除去し align='left' で通知する", async () => {
    const written = [];
    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        clipboard: {
          writeText: async (text) => {
            written.push(text);
          },
        },
      },
    });

    const satsRow = env.addCurrencyRow("sats", "1,234,567");
    const eurRow = env.addCurrencyRow("eur", "1.234,56");
    const frRow = env.addCurrencyRow("jpy", "1\u202F234");

    const locales = [
      { row: satsRow, locale: "en-US", sep: ",", expected: "1234567" },
      { row: eurRow, locale: "de-DE", sep: ".", expected: "1234,56" },
      { row: frRow, locale: "fr-FR", sep: "\u202F", expected: "1234" },
    ];

    for (const { row, locale, sep, expected } of locales) {
      const localContainer = createFakeElement("div", { className: "currency-inputs-container" });
      localContainer.appendChild(row.copyBtn);
      env.body.appendChild(localContainer);

      mainModule.setupLazyLoadedClipboardHandlers({
        container: localContainer,
        loadClipboardShare: async () => clipboardShare,
        getLocaleSeparators: () => ({ groupSeparator: sep, decimalSeparator: sep === "," ? "." : "," }),
        getSelectedLocale: () => locale,
      });

      row.copyBtn.dispatchClick({ target: row.copyBtn, pageX: 400, pageY: 120 });
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(written.at(-1), expected);
      // align = "left" のため left = pageX - notificationWidth (400 - 120 = 280px)
      assert.equal(env.notification.style.left, "280px");
    }
  });

  test("ペーストボタン内のネスト子要素（.bitcoin-icon）クリックでも通貨コードが解決される", async () => {
    const { pasteBtn, iconInner } = env.addCurrencyRow("sats", "100");
    const pastedCurrencies = [];

    mainModule.setupLazyLoadedClipboardHandlers({
      container: env.container,
      loadClipboardShare: async () => clipboardShare,
      pasteHandler: (currency) => {
        pastedCurrencies.push(currency);
      },
    });

    pasteBtn.dispatchClick({ target: iconInner });
    await new Promise((r) => setTimeout(r, 0));

    assert.deepEqual(pastedCurrencies, ["sats"]);
  });

  test("初回ロード中の連続クリックでもモジュールロードは1回のみで二重登録が起きず、ロード後のクリックも1回だけ実行される", async () => {
    const satsRow = env.addCurrencyRow("sats", "1,000");
    const btcRow = env.addCurrencyRow("btc", "0.00001");
    const deferred = createDeferred();
    let loadCalls = 0;
    const copied = [];

    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        clipboard: {
          writeText: async (text) => {
            copied.push(text);
          },
        },
      },
    });

    mainModule.setupLazyLoadedClipboardHandlers({
      container: env.container,
      loadClipboardShare: () => {
        loadCalls += 1;
        return deferred.promise;
      },
      getLocaleSeparators: () => ({ groupSeparator: ",", decimalSeparator: "." }),
      getSelectedLocale: () => "en-US",
    });

    // ロード完了前に連続クリック
    satsRow.copyBtn.dispatchClick({ target: satsRow.copyBtn });
    btcRow.copyBtn.dispatchClick({ target: btcRow.copyBtn });

    assert.equal(loadCalls, 1);
    assert.equal(env.container.getListeners("click").length, 1);

    deferred.resolve(clipboardShare);
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(copied, ["1000", "0.00001"]);

    // ロード完了後のクリックも1回だけ実行される（二重登録されていない）
    satsRow.copyBtn.dispatchClick({ target: satsRow.copyBtn });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(copied, ["1000", "0.00001", "1000"]);
    assert.equal(loadCalls, 1);
  });

  test("setupLazyLoadedClipboardHandlers / setupEventListenersForCurrencyButtons の重複呼び出しでもリスナーは増えない", () => {
    env.addCurrencyRow("sats", "100");

    mainModule.setupLazyLoadedClipboardHandlers({ container: env.container });
    mainModule.setupLazyLoadedClipboardHandlers({ container: env.container });
    assert.equal(env.container.getListeners("click").length, 1);

    const separateContainer = createFakeElement("div", { className: "currency-inputs-container" });
    clipboardShare.setupEventListenersForCurrencyButtons(["sats"], () => ({ groupSeparator: "," }), "en-US", () => {}, separateContainer);
    clipboardShare.setupEventListenersForCurrencyButtons(["sats"], () => ({ groupSeparator: "," }), "en-US", () => {}, separateContainer);
    assert.equal(separateContainer.getListeners("click").length, 1);
  });

  test("遅延ロード失敗時は次回クリックで再試行できる", async () => {
    const satsRow = env.addCurrencyRow("sats", "500");
    const copied = [];
    let attempt = 0;

    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        clipboard: {
          writeText: async (text) => {
            copied.push(text);
          },
        },
      },
    });

    mainModule.setupLazyLoadedClipboardHandlers({
      container: env.container,
      loadClipboardShare: async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error("Network error");
        }
        return clipboardShare;
      },
      getLocaleSeparators: () => ({ groupSeparator: ",", decimalSeparator: "." }),
      getSelectedLocale: () => "en-US",
    });

    satsRow.copyBtn.dispatchClick({ target: satsRow.copyBtn });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(attempt, 1);
    assert.deepEqual(copied, []);

    satsRow.copyBtn.dispatchClick({ target: satsRow.copyBtn });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(attempt, 2);
    assert.deepEqual(copied, ["500"]);
  });
});

describe("Issue #103: null ペースト保護", () => {
  let env;

  beforeEach(() => {
    env = setupBrowserEnv();
    clipboardShare.resetClipboardShareState();
  });

  afterEach(() => {
    restoreGlobals();
  });

  test("readFromClipboard は NotAllowedError や navigator.clipboard 未定義時に null を返す", async () => {
    installGlobals(env, {
      navigatorOverrides: {
        clipboard: {
          readText: async () => {
            const err = new Error("Read permission denied");
            err.name = "NotAllowedError";
            throw err;
          },
        },
      },
    });
    assert.equal(await clipboardShare.readFromClipboard(), null);

    installGlobals(env, { navigatorOverrides: {} });
    assert.equal(await clipboardShare.readFromClipboard(), null);
  });

  test("pasteFromClipboardToInput は clipboardData === null のとき既存入力値を保持し再計算を走らせない", async () => {
    const { input } = env.addCurrencyRow("sats", "12,345");
    installGlobals(env, {
      navigatorOverrides: {
        clipboard: {
          readText: async () => {
            throw new Error("Permission denied");
          },
        },
      },
    });

    let inputCalls = 0;
    const result = await mainModule.pasteFromClipboardToInput("sats", {
      loadClipboardShare: async () => clipboardShare,
      handleCurrencyInput: () => {
        inputCalls += 1;
      },
    });

    assert.equal(result, false);
    assert.equal(input.value, "12,345");
    assert.equal(inputCalls, 0);
  });

  test("pasteFromClipboardToInput は正常文字列で値を更新し整形・再計算を実行する", async () => {
    const { input } = env.addCurrencyRow("sats", "100");
    installGlobals(env, {
      navigatorOverrides: {
        clipboard: {
          readText: async () => "2500",
        },
      },
    });

    const calls = [];
    const result = await mainModule.pasteFromClipboardToInput("sats", {
      loadClipboardShare: async () => clipboardShare,
      handleCurrencyInput: ({ target }) => {
        calls.push([target.id, target.value]);
      },
    });

    assert.equal(result, true);
    assert.equal(input.value, "2500");
    assert.deepEqual(calls, [["sats", "2500"]]);
  });

  test("pasteFromClipboardToInput は空文字 '' を null ガードで弾かない", async () => {
    const { input } = env.addCurrencyRow("sats", "100");
    installGlobals(env, {
      navigatorOverrides: {
        clipboard: {
          readText: async () => "",
        },
      },
    });

    let inputCalls = 0;
    const result = await mainModule.pasteFromClipboardToInput("sats", {
      loadClipboardShare: async () => clipboardShare,
      handleCurrencyInput: () => {
        inputCalls += 1;
      },
    });

    assert.equal(result, true);
    assert.equal(input.value, "");
    assert.equal(inputCalls, 1);
  });

  test("pasteFromClipboardToInput は対象 input 要素が存在しない場合も安全に false を返す", async () => {
    installGlobals(env, {
      navigatorOverrides: {
        clipboard: {
          readText: async () => "999",
        },
      },
    });

    const result = await mainModule.pasteFromClipboardToInput("nonexistent", {
      loadClipboardShare: async () => clipboardShare,
      handleCurrencyInput: () => {},
    });

    assert.equal(result, false);
  });
});

describe("Issue #103: Web Share AbortError・非対応フォールバック・連打ガード・OGP 重複抑止", () => {
  let env;

  beforeEach(() => {
    env = setupBrowserEnv();
    clipboardShare.resetClipboardShareState();
  });

  afterEach(() => {
    restoreGlobals();
  });

  function createShareOptions({
    lastUpdatedField = "sats",
    selectedCurrencies = ["sats", "btc", "jpy"],
    lastUpdatedTimestamp = 1700000000,
    rateSourceName = "CoinGecko",
    loadOgpGeneratorModule,
  } = {}) {
    return {
      lastUpdatedField,
      selectedCurrencies,
      parseInput: (v) => String(v).replaceAll(",", ""),
      selectedLocale: "en-US",
      lastUpdatedTimestamp,
      rateSourceName,
      getLocaleSeparators: () => ({ groupSeparator: ",", decimalSeparator: "." }),
      loadOgpGeneratorModule,
    };
  }

  test("shareSiteViaWebAPIEvent: 非対応環境ではクリップボードコピー＋alerts.shareNotSupported通知（Issue #66 / PR #89）", async () => {
    installGlobals(env, { secureContext: false, navigatorOverrides: {} });
    await clipboardShare.shareSiteViaWebAPIEvent({ pageX: 300, pageY: 100 });

    assert.deepEqual(env.execCommands, ["copy"]);
    assert.equal(env.createdTextareas[0].value, "おいくらサッツ\nhttps://osats.money/");
    assert.equal(env.notification.innerHTML, "お使いのブラウザはWeb共有APIをサポートしていません");
    assert.equal(env.notification.style.left, "180px");
  });

  test("shareSiteViaWebAPIEvent: 共有成功時はフォールバックコピーも通知も発生しない", async () => {
    const shared = [];
    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        share: async (data) => {
          shared.push(data);
        },
      },
    });

    await clipboardShare.shareSiteViaWebAPIEvent({ pageX: 300, pageY: 100 });
    assert.deepEqual(shared, [{ title: "おいくらサッツ", url: "https://osats.money/" }]);
    assert.deepEqual(env.execCommands, []);
    assert.equal(env.notification.style.visibility, "hidden");
  });

  test("shareSiteViaWebAPIEvent: AbortError（ユーザーキャンセル）時はクリップボード上書きも通知も行わない", async () => {
    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        share: async () => {
          const err = new Error("Share canceled");
          err.name = "AbortError";
          throw err;
        },
      },
    });

    await clipboardShare.shareSiteViaWebAPIEvent({ pageX: 300, pageY: 100 });
    assert.deepEqual(env.execCommands, []);
    assert.equal(env.createdTextareas.length, 0);
    assert.equal(env.notification.style.visibility, "hidden");
  });

  test("shareSiteViaWebAPIEvent: AbortError 以外の失敗時はフォールバックコピーと通常コピー通知を出す", async () => {
    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        share: async () => {
          const err = new Error("Not allowed");
          err.name = "NotAllowedError";
          throw err;
        },
      },
    });

    await clipboardShare.shareSiteViaWebAPIEvent({ pageX: 300, pageY: 100 });
    assert.deepEqual(env.execCommands, ["copy"]);
    assert.equal(env.notification.innerHTML, "コピーしました");
    assert.equal(env.notification.style.left, "180px");
  });

  test("shareSiteViaWebAPIEvent: 共有シート表示中の連打では navigator.share を二重起動しない", async () => {
    const shareDeferred = createDeferred();
    let shareCalls = 0;
    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        share: () => {
          shareCalls += 1;
          return shareDeferred.promise;
        },
      },
    });

    const p1 = clipboardShare.shareSiteViaWebAPIEvent({ pageX: 300, pageY: 100 });
    const p2 = clipboardShare.shareSiteViaWebAPIEvent({ pageX: 300, pageY: 100 });
    assert.equal(shareCalls, 1);

    shareDeferred.resolve();
    await Promise.all([p1, p2]);

    await clipboardShare.shareSiteViaWebAPIEvent({ pageX: 300, pageY: 100 });
    assert.equal(shareCalls, 2);
  });

  test("shareViaWebAPIEvent: 非対応環境・成功・AbortError・NotAllowedError の全分岐", async () => {
    env.addCurrencyRow("sats", "1000");
    env.addCurrencyRow("btc", "0.00001");
    env.addCurrencyRow("jpy", "150");

    const ogpModule = {
      prepareOgpData: (baseKey) => ({ baseNormalized: "1000", outputData: [{ value: "0.00001", code: "BTC" }], baseKey }),
      generateAndUploadOgpImage: async () => "img123",
    };

    // 1. 非対応環境（!isSecureContext）
    installGlobals(env, { secureContext: false, navigatorOverrides: {} });
    await clipboardShare.shareViaWebAPIEvent(createShareOptions({ loadOgpGeneratorModule: async () => ogpModule }), {
      pageX: 300,
      pageY: 100,
      preventDefault() {},
      stopPropagation() {},
    });
    assert.deepEqual(env.execCommands, ["copy"]);
    assert.match(env.createdTextareas[0].value, /img_id=img123/);
    assert.equal(env.notification.innerHTML, "お使いのブラウザはWeb共有APIをサポートしていません");
    assert.equal(env.notification.style.left, "180px");

    // 2. AbortError（キャンセル）
    clipboardShare.resetClipboardShareState();
    env.execCommands.length = 0;
    env.createdTextareas.length = 0;
    env.notification.style.visibility = "hidden";
    env.notification.innerHTML = "";
    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        share: async () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        },
      },
    });
    await clipboardShare.shareViaWebAPIEvent(createShareOptions({ loadOgpGeneratorModule: async () => ogpModule }), {
      pageX: 300,
      pageY: 100,
    });
    assert.deepEqual(env.execCommands, []);
    assert.equal(env.notification.style.visibility, "hidden");

    // 3. NotAllowedError（アクティベーション切れ等の失敗）
    clipboardShare.resetClipboardShareState();
    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        share: async () => {
          const err = new Error("NotAllowed");
          err.name = "NotAllowedError";
          throw err;
        },
      },
    });
    await clipboardShare.shareViaWebAPIEvent(createShareOptions({ loadOgpGeneratorModule: async () => ogpModule }), {
      pageX: 300,
      pageY: 100,
    });
    assert.deepEqual(env.execCommands, ["copy"]);
    assert.equal(env.notification.innerHTML, "コピーしました");
    assert.equal(env.notification.style.left, "180px");
  });

  test("shareViaWebAPIEvent: 実行中ガードにより OGP 生成・navigator.share 進行中の連打をブロックする", async () => {
    env.addCurrencyRow("sats", "1000");
    env.addCurrencyRow("btc", "0.00001");
    env.addCurrencyRow("jpy", "150");

    const uploadDeferred = createDeferred();
    const shareDeferred = createDeferred();
    let uploadCalls = 0;
    let shareCalls = 0;

    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        share: () => {
          shareCalls += 1;
          return shareDeferred.promise;
        },
      },
    });

    const opts = createShareOptions({
      loadOgpGeneratorModule: async () => ({
        prepareOgpData: () => ({ baseNormalized: "1000", outputData: [{ value: "0.00001", code: "BTC" }] }),
        generateAndUploadOgpImage: () => {
          uploadCalls += 1;
          return uploadDeferred.promise;
        },
      }),
    });

    const p1 = clipboardShare.shareViaWebAPIEvent(opts);
    const p2 = clipboardShare.shareViaWebAPIEvent(opts);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(uploadCalls, 1);

    uploadDeferred.resolve("img-guard");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(shareCalls, 1);

    // navigator.share 待機中の連打もブロックされる
    const p3 = clipboardShare.shareViaWebAPIEvent(opts);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(uploadCalls, 1);
    assert.equal(shareCalls, 1);

    shareDeferred.resolve();
    await Promise.all([p1, p2, p3]);
  });

  test("shareViaWebAPIEvent: 同一内容の連続共有は img_id を再利用し、内容変化時のみ再アップロードする", async () => {
    const satsRow = env.addCurrencyRow("sats", "1000");
    env.addCurrencyRow("btc", "0.00001");
    env.addCurrencyRow("jpy", "150");

    let uploadCalls = 0;
    const sharedUrls = [];
    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        share: async ({ url }) => {
          sharedUrls.push(url);
        },
      },
    });

    const ogpModule = {
      prepareOgpData: (baseKey, selectedCurrencies) => ({
        baseNormalized: env.elementsById.get(baseKey).value,
        outputData: selectedCurrencies
          .filter((c) => c !== baseKey)
          .map((c) => ({ value: env.elementsById.get(c).value, code: c.toUpperCase() })),
      }),
      generateAndUploadOgpImage: async () => {
        uploadCalls += 1;
        return `img-${uploadCalls}`;
      },
    };

    const baseOpts = createShareOptions({ loadOgpGeneratorModule: async () => ogpModule });
    await clipboardShare.shareViaWebAPIEvent(baseOpts);
    await clipboardShare.shareViaWebAPIEvent(baseOpts);
    await clipboardShare.shareViaWebAPIEvent(baseOpts);

    assert.equal(uploadCalls, 1);
    assert.match(sharedUrls[0], /img_id=img-1/);
    assert.match(sharedUrls[1], /img_id=img-1/);
    assert.match(sharedUrls[2], /img_id=img-1/);

    // 入力値が変化したら再アップロード
    satsRow.input.value = "2000";
    await clipboardShare.shareViaWebAPIEvent(baseOpts);
    assert.equal(uploadCalls, 2);
    assert.match(sharedUrls[3], /img_id=img-2/);

    // タイムスタンプが変化したら再アップロード
    await clipboardShare.shareViaWebAPIEvent(
      createShareOptions({ lastUpdatedTimestamp: 1700000600, loadOgpGeneratorModule: async () => ogpModule })
    );
    assert.equal(uploadCalls, 3);
    assert.match(sharedUrls[4], /img_id=img-3/);

    // 基準通貨が変化したら再アップロード
    await clipboardShare.shareViaWebAPIEvent(
      createShareOptions({ lastUpdatedField: "btc", lastUpdatedTimestamp: 1700000600, loadOgpGeneratorModule: async () => ogpModule })
    );
    assert.equal(uploadCalls, 4);
    assert.match(sharedUrls[5], /img_id=img-4/);
  });

  test("shareViaWebAPIEvent: 共有画像の出典に、表示中のレートの取得元を渡す", async () => {
    env.addCurrencyRow("sats", "1000");
    installGlobals(env, { secureContext: true, navigatorOverrides: { share: async () => {} } });

    let uploadArgs;
    await clipboardShare.shareViaWebAPIEvent(
      createShareOptions({
        selectedCurrencies: ["sats"],
        rateSourceName: "CoinLore",
        loadOgpGeneratorModule: async () => ({
          prepareOgpData: () => ({ baseNormalized: "1000", outputData: [] }),
          generateAndUploadOgpImage: async (...args) => {
            uploadArgs = args;
            return "img";
          },
        }),
      })
    );
    assert.deepEqual(uploadArgs, ["sats", "1000", [], 1700000000, "CoinLore"]);
  });

  test("shareViaWebAPIEvent: OGP 生成が null や例外を返してもキャッシュせず次回再試行でき、ガードも解除される", async () => {
    env.addCurrencyRow("sats", "1000");
    env.addCurrencyRow("btc", "0.00001");

    const sharedUrls = [];
    let attempt = 0;
    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        share: async ({ url }) => {
          sharedUrls.push(url);
        },
      },
    });

    const opts = createShareOptions({
      selectedCurrencies: ["sats", "btc"],
      loadOgpGeneratorModule: async () => ({
        prepareOgpData: () => ({ baseNormalized: "1000", outputData: [{ value: "0.00001", code: "BTC" }] }),
        generateAndUploadOgpImage: async () => {
          attempt += 1;
          if (attempt === 1) return null;
          if (attempt === 2) throw new Error("Canvas crashed");
          return "img-recovered";
        },
      }),
    });

    await clipboardShare.shareViaWebAPIEvent(opts);
    assert.doesNotMatch(sharedUrls[0], /img_id=/);

    await clipboardShare.shareViaWebAPIEvent(opts);
    assert.equal(env.alerts.length, 1);
    assert.doesNotMatch(sharedUrls[1], /img_id=/);

    await clipboardShare.shareViaWebAPIEvent(opts);
    assert.equal(attempt, 3);
    assert.match(sharedUrls[2], /img_id=img-recovered/);
  });
});

describe("Issue #103: コピーおよび共通フォールバックヘルパー", () => {
  let env;

  beforeEach(() => {
    env = setupBrowserEnv();
    clipboardShare.resetClipboardShareState();
  });

  afterEach(() => {
    restoreGlobals();
  });

  test("copyToClipboard: セキュアコンテキスト・非セキュアコンテキスト・writeText 失敗時と textarea 後始末", async () => {
    const written = [];
    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        clipboard: {
          writeText: async (text) => {
            written.push(text);
          },
        },
      },
    });
    await clipboardShare.copyToClipboard("100", { pageX: 300, pageY: 100 }, "left");
    assert.deepEqual(written, ["100"]);
    assert.equal(env.notification.style.left, "180px");

    // 非セキュアコンテキスト（align="left" を維持）
    installGlobals(env, { secureContext: false, navigatorOverrides: {} });
    clipboardShare.copyToClipboard("200", { pageX: 300, pageY: 100 }, "left");
    assert.deepEqual(env.execCommands, ["copy"]);
    assert.equal(env.notification.style.left, "180px");
    assert.equal(env.body.children.includes(env.createdTextareas[0]), false);

    // writeText 失敗時に execCommand が投げても finally で textarea を削除する
    env.setExecCommandThrows(true);
    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        clipboard: {
          writeText: async () => {
            throw new Error("Denied");
          },
        },
      },
    });
    await clipboardShare.copyToClipboard("300", { pageX: 300, pageY: 100 }, "right");
    assert.equal(env.createdTextareas.length, 2);
    assert.equal(env.body.children.includes(env.createdTextareas[1]), false);
  });

  test("copySiteToClipboardEvent: 言語設定に応じて URL に ?lang=en を付与してコピーする", async () => {
    const copied = [];
    installGlobals(env, {
      secureContext: true,
      navigatorOverrides: {
        clipboard: {
          writeText: async (text) => {
            copied.push(text);
          },
        },
      },
    });

    await clipboardShare.copySiteToClipboardEvent({ pageX: 200, pageY: 100 });
    assert.equal(copied[0], "おいくらサッツ\nhttps://osats.money/");

    env.localStorageMock.setItem("osats.money-vanilla-i18n", "English");
    await clipboardShare.copySiteToClipboardEvent({ pageX: 200, pageY: 100 });
    assert.equal(copied[1], "おいくらサッツ\nhttps://osats.money/?lang=en");
  });
});
