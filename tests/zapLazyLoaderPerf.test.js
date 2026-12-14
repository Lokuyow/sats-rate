// assets/js/zapLazyLoader.js のパフォーマンス最適化検証テスト（Issue #95 Step 2）

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  ZAP_SCRIPT_URLS,
  createExternalScriptLoader,
  createOriginPreconnector,
  createZapReadyFunctions,
  redispatchDeferredButtonClick,
  setupLazyLoadedZapButton,
} from "../assets/js/zapLazyLoader.js";

class FakeButton extends EventTarget {
  constructor() {
    super();
    this.attributes = new Map();
    this.ariaBusyOps = 0;
  }

  setAttribute(name, value) {
    if (name === "aria-busy") {
      this.ariaBusyOps += 1;
    }
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    if (name === "aria-busy") {
      this.ariaBusyOps += 1;
    }
    this.attributes.delete(name);
  }

  click() {
    const event = new Event("click", { cancelable: true });
    this.dispatchEvent(event);
    return event;
  }
}

function createFakeHeadDocument({ existingPreconnectOrigins = [] } = {}) {
  const appended = [];
  const existingSet = new Set(existingPreconnectOrigins);
  const doc = {
    head: {
      querySelector(selector) {
        const match = selector.match(/^link\[rel="preconnect"\]\[href="([^"]+)"\]$/);
        if (match && existingSet.has(match[1])) {
          return { rel: "preconnect", href: match[1] };
        }
        return null;
      },
      appendChild(element) {
        appended.push(element);
        if (element.rel === "preconnect" && element.href) {
          existingSet.add(element.href);
        }
      },
    },
    createElement(tagName) {
      return {
        tagName,
        dataset: {},
        removed: false,
        remove() {
          this.removed = true;
        },
      };
    },
  };
  return { doc, appended };
}

const flushMicrotasks = () => new Promise((resolve) => queueMicrotask(resolve));
const flushMacrotasks = () => new Promise((resolve) => setImmediate(resolve));

describe("createExternalScriptLoader（Step 2 最適化）", () => {
  test("fetchPriority='high' を設定し、onload/onerror 後にハンドラー参照を解放する", async () => {
    const { doc, appended } = createFakeHeadDocument();
    const loadScript = createExternalScriptLoader(doc);

    const okPromise = loadScript("https://cdn.jsdelivr.net/npm/nostr-zap@1", "nostr-zap");
    assert.equal(appended.length, 1);
    assert.equal(appended[0].fetchPriority, "high");
    assert.equal(typeof appended[0].onload, "function");
    assert.equal(typeof appended[0].onerror, "function");

    appended[0].onload();
    await okPromise;
    assert.equal(appended[0].onload, null);
    assert.equal(appended[0].onerror, null);

    const ngPromise = loadScript("https://cdn.jsdelivr.net/npm/nostr-zap-view@1", "nostr-zap-view");
    appended[1].onerror();
    await assert.rejects(ngPromise, /Failed to load script/);
    assert.equal(appended[1].onload, null);
    assert.equal(appended[1].onerror, null);
  });
});

describe("createOriginPreconnector", () => {
  test("同一オリジンへの preconnect は初回のみ link 要素を追加し、crossOrigin を付けない", () => {
    const { doc, appended } = createFakeHeadDocument();
    const preconnectOrigin = createOriginPreconnector(doc);

    assert.equal(preconnectOrigin(ZAP_SCRIPT_URLS.zap), true);
    assert.equal(preconnectOrigin(ZAP_SCRIPT_URLS.zapView), false, "同一オリジンなので重複挿入しない");
    assert.equal(appended.length, 1);
    assert.equal(appended[0].tagName, "link");
    assert.equal(appended[0].rel, "preconnect");
    assert.equal(appended[0].href, "https://cdn.jsdelivr.net");
    assert.equal("crossOrigin" in appended[0], false, "script に crossOrigin が無いため付けない");
  });

  test("既存の preconnect link がある場合や不正 URL・head 不在時は安全にスキップする", () => {
    const { doc, appended } = createFakeHeadDocument({
      existingPreconnectOrigins: ["https://cdn.jsdelivr.net"],
    });
    const preconnectOrigin = createOriginPreconnector(doc);

    assert.equal(preconnectOrigin(ZAP_SCRIPT_URLS.zap), false);
    assert.equal(preconnectOrigin("not-a-valid-url"), false);
    assert.equal(preconnectOrigin("data:text/javascript,1"), false);
    assert.equal(appended.length, 0);

    const noHeadPreconnect = createOriginPreconnector({});
    assert.equal(noHeadPreconnect(ZAP_SCRIPT_URLS.zap), false);
  });
});

describe("createZapReadyFunctions（ready 判定ヘルパーと高速リターン）", () => {
  test("isZapButtonReady / isZapViewReady が初期化前・失敗時は false、完了後は true を返す", async () => {
    const win = {};
    let shouldFail = true;
    let initCalls = 0;
    const { ensureZapButtonReady, ensureZapViewReady, isZapButtonReady, isZapViewReady } = createZapReadyFunctions({
      win,
      loadScript: async (_url, key) => {
        if (shouldFail) {
          throw new Error("network error");
        }
        if (key === "nostr-zap") {
          win.nostrZap = { initTargets() {} };
        } else {
          win.nostrZapView = {
            initialize() {
              initCalls += 1;
            },
          };
        }
      },
    });

    assert.equal(isZapButtonReady(), false);
    assert.equal(isZapViewReady(), false);

    await assert.rejects(ensureZapButtonReady(), /network error/);
    await assert.rejects(ensureZapViewReady(), /network error/);
    assert.equal(isZapButtonReady(), false);
    assert.equal(isZapViewReady(), false);

    shouldFail = false;
    await ensureZapButtonReady();
    await ensureZapViewReady();
    await ensureZapViewReady();

    assert.equal(isZapButtonReady(), true);
    assert.equal(isZapViewReady(), true);
    assert.equal(initCalls, 1);
  });
});

describe("redispatchDeferredButtonClick（microtask 化）", () => {
  test("既定スケジューラは同期ではなくマイクロタスクで click() を発火し、aria-busy 解除後に実行される", async () => {
    const button = new FakeButton();
    const events = [];

    redispatchDeferredButtonClick(button);
    button.addEventListener("click", () => {
      events.push(`clicked:busy=${button.hasAttribute("aria-busy")}`);
    });
    assert.deepEqual(events, [], "同期的には発火しない");

    await flushMicrotasks();
    assert.deepEqual(events, ["clicked:busy=false"]);
  });

  test("setupLazyLoadedZapButton の finally で aria-busy を解除した後に再発火される", async () => {
    const button = new FakeButton();
    let busyAtLibraryHandler = null;
    setupLazyLoadedZapButton(button, async () => {
      button.addEventListener("click", () => {
        busyAtLibraryHandler = button.hasAttribute("aria-busy");
      });
    });

    button.click();
    assert.equal(button.getAttribute("aria-busy"), "true");

    await flushMacrotasks();
    assert.equal(busyAtLibraryHandler, false);
    assert.equal(button.hasAttribute("aria-busy"), false);
  });
});

describe("setupLazyLoadedZapButton（onIntent と isReady パススルー）", () => {
  test("初期登録時は onIntent を呼ばず、pointerenter / focus / touchstart の初回のみで 1 回発火する", () => {
    const button = new FakeButton();
    let intentCalls = 0;

    setupLazyLoadedZapButton(button, async () => {}, {
      onIntent: () => {
        intentCalls += 1;
      },
    });

    assert.equal(intentCalls, 0, "初期ロード時には preconnect しない");

    button.dispatchEvent(new Event("pointerenter"));
    button.dispatchEvent(new Event("focus"));
    button.dispatchEvent(new Event("touchstart"));
    button.dispatchEvent(new Event("pointerenter"));

    assert.equal(intentCalls, 1);
  });

  test("準備済み（isReady=true）なら別ボタン初回クリックも aria-busy・preventDefault・再発火なしで同期パススルーする", async () => {
    const { doc, appended } = createFakeHeadDocument();
    const preconnectOrigin = createOriginPreconnector(doc);
    const win = {};
    let loadCalls = 0;
    const { ensureZapViewReady, isZapViewReady } = createZapReadyFunctions({
      win,
      loadScript: async () => {
        loadCalls += 1;
        win.nostrZapView = {
          initialize() {},
        };
      },
    });

    const buttonA = new FakeButton();
    const buttonB = new FakeButton();
    let buttonBLibraryCalls = 0;

    setupLazyLoadedZapButton(buttonA, ensureZapViewReady, {
      isReady: isZapViewReady,
      onIntent: () => preconnectOrigin(ZAP_SCRIPT_URLS.zapView),
    });
    setupLazyLoadedZapButton(buttonB, ensureZapViewReady, {
      isReady: isZapViewReady,
      onIntent: () => preconnectOrigin(ZAP_SCRIPT_URLS.zapView),
    });

    // 初期状態: link も script も一切追加されない
    assert.equal(appended.length, 0);

    // buttonA へのホバーで preconnect 1 回
    buttonA.dispatchEvent(new Event("pointerenter"));
    assert.equal(appended.length, 1);

    // buttonA クリックで読み込み完了
    buttonA.addEventListener("click", () => {});
    const eventA = buttonA.click();
    assert.equal(eventA.defaultPrevented, true);
    await flushMacrotasks();
    assert.equal(loadCalls, 1);

    // buttonB はライブラリ初期化済みなので初回クリックが同期パススルーされる
    buttonB.addEventListener("click", () => {
      buttonBLibraryCalls += 1;
    });
    const eventB = buttonB.click();

    assert.equal(eventB.defaultPrevented, false);
    assert.equal(buttonB.ariaBusyOps, 0);
    assert.equal(buttonBLibraryCalls, 1, "再発火を待たず同期でライブラリハンドラーへ到達");
    assert.equal(loadCalls, 1);

    // ready 後は buttonB の intent でも余計な処理は走らない
    buttonB.dispatchEvent(new Event("focus"));
    assert.equal(appended.length, 1);
  });

  test("main.js は通貨 API の完了を待たずに initializeApp 先頭で Zap ハンドラーを登録している", () => {
    const mainSource = fs.readFileSync(new URL("../main.js", import.meta.url), "utf8");
    const initIndex = mainSource.indexOf("async function initializeApp()");
    const loadCurrenciesIndex = mainSource.indexOf("await currencyManager.loadCurrencies()", initIndex);
    const setupZapIndex = mainSource.indexOf("setupLazyLoadedZapHandlers()", initIndex);

    assert.notEqual(initIndex, -1);
    assert.notEqual(loadCurrenciesIndex, -1);
    assert.notEqual(setupZapIndex, -1);
    assert.ok(setupZapIndex < loadCurrenciesIndex, "通貨データ取得前に Zap ハンドラーを登録すること");
  });
});
