// assets/js/currencies.js の単体・結合テスト（Issue #102）
// 実行: npm test

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createCurrenciesPageController } from "../assets/js/currencies.js";
import { loadJsonFromStorage } from "../assets/js/storage.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..");
const realCurrenciesData = JSON.parse(
  readFileSync(join(repoRoot, "assets", "data", "currencies.json"), "utf8")
);

function createMockClassList(initialClasses = []) {
  const classes = new Set(initialClasses);
  return {
    add(...tokens) {
      for (const token of tokens) classes.add(token);
    },
    remove(...tokens) {
      for (const token of tokens) classes.delete(token);
    },
    contains(token) {
      return classes.has(token);
    },
    toArray() {
      return Array.from(classes);
    },
  };
}

function createMockDom({ innerWidth = 1024, clientWidth = 1024, parentRight = 900 } = {}) {
  const stats = {
    querySelectorAllCalls: new Map(),
    appendChildCalls: [],
    insertBeforeCalls: [],
    addEventListenerCalls: [],
    getBoundingClientRectCalls: 0,
    rafCalls: 0,
  };

  class MockNode {
    constructor(nodeType, tagName = "") {
      this.nodeType = nodeType;
      this.tagName = tagName.toUpperCase();
      this.parentNode = null;
      this.children = [];
      this.listeners = new Map();
      this.style = {};
      this.dataset = {};
      this.id = "";
      this._className = "";
      this.classList = createMockClassList();
      this.type = "";
      this.name = "";
      this.value = "";
      this.checked = false;
      this.src = "";
      this.loading = "";
      this.textContent = "";
      this._scrollHeight = 0;
      this._clientHeight = 200;
      this.scrollByCalls = [];
    }

    get className() {
      return this._className;
    }

    set className(val) {
      this._className = val;
      this.classList = createMockClassList(val.split(/\s+/).filter(Boolean));
    }

    set innerHTML(val) {
      if (val === "") {
        for (const child of this.children) {
          child.parentNode = null;
        }
        this.children = [];
      }
    }

    get scrollHeight() {
      return this._scrollHeight > 0 ? this._scrollHeight : this.children.length * 67;
    }

    set scrollHeight(v) {
      this._scrollHeight = v;
    }

    get clientHeight() {
      return this._clientHeight;
    }

    set clientHeight(v) {
      this._clientHeight = v;
    }

    _detachFromParent(node) {
      if (node.parentNode) {
        const idx = node.parentNode.children.indexOf(node);
        if (idx !== -1) {
          node.parentNode.children.splice(idx, 1);
        }
        node.parentNode = null;
      }
    }

    appendChild(node) {
      stats.appendChildCalls.push({ parent: this, node });
      if (node.nodeType === 11) {
        const moved = [...node.children];
        node.children.length = 0;
        for (const child of moved) {
          child.parentNode = null;
          this.children.push(child);
          child.parentNode = this;
        }
        return node;
      }
      this._detachFromParent(node);
      this.children.push(node);
      node.parentNode = this;
      return node;
    }

    append(...nodes) {
      for (const node of nodes) {
        this.appendChild(node);
      }
    }

    insertBefore(newNode, referenceNode) {
      stats.insertBeforeCalls.push({ parent: this, newNode, referenceNode });
      if (!referenceNode) {
        return this.appendChild(newNode);
      }
      if (newNode.nodeType === 11) {
        const moved = [...newNode.children];
        newNode.children.length = 0;
        for (const child of moved) {
          child.parentNode = null;
          const idx = this.children.indexOf(referenceNode);
          if (idx === -1) {
            this.children.push(child);
          } else {
            this.children.splice(idx, 0, child);
          }
          child.parentNode = this;
        }
        return newNode;
      }
      this._detachFromParent(newNode);
      const refIdx = this.children.indexOf(referenceNode);
      if (refIdx === -1) {
        this.children.push(newNode);
      } else {
        this.children.splice(refIdx, 0, newNode);
      }
      newNode.parentNode = this;
      return newNode;
    }

    remove() {
      this._detachFromParent(this);
    }

    contains(other) {
      let curr = other;
      while (curr) {
        if (curr === this) return true;
        curr = curr.parentNode;
      }
      return false;
    }

    addEventListener(type, handler) {
      stats.addEventListenerCalls.push({ target: this, type });
      if (!this.listeners.has(type)) {
        this.listeners.set(type, []);
      }
      this.listeners.get(type).push(handler);
    }

    dispatchEvent(event) {
      if (!event.target) {
        event.target = this;
      }
      let curr = this;
      while (curr) {
        const handlers = curr.listeners.get(event.type) ?? [];
        for (const handler of handlers) {
          handler(event);
        }
        if (event.bubbles === false) break;
        curr = curr.parentNode;
      }
    }

    scrollBy(options) {
      this.scrollByCalls.push(options);
    }

    getBoundingClientRect() {
      stats.getBoundingClientRectCalls += 1;
      return { right: mockWindow._parentRight };
    }

    _matches(selector) {
      if (selector.startsWith("#")) {
        return this.id === selector.slice(1);
      }
      if (selector.startsWith(".")) {
        return this.classList.contains(selector.slice(1));
      }
      if (selector === 'input[name="currency"]') {
        return this.tagName === "INPUT" && this.name === "currency";
      }
      if (selector === 'input[name="currency"]:checked') {
        return this.tagName === "INPUT" && this.name === "currency" && this.checked === true;
      }
      const valueMatch = selector.match(/^input\[name="currency"\]\[value="([^"]+)"\]$/);
      if (valueMatch) {
        return this.tagName === "INPUT" && this.name === "currency" && this.value === valueMatch[1];
      }
      if (/^[a-z]+$/i.test(selector)) {
        return this.tagName === selector.toUpperCase();
      }
      return false;
    }

    querySelector(selector) {
      for (const child of this.children) {
        if (child._matches(selector)) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
      return null;
    }

    querySelectorAll(selector) {
      stats.querySelectorAllCalls.set(
        selector,
        (stats.querySelectorAllCalls.get(selector) ?? 0) + 1
      );
      const results = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (child._matches(selector)) results.push(child);
          visit(child);
        }
      };
      visit(this);
      return results;
    }
  }

  const root = new MockNode(1, "HTML");
  const body = new MockNode(1, "BODY");
  root.children.push(body);
  body.parentNode = root;

  const checkAllButton = new MockNode(1, "BUTTON");
  checkAllButton.id = "checkAllButton";
  const uncheckAllButton = new MockNode(1, "BUTTON");
  uncheckAllButton.id = "uncheckAllButton";
  const defaultSelectionButton = new MockNode(1, "BUTTON");
  defaultSelectionButton.id = "defaultSelectionButton";

  const currenciesMain = new MockNode(1, "DIV");
  currenciesMain.className = "currencies-main";

  const currencyContainer = new MockNode(1, "DIV");
  currencyContainer.id = "currency-container";

  const floatingField = new MockNode(1, "DIV");
  floatingField.className = "floating-field";

  const fixContainer = new MockNode(1, "DIV");
  fixContainer.id = "fix-container";

  const scrollUpButton = new MockNode(1, "BUTTON");
  scrollUpButton.id = "scrollUpButton";
  const trashContainer = new MockNode(1, "DIV");
  trashContainer.id = "trash-container";
  const scrollDownButton = new MockNode(1, "BUTTON");
  scrollDownButton.id = "scrollDownButton";

  fixContainer.append(scrollUpButton, trashContainer, scrollDownButton);

  const sortContainer = new MockNode(1, "DIV");
  sortContainer.className = "sort-container";

  floatingField.append(fixContainer, sortContainer);
  currenciesMain.append(currencyContainer, floatingField);

  const saveSelectedCurrenciesBtn = new MockNode(1, "BUTTON");
  saveSelectedCurrenciesBtn.id = "saveSelectedCurrenciesBtn";

  body.append(
    checkAllButton,
    uncheckAllButton,
    defaultSelectionButton,
    currenciesMain,
    saveSelectedCurrenciesBtn
  );

  // setup 段階の append 記録をリセット
  stats.appendChildCalls.length = 0;

  const byId = new Map([
    ["checkAllButton", checkAllButton],
    ["uncheckAllButton", uncheckAllButton],
    ["defaultSelectionButton", defaultSelectionButton],
    ["currency-container", currencyContainer],
    ["fix-container", fixContainer],
    ["scrollUpButton", scrollUpButton],
    ["trash-container", trashContainer],
    ["scrollDownButton", scrollDownButton],
    ["saveSelectedCurrenciesBtn", saveSelectedCurrenciesBtn],
  ]);

  const mockDocument = {
    documentElement: { clientWidth },
    createElement(tag) {
      return new MockNode(1, tag);
    },
    createDocumentFragment() {
      return new MockNode(11, "#fragment");
    },
    createTextNode(text) {
      const node = new MockNode(3, "#text");
      node.textContent = text;
      return node;
    },
    getElementById(id) {
      return byId.get(id) ?? null;
    },
    querySelector(selector) {
      return root.querySelector(selector);
    },
    querySelectorAll(selector) {
      return root.querySelectorAll(selector);
    },
  };

  const windowListeners = new Map();
  let rafQueue = [];
  let nextRafId = 1;

  const mockWindow = {
    innerWidth,
    _parentRight: parentRight,
    location: { href: "/currencies/" },
    addEventListener(type, handler) {
      if (!windowListeners.has(type)) {
        windowListeners.set(type, []);
      }
      windowListeners.get(type).push(handler);
    },
    dispatchEvent(event) {
      for (const handler of windowListeners.get(event.type) ?? []) {
        handler(event);
      }
    },
    requestAnimationFrame(callback) {
      stats.rafCalls += 1;
      const id = nextRafId++;
      rafQueue.push({ id, callback });
      return id;
    },
  };

  const storageMap = new Map();
  const mockLocalStorage = {
    getItem(key) {
      return storageMap.has(key) ? storageMap.get(key) : null;
    },
    setItem(key, val) {
      storageMap.set(key, String(val));
    },
    removeItem(key) {
      storageMap.delete(key);
    },
  };

  const sortableInstances = [];
  class MockSortable {
    constructor(el, options) {
      this.el = el;
      this.options = options;
      sortableInstances.push(this);
    }
  }

  function flushRaf(maxRounds = 10) {
    let rounds = 0;
    while (rafQueue.length > 0 && rounds < maxRounds) {
      const current = rafQueue;
      rafQueue = [];
      for (const item of current) {
        item.callback();
      }
      rounds += 1;
    }
  }

  function resetStats() {
    stats.querySelectorAllCalls.clear();
    stats.appendChildCalls.length = 0;
    stats.insertBeforeCalls.length = 0;
    stats.addEventListenerCalls.length = 0;
    stats.getBoundingClientRectCalls = 0;
    stats.rafCalls = 0;
  }

  return {
    stats,
    mockDocument,
    mockWindow,
    mockLocalStorage,
    MockSortable,
    sortableInstances,
    elements: {
      checkAllButton,
      uncheckAllButton,
      defaultSelectionButton,
      currenciesMain,
      currencyContainer,
      floatingField,
      fixContainer,
      scrollUpButton,
      trashContainer,
      scrollDownButton,
      sortContainer,
      saveSelectedCurrenciesBtn,
    },
    flushRaf,
    resetStats,
  };
}

function createControllerSetup(options = {}) {
  const dom = createMockDom(options);
  const currenciesPayload = options.currenciesData ?? realCurrenciesData;
  if (options.initialStorage !== undefined) {
    dom.mockLocalStorage.setItem("selectedCurrenciesLS", options.initialStorage);
  }
  const navigations = [];

  const controller = createCurrenciesPageController({
    document: dom.mockDocument,
    window: dom.mockWindow,
    localStorage: dom.mockLocalStorage,
    fetch: async () => ({
      json: async () => currenciesPayload,
    }),
    loadJson: (key, fallback) => {
      const prevWindow = globalThis.window;
      globalThis.window = { localStorage: dom.mockLocalStorage };
      try {
        return loadJsonFromStorage(key, fallback);
      } finally {
        if (prevWindow === undefined) {
          delete globalThis.window;
        } else {
          globalThis.window = prevWindow;
        }
      }
    },
    requestAnimationFrame: dom.mockWindow.requestAnimationFrame,
    Sortable: dom.MockSortable,
    navigate: (url) => {
      navigations.push(url);
      dom.mockWindow.location.href = url;
    },
  });

  return { ...dom, controller, navigations };
}

describe("currencies page controller (Issue #102)", () => {
  test("初期描画: 60通貨を DocumentFragment で一括追加し img に loading=lazy を付与する", async () => {
    const setup = createControllerSetup({
      initialStorage: JSON.stringify(["sats", "btc", "jpy"]),
    });

    await setup.controller.initializeApp();
    setup.flushRaf();

    const containerAppends = setup.stats.appendChildCalls.filter(
      (call) => call.parent === setup.elements.currencyContainer
    );
    assert.equal(containerAppends.length, 1, "#currency-container への appendChild は 1 回のみ");
    assert.equal(containerAppends[0].node.nodeType, 11, "DocumentFragment 経由で追加されること");
    assert.equal(
      setup.elements.currencyContainer.children.length,
      realCurrenciesData.length
    );

    const imgs = setup.elements.currencyContainer.querySelectorAll("img");
    const slashEmojiCount = realCurrenciesData.filter((c) => c.emoji.startsWith("/")).length;
    assert.equal(imgs.length, slashEmojiCount);
    assert.ok(imgs.every((img) => img.loading === "lazy"), "すべての画像に loading='lazy' が付くこと");

    assert.deepEqual(setup.controller.getState().currentOrder, ["sats", "btc", "jpy"]);
    assert.equal(setup.elements.sortContainer.children.length, 3);
  });

  test("テキスト絵文字の場合は img を生成せずテキストノードとして描画する", async () => {
    const setup = createControllerSetup({
      currenciesData: [
        { symbol: "T", abbreviation: "tst", name: "Test Coin", emoji: "🪙" },
        { symbol: "$", abbreviation: "usd", name: "US Dollar", emoji: "/assets/images/flags/us.svg" },
      ],
      initialStorage: JSON.stringify(["tst", "usd"]),
    });

    await setup.controller.initializeApp();
    setup.flushRaf();

    const rows = setup.elements.currencyContainer.children;
    assert.equal(rows[0].querySelectorAll("img").length, 0);
    assert.equal(rows[0].querySelector(".currencies-emojiLabel").children[0].textContent, "🪙");
    assert.equal(rows[1].querySelectorAll("img").length, 1);
    assert.equal(rows[1].querySelectorAll("img")[0].loading, "lazy");

    const sortItems = setup.elements.sortContainer.children;
    assert.equal(sortItems[0].querySelector(".sort-icon").textContent, "🪙");
    assert.equal(sortItems[1].querySelectorAll("img")[0].loading, "lazy");
  });

  test("イベント委譲: change リスナーは #currency-container に 1 個のみ登録され対象外イベントを無視する", async () => {
    const setup = createControllerSetup({
      initialStorage: JSON.stringify(["sats"]),
    });

    await setup.controller.initializeApp();
    setup.flushRaf();

    const changeListeners = setup.stats.addEventListenerCalls.filter((c) => c.type === "change");
    assert.equal(changeListeners.length, 1);
    assert.equal(changeListeners[0].target, setup.elements.currencyContainer);

    const usdCheckbox = setup.mockDocument.querySelector('input[name="currency"][value="usd"]');
    usdCheckbox.checked = true;
    usdCheckbox.dispatchEvent({ type: "change", target: usdCheckbox });
    assert.deepEqual(setup.controller.getState().currentOrder, ["sats", "usd"]);

    // 対象外の input からの change イベントは無視される
    const otherInput = setup.mockDocument.createElement("input");
    otherInput.type = "text";
    otherInput.name = "other";
    otherInput.value = "btc";
    otherInput.checked = true;
    setup.elements.currencyContainer.appendChild(otherInput);
    otherInput.dispatchEvent({ type: "change", target: otherInput });
    assert.deepEqual(setup.controller.getState().currentOrder, ["sats", "usd"]);
  });

  test("保存処理: 60通貨選択時も checked クエリを 1 回だけ実行し順序通りに保存・遷移する", async () => {
    const setup = createControllerSetup();
    await setup.controller.initializeApp();
    setup.controller.checkAll();
    setup.flushRaf();

    setup.resetStats();
    setup.elements.saveSelectedCurrenciesBtn.dispatchEvent({ type: "click" });

    assert.equal(
      setup.stats.querySelectorAllCalls.get('input[name="currency"]:checked'),
      1,
      "保存時の checked クエリは 1 回のみであること"
    );
    const saved = JSON.parse(setup.mockLocalStorage.getItem("selectedCurrenciesLS"));
    assert.equal(saved.length, realCurrenciesData.length);
    assert.deepEqual(saved, realCurrenciesData.map((c) => c.abbreviation));
    assert.deepEqual(setup.navigations, ["/"]);
  });

  test("0件選択で保存した場合は空配列を保存し '/' へ遷移する（トップページフォールバック仕様維持）", async () => {
    const setup = createControllerSetup({
      initialStorage: JSON.stringify(["sats", "btc"]),
    });
    await setup.controller.initializeApp();
    setup.controller.uncheckAll();
    setup.flushRaf();

    setup.elements.saveSelectedCurrenciesBtn.dispatchEvent({ type: "click" });

    assert.equal(setup.mockLocalStorage.getItem("selectedCurrenciesLS"), "[]");
    assert.deepEqual(setup.navigations, ["/"]);
  });

  test("差分DOM更新: 60件→59件の解除時は再アペンド 0 回、59件→60件の追加時は 1 回のみ", async () => {
    const setup = createControllerSetup();
    await setup.controller.initializeApp();
    setup.controller.checkAll();
    setup.flushRaf();

    const lastAbbr = realCurrenciesData[realCurrenciesData.length - 1].abbreviation;
    const lastCheckbox = setup.mockDocument.querySelector(
      `input[name="currency"][value="${lastAbbr}"]`
    );

    // 60件 -> 59件（解除）
    setup.resetStats();
    lastCheckbox.checked = false;
    lastCheckbox.dispatchEvent({ type: "change", target: lastCheckbox });
    setup.flushRaf();

    const sortAppendsOnRemove = setup.stats.appendChildCalls.filter(
      (c) => c.parent === setup.elements.sortContainer
    );
    const sortInsertsOnRemove = setup.stats.insertBeforeCalls.filter(
      (c) => c.parent === setup.elements.sortContainer
    );
    assert.equal(sortAppendsOnRemove.length, 0, "解除時に全件再アペンドしないこと");
    assert.equal(sortInsertsOnRemove.length, 0);
    assert.equal(setup.elements.sortContainer.children.length, realCurrenciesData.length - 1);

    // 59件 -> 60件（再追加）
    setup.resetStats();
    lastCheckbox.checked = true;
    lastCheckbox.dispatchEvent({ type: "change", target: lastCheckbox });
    setup.flushRaf();

    const sortAppendsOnAdd = setup.stats.appendChildCalls.filter(
      (c) => c.parent === setup.elements.sortContainer
    );
    const sortInsertsOnAdd = setup.stats.insertBeforeCalls.filter(
      (c) => c.parent === setup.elements.sortContainer
    );
    assert.equal(sortAppendsOnAdd.length, 1, "1件追加時は末尾に1回だけ appendChild すること");
    assert.equal(sortInsertsOnAdd.length, 0);
    assert.equal(setup.elements.sortContainer.children.length, realCurrenciesData.length);
  });

  test("check all / uncheck all / default ボタンでチェック状態と並び替え一覧が同期する", async () => {
    const setup = createControllerSetup();
    await setup.controller.initializeApp();
    setup.flushRaf();

    setup.elements.checkAllButton.dispatchEvent({ type: "click" });
    setup.flushRaf();
    assert.equal(setup.elements.sortContainer.children.length, realCurrenciesData.length);

    setup.elements.uncheckAllButton.dispatchEvent({ type: "click" });
    setup.flushRaf();
    assert.equal(setup.elements.sortContainer.children.length, 0);
    assert.deepEqual(setup.controller.getState().currentOrder, []);

    setup.elements.defaultSelectionButton.dispatchEvent({ type: "click" });
    setup.flushRaf();
    assert.deepEqual(setup.controller.getState().currentOrder, ["sats", "btc", "jpy", "usd", "eur"]);
    assert.deepEqual(
      setup.elements.sortContainer.children.map((el) => el.querySelector(".sort-icon").dataset.currency),
      ["sats", "btc", "jpy", "usd", "eur"]
    );

    // 逆順の一部通貨が既に表示中の状態から default を押しても正しい順序に整列する
    setup.elements.uncheckAllButton.dispatchEvent({ type: "click" });
    for (const abbr of ["usd", "btc"]) {
      const cb = setup.mockDocument.querySelector(`input[name="currency"][value="${abbr}"]`);
      cb.checked = true;
      cb.dispatchEvent({ type: "change", target: cb });
    }
    setup.flushRaf();
    setup.elements.defaultSelectionButton.dispatchEvent({ type: "click" });
    setup.flushRaf();
    assert.deepEqual(
      setup.elements.sortContainer.children.map((el) => el.querySelector(".sort-icon").dataset.currency),
      ["sats", "btc", "jpy", "usd", "eur"]
    );

    // スクロールボタンのクリックで sortContainer.scrollBy が呼ばれる
    setup.elements.sortContainer.clientHeight = 150;
    setup.elements.scrollUpButton.dispatchEvent({ type: "click" });
    setup.elements.scrollDownButton.dispatchEvent({ type: "click" });
    assert.deepEqual(setup.elements.sortContainer.scrollByCalls, [
      { top: -150, left: 0, behavior: "smooth" },
      { top: 150, left: 0, behavior: "smooth" },
    ]);
  });

  test("SortableJS 並び替え・ゴミ箱ドロップ: 二重走査せず sortItemElements とスクロールボタンを整合させる", async () => {
    const setup = createControllerSetup({
      innerWidth: 390,
      clientWidth: 390,
      initialStorage: JSON.stringify(["sats", "btc", "jpy", "usd"]),
    });
    setup.elements.sortContainer.clientHeight = 200; // 4件(4*67=268 > 200)でスクロールボタン表示

    await setup.controller.initializeApp();
    setup.flushRaf();

    assert.equal(setup.elements.scrollUpButton.style.display, "block");
    assert.equal(setup.elements.scrollDownButton.style.display, "block");
    assert.equal(setup.elements.sortContainer.classList.contains("no-scroll-button"), false);

    const [sortSortable, trashSortable] = setup.sortableInstances;

    // 1) sort-container 内の並び替え（先頭 sats を 2 番目へ移動した想定）
    const satsItem = setup.elements.sortContainer.children[0];
    const btcItem = setup.elements.sortContainer.children[1];
    setup.elements.sortContainer.insertBefore(btcItem, satsItem);

    sortSortable.options.onMove({ to: setup.elements.trashContainer, dragged: satsItem });
    assert.equal(setup.elements.trashContainer.classList.contains("drag-over"), true);
    assert.equal(satsItem.querySelector(".sort-icon").style.visibility, "hidden");

    sortSortable.options.onEnd({ to: setup.elements.sortContainer });
    assert.equal(setup.elements.trashContainer.classList.contains("drag-over"), false);
    assert.equal(satsItem.querySelector(".sort-icon").style.visibility, "");
    assert.deepEqual(setup.controller.getState().currentOrder, ["btc", "sats", "jpy", "usd"]);

    // 2) ゴミ箱ドロップ（usd をゴミ箱へ移動 → 3件*67=201 ではなく 3件=201? clientHeight を 220 に設定しスクロール不要境界にする）
    setup.elements.sortContainer.clientHeight = 220;
    const usdItem = setup.elements.sortContainer.children[3];
    setup.elements.trashContainer.appendChild(usdItem);

    setup.resetStats();
    trashSortable.options.onAdd({ item: usdItem });
    sortSortable.options.onEnd({ to: setup.elements.trashContainer });

    assert.equal(
      setup.stats.querySelectorAllCalls.get(".sort-item"),
      1,
      "ゴミ箱ドロップ時は onAdd で 1 回だけ .sort-item を走査し、onEnd で二重走査しないこと"
    );
    assert.equal(
      setup.mockDocument.querySelector('input[name="currency"][value="usd"]').checked,
      false
    );
    assert.equal(usdItem.parentNode, null, "ドロップされた要素が DOM から削除されること");
    assert.equal(setup.controller.getState().sortItemKeys.includes("usd"), false, "Map からも削除されること");
    assert.deepEqual(setup.controller.getState().currentOrder, ["btc", "sats", "jpy"]);
    assert.equal(setup.elements.scrollUpButton.style.display, "none");
    assert.equal(setup.elements.scrollDownButton.style.display, "none");
    assert.equal(setup.elements.sortContainer.classList.contains("no-scroll-button"), true);

    // 再チェック時に新規要素が正常に生成・表示されること
    const usdCheckbox = setup.mockDocument.querySelector('input[name="currency"][value="usd"]');
    usdCheckbox.checked = true;
    usdCheckbox.dispatchEvent({ type: "change", target: usdCheckbox });
    setup.flushRaf();
    assert.deepEqual(setup.controller.getState().currentOrder, ["btc", "sats", "jpy", "usd"]);
    assert.equal(setup.controller.getState().sortItemCount, 4);
  });

  test("リサイズ制御: rAF で間引かれ 767px 境界でスクロールボタン表示と位置が更新される", async () => {
    const setup = createControllerSetup({
      innerWidth: 800,
      clientWidth: 800,
      parentRight: 750,
      initialStorage: JSON.stringify(["sats", "btc", "jpy", "usd", "eur"]),
    });
    setup.elements.sortContainer.clientHeight = 200;

    await setup.controller.initializeApp();
    setup.flushRaf();
    setup.resetStats();

    // 同一フレーム内で 10 回連続 resize（767px 以下へ縮める）
    setup.mockWindow.innerWidth = 767;
    setup.mockDocument.documentElement.clientWidth = 767;
    setup.mockWindow._parentRight = 720;
    for (let i = 0; i < 10; i++) {
      setup.mockWindow.dispatchEvent({ type: "resize" });
    }

    assert.equal(setup.stats.rafCalls, 1, "同一フレーム内の連続 resize は rAF 1 回に集約されること");
    assert.equal(setup.stats.getBoundingClientRectCalls, 0, "rAF 実行前にはレイアウト計測しないこと");

    setup.flushRaf();
    assert.equal(setup.stats.getBoundingClientRectCalls, 1);
    assert.equal(setup.elements.scrollUpButton.style.display, "block");
    assert.equal(setup.elements.scrollDownButton.style.display, "block");
    assert.equal(setup.elements.sortContainer.classList.contains("no-scroll-button"), false);
    assert.equal(setup.elements.floatingField.style.right, "47px");

    // フレーム完了後に 768px 以上へ広げると再度スケジュールされ非表示に戻る
    setup.mockWindow.innerWidth = 768;
    setup.mockDocument.documentElement.clientWidth = 768;
    setup.mockWindow._parentRight = 740;
    setup.mockWindow.dispatchEvent({ type: "resize" });
    setup.flushRaf();

    assert.equal(setup.stats.rafCalls, 2);
    assert.equal(setup.stats.getBoundingClientRectCalls, 2);
    assert.equal(setup.elements.scrollUpButton.style.display, "none");
    assert.equal(setup.elements.scrollDownButton.style.display, "none");
    assert.equal(setup.elements.sortContainer.classList.contains("no-scroll-button"), true);
    assert.equal(setup.elements.floatingField.style.right, "28px");
  });

  test("selectedCurrenciesLS が非配列・不正 JSON でも TypeError を起こさず空配列フォールバックする", async () => {
    const invalidPayloads = ["{}", "123", '"usd"', "true", "null", "{broken-json"];

    for (const payload of invalidPayloads) {
      const setup = createControllerSetup({ initialStorage: payload });
      await setup.controller.initializeApp();
      setup.flushRaf();

      assert.deepEqual(
        setup.controller.getState().currentOrder,
        [],
        `payload=${payload} で空配列にフォールバックすること`
      );
      assert.equal(setup.elements.sortContainer.children.length, 0);
    }

    // 配列内に非文字列や重複が含まれていても安全にサニタイズされる
    const mixedSetup = createControllerSetup({
      initialStorage: JSON.stringify([123, "usd", null, "usd", "", "btc"]),
    });
    await mixedSetup.controller.initializeApp();
    mixedSetup.flushRaf();

    assert.deepEqual(mixedSetup.controller.getState().currentOrder, ["usd", "btc"]);
    assert.deepEqual(
      mixedSetup.elements.sortContainer.children.map((el) => el.querySelector(".sort-icon").dataset.currency),
      ["usd", "btc"]
    );
  });

  test("currencies/index.html のスクロールボタン aria-label 制約が維持されている", () => {
    const html = readFileSync(join(repoRoot, "currencies", "index.html"), "utf8");
    assert.match(html, /id="scrollUpButton"[^>]*aria-label="Scroll up"/);
    assert.match(html, /id="scrollDownButton"[^>]*aria-label="Scroll down"/);
  });
});
