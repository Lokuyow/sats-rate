// 入力パイプライン（単一 input イベント・Intl.NumberFormat キャッシュ・DOM 要素マップ・
// 差分クラス更新・キャレット座標修正）の検証テスト（Issue #99 Step 2）

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getNumberFormatter, updateCustomOptions } from "../assets/js/numberUtils.js";
import { formatInputElement } from "../assets/js/inputFormatting.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

describe("getNumberFormatter: ロケールとオプション単位のキャッシュ", () => {
  test("同一ロケール・オプションなら同じ Intl.NumberFormat インスタンスを返す", () => {
    const f1 = getNumberFormatter("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
    const f2 = getNumberFormatter("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
    assert.equal(f1, f2);
  });

  test("オプションまたはロケールが異なれば別のインスタンスを返す", () => {
    const fUs2 = getNumberFormatter("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
    const fUs4 = getNumberFormatter("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 4 });
    const fDe2 = getNumberFormatter("de-DE", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
    assert.notEqual(fUs2, fUs4);
    assert.notEqual(fUs2, fDe2);
  });

  test("updateCustomOptions で小数桁が変わった後は新しい桁数用のフォーマッタが使われる", () => {
    updateCustomOptions({ xau: 10 }); // 整数部2桁 -> maximumFractionDigits = 9
    const beforeFormatter = getNumberFormatter("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 9 });
    updateCustomOptions({ xau: 100000 }); // 整数部6桁 -> maximumFractionDigits = 5
    const afterFormatter = getNumberFormatter("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 5 });
    assert.notEqual(beforeFormatter, afterFormatter);
  });
});

describe("formatInputElement: 戻り値とキャレット座標補正（Step 2）", () => {
  test("パース済みの有限数値を返す（空欄・無効入力時は 0）", () => {
    assert.equal(formatInputElement({ id: "usd", value: "1234.5", selectionStart: 6, selectionEnd: 6 }, "en-US"), 1234.5);
    assert.equal(formatInputElement({ id: "usd", value: "", selectionStart: 0, selectionEnd: 0 }, "en-US"), 0);
    assert.equal(formatInputElement({ id: "usd", value: "abc", selectionStart: 3, selectionEnd: 3 }, "en-US"), 0);
  });

  test("カンマを含む全選択状態（\"1,0000\"）を整形後も全選択のまま維持する", () => {
    const el = { id: "usd", value: "1,0000", selectionStart: 0, selectionEnd: 6 };
    formatInputElement(el, "en-US");
    assert.equal(el.value, "10,000");
    assert.equal(el.selectionStart, 0);
    assert.equal(el.selectionEnd, 6);
  });

  test("区切り文字を除去した座標系で小数点との位置を比較する（\",.\" の前後）", () => {
    // キャレットが小数点の後ろ（末尾 2）にある場合 -> "0." の末尾 2 へ
    const afterDot = { id: "usd", value: ",.", selectionStart: 2, selectionEnd: 2 };
    formatInputElement(afterDot, "en-US");
    assert.equal(afterDot.value, "0.");
    assert.equal(afterDot.selectionStart, 2);
    assert.equal(afterDot.selectionEnd, 2);

    // キャレットが小数点の手前（位置 1、"," の直後）にある場合 -> 先頭に留まる
    const beforeDot = { id: "usd", value: ",.", selectionStart: 1, selectionEnd: 1 };
    formatInputElement(beforeDot, "en-US");
    assert.equal(beforeDot.value, "0.");
    assert.equal(beforeDot.selectionStart, 0);
    assert.equal(beforeDot.selectionEnd, 0);
  });
});

describe("60 通貨入力パイプライン統合テスト（main.js）", () => {
  const currenciesData = JSON.parse(fs.readFileSync(path.join(repoRoot, "assets/data/currencies.json"), "utf8"));
  const all60Currencies = currenciesData.map((c) => c.abbreviation);
  // xag だけレート欠損を模擬し、"—" 表示仕様を検証する
  const mockRates = { last_updated_at: Math.floor(Date.now() / 1000) };
  all60Currencies.forEach((code, idx) => {
    if (code === "sats" || code === "btc" || code === "xag") return;
    mockRates[code] = (idx + 1) * 100;
  });

  const counters = {
    getElementById: 0,
    classListAdd: 0,
    classListRemove: 0,
  };
  let counting = false;
  let elementsById;
  let documentMock;

  before(async () => {
    elementsById = new Map();
    const documentListeners = new Map();

    function makeClassList() {
      const set = new Set();
      return {
        add(cls) {
          if (counting) counters.classListAdd += 1;
          set.add(cls);
        },
        remove(cls) {
          if (counting) counters.classListRemove += 1;
          set.delete(cls);
        },
        contains(cls) {
          return set.has(cls);
        },
        toggle(cls, force) {
          if (force === undefined) {
            if (set.has(cls)) {
              this.remove(cls);
              return false;
            }
            this.add(cls);
            return true;
          }
          if (force) {
            this.add(cls);
            return true;
          }
          this.remove(cls);
          return false;
        },
      };
    }

    function createElement(tagName) {
      const listeners = new Map();
      const children = [];
      const attrs = new Map();
      let _id = "";
      let _className = "";
      let _value = "";
      let _selectionStart = 0;
      let _selectionEnd = 0;
      let _blurCount = 0;

      const el = {
        tagName: tagName.toUpperCase(),
        style: {},
        dataset: {},
        children,
        disabled: false,
        checked: false,
        hidden: false,
        textContent: "",
        innerText: "",
        isConnected: true,
        classList: makeClassList(),
        get blurCount() {
          return _blurCount;
        },
        get id() {
          return _id;
        },
        set id(val) {
          if (_id && elementsById.get(_id) === el) {
            elementsById.delete(_id);
          }
          _id = String(val);
          if (_id) {
            elementsById.set(_id, el);
          }
        },
        get className() {
          return _className;
        },
        set className(val) {
          _className = String(val);
          _className
            .split(/\s+/)
            .filter(Boolean)
            .forEach((c) => el.classList.add(c));
        },
        get value() {
          return _value;
        },
        set value(v) {
          _value = String(v);
        },
        get selectionStart() {
          return _selectionStart;
        },
        set selectionStart(v) {
          _selectionStart = Number(v);
        },
        get selectionEnd() {
          return _selectionEnd;
        },
        set selectionEnd(v) {
          _selectionEnd = Number(v);
        },
        setSelectionRange(start, end) {
          _selectionStart = Number(start);
          _selectionEnd = Number(end);
        },
        select() {
          _selectionStart = 0;
          _selectionEnd = _value.length;
        },
        blur() {
          _blurCount += 1;
        },
        setAttribute(name, val) {
          attrs.set(name, String(val));
          if (name === "id") el.id = val;
        },
        getAttribute(name) {
          return attrs.get(name) ?? null;
        },
        removeAttribute(name) {
          attrs.delete(name);
        },
        appendChild(child) {
          if (child && child.isFragment) {
            for (const c of child.children) {
              c.isConnected = true;
              children.push(c);
            }
            child.children.length = 0;
          } else if (child) {
            child.isConnected = true;
            children.push(child);
          }
          return child;
        },
        removeChild(child) {
          const idx = children.indexOf(child);
          if (idx !== -1) children.splice(idx, 1);
        },
        querySelector(selector) {
          if (selector === "input.currency-input") {
            return children.find((c) => c.tagName === "INPUT" && c.classList.contains("currency-input")) || null;
          }
          if (selector.startsWith(".")) {
            const cls = selector.slice(1);
            return children.find((c) => c.classList.contains(cls)) || null;
          }
          return children.find((c) => c.tagName.toLowerCase() === selector.toLowerCase()) || null;
        },
        querySelectorAll() {
          return [];
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
          const list = listeners.get(type);
          if (!list) return;
          const idx = list.indexOf(fn);
          if (idx !== -1) list.splice(idx, 1);
        },
        dispatchEvent(event) {
          const list = listeners.get(event.type) || [];
          event.target = el;
          event.currentTarget = el;
          if (!event.preventDefault) event.preventDefault = () => {};
          if (!event.stopPropagation) event.stopPropagation = () => {};
          if (!event.stopImmediatePropagation) event.stopImmediatePropagation = () => {};
          for (const fn of list) {
            fn.call(el, event);
          }
          return list.length;
        },
        set innerHTML(val) {
          if (val === "") {
            for (const c of children) {
              c.isConnected = false;
              if (c.id && elementsById.get(c.id) === c) {
                elementsById.delete(c.id);
              }
            }
            children.length = 0;
          }
        },
      };
      return el;
    }

    const container = createElement("div");
    const head = createElement("head");
    const body = createElement("body");
    const docEl = createElement("html");
    docEl.setAttribute("data-theme", "light");

    [
      "last-updated",
      "update-prices",
      "saveDefaultValuesButton",
      "checkForUpdateBtn",
      "buttonLabel",
      "auto-update-toggle",
      "menu-toggle-button",
      "floating-menu",
      "themeToggle",
      "share-results-via-webapi",
      "share-site-via-webapi",
      "copy-site-to-clipboard",
      "lightning-address-output",
      "show-invoice-dialog",
      "show-lightning-address-dialog",
      "update-lightning-address-dialog",
      "lightning-address-submit-button",
      "lightning-address-close-button",
      "lightning-address-clear-button",
      "lightning-address-form",
      "lightning-invoice-dialog",
      "lightning-invoice-close-button",
      "nostr-zap-target",
      "notification",
    ].forEach((id) => {
      const el = createElement("div");
      el.id = id;
      if (id === "checkForUpdateBtn") {
        const spinner = createElement("span");
        spinner.classList.add("spinner-wrapper");
        el.appendChild(spinner);
      }
      if (id === "update-prices") {
        const svg = createElement("svg");
        el.appendChild(svg);
      }
    });

    documentMock = {
      readyState: "complete",
      hidden: false,
      head,
      body,
      documentElement: docEl,
      createElement(tag) {
        return createElement(tag);
      },
      createDocumentFragment() {
        return {
          isFragment: true,
          children: [],
          appendChild(c) {
            if (c && c.isFragment) {
              this.children.push(...c.children);
              c.children.length = 0;
            } else if (c) {
              this.children.push(c);
            }
            return c;
          },
          querySelector(selector) {
            if (selector === "input.currency-input") {
              return this.children.find((c) => c.tagName === "INPUT" && c.classList.contains("currency-input")) || null;
            }
            return null;
          },
        };
      },
      getElementById(id) {
        if (counting) counters.getElementById += 1;
        return elementsById.get(id) || null;
      },
      querySelector(selector) {
        if (selector === ".currency-inputs-container") return container;
        if (selector === "#themeToggle") return elementsById.get("themeToggle") || null;
        return null;
      },
      querySelectorAll(selector) {
        if (selector === ".currency-icons, .currency-units") {
          return container.children.filter((c) => c.classList.contains("currency-icons") || c.classList.contains("currency-units"));
        }
        return [];
      },
      addEventListener(type, fn) {
        if (!documentListeners.has(type)) documentListeners.set(type, []);
        documentListeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = documentListeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx !== -1) list.splice(idx, 1);
      },
      async dispatchDocumentEvent(type, event = {}) {
        const list = documentListeners.get(type) || [];
        for (const fn of list) {
          await fn({ type, ...event });
        }
      },
    };

    const storageMap = new Map([
      ["selectedCurrenciesLS", JSON.stringify(all60Currencies)],
      ["baseCurrencyValueLS", JSON.stringify({ usd: 100 })],
      ["currencyRatesLS", JSON.stringify(mockRates)],
      ["unavailableCurrenciesLS", JSON.stringify({ currencies: ["xag"], last_updated_at: mockRates.last_updated_at })],
      ["autoUpdateEnabledLS", JSON.stringify(false)],
    ]);

    const localStorageMock = {
      getItem(k) {
        return storageMap.has(k) ? storageMap.get(k) : null;
      },
      setItem(k, v) {
        storageMap.set(k, String(v));
      },
      removeItem(k) {
        storageMap.delete(k);
      },
    };

    const windowMock = {
      location: { href: "https://osats.money/", search: "", reload() {} },
      history: { replaceState() {} },
      localStorage: localStorageMock,
      vanilla_i18n_instance: { translate: (k) => k, _translationData: {} },
      matchMedia: () => ({ matches: true }),
      addEventListener() {},
      removeEventListener() {},
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };

    Object.defineProperty(globalThis, "window", { value: windowMock, configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", { value: documentMock, configurable: true, writable: true });
    Object.defineProperty(globalThis, "localStorage", { value: localStorageMock, configurable: true, writable: true });
    Object.defineProperty(globalThis, "navigator", {
      value: { language: "en-US", languages: ["en-US"], userAgent: "Mozilla/5.0" },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "fetch", {
      value: async (url) => {
        if (String(url).includes("currencies.json")) {
          return {
            ok: true,
            async json() {
              return currenciesData;
            },
          };
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
      configurable: true,
      writable: true,
    });

    await import("../main.js");
    await documentMock.dispatchDocumentEvent("DOMContentLoaded");
  });

  after(async () => {
    documentMock.hidden = true;
    await documentMock.dispatchDocumentEvent("visibilitychange");
  });

  test("単一 input イベントで整形 → 基準値更新 → 他通貨再計算が順に実行される", () => {
    const usd = elementsById.get("usd");
    const btc = elementsById.get("btc");
    const xag = elementsById.get("xag");

    // レート欠損通貨 xag は "—" のまま維持される
    assert.equal(xag.value, "—");

    // 正常数値入力
    usd.value = "1234";
    usd.selectionStart = 4;
    usd.selectionEnd = 4;
    const inputHandlers = usd.dispatchEvent({ type: "input" });
    assert.equal(inputHandlers, 1);
    assert.equal(usd.value, "1,234");
    assert.deepEqual(window.baseCurrencyValue, { usd: 1234 });
    assert.notEqual(btc.value, "0");

    // 不正文字入力時は計算より先に "0" へ補正され、他通貨も 0 になる
    usd.value = "abc";
    usd.selectionStart = 3;
    usd.selectionEnd = 3;
    usd.dispatchEvent({ type: "input" });
    assert.equal(usd.value, "0");
    assert.deepEqual(window.baseCurrencyValue, { usd: 0 });
    assert.equal(btc.value, "0");
    assert.equal(xag.value, "—");
  });

  test("keyup・paste イベント単体では整形・再計算が走らない", () => {
    const usd = elementsById.get("usd");
    usd.value = "1000";
    assert.equal(usd.dispatchEvent({ type: "keyup", key: "ArrowLeft" }), 0);
    assert.equal(usd.dispatchEvent({ type: "paste" }), 0);
    assert.equal(usd.value, "1000");
  });

  test("空欄維持（\"\"）のとき入力欄は空のまま他通貨は 0 になる", () => {
    const usd = elementsById.get("usd");
    const btc = elementsById.get("btc");
    usd.value = "";
    usd.selectionStart = 0;
    usd.selectionEnd = 0;
    usd.dispatchEvent({ type: "input" });
    assert.equal(usd.value, "");
    assert.deepEqual(window.baseCurrencyValue, { usd: 0 });
    assert.equal(btc.value, "0");
  });

  test("Enter キー押下で blur() が呼ばれる", () => {
    const usd = elementsById.get("usd");
    const beforeBlur = usd.blurCount;
    usd.dispatchEvent({ type: "keydown", key: "Enter" });
    assert.equal(usd.blurCount, beforeBlur + 1);
  });

  test("同一基準通貨の連続入力では getElementById 0 回・classList 操作 0 回", () => {
    const usd = elementsById.get("usd");
    // 先に usd を基準通貨にしておく
    usd.value = "500";
    usd.selectionStart = 3;
    usd.selectionEnd = 3;
    usd.dispatchEvent({ type: "input" });

    counters.getElementById = 0;
    counters.classListAdd = 0;
    counters.classListRemove = 0;
    counting = true;

    usd.value = "5000";
    usd.selectionStart = 4;
    usd.selectionEnd = 4;
    usd.dispatchEvent({ type: "input" });

    counting = false;
    assert.equal(counters.getElementById, 0);
    assert.equal(counters.classListAdd, 0);
    assert.equal(counters.classListRemove, 0);
    assert.equal(usd.classList.contains("last-input-field"), true);
  });

  test("基準通貨切替時は旧要素の remove と新要素の add（計 2 回）だけを実行する", () => {
    const usd = elementsById.get("usd");
    const jpy = elementsById.get("jpy");

    counters.getElementById = 0;
    counters.classListAdd = 0;
    counters.classListRemove = 0;
    counting = true;

    jpy.value = "10000";
    jpy.selectionStart = 5;
    jpy.selectionEnd = 5;
    jpy.dispatchEvent({ type: "input" });

    counting = false;
    assert.equal(counters.getElementById, 0);
    assert.equal(counters.classListRemove, 1);
    assert.equal(counters.classListAdd, 1);
    assert.equal(usd.classList.contains("last-input-field"), false);
    assert.equal(jpy.classList.contains("last-input-field"), true);
  });

  test("window.satsRate.calculateValues の後方互換性を維持する", () => {
    const sats = elementsById.get("sats");
    const btc = elementsById.get("btc");
    assert.equal(typeof window.satsRate?.calculateValues, "function");

    sats.value = "100,000,000";
    window.satsRate.calculateValues("sats");
    assert.deepEqual(window.baseCurrencyValue, { sats: 100000000 });
    assert.equal(btc.value, "1");
    assert.equal(sats.classList.contains("last-input-field"), true);
  });

  test("アプリから戻った直後の最初のクリックだけ全選択し、戻って入力を始めた後は全選択しない", async () => {
    const usd = elementsById.get("usd");
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    const leaveAndReturn = async () => {
      documentMock.hidden = true;
      await documentMock.dispatchDocumentEvent("visibilitychange");
      documentMock.hidden = false;
      await documentMock.dispatchDocumentEvent("visibilitychange");
    };
    const clickWithCaret = async () => {
      usd.setSelectionRange(1, 1);
      usd.dispatchEvent({ type: "click" });
      await tick();
      return [usd.selectionStart, usd.selectionEnd];
    };

    usd.value = "1,234";
    assert.deepEqual(await clickWithCaret(), [1, 1]);

    await leaveAndReturn();
    assert.deepEqual(await clickWithCaret(), [0, 5]);
    assert.deepEqual(await clickWithCaret(), [1, 1]);

    await leaveAndReturn();
    usd.dispatchEvent({ type: "input" });
    assert.deepEqual(await clickWithCaret(), [1, 1]);
  });
});
