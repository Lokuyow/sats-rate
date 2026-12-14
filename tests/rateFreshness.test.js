// レート鮮度判定・自動更新タイマー・手動更新の単体・統合テスト（Issue #98）
// 実行: npm test

import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_UPDATE_STORAGE_KEY,
  MIN_UPDATE_ANIMATION_MS,
  RATE_FRESHNESS_THRESHOLD_SECONDS,
  RATE_RETRY_DELAY_MS,
  applyFreshnessClass,
  createRateUpdateController,
  getElapsedSeconds,
  getRemainingFreshMs,
  hasExternalCurrencies,
  isRateOutdated,
  isValidTimestamp,
  loadAutoUpdateEnabled,
  saveAutoUpdateEnabled,
} from "../assets/js/rateFreshness.js";
import { CurrencyManager } from "../assets/js/currencyManager.js";

function createFakeClassList(initialClasses = []) {
  const set = new Set(initialClasses);
  return {
    add(...tokens) {
      tokens.forEach((token) => set.add(token));
    },
    remove(...tokens) {
      tokens.forEach((token) => set.delete(token));
    },
    contains(token) {
      return set.has(token);
    },
    toArray() {
      return Array.from(set);
    },
  };
}

function createFakeElement(id, { withSvg = false } = {}) {
  const svg = withSvg
    ? {
        classList: createFakeClassList(),
      }
    : null;
  return {
    id,
    classList: createFakeClassList(),
    style: { visibility: "hidden" },
    querySelector(selector) {
      return selector === "svg" ? svg : null;
    },
    svg,
  };
}

function createFakeStorage(initialEntries = {}) {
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
    clear() {
      store.clear();
    },
  };
}

function createFakeClock(initialMs = 1_700_000_000_000) {
  let currentMs = initialMs;
  let nextTimerId = 1;
  const timers = new Map();

  function setTimeoutFn(fn, delay = 0) {
    const id = nextTimerId++;
    timers.set(id, {
      id,
      fn,
      delay,
      runAt: currentMs + Math.max(0, delay),
    });
    return id;
  }

  function clearTimeoutFn(id) {
    timers.delete(id);
  }

  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  }

  async function advanceBy(ms) {
    const targetMs = currentMs + ms;
    while (true) {
      let nextTask = null;
      for (const task of timers.values()) {
        if (task.runAt <= targetMs && (!nextTask || task.runAt < nextTask.runAt || (task.runAt === nextTask.runAt && task.id < nextTask.id))) {
          nextTask = task;
        }
      }
      if (!nextTask) {
        break;
      }
      timers.delete(nextTask.id);
      currentMs = nextTask.runAt;
      nextTask.fn();
      await flushMicrotasks();
    }
    currentMs = targetMs;
    await flushMicrotasks();
  }

  return {
    now: () => currentMs,
    setNow: (ms) => {
      currentMs = ms;
    },
    setTimeoutFn,
    clearTimeoutFn,
    advanceBy,
    flushMicrotasks,
    getPendingTimers: () => Array.from(timers.values()).sort((a, b) => a.runAt - b.runAt || a.id - b.id),
  };
}

function createTestHarness({
  initialNowSec = 1_700_001_000,
  initialTimestampSec = 1_700_001_000,
  selectedCurrencies = ["sats", "btc", "jpy", "usd"],
  autoUpdateEnabled = true,
  hidden = false,
  fetchImpl,
  onAfterRatesUpdated = null,
} = {}) {
  const clock = createFakeClock(initialNowSec * 1000);
  const updatePricesElement = createFakeElement("update-prices", { withSvg: true });
  const lastUpdatedElement = createFakeElement("last-updated");
  let lastUpdatedTimestamp = initialTimestampSec;
  let currentCurrencies = [...selectedCurrencies];
  let currentAutoUpdate = autoUpdateEnabled;
  let isHidden = hidden;

  const controller = createRateUpdateController({
    getLastUpdatedTimestamp: () => lastUpdatedTimestamp,
    getSelectedCurrencies: () => currentCurrencies,
    getUpdatePricesElement: () => updatePricesElement,
    getLastUpdatedElement: () => lastUpdatedElement,
    isDocumentHidden: () => isHidden,
    isAutoUpdateEnabled: () => currentAutoUpdate,
    fetchCurrencyData: () =>
      fetchImpl({
        clock,
        setLastUpdatedTimestamp: (ts) => {
          lastUpdatedTimestamp = ts;
        },
        getLastUpdatedTimestamp: () => lastUpdatedTimestamp,
      }),
    onAfterRatesUpdated,
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });

  return {
    clock,
    controller,
    updatePricesElement,
    lastUpdatedElement,
    getLastUpdatedTimestamp: () => lastUpdatedTimestamp,
    setLastUpdatedTimestamp: (ts) => {
      lastUpdatedTimestamp = ts;
    },
    setSelectedCurrencies: (currencies) => {
      currentCurrencies = [...currencies];
    },
    setAutoUpdateEnabled: (enabled) => {
      currentAutoUpdate = enabled;
    },
    setDocumentHidden: (nextHidden) => {
      isHidden = nextHidden;
    },
  };
}

describe("rateFreshness pure helpers", () => {
  test("609秒は最新、610秒・611秒は期限切れ（境界条件の統一）", () => {
    const baseSec = 1_700_000_000;
    assert.equal(RATE_FRESHNESS_THRESHOLD_SECONDS, 610);

    assert.equal(getElapsedSeconds(baseSec, (baseSec + 609) * 1000), 609);
    assert.equal(isRateOutdated(baseSec, (baseSec + 609) * 1000), false);
    assert.equal(getRemainingFreshMs(baseSec, (baseSec + 609) * 1000), 2000);

    assert.equal(getElapsedSeconds(baseSec, (baseSec + 610) * 1000), 610);
    assert.equal(isRateOutdated(baseSec, (baseSec + 610) * 1000), true);
    assert.equal(getRemainingFreshMs(baseSec, (baseSec + 610) * 1000), 0);

    assert.equal(getElapsedSeconds(baseSec, (baseSec + 611) * 1000), 611);
    assert.equal(isRateOutdated(baseSec, (baseSec + 611) * 1000), true);
    assert.equal(getRemainingFreshMs(baseSec, (baseSec + 611) * 1000), 0);
  });

  test("端末時計がサーバー時刻より遅れている場合は経過秒数を0にクランプする（Issue #49維持）", () => {
    const serverSec = 1_700_001_000;
    const skewedClientMs = (serverSec - 3600) * 1000;

    assert.equal(getElapsedSeconds(serverSec, skewedClientMs), 0);
    assert.equal(isRateOutdated(serverSec, skewedClientMs), false);
    assert.equal(getRemainingFreshMs(serverSec, skewedClientMs), 611_000);
  });

  test("null / undefined / NaN / Infinity のタイムスタンプを明示的に未設定・期限切れ扱いとする", () => {
    const nowMs = 1_700_000_000_000;
    for (const invalid of [null, undefined, NaN, Infinity, -Infinity, "1700000000"]) {
      assert.equal(isValidTimestamp(invalid), false);
      assert.equal(getElapsedSeconds(invalid, nowMs), null);
      assert.equal(isRateOutdated(invalid, nowMs), true);
      assert.equal(getRemainingFreshMs(invalid, nowMs), 0);
    }
    assert.equal(isValidTimestamp(0), true);
    assert.equal(isValidTimestamp(1_700_000_000), true);
  });

  test("hasExternalCurrencies は sats / btc 以外の通貨の有無を正しく判定する", () => {
    assert.equal(hasExternalCurrencies(["sats", "btc"]), false);
    assert.equal(hasExternalCurrencies(["sats"]), false);
    assert.equal(hasExternalCurrencies([]), false);
    assert.equal(hasExternalCurrencies(null), false);
    assert.equal(hasExternalCurrencies(["sats", "btc", "jpy"]), true);
    assert.equal(hasExternalCurrencies(["usd"]), true);
  });

  test("applyFreshnessClass はクラスと可視状態のみを純粋に更新し、null要素でも安全", () => {
    applyFreshnessClass(null, true);

    const el = createFakeElement("update-prices");
    el.classList.add("updating");

    applyFreshnessClass(el, true);
    assert.equal(el.classList.contains("outdated"), true);
    assert.equal(el.classList.contains("recent"), false);
    assert.equal(el.classList.contains("updating"), true);
    assert.equal(el.style.visibility, "visible");

    applyFreshnessClass(el, false);
    assert.equal(el.classList.contains("outdated"), false);
    assert.equal(el.classList.contains("recent"), true);
    assert.equal(el.classList.contains("updating"), true);
    assert.equal(el.style.visibility, "visible");
  });
});

describe("CurrencyManager freshness alignment", () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalLocalStorage = globalThis.localStorage;
  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  const originalInstance = CurrencyManager.instance;

  afterEach(() => {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.localStorage = originalLocalStorage;
    globalThis.fetch = originalFetch;
    Date.now = originalDateNow;
    CurrencyManager.instance = originalInstance;
  });

  test("isDataOutdated は 609s=false, 610s=true, 611s=true, 時計遅れ=false, null/undefined=true", () => {
    CurrencyManager.instance = undefined;
    const manager = new CurrencyManager();
    const baseSec = 1_700_000_000;

    Date.now = () => (baseSec + 609) * 1000;
    assert.equal(manager.isDataOutdated(baseSec), false);

    Date.now = () => (baseSec + 610) * 1000;
    assert.equal(manager.isDataOutdated(baseSec), true);

    Date.now = () => (baseSec + 611) * 1000;
    assert.equal(manager.isDataOutdated(baseSec), true);

    Date.now = () => (baseSec - 120) * 1000;
    assert.equal(manager.isDataOutdated(baseSec), false);

    Date.now = () => (baseSec + 10) * 1000;
    assert.equal(manager.isDataOutdated(null), true);
    assert.equal(manager.isDataOutdated(undefined), true);
  });

  test("fetchCurrencyData はちょうど610秒境界で空振りスキップせずAPI取得し、各ステータスを返す", async () => {
    CurrencyManager.instance = undefined;
    const manager = new CurrencyManager();
    const storage = createFakeStorage();
    globalThis.localStorage = storage;
    const notificationElement = {
      innerHTML: "",
      style: {},
      classList: createFakeClassList(),
      appendChild() {},
    };
    globalThis.document = {
      getElementById(id) {
        return id === "notification" ? notificationElement : null;
      },
      createElement() {
        return {
          type: "",
          className: "",
          textContent: "",
          setAttribute() {},
          addEventListener() {},
        };
      },
    };
    globalThis.window = {
      localStorage: storage,
      vanilla_i18n_instance: { translate: (key) => key },
    };

    const cachedSec = 1_700_000_000;
    storage.setItem(
      "currencyRatesLS",
      JSON.stringify({ jpy: 10000000, last_updated_at: cachedSec })
    );

    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      return {
        ok: true,
        async json() {
          return { bitcoin: { jpy: 10500000, last_updated_at: cachedSec + 610 } };
        },
      };
    };

    // 609秒: キャッシュヒット
    Date.now = () => (cachedSec + 609) * 1000;
    const cacheHitResult = await manager.fetchCurrencyData(["sats", "jpy"]);
    assert.deepEqual(cacheHitResult, { status: "cache-hit" });
    assert.equal(fetchCount, 0);

    // ちょうど610秒: APIリクエストが実行され "fetched" が返る
    Date.now = () => (cachedSec + 610) * 1000;
    const fetchedResult = await manager.fetchCurrencyData(["sats", "jpy"]);
    assert.deepEqual(fetchedResult, { status: "fetched" });
    assert.equal(fetchCount, 1);

    // sats / btc のみ: skipped-no-external
    const skippedResult = await manager.fetchCurrencyData(["sats", "btc"]);
    assert.deepEqual(skippedResult, { status: "skipped-no-external" });
    assert.equal(fetchCount, 1);

    // API失敗時: reject せず { status: "error" } を返す
    globalThis.fetch = async () => {
      throw new Error("network down");
    };
    storage.setItem(
      "currencyRatesLS",
      JSON.stringify({ jpy: 10500000, last_updated_at: cachedSec + 610 })
    );
    Date.now = () => (cachedSec + 1220) * 1000;
    const errorResult = await manager.fetchCurrencyData(["sats", "jpy"]);
    assert.equal(errorResult.status, "error");
    assert.ok(errorResult.error instanceof Error);
  });
});

describe("createRateUpdateController multi-cycle timer & state transitions", () => {
  test("自動更新ON: 1回目のタイマー更新後も再スケジュールされ、2回目・3回目へと連続動作する", async () => {
    const baseSec = 1_700_000_000;
    let fetchCount = 0;
    let afterUpdateCount = 0;

    const harness = createTestHarness({
      initialNowSec: baseSec,
      initialTimestampSec: baseSec,
      autoUpdateEnabled: true,
      onAfterRatesUpdated: () => {
        afterUpdateCount += 1;
      },
      fetchImpl: async ({ clock, setLastUpdatedTimestamp }) => {
        fetchCount += 1;
        setLastUpdatedTimestamp(Math.floor(clock.now() / 1000));
        return { status: "fetched" };
      },
    });

    harness.controller.checkAndUpdateElements();
    assert.equal(harness.updatePricesElement.classList.contains("recent"), true);
    assert.equal(harness.clock.getPendingTimers().length, 1);
    assert.equal(harness.clock.getPendingTimers()[0].delay, 611_000);

    // 1回目のタイマー発火（611秒後 = 610秒+1秒バッファ）
    await harness.clock.advanceBy(611_000);
    // 最低アニメーション800ms経過後に完了し、次のタイマーが再スケジュールされる
    await harness.clock.advanceBy(MIN_UPDATE_ANIMATION_MS);

    assert.equal(fetchCount, 1);
    assert.equal(afterUpdateCount, 1);
    assert.equal(harness.controller.isUpdating(), false);
    assert.equal(harness.updatePricesElement.classList.contains("recent"), true);
    assert.equal(harness.lastUpdatedElement.classList.contains("recent"), true);
    assert.equal(harness.clock.getPendingTimers().length, 1);

    // 2回目のタイマー発火まで進める
    const nextDelay = harness.clock.getPendingTimers()[0].delay;
    await harness.clock.advanceBy(nextDelay);
    await harness.clock.advanceBy(MIN_UPDATE_ANIMATION_MS);

    assert.equal(fetchCount, 2);
    assert.equal(afterUpdateCount, 2);
    assert.equal(harness.updatePricesElement.classList.contains("recent"), true);
    assert.equal(harness.clock.getPendingTimers().length, 1);
  });

  test("自動更新OFF: タイマー満了で outdated になり、手動更新成功後に recent + 次回タイマーが再スケジュールされる", async () => {
    const baseSec = 1_700_000_000;
    let fetchCount = 0;

    const harness = createTestHarness({
      initialNowSec: baseSec,
      initialTimestampSec: baseSec,
      autoUpdateEnabled: false,
      fetchImpl: async ({ clock, setLastUpdatedTimestamp }) => {
        fetchCount += 1;
        setLastUpdatedTimestamp(Math.floor(clock.now() / 1000));
        return { status: "fetched" };
      },
    });

    harness.controller.checkAndUpdateElements();
    assert.equal(harness.updatePricesElement.classList.contains("recent"), true);
    assert.equal(harness.clock.getPendingTimers().length, 1);

    // 611秒経過 -> 自動更新は走らず .outdated へ遷移
    await harness.clock.advanceBy(611_000);
    assert.equal(fetchCount, 0);
    assert.equal(harness.updatePricesElement.classList.contains("outdated"), true);
    assert.equal(harness.lastUpdatedElement.classList.contains("outdated"), true);
    assert.equal(harness.clock.getPendingTimers().length, 0);

    // 手動クリック実行
    const manualPromise = harness.controller.updateElementsBasedOnTimestamp();
    await harness.clock.advanceBy(MIN_UPDATE_ANIMATION_MS);
    await manualPromise;

    assert.equal(fetchCount, 1);
    assert.equal(harness.updatePricesElement.classList.contains("recent"), true);
    assert.equal(harness.lastUpdatedElement.classList.contains("recent"), true);
    assert.equal(harness.clock.getPendingTimers().length, 1);

    // 次のタイマー満了で再び .outdated へ戻る
    const nextDelay = harness.clock.getPendingTimers()[0].delay;
    await harness.clock.advanceBy(nextDelay);
    assert.equal(fetchCount, 1);
    assert.equal(harness.updatePricesElement.classList.contains("outdated"), true);
  });

  test("ちょうど610秒境界での CurrencyManager 統合: 空振りせず更新完了して recent + 再スケジュールになる", async () => {
    const originalWindow = globalThis.window;
    const originalLocalStorage = globalThis.localStorage;
    const originalFetch = globalThis.fetch;
    const originalDateNow = Date.now;
    const originalInstance = CurrencyManager.instance;

    try {
      CurrencyManager.instance = undefined;
      const manager = new CurrencyManager();
      const storage = createFakeStorage();
      globalThis.localStorage = storage;
      globalThis.window = { localStorage: storage };

      const baseSec = 1_700_000_000;
      storage.setItem(
        "currencyRatesLS",
        JSON.stringify({ jpy: 10000000, last_updated_at: baseSec })
      );

      let lastUpdatedTimestamp = baseSec;
      const clock = createFakeClock((baseSec + 610) * 1000);
      Date.now = clock.now;

      let apiCalls = 0;
      globalThis.fetch = async () => {
        apiCalls += 1;
        return {
          ok: true,
          async json() {
            return { bitcoin: { jpy: 10200000, last_updated_at: baseSec + 610 } };
          },
        };
      };
      manager.setRatesUpdateCallback((rates) => {
        lastUpdatedTimestamp = rates.last_updated_at;
      });

      const updatePricesElement = createFakeElement("update-prices", { withSvg: true });
      const lastUpdatedElement = createFakeElement("last-updated");

      const controller = createRateUpdateController({
        getLastUpdatedTimestamp: () => lastUpdatedTimestamp,
        getSelectedCurrencies: () => ["sats", "jpy"],
        getUpdatePricesElement: () => updatePricesElement,
        getLastUpdatedElement: () => lastUpdatedElement,
        isDocumentHidden: () => false,
        isAutoUpdateEnabled: () => false,
        fetchCurrencyData: () => manager.fetchCurrencyData(["sats", "jpy"]),
        now: clock.now,
        setTimeoutFn: clock.setTimeoutFn,
        clearTimeoutFn: clock.clearTimeoutFn,
      });

      controller.checkAndUpdateElements();
      assert.equal(updatePricesElement.classList.contains("outdated"), true);

      const updatePromise = controller.updateElementsBasedOnTimestamp();
      await clock.advanceBy(MIN_UPDATE_ANIMATION_MS);
      await updatePromise;

      assert.equal(apiCalls, 1);
      assert.equal(updatePricesElement.classList.contains("recent"), true);
      assert.equal(controller.hasScheduledTimer(), true);
    } finally {
      globalThis.window = originalWindow;
      globalThis.localStorage = originalLocalStorage;
      globalThis.fetch = originalFetch;
      Date.now = originalDateNow;
      CurrencyManager.instance = originalInstance;
    }
  });
});

describe("error handling, stale data, null timestamps, and re-entrancy", () => {
  test("API失敗（status: error）および例外時: 800ms待機・クリーンアップ・outdated維持・無限ループせず再試行タイマー予約", async () => {
    const baseSec = 1_700_000_000;
    let mode = "error-result";
    let calls = 0;

    const harness = createTestHarness({
      initialNowSec: baseSec + 700,
      initialTimestampSec: baseSec,
      autoUpdateEnabled: true,
      fetchImpl: async () => {
        calls += 1;
        if (mode === "throw") {
          throw new Error("boom");
        }
        return { status: "error", error: new Error("fetch failed") };
      },
    });

    // status: "error" のケース
    const p1 = harness.controller.updateElementsBasedOnTimestamp();
    assert.equal(harness.updatePricesElement.classList.contains("updating"), true);
    assert.equal(harness.updatePricesElement.svg.classList.contains("rotated"), true);

    await harness.clock.advanceBy(799);
    assert.equal(harness.controller.isUpdating(), true);

    await harness.clock.advanceBy(1);
    await p1;

    assert.equal(calls, 1);
    assert.equal(harness.controller.isUpdating(), false);
    assert.equal(harness.updatePricesElement.classList.contains("updating"), false);
    assert.equal(harness.updatePricesElement.svg.classList.contains("rotated"), false);
    assert.equal(harness.updatePricesElement.classList.contains("outdated"), true);
    assert.equal(harness.lastUpdatedElement.classList.contains("outdated"), true);
    // 即座に再呼び出しループせず、RATE_RETRY_DELAY_MS 後にリトライ予約される
    assert.equal(harness.clock.getPendingTimers().length, 1);
    assert.equal(harness.clock.getPendingTimers()[0].delay, RATE_RETRY_DELAY_MS);

    // 例外がスローされるケース
    mode = "throw";
    const p2 = harness.controller.updateElementsBasedOnTimestamp();
    await harness.clock.advanceBy(MIN_UPDATE_ANIMATION_MS);
    await p2;

    assert.equal(calls, 2);
    assert.equal(harness.controller.isUpdating(), false);
    assert.equal(harness.updatePricesElement.classList.contains("outdated"), true);
    assert.equal(harness.clock.getPendingTimers().length, 1);
    assert.equal(harness.clock.getPendingTimers()[0].delay, RATE_RETRY_DELAY_MS);
  });

  test("200 OK でも CoinGecko が古いタイムスタンプを返した場合: outdated維持・無限ループせず再試行予約", async () => {
    const baseSec = 1_700_000_000;
    let calls = 0;

    const harness = createTestHarness({
      initialNowSec: baseSec + 700,
      initialTimestampSec: baseSec,
      autoUpdateEnabled: true,
      fetchImpl: async () => {
        calls += 1;
        // タイムスタンプが更新されない（古いまま）
        return { status: "fetched" };
      },
    });

    const promise = harness.controller.updateElementsBasedOnTimestamp();
    await harness.clock.advanceBy(MIN_UPDATE_ANIMATION_MS);
    await promise;

    assert.equal(calls, 1);
    assert.equal(harness.updatePricesElement.classList.contains("outdated"), true);
    assert.equal(harness.clock.getPendingTimers().length, 1);
    assert.equal(harness.clock.getPendingTimers()[0].delay, RATE_RETRY_DELAY_MS);
  });

  test("起動時・オンライン復帰時の失敗（allowAutoUpdate: false）: 直ちに再取得せず次回タイマーのみ予約する", async () => {
    const baseSec = 1_700_000_000;
    let calls = 0;

    const harness = createTestHarness({
      initialNowSec: baseSec + 700,
      initialTimestampSec: baseSec,
      autoUpdateEnabled: true,
      fetchImpl: async () => {
        calls += 1;
        return { status: "fetched" };
      },
    });

    harness.controller.checkAndUpdateElements({ allowAutoUpdate: false });
    await harness.clock.flushMicrotasks();

    assert.equal(calls, 0);
    assert.equal(harness.updatePricesElement.classList.contains("outdated"), true);
    assert.equal(harness.clock.getPendingTimers().length, 1);
    assert.equal(harness.clock.getPendingTimers()[0].delay, RATE_RETRY_DELAY_MS);
  });

  test("sats / btc のみ表示時はタイムスタンプに関わらず recent・タイマーなし・クリックでも取得しない", async () => {
    let calls = 0;
    const harness = createTestHarness({
      initialNowSec: 1_700_001_000,
      initialTimestampSec: null,
      selectedCurrencies: ["sats", "btc"],
      autoUpdateEnabled: true,
      fetchImpl: async () => {
        calls += 1;
        return { status: "fetched" };
      },
    });

    harness.controller.checkAndUpdateElements();
    assert.equal(harness.updatePricesElement.classList.contains("recent"), true);
    assert.equal(harness.lastUpdatedElement.classList.contains("recent"), true);
    assert.equal(harness.controller.hasScheduledTimer(), false);

    // 古いタイムスタンプがあっても sats / btc のみなら取得しない
    harness.setLastUpdatedTimestamp(1_700_000_000);
    harness.controller.checkAndUpdateElements();
    await harness.controller.updateElementsBasedOnTimestamp();
    assert.equal(calls, 0);
    assert.equal(harness.updatePricesElement.classList.contains("recent"), true);
    assert.equal(harness.controller.hasScheduledTimer(), false);
  });

  test("法定通貨表示かつ lastUpdatedTimestamp === null: outdated かつ自動再取得ループなし、手動クリックで取得可能", async () => {
    let calls = 0;
    let shouldSucceed = false;

    const harness = createTestHarness({
      initialNowSec: 1_700_001_000,
      initialTimestampSec: null,
      selectedCurrencies: ["sats", "jpy"],
      autoUpdateEnabled: true,
      fetchImpl: async ({ clock, setLastUpdatedTimestamp }) => {
        calls += 1;
        if (!shouldSucceed) {
          return { status: "error", error: new Error("still offline") };
        }
        setLastUpdatedTimestamp(Math.floor(clock.now() / 1000));
        return { status: "fetched" };
      },
    });

    // checkAndUpdateElements でも auto trigger でも取得しない
    harness.controller.checkAndUpdateElements();
    await harness.controller.updateElementsBasedOnTimestamp({ trigger: "auto" });
    assert.equal(calls, 0);
    assert.equal(harness.updatePricesElement.classList.contains("outdated"), true);
    assert.equal(harness.controller.hasScheduledTimer(), false);

    // 手動クリック（失敗時）: 試行はされるが auto-retry タイマーは張らない
    const pFail = harness.controller.updateElementsBasedOnTimestamp();
    await harness.clock.advanceBy(MIN_UPDATE_ANIMATION_MS);
    await pFail;
    assert.equal(calls, 1);
    assert.equal(harness.updatePricesElement.classList.contains("outdated"), true);
    assert.equal(harness.controller.hasScheduledTimer(), false);

    // 手動クリック（成功時）: recent に遷移しタイマーがスケジュールされる
    shouldSucceed = true;
    const pOk = harness.controller.updateElementsBasedOnTimestamp();
    await harness.clock.advanceBy(MIN_UPDATE_ANIMATION_MS);
    await pOk;
    assert.equal(calls, 2);
    assert.equal(harness.updatePricesElement.classList.contains("recent"), true);
    assert.equal(harness.controller.hasScheduledTimer(), true);
  });

  test("再入ガード: 更新中に5回連打しても fetch と再計算は1回のみで、途中の checkAndUpdateElements も無視される", async () => {
    const baseSec = 1_700_000_000;
    let fetchCalls = 0;
    let afterCalls = 0;
    let resolveFetch;

    const harness = createTestHarness({
      initialNowSec: baseSec + 700,
      initialTimestampSec: baseSec,
      autoUpdateEnabled: false,
      onAfterRatesUpdated: () => {
        afterCalls += 1;
      },
      fetchImpl: ({ clock, setLastUpdatedTimestamp }) => {
        fetchCalls += 1;
        return new Promise((resolve) => {
          resolveFetch = () => {
            setLastUpdatedTimestamp(Math.floor(clock.now() / 1000));
            resolve({ status: "fetched" });
          };
        });
      },
    });

    const promises = Array.from({ length: 5 }, () => harness.controller.updateElementsBasedOnTimestamp());
    for (const p of promises) {
      assert.equal(p, promises[0]);
    }
    assert.equal(fetchCalls, 1);
    assert.equal(harness.updatePricesElement.classList.contains("updating"), true);

    // 更新中の checkAndUpdateElements で重複開始したり .updating が消えたりしない
    harness.controller.checkAndUpdateElements();
    assert.equal(fetchCalls, 1);
    assert.equal(harness.updatePricesElement.classList.contains("updating"), true);

    resolveFetch();
    await harness.clock.advanceBy(MIN_UPDATE_ANIMATION_MS);
    await Promise.all(promises);

    assert.equal(fetchCalls, 1);
    assert.equal(afterCalls, 1);
    assert.equal(harness.updatePricesElement.classList.contains("updating"), false);
    assert.equal(harness.updatePricesElement.classList.contains("recent"), true);
  });
});

describe("preserved constraints (Issue #49, visibility, 800ms animation, localStorage)", () => {
  test("制約1: 端末時計が遅れている場合、タイマー残時間は最大 611,000ms にクランプされる", () => {
    const serverSec = 1_700_005_000;
    const harness = createTestHarness({
      initialNowSec: serverSec - 10_000,
      initialTimestampSec: serverSec,
      fetchImpl: async () => ({ status: "fetched" }),
    });

    harness.controller.checkAndUpdateElements();
    assert.equal(harness.clock.getPendingTimers().length, 1);
    assert.equal(harness.clock.getPendingTimers()[0].delay, 611_000);
  });

  test("制約2: document.hidden 時はタイマーを停止し、再表示時に再チェックし、更新中に非表示になったらタイマーを張らない", async () => {
    const baseSec = 1_700_000_000;
    let fetchCalls = 0;

    const harness = createTestHarness({
      initialNowSec: baseSec,
      initialTimestampSec: baseSec,
      autoUpdateEnabled: true,
      hidden: false,
      fetchImpl: async ({ clock, setLastUpdatedTimestamp }) => {
        fetchCalls += 1;
        setLastUpdatedTimestamp(Math.floor(clock.now() / 1000));
        return { status: "fetched" };
      },
    });

    harness.controller.checkAndUpdateElements();
    assert.equal(harness.controller.hasScheduledTimer(), true);

    // 非表示になるとタイマーをクリア
    harness.setDocumentHidden(true);
    harness.controller.handleVisibilityChange();
    assert.equal(harness.controller.hasScheduledTimer(), false);

    // 非表示のまま時間が過ぎて再表示 -> 即座に再チェックされ自動更新が走る
    harness.clock.setNow((baseSec + 700) * 1000);
    harness.setDocumentHidden(false);
    harness.controller.handleVisibilityChange();
    await harness.clock.advanceBy(MIN_UPDATE_ANIMATION_MS);
    assert.equal(fetchCalls, 1);
    assert.equal(harness.controller.hasScheduledTimer(), true);

    // 更新中に非表示になった場合、完了後にタイマーを張らない
    harness.clock.setNow((baseSec + 2000) * 1000);
    const updatePromise = harness.controller.updateElementsBasedOnTimestamp();
    harness.setDocumentHidden(true);
    harness.controller.handleVisibilityChange();
    await harness.clock.advanceBy(MIN_UPDATE_ANIMATION_MS);
    await updatePromise;
    assert.equal(fetchCalls, 2);
    assert.equal(harness.controller.hasScheduledTimer(), false);
  });

  test("制約3: 高速応答時は最低800msアニメーションを維持し、800ms以上かかった場合は余分に待たない", async () => {
    const baseSec = 1_700_000_000;
    let fetchDelayMs = 50;

    const harness = createTestHarness({
      initialNowSec: baseSec + 700,
      initialTimestampSec: baseSec,
      autoUpdateEnabled: false,
      fetchImpl: ({ clock, setLastUpdatedTimestamp }) =>
        new Promise((resolve) => {
          clock.setTimeoutFn(() => {
            setLastUpdatedTimestamp(Math.floor(clock.now() / 1000));
            resolve({ status: "fetched" });
          }, fetchDelayMs);
        }),
    });

    // 50ms で返っても合計 800ms まで回転を維持する
    const startFast = harness.clock.now();
    const fastPromise = harness.controller.updateElementsBasedOnTimestamp();
    await harness.clock.advanceBy(799);
    assert.equal(harness.controller.isUpdating(), true);
    assert.equal(harness.updatePricesElement.svg.classList.contains("rotated"), true);
    await harness.clock.advanceBy(1);
    await fastPromise;
    assert.equal(harness.clock.now() - startFast, 800);
    assert.equal(harness.updatePricesElement.svg.classList.contains("rotated"), false);

    // 1000ms かかった場合は追加待機なしで完了する
    harness.clock.setNow((baseSec + 3000) * 1000);
    fetchDelayMs = 1000;
    const startSlow = harness.clock.now();
    const slowPromise = harness.controller.updateElementsBasedOnTimestamp();
    await harness.clock.advanceBy(1000);
    await slowPromise;
    assert.equal(harness.clock.now() - startSlow, 1000);
    assert.equal(harness.controller.isUpdating(), false);
  });

  test("制約4: autoUpdateEnabledLS の初期値 true と永続化、およびトグルON切替時の即時更新", async () => {
    const storage = createFakeStorage();

    // 未設定時は true
    assert.equal(loadAutoUpdateEnabled(() => true), true);
    // 非booleanが返った場合も true にフォールバック
    assert.equal(loadAutoUpdateEnabled(() => "invalid"), true);
    assert.equal(loadAutoUpdateEnabled(() => false), false);

    assert.equal(saveAutoUpdateEnabled(false, storage), false);
    assert.equal(storage.getItem(AUTO_UPDATE_STORAGE_KEY), "false");

    assert.equal(saveAutoUpdateEnabled(true, storage), true);
    assert.equal(storage.getItem(AUTO_UPDATE_STORAGE_KEY), "true");

    // トグルを false -> true に戻したとき、すでに outdated なら checkAndUpdateElements で更新が始まる
    const baseSec = 1_700_000_000;
    let calls = 0;
    const harness = createTestHarness({
      initialNowSec: baseSec + 700,
      initialTimestampSec: baseSec,
      autoUpdateEnabled: false,
      fetchImpl: async ({ clock, setLastUpdatedTimestamp }) => {
        calls += 1;
        setLastUpdatedTimestamp(Math.floor(clock.now() / 1000));
        return { status: "fetched" };
      },
    });

    harness.controller.checkAndUpdateElements();
    assert.equal(calls, 0);
    assert.equal(harness.updatePricesElement.classList.contains("outdated"), true);

    harness.setAutoUpdateEnabled(saveAutoUpdateEnabled(true, storage));
    harness.controller.checkAndUpdateElements();
    await harness.clock.advanceBy(MIN_UPDATE_ANIMATION_MS);

    assert.equal(calls, 1);
    assert.equal(harness.updatePricesElement.classList.contains("recent"), true);
    assert.equal(harness.controller.hasScheduledTimer(), true);
  });
});
