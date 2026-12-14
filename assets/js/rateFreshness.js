import { loadJsonFromStorage } from "./storage.js";

export const RATE_FRESHNESS_THRESHOLD_SECONDS = 610;
export const RATE_TIMER_BUFFER_MS = 1000;
export const MIN_UPDATE_ANIMATION_MS = 800;
export const RATE_RETRY_DELAY_MS = RATE_FRESHNESS_THRESHOLD_SECONDS * 1000 + RATE_TIMER_BUFFER_MS;
export const AUTO_UPDATE_STORAGE_KEY = "autoUpdateEnabledLS";

/**
 * 外部レート（CoinGecko）の取得が必要な通貨が含まれているかを判定する。
 */
export function hasExternalCurrencies(selectedCurrencies) {
  return Array.isArray(selectedCurrencies) && selectedCurrencies.some((currency) => currency !== "sats" && currency !== "btc");
}

/**
 * Unix 秒タイムスタンプが有効な有限数値かを判定する。
 */
export function isValidTimestamp(timestamp) {
  return typeof timestamp === "number" && Number.isFinite(timestamp);
}

/**
 * 最終更新時刻からの経過秒数を返す。
 * タイムスタンプが未設定・不正な場合は null を返し、端末時計がサーバー時刻より遅れている場合は 0 にクランプする。
 */
export function getElapsedSeconds(lastUpdatedTimestamp, nowMs = Date.now()) {
  if (!isValidTimestamp(lastUpdatedTimestamp)) {
    return null;
  }

  return Math.max(0, Math.floor(nowMs / 1000) - lastUpdatedTimestamp);
}

/**
 * レートが期限切れ（610秒以上経過、またはタイムスタンプ未設定・不正）かを判定する。
 */
export function isRateOutdated(lastUpdatedTimestamp, nowMs = Date.now()) {
  const elapsedSeconds = getElapsedSeconds(lastUpdatedTimestamp, nowMs);
  return elapsedSeconds === null || elapsedSeconds >= RATE_FRESHNESS_THRESHOLD_SECONDS;
}

/**
 * 次に期限切れ判定を行うまでの残りミリ秒を返す。すでに期限切れまたは未設定の場合は 0 を返す。
 */
export function getRemainingFreshMs(lastUpdatedTimestamp, nowMs = Date.now()) {
  const elapsedSeconds = getElapsedSeconds(lastUpdatedTimestamp, nowMs);
  if (elapsedSeconds === null || elapsedSeconds >= RATE_FRESHNESS_THRESHOLD_SECONDS) {
    return 0;
  }

  return (RATE_FRESHNESS_THRESHOLD_SECONDS - elapsedSeconds) * 1000 + RATE_TIMER_BUFFER_MS;
}

/**
 * 要素の鮮度クラス（outdated / recent）と可視状態のみを純粋に更新する。
 */
export function applyFreshnessClass(element, isOutdated) {
  if (!element) {
    return;
  }

  if (isOutdated) {
    element.classList.add("outdated");
    element.classList.remove("recent");
  } else {
    element.classList.remove("outdated");
    element.classList.add("recent");
  }
  element.style.visibility = "visible";
}

/**
 * localStorage から自動更新設定を読み込む。未設定または真偽値でない場合は初期値 true を返す。
 */
export function loadAutoUpdateEnabled(loadJson = loadJsonFromStorage) {
  const stored = loadJson(AUTO_UPDATE_STORAGE_KEY, true);
  return typeof stored === "boolean" ? stored : true;
}

/**
 * 自動更新設定を正規化して localStorage に永続化する。
 */
export function saveAutoUpdateEnabled(enabled, storage = globalThis.localStorage) {
  const normalized = Boolean(enabled);
  storage?.setItem?.(AUTO_UPDATE_STORAGE_KEY, JSON.stringify(normalized));
  return normalized;
}

/**
 * レート鮮度判定・自動更新タイマー・手動／自動更新の再入制御をまとめたコントローラを生成する。
 */
export function createRateUpdateController({
  getLastUpdatedTimestamp,
  getSelectedCurrencies,
  getUpdatePricesElement,
  getLastUpdatedElement,
  isDocumentHidden = () => Boolean(globalThis.document?.hidden),
  isAutoUpdateEnabled,
  fetchCurrencyData,
  onAfterRatesUpdated = null,
  now = () => Date.now(),
  setTimeoutFn = (fn, delay) => setTimeout(fn, delay),
  clearTimeoutFn = (id) => clearTimeout(id),
  minAnimationMs = MIN_UPDATE_ANIMATION_MS,
  retryDelayMs = RATE_RETRY_DELAY_MS,
}) {
  let updateTimer = null;
  let isUpdating = false;
  let inFlightUpdatePromise = null;

  function clearTimer() {
    if (updateTimer !== null) {
      clearTimeoutFn(updateTimer);
      updateTimer = null;
    }
  }

  function scheduleTimer(delayMs) {
    clearTimer();
    if (isDocumentHidden()) {
      return;
    }

    updateTimer = setTimeoutFn(() => {
      updateTimer = null;
      checkAndUpdateElements();
    }, delayMs);
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      setTimeoutFn(resolve, ms);
    });
  }

  function checkAndUpdateElements({ allowAutoUpdate = true } = {}) {
    if (isUpdating) {
      return;
    }

    const updatePricesElement = getUpdatePricesElement();
    const lastUpdatedElement = getLastUpdatedElement();
    const selectedCurrencies = getSelectedCurrencies();

    if (!hasExternalCurrencies(selectedCurrencies)) {
      clearTimer();
      applyFreshnessClass(updatePricesElement, false);
      applyFreshnessClass(lastUpdatedElement, false);
      return;
    }

    const lastUpdatedTimestamp = getLastUpdatedTimestamp();
    if (!isValidTimestamp(lastUpdatedTimestamp)) {
      clearTimer();
      applyFreshnessClass(updatePricesElement, true);
      applyFreshnessClass(lastUpdatedElement, true);
      return;
    }

    const currentNowMs = now();
    const outdated = isRateOutdated(lastUpdatedTimestamp, currentNowMs);
    applyFreshnessClass(updatePricesElement, outdated);
    applyFreshnessClass(lastUpdatedElement, outdated);
    clearTimer();

    if (!outdated) {
      scheduleTimer(getRemainingFreshMs(lastUpdatedTimestamp, currentNowMs));
      return;
    }

    if (isDocumentHidden()) {
      return;
    }

    if (allowAutoUpdate && isAutoUpdateEnabled()) {
      void updateElementsBasedOnTimestamp({ trigger: "auto" });
    } else if (!allowAutoUpdate && isAutoUpdateEnabled()) {
      scheduleTimer(retryDelayMs);
    }
  }

  function handleVisibilityChange() {
    if (isDocumentHidden()) {
      clearTimer();
      return;
    }

    checkAndUpdateElements();
  }

  function updateElementsBasedOnTimestamp({ trigger = "manual" } = {}) {
    if (isUpdating) {
      return inFlightUpdatePromise;
    }

    if (!hasExternalCurrencies(getSelectedCurrencies())) {
      return undefined;
    }

    const lastUpdatedTimestamp = getLastUpdatedTimestamp();
    const hasTimestamp = isValidTimestamp(lastUpdatedTimestamp);

    if (hasTimestamp) {
      if (!isRateOutdated(lastUpdatedTimestamp, now())) {
        return undefined;
      }
    } else if (trigger === "auto") {
      return undefined;
    }

    const updatePricesElement = getUpdatePricesElement();
    const lastUpdatedElement = getLastUpdatedElement();
    const svg = updatePricesElement?.querySelector?.("svg") ?? null;

    clearTimer();
    isUpdating = true;

    if (svg && !svg.classList.contains("rotated")) {
      svg.classList.add("rotated");
    }
    updatePricesElement?.classList.add("updating");

    const animationStartTime = now();

    const runUpdate = async () => {
      let fetchFailed = false;

      try {
        const result = await fetchCurrencyData();
        fetchFailed = result?.status === "error";
        onAfterRatesUpdated?.();
      } catch (error) {
        fetchFailed = true;
        console.error("データの更新中にエラーが発生しました:", error);
      }

      const elapsedAnimationMs = now() - animationStartTime;
      if (elapsedAnimationMs < minAnimationMs) {
        await sleep(minAnimationMs - elapsedAnimationMs);
      }

      const currentNowMs = now();
      const updatedTimestamp = getLastUpdatedTimestamp();
      const hasUpdatedTimestamp = isValidTimestamp(updatedTimestamp);
      const isStillOutdated = fetchFailed || !hasUpdatedTimestamp || isRateOutdated(updatedTimestamp, currentNowMs);

      applyFreshnessClass(updatePricesElement, isStillOutdated);
      applyFreshnessClass(lastUpdatedElement, isStillOutdated);

      if (svg) {
        svg.classList.remove("rotated");
      }
      updatePricesElement?.classList.remove("updating");
      isUpdating = false;
      inFlightUpdatePromise = null;

      if (!hasExternalCurrencies(getSelectedCurrencies()) || isDocumentHidden()) {
        clearTimer();
      } else if (!isStillOutdated && hasUpdatedTimestamp) {
        scheduleTimer(getRemainingFreshMs(updatedTimestamp, currentNowMs));
      } else if (hasUpdatedTimestamp && isAutoUpdateEnabled()) {
        scheduleTimer(retryDelayMs);
      } else {
        clearTimer();
      }
    };

    inFlightUpdatePromise = runUpdate().finally(() => {
      if (svg) {
        svg.classList.remove("rotated");
      }
      updatePricesElement?.classList.remove("updating");
      isUpdating = false;
      inFlightUpdatePromise = null;
    });

    return inFlightUpdatePromise;
  }

  return {
    clearTimer,
    checkAndUpdateElements,
    handleVisibilityChange,
    updateElementsBasedOnTimestamp,
    isUpdating: () => isUpdating,
    hasScheduledTimer: () => updateTimer !== null,
  };
}
