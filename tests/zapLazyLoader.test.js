// assets/js/zapLazyLoader.js の単体テスト（Issue #95）
// 実行: npm test （Node 標準の node --test を使用、追加の依存なし）
//
// DOM は使わず、Node 組み込みの EventTarget / Event で最小限のボタンと document を模擬する。

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  createExternalScriptLoader,
  createZapReadyFunctions,
  redispatchDeferredButtonClick,
  setupLazyLoadedZapButton,
} from "../assets/js/zapLazyLoader.js";

// ---- テスト用ヘルパー ----

class FakeButton extends EventTarget {
  constructor() {
    super();
    this.attributes = new Map();
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  click() {
    const event = new Event("click", { cancelable: true });
    this.dispatchEvent(event);
    return event;
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ライブラリ本体のクリックハンドラー（遅延読み込み後に登録される想定）を記録する
function attachLibraryHandler(button) {
  const calls = [];
  button.addEventListener("click", (event) => calls.push(event));
  return calls;
}

function setupButton({ ensureReady, button = new FakeButton() } = {}) {
  const redispatched = [];
  const errors = [];
  setupLazyLoadedZapButton(button, ensureReady, {
    // 実際は setTimeout(0) で click() するが、テストでは同期で再発火させて順序を確定させる
    redispatch: (target) => {
      redispatched.push(target);
      target.click();
    },
    onError: (error) => errors.push(error),
  });
  return { button, redispatched, errors };
}

function createFakeDocument() {
  const scripts = [];
  const doc = {
    head: {
      appendChild(script) {
        scripts.push(script);
      },
    },
    createElement(tagName) {
      assert.equal(tagName, "script");
      const script = {
        dataset: {},
        removed: false,
        remove() {
          this.removed = true;
        },
      };
      return script;
    },
  };
  return { doc, scripts };
}

// ---- setupLazyLoadedZapButton ----

describe("setupLazyLoadedZapButton", () => {
  test("button が null なら何もしない（ボタンが無いページでも落ちない）", () => {
    assert.doesNotThrow(() => setupLazyLoadedZapButton(null, async () => {}));
  });

  test("初回クリック 1 回で読み込み → 同じボタンへ再発火し、ライブラリのハンドラーが 1 回だけ呼ばれる", async () => {
    let libraryCalls;
    const { button, redispatched, errors } = setupButton({
      ensureReady: async () => {
        libraryCalls = attachLibraryHandler(button);
      },
    });

    const firstEvent = button.click();
    assert.equal(firstEvent.defaultPrevented, true, "初回クリックは横取りされる");
    await flush();

    assert.deepEqual(errors, []);
    assert.equal(redispatched.length, 1);
    assert.equal(libraryCalls.length, 1, "再発火したクリックがライブラリに届く");
  });

  test("読み込み中は aria-busy=true、成功後に解除される", async () => {
    const gate = deferred();
    const { button } = setupButton({ ensureReady: () => gate.promise });

    button.click();
    assert.equal(button.getAttribute("aria-busy"), "true");

    gate.resolve();
    await flush();
    assert.equal(button.hasAttribute("aria-busy"), false);
  });

  test("読み込み失敗時も aria-busy が解除され、エラーが通知される", async () => {
    const { button, errors, redispatched } = setupButton({
      ensureReady: async () => {
        throw new Error("network down");
      },
    });

    button.click();
    await flush();

    assert.equal(button.hasAttribute("aria-busy"), false);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].message, "network down");
    assert.equal(redispatched.length, 0, "失敗時は再発火しない");
  });

  test("失敗後の再クリックで再試行でき、成功すればライブラリに届く", async () => {
    let attempts = 0;
    let libraryCalls = [];
    const { button, errors, redispatched } = setupButton({
      ensureReady: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("temporary CDN failure");
        }
        libraryCalls = attachLibraryHandler(button);
      },
    });

    button.click();
    await flush();
    assert.equal(errors.length, 1);

    button.click();
    await flush();

    assert.equal(attempts, 2);
    assert.equal(redispatched.length, 1);
    assert.equal(libraryCalls.length, 1);
  });

  test("読み込み中の連打では ensureReady も再発火も 1 回だけ", async () => {
    const gate = deferred();
    let ensureCalls = 0;
    let libraryCalls = [];
    const { button, redispatched } = setupButton({
      ensureReady: async () => {
        ensureCalls += 1;
        await gate.promise;
        libraryCalls = attachLibraryHandler(button);
      },
    });

    const events = [button.click(), button.click(), button.click()];
    assert.ok(
      events.every((event) => event.defaultPrevented),
      "読み込み中のクリックはすべて既定動作を止める"
    );

    gate.resolve();
    await flush();

    assert.equal(ensureCalls, 1);
    assert.equal(redispatched.length, 1);
    assert.equal(libraryCalls.length, 1);
  });

  test("読み込み中のクリックは後から登録されたハンドラーにも伝播しない", async () => {
    const gate = deferred();
    const { button } = setupButton({ ensureReady: () => gate.promise });
    const leaked = attachLibraryHandler(button);

    button.click();
    button.click();
    assert.equal(leaked.length, 0);

    gate.resolve();
    await flush();
  });

  test("成功後のクリックは横取りせずライブラリにそのまま届く（ensureReady は再実行しない）", async () => {
    let ensureCalls = 0;
    let libraryCalls = [];
    const { button, redispatched } = setupButton({
      ensureReady: async () => {
        ensureCalls += 1;
        libraryCalls = attachLibraryHandler(button);
      },
    });

    button.click();
    await flush();

    const secondEvent = button.click();
    const thirdEvent = button.click();

    assert.equal(ensureCalls, 1);
    assert.equal(redispatched.length, 1);
    assert.equal(libraryCalls.length, 3);
    assert.equal(secondEvent.defaultPrevented, false);
    assert.equal(thirdEvent.defaultPrevented, false);
  });

  test("複数ボタンは独立して状態を持つ（片方の失敗がもう片方に影響しない）", async () => {
    const ok = setupButton({ ensureReady: async () => {} });
    const ng = setupButton({
      ensureReady: async () => {
        throw new Error("fail");
      },
    });

    ok.button.click();
    ng.button.click();
    await flush();

    assert.equal(ok.redispatched.length, 1);
    assert.equal(ng.redispatched.length, 0);
    assert.equal(ng.errors.length, 1);
  });

  test("既定の再発火は schedule 経由で同じボタンの click() を呼ぶ", () => {
    const button = new FakeButton();
    const scheduled = [];
    const calls = attachLibraryHandler(button);

    redispatchDeferredButtonClick(button, (callback) => scheduled.push(callback));
    assert.equal(calls.length, 0, "即時には発火しない");

    scheduled[0]();
    assert.equal(calls.length, 1);
  });
});

// ---- createExternalScriptLoader ----

describe("createExternalScriptLoader", () => {
  test("script 要素を属性付きで head に追加し、onload で resolve する", async () => {
    const { doc, scripts } = createFakeDocument();
    const load = createExternalScriptLoader(doc);

    const promise = load("https://example.com/a.js", "a");
    assert.equal(scripts.length, 1);
    assert.equal(scripts[0].src, "https://example.com/a.js");
    assert.equal(scripts[0].async, true);
    assert.equal(scripts[0].dataset.osatsExternal, "a");

    scripts[0].onload();
    await promise;
  });

  test("同じ cacheKey の同時呼び出しは同じ Promise を返し、script は 1 つだけ", () => {
    const { doc, scripts } = createFakeDocument();
    const load = createExternalScriptLoader(doc);

    const first = load("https://example.com/a.js", "a");
    const second = load("https://example.com/a.js", "a");

    assert.equal(first, second);
    assert.equal(scripts.length, 1);
    scripts[0].onload();
  });

  test("onerror で reject し、キャッシュと失敗した script を破棄して再試行できる", async () => {
    const { doc, scripts } = createFakeDocument();
    const load = createExternalScriptLoader(doc);

    const first = load("https://example.com/a.js", "a");
    scripts[0].onerror();
    await assert.rejects(first, /Failed to load script: a/);
    assert.equal(scripts[0].removed, true);

    const second = load("https://example.com/a.js", "a");
    assert.notEqual(second, first);
    assert.equal(scripts.length, 2);
    scripts[1].onload();
    await second;
  });

  test("成功後は同じ cacheKey で再読み込みしない", async () => {
    const { doc, scripts } = createFakeDocument();
    const load = createExternalScriptLoader(doc);

    const first = load("https://example.com/a.js", "a");
    scripts[0].onload();
    await first;

    await load("https://example.com/a.js", "a");
    assert.equal(scripts.length, 1);
  });
});

// ---- createZapReadyFunctions ----

function createLoaderStub(onLoad = () => {}) {
  const calls = [];
  let nextResult = null;
  const loadScript = async (url, key) => {
    calls.push({ url, key });
    if (nextResult) {
      const result = nextResult;
      nextResult = null;
      return result();
    }
    onLoad(key);
  };
  return {
    calls,
    loadScript,
    failNext(error = new Error("load failed")) {
      nextResult = () => Promise.reject(error);
    },
  };
}

describe("ensureZapButtonReady", () => {
  test("nostrZap が既にあれば読み込まない", async () => {
    const win = { nostrZap: { initTargets() {} } };
    const stub = createLoaderStub();
    const { ensureZapButtonReady } = createZapReadyFunctions({ win, loadScript: stub.loadScript });

    await ensureZapButtonReady();
    assert.equal(stub.calls.length, 0);
  });

  test("未読み込みなら nostr-zap を読み込む。initTargets は重ねて呼ばない（二重バインド防止）", async () => {
    let initTargetsCalls = 0;
    const win = {};
    const stub = createLoaderStub(() => {
      win.nostrZap = {
        initTargets() {
          initTargetsCalls += 1;
        },
      };
    });
    const { ensureZapButtonReady } = createZapReadyFunctions({ win, loadScript: stub.loadScript });

    await ensureZapButtonReady();
    assert.deepEqual(stub.calls, [{ url: "https://cdn.jsdelivr.net/npm/nostr-zap@1", key: "nostr-zap" }]);
    assert.equal(initTargetsCalls, 0, "nostr-zap は読み込み時に自動で initTargets を実行するため");
  });

  test("読み込み失敗後に再試行できる（失敗した Promise を保持しない）", async () => {
    const win = {};
    const stub = createLoaderStub(() => {
      win.nostrZap = { initTargets() {} };
    });
    const { ensureZapButtonReady } = createZapReadyFunctions({ win, loadScript: stub.loadScript });

    stub.failNext();
    await assert.rejects(ensureZapButtonReady(), /load failed/);

    await ensureZapButtonReady();
    assert.equal(stub.calls.length, 2);
    assert.ok(win.nostrZap);
  });

  test("読み込めてもグローバルが無ければ失敗扱いにし、再試行できる", async () => {
    const win = {};
    let loads = 0;
    const stub = createLoaderStub(() => {
      loads += 1;
      if (loads === 2) {
        win.nostrZap = { initTargets() {} };
      }
    });
    const { ensureZapButtonReady } = createZapReadyFunctions({ win, loadScript: stub.loadScript });

    await assert.rejects(ensureZapButtonReady(), /nostrZap did not initialize/);
    await ensureZapButtonReady();
    assert.equal(stub.calls.length, 2);
  });

  test("同時呼び出しでは読み込みは 1 回", async () => {
    const win = {};
    const stub = createLoaderStub(() => {
      win.nostrZap = { initTargets() {} };
    });
    const { ensureZapButtonReady } = createZapReadyFunctions({ win, loadScript: stub.loadScript });

    await Promise.all([ensureZapButtonReady(), ensureZapButtonReady(), ensureZapButtonReady()]);
    assert.equal(stub.calls.length, 1);
  });
});

describe("ensureZapViewReady", () => {
  test("読み込み後に initialize() を 1 回呼ぶ", async () => {
    let initializeCalls = 0;
    const win = {};
    const stub = createLoaderStub(() => {
      win.nostrZapView = {
        initialize() {
          initializeCalls += 1;
        },
      };
    });
    const { ensureZapViewReady } = createZapReadyFunctions({ win, loadScript: stub.loadScript });

    await Promise.all([ensureZapViewReady(), ensureZapViewReady()]);
    await ensureZapViewReady();

    assert.deepEqual(stub.calls, [{ url: "https://cdn.jsdelivr.net/npm/nostr-zap-view@1", key: "nostr-zap-view" }]);
    assert.equal(initializeCalls, 1);
  });

  test("initialize が無ければ nostrZapView() にフォールバックする", async () => {
    let called = 0;
    const win = {
      nostrZapView: {
        nostrZapView() {
          called += 1;
        },
      },
    };
    const stub = createLoaderStub();
    const { ensureZapViewReady } = createZapReadyFunctions({ win, loadScript: stub.loadScript });

    await ensureZapViewReady();
    assert.equal(stub.calls.length, 0, "既に存在すれば読み込まない");
    assert.equal(called, 1);
  });

  test("初期化メソッドが無ければ失敗し、再試行できる", async () => {
    const win = { nostrZapView: {} };
    const { ensureZapViewReady } = createZapReadyFunctions({ win, loadScript: async () => {} });

    await assert.rejects(ensureZapViewReady(), /does not expose an initialization method/);

    let initialized = false;
    win.nostrZapView.initialize = () => {
      initialized = true;
    };
    await ensureZapViewReady();
    assert.equal(initialized, true);
  });

  test("読み込み失敗後に再試行できる", async () => {
    const win = {};
    const stub = createLoaderStub(() => {
      win.nostrZapView = { initialize() {} };
    });
    const { ensureZapViewReady } = createZapReadyFunctions({ win, loadScript: stub.loadScript });

    stub.failNext();
    await assert.rejects(ensureZapViewReady(), /load failed/);
    await ensureZapViewReady();
    assert.equal(stub.calls.length, 2);
  });

  test("読み込めてもグローバルが無ければ失敗する", async () => {
    const { ensureZapViewReady } = createZapReadyFunctions({ win: {}, loadScript: async () => {} });
    await assert.rejects(ensureZapViewReady(), /nostrZapView did not initialize correctly/);
  });
});

// ---- 統合: ボタン + ensureZapButtonReady + スクリプトローダー ----

describe("Zap ボタン統合（初回失敗 → 再クリックで成功）", () => {
  test("ネットワーク失敗後に再クリックで script を再挿入し、モーダルを 1 回だけ開く", async () => {
    const { doc, scripts } = createFakeDocument();
    const win = {};
    const button = new FakeButton();
    const modalOpens = [];
    const { ensureZapButtonReady } = createZapReadyFunctions({
      win,
      loadScript: createExternalScriptLoader(doc),
    });
    const { errors, redispatched } = setupButton({ button, ensureReady: ensureZapButtonReady });

    // 1 回目: CDN 失敗
    button.click();
    button.click(); // 読み込み中の連打
    assert.equal(scripts.length, 1);
    scripts[0].onerror();
    await flush();
    assert.equal(errors.length, 1);
    assert.equal(button.hasAttribute("aria-busy"), false);

    // 2 回目: 成功（nostr-zap は読み込み時に自身でボタンへハンドラーを登録する）
    button.click();
    assert.equal(scripts.length, 2);
    win.nostrZap = { initTargets() {} };
    button.addEventListener("click", () => modalOpens.push("open"));
    scripts[1].onload();
    await flush();

    assert.equal(redispatched.length, 1);
    assert.deepEqual(modalOpens, ["open"]);
    assert.equal(button.hasAttribute("aria-busy"), false);
  });
});
