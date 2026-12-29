import { currencyManager } from "./assets/js/currencyManager.js";
import { formatCurrency, getLocaleSeparators, parseInput, updateCustomOptions } from "./assets/js/numberUtils.js";
import { formatInputElement } from "./assets/js/inputFormatting.js";
import {
  createRateUpdateController,
  hasExternalCurrencies,
  isValidTimestamp,
  loadAutoUpdateEnabled,
  saveAutoUpdateEnabled,
} from "./assets/js/rateFreshness.js";
import { getRateSource } from "./assets/js/rateSources.js";
import { loadJsonFromStorage } from "./assets/js/storage.js";
import { showNotification } from "./assets/js/notification.js";
import { setupPosDialogHandlers } from "./assets/js/posDialogHandlers.js";
import {
  activateWaitingServiceWorkerOnStartup,
  applyServiceWorkerUpdate,
  checkForServiceWorkerUpdates,
  displaySiteVersion,
  scheduleServiceWorkerInitialization,
  subscribeToServiceWorkerUpdates,
} from "./assets/js/serviceWorkerManager.js";

const BASE_URL = "https://osats.money/";
const dateTimeFormatOptions = {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
};
let lastUpdatedField;
let lastUpdatedTimestamp = null;
let selectedLocale = navigator.language || navigator.languages[0];
let lastClickEvent = null;
let currencyRates = {};
window.currencyRates = currencyRates;
let baseCurrencyValue = {};
window.baseCurrencyValue = baseCurrencyValue;
window.selectedLocale = selectedLocale;
let selectedCurrencies = [];
// 通貨コード → 入力欄。毎入力の document.getElementById を避けるためのキャッシュ（Issue #99）
let currencyInputElementMap = new Map();
// 現在 last-input-field クラスを付けている入力欄（基準通貨が変わったときだけクラスを付け替える）
let activeInputElement = null;
let currentCurrencyValues = {};
let clipboardShareModulePromise = null;
let clipboardShareModule = null;
const delegatedClipboardContainers = new WeakSet();
let posModulePromise = null;
let posInstancePromise = null;
let loadedPosInstance = null;
let posDialogHandlersInitialized = false;
const DEFAULT_SELECTED_CURRENCIES = ["sats", "btc", "jpy", "usd", "eur"];
const RESERVED_QUERY_PARAMS = new Set(["d", "currencies", "ts", "img_id", "lang"]);
let isServiceWorkerUpdateReady = false;
let isServiceWorkerUpdateBusy = false;
// 起動時のバックグラウンド取得（Stale-While-Revalidate, Issue #96）の状態
// - hasUserEditedSinceInit: 応答到着前にユーザーが金額を編集したか（編集済みなら初期値で上書きしない）
// - startupBaseCurrencyValue: 起動時に決まった基準通貨と金額。応答到着時はこの値で再計算し、
//   URL クエリ等で渡された元の精度を保つ（入力欄の丸め表示から逆算しない）
// - initialRatesFetchPromise: 取得完了を待つための Promise（テスト・呼び出し側向け）
let hasUserEditedSinceInit = false;
let startupBaseCurrencyValue = {};
let initialRatesFetchPromise = null;
// アプリから離れて戻った直後の、金額欄への最初のクリックで全選択するためのフラグ
let shouldSelectAllOnNextClick = false;

// 自動更新モードフラグ（初期値はローカルストレージから取得、未設定の場合はtrue）
let autoUpdateEnabled = loadAutoUpdateEnabled(loadJsonFromStorage);

document.addEventListener("DOMContentLoaded", async () => {
  void activateWaitingServiceWorkerOnStartup().catch((error) => {
    console.error("An error occurred while activating a waiting service worker on startup:", error);
  });

  await initializeApp();
});

function getClipboardShareModule() {
  if (clipboardShareModule) {
    return Promise.resolve(clipboardShareModule);
  }

  if (!clipboardShareModulePromise) {
    clipboardShareModulePromise = import("./assets/js/clipboardShare.js")
      .then((module) => {
        clipboardShareModule = module;
        return module;
      })
      .catch((error) => {
        clipboardShareModulePromise = null;
        throw error;
      });
  }

  return clipboardShareModulePromise;
}

function getPosModule() {
  if (!posModulePromise) {
    posModulePromise = import("./assets/js/pos.js").catch((error) => {
      posModulePromise = null;
      throw error;
    });
  }

  return posModulePromise;
}

async function getPosInstance() {
  if (!posInstancePromise) {
    posInstancePromise = getPosModule()
      .then(({ Pos }) => {
        const pos = new Pos();
        pos.initialize();
        loadedPosInstance = pos;
        return pos;
      })
      .catch((error) => {
        posInstancePromise = null;
        throw error;
      });
  }

  return posInstancePromise;
}

async function updateLightningUiPlaceholder() {
  const lightningAddressOutput = document.getElementById("lightning-address-output");
  const showInvoiceButton = document.getElementById("show-invoice-dialog");
  if (!lightningAddressOutput || !showInvoiceButton) {
    return;
  }

  let storedLightningAddress = window.localStorage.getItem("POS:LnAddress") ?? "";
  showInvoiceButton.disabled = !storedLightningAddress;
  if (storedLightningAddress) {
    lightningAddressOutput.value = storedLightningAddress;
    return;
  }

  const i18n = window.vanilla_i18n_instance;
  if (i18n?.ready && !i18n.isReady) {
    await i18n.ready;
  }

  storedLightningAddress = window.localStorage.getItem("POS:LnAddress") ?? "";
  showInvoiceButton.disabled = !storedLightningAddress;
  if (storedLightningAddress) {
    lightningAddressOutput.value = storedLightningAddress;
    return;
  }

  const noAddressMessage = i18n?.translate("lightningAddress.errors.noAddressSet") || "ライトニングアドレス未設定";
  lightningAddressOutput.value = noAddressMessage;
}

// Zap ウィジェット（anyzap）の表示言語をサイトの言語切り替えに合わせる
function syncZapWidgetLanguage() {
  document.querySelector("any-zap")?.setAttribute("lang", document.documentElement.lang === "en" ? "en" : "ja");
}

function replaceBaseCurrencyValue(nextBaseCurrencyValue) {
  baseCurrencyValue = nextBaseCurrencyValue;
  window.baseCurrencyValue = baseCurrencyValue;
}

function updateBaseCurrencyValue(currency, value) {
  const numericValue = Number.isFinite(value) ? value : 0;
  replaceBaseCurrencyValue({ [currency]: numericValue });
  return numericValue;
}

// 通貨の入力欄を返す。キャッシュが無い・DOM から外れている場合だけ getElementById で引き直す
function getCurrencyInputElement(currency) {
  const cached = currencyInputElementMap.get(currency);
  if (cached?.isConnected) {
    return cached;
  }

  const element = document.getElementById(currency);
  if (element) {
    currencyInputElementMap.set(currency, element);
  }
  return element;
}

function updateStoredCurrencyRates(nextRates) {
  currencyRates = nextRates;
  window.currencyRates = currencyRates;
}

// 通貨のレートを返す。レートが無い・不正な場合は null（不明）を返す
function getValidRate(currency) {
  const rate = Number(currencyRates[currency]);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

function buildCalculatedValues(inputField, inputValue) {
  const satsInBtc = 1e8;
  const nextValues = {};
  const normalizedInputValue = Number.isFinite(inputValue) ? inputValue : 0;

  let btcValue = 0;
  let satsValue = 0;

  if (inputField === "sats") {
    satsValue = normalizedInputValue;
    btcValue = satsValue / satsInBtc;
  } else if (inputField === "btc") {
    btcValue = normalizedInputValue;
    satsValue = btcValue * satsInBtc;
  } else {
    const rate = getValidRate(inputField);
    // 基準通貨のレートが無い場合は換算できないため、他通貨もすべて不明（null）にする
    btcValue = rate ? normalizedInputValue / rate : null;
    satsValue = rate ? btcValue * satsInBtc : null;
  }

  selectedCurrencies.forEach((currency) => {
    if (currency === "sats") {
      nextValues[currency] = satsValue;
      return;
    }

    if (currency === "btc") {
      nextValues[currency] = btcValue;
      return;
    }

    if (currency === inputField) {
      nextValues[currency] = normalizedInputValue;
      return;
    }

    const rate = getValidRate(currency);
    nextValues[currency] = btcValue !== null && rate ? btcValue * rate : null;
  });

  return nextValues;
}

export async function initializeApp() {
  hasUserEditedSinceInit = false;
  startupBaseCurrencyValue = {};
  lastUpdatedTimestamp = null;
  initialRatesFetchPromise = null;
  updateStoredCurrencyRates({});

  // 静的HTML上の Zap ウィジェットの言語は通貨レート取得を待たずに合わせる
  syncZapWidgetLanguage();
  window.addEventListener("languageChange", syncZapWidgetLanguage);

  // CurrencyManagerのインスタンスを作成
  currencyManager.setRatesUpdateCallback(updateGlobalCurrencyRates);

  // 通貨データをロードし、UIコンポーネントを初期化
  await currencyManager.loadCurrencies();

  initializeGlobalValues();
  startupBaseCurrencyValue = { ...baseCurrencyValue };

  // ローカルストレージに過去レートがあれば即座に反映し、API 取得要否だけを判定する（Stale-While-Revalidate）
  const { needsFetch } = currencyManager.hydrateCachedRates(selectedCurrencies);

  // UIを更新
  currencyInputElementMap = currencyManager.updateCurrencyInputs(selectedCurrencies);
  activeInputElement = null;

  // その他の初期化処理
  subscribeToServiceWorkerUpdates(({ newVersionAvailable: updateReady, isCheckingForUpdates, isActivatingUpdate }) => {
    // 閉じたお知らせを同じ更新で出し直さないよう、状態が変わったときだけ切り替える
    if (updateReady !== isServiceWorkerUpdateReady) {
      setUpdateBannerVisible(updateReady);
    }
    isServiceWorkerUpdateReady = updateReady;
    isServiceWorkerUpdateBusy = isCheckingForUpdates || isActivatingUpdate;
    updateUpdateButtonState(updateReady, isServiceWorkerUpdateBusy);
  });
  void scheduleServiceWorkerInitialization()
    .then(async (registration) => {
      if (!registration) {
        return;
      }

      await displaySiteVersion();
    })
    .catch((error) => {
      console.error("An error occurred while scheduling service worker initialization:", error);
    });
  setupEventListeners();
  setupUpdateBanner();
  updateLightningUiPlaceholder();
  document.addEventListener("visibilitychange", handleVisibilityChange);
  window.addEventListener("languageChange", updateLightningUiPlaceholder);
  setupThemeToggle();
  setupLazyLoadedPosDialogHandlers();

  // キャッシュ値（未取得時は sats⇄BTC のみ）で即座に初期計算・表示
  prepareAndCalculate(baseCurrencyValue);
  checkAndUpdateElements({ allowAutoUpdate: false });

  // 必要な場合のみ裏側で最新レートを取得し、UI 操作をブロックしない
  initialRatesFetchPromise = needsFetch
    ? fetchRatesInBackgroundOnStartup()
    : Promise.resolve({ status: hasExternalCurrencies(selectedCurrencies) ? "cache-hit" : "skipped-no-external" });
}

export function getInitialRatesFetchPromise() {
  return initialRatesFetchPromise;
}

function setUpdatePricesBusyState(isBusy) {
  const updatePricesElement = document.getElementById("update-prices");
  if (!updatePricesElement) {
    return;
  }

  updatePricesElement.classList.toggle("updating", isBusy);
  const svg = updatePricesElement.querySelector("svg");
  if (svg) {
    svg.classList.toggle("rotated", isBusy);
  }
}

// ユーザーが金額を編集した（入力・貼り付け・基準通貨の切替）ことを記録する
function markUserEdited() {
  hasUserEditedSinceInit = true;
}

// 起動時の取得完了後の再計算。応答前に編集されていればその入力を優先し、
// 未編集なら起動時の基準値（URL クエリ等の元の精度を保持）で再計算する
function recalculateAfterStartupFetch() {
  if (hasUserEditedSinceInit) {
    if (lastUpdatedField) {
      calculateValues(lastUpdatedField);
    }
    return;
  }

  prepareAndCalculate(startupBaseCurrencyValue);
}

async function fetchRatesInBackgroundOnStartup() {
  setUpdatePricesBusyState(true);
  try {
    const result = await currencyManager.fetchCurrencyData(selectedCurrencies);
    recalculateAfterStartupFetch();
    return result;
  } catch (error) {
    console.error("An error occurred while fetching currency data in background:", error);
    return { status: "error", error };
  } finally {
    setUpdatePricesBusyState(false);
    // 取得した直後なので、失敗した場合や、取得元の時刻が古い場合も、すぐには再取得しない
    checkAndUpdateElements({ allowAutoUpdate: false });
  }
}

function setupEventListeners() {
  setupInputFieldsEventListeners();
  setupLazyLoadedClipboardHandlers();
  document.getElementById("update-prices").addEventListener("click", () => {
    void updateElementsBasedOnTimestamp();
  });
  document.getElementById("saveDefaultValuesButton").addEventListener("click", (event) => {
    saveCurrentValuesAsDefault(event);
  });
  document.getElementById("checkForUpdateBtn").addEventListener("click", checkForUpdates);
  window.addEventListener("online", handleOnline);

  // 自動更新トグルの設定を追加
  const autoUpdateToggle = document.getElementById("auto-update-toggle");
  if (autoUpdateToggle) {
    autoUpdateToggle.checked = autoUpdateEnabled;
    autoUpdateToggle.addEventListener("change", (event) => {
      autoUpdateEnabled = saveAutoUpdateEnabled(event.target.checked);
      if (!document.hidden) {
        checkAndUpdateElements();
      }
    });
  }

  const menuToggleButton = document.getElementById("menu-toggle-button");
  const floatingMenu = document.getElementById("floating-menu");

  if (menuToggleButton && floatingMenu) {
    // メニューの開閉は必ずこのヘルパー経由で行い、open クラスと aria-expanded を同期させる
    const setMenuExpanded = (open) => {
      floatingMenu.classList.toggle("open", open);
      menuToggleButton.setAttribute("aria-expanded", String(open));
    };

    // ホバー操作が可能な環境ではホバー開閉、そうでない環境ではタップ開閉
    const supportsHover = window.matchMedia("(hover: hover) and (pointer: fine)").matches;

    if (!supportsHover) {
      // タッチデバイスの場合：クリックでトグル
      menuToggleButton.addEventListener("click", (event) => {
        event.stopPropagation(); // documentへの伝播を防ぐ
        setMenuExpanded(!floatingMenu.classList.contains("open"));
      });

      // ドキュメントのどこかをクリックしたらメニューを閉じる
      document.addEventListener("click", () => {
        if (floatingMenu.classList.contains("open")) {
          setMenuExpanded(false);
        }
      });

      // メニュー自身へのクリックは、ドキュメントへの伝播を止める
      floatingMenu.addEventListener("click", (event) => {
        event.stopPropagation();
      });
    } else {
      // PCの場合：ホバーで表示
      let menuTimer;
      const showMenu = () => {
        clearTimeout(menuTimer);
        setMenuExpanded(true);
      };

      const hideMenu = () => {
        menuTimer = setTimeout(() => {
          setMenuExpanded(false);
        }, 300);
      };

      menuToggleButton.addEventListener("mouseenter", showMenu);
      floatingMenu.addEventListener("mouseenter", showMenu);

      menuToggleButton.addEventListener("mouseleave", hideMenu);
      floatingMenu.addEventListener("mouseleave", hideMenu);
    }
  }
}

function getUpdateButtonElements() {
  const button = document.getElementById("checkForUpdateBtn");
  if (!button) {
    return {};
  }

  const label = document.getElementById("buttonLabel");
  const spinnerWrapper = button.querySelector(".spinner-wrapper");
  return { button, label, spinnerWrapper };
}

function getTranslatedUpdateButtonText(translationKey, fallbackText) {
  const i18n = window.vanilla_i18n_instance;
  if (!i18n || (!i18n.isReady && !i18n._translationData)) {
    return fallbackText;
  }

  return i18n.translate(translationKey) || fallbackText;
}

function updateUpdateButtonState(isUpdateReady, isBusy = isServiceWorkerUpdateBusy) {
  const { button, label, spinnerWrapper } = getUpdateButtonElements();
  if (!button || !label) {
    return;
  }

  const translationKey = isUpdateReady ? "updateUI.textContent" : "settings.update";
  const fallbackText = isUpdateReady ? "更新があります" : "更新をチェック";

  label.setAttribute("vanilla-i18n", translationKey);
  label.textContent = getTranslatedUpdateButtonText(translationKey, fallbackText);
  button.disabled = isBusy;
  button.setAttribute("aria-busy", isBusy ? "true" : "false");

  if (spinnerWrapper) {
    spinnerWrapper.style.display = isBusy ? "block" : "none";
  }

  const i18n = window.vanilla_i18n_instance;
  if (i18n && !i18n.isReady && i18n.ready) {
    void i18n.ready.then(() => {
      if (label.getAttribute("vanilla-i18n") === translationKey) {
        label.textContent = getTranslatedUpdateButtonText(translationKey, fallbackText);
      }
    });
  }
}

function setupInputFieldEventListeners(element) {
  element.addEventListener("focus", handleFocus);
  element.addEventListener("click", handleClickForSelectAll);
  element.addEventListener("contextmenu", handleContextMenu);
  element.addEventListener("input", handleCurrencyInput);
  element.addEventListener("keydown", function (event) {
    if (event.key === "Enter") {
      this.blur();
    }
  });
}

// 通貨レートの更新をグローバル変数に反映するコールバック関数
function updateGlobalCurrencyRates(rates) {
  updateStoredCurrencyRates(rates);
  updateCustomOptions(currencyRates);
  updateLastUpdated(currencyRates.last_updated_at);
  updateRateSourceCredit(currencyRates);
}

// フッターの「データ提供」を、表示中のレートの取得元に合わせる
function updateRateSourceCredit(rates) {
  const rateSourceLink = document.getElementById("rate-source");
  if (!rateSourceLink) return;
  const { name, credit } = getRateSource(rates);
  rateSourceLink.textContent = name;
  rateSourceLink.href = credit.url;
}

function setupInputFieldsEventListeners() {
  currencyInputElementMap.forEach((element) => setupInputFieldEventListeners(element));
}

async function handleOnline() {
  await currencyManager.fetchCurrencyData(selectedCurrencies);
  // 再取得に失敗して保存データに切り替わった場合も、金額欄の表示を
  // 現在のレートに合わせる（更新ボタン押下時と同じ再計算）
  if (lastUpdatedField) {
    calculateValues(lastUpdatedField);
  }
  void checkForServiceWorkerUpdates().catch((error) => {
    console.error("An error occurred while checking for updates after reconnecting:", error);
  });
  checkAndUpdateElements({ allowAutoUpdate: false });
}

function sanitizeSelectedCurrencies(candidateCurrencies) {
  if (!Array.isArray(candidateCurrencies)) {
    return [];
  }

  const allowedCurrencies = new Set(currencyManager.currencies);
  const sanitizedCurrencies = [];
  const seenCurrencies = new Set();

  candidateCurrencies.forEach((candidate) => {
    const currency = typeof candidate === "string" ? candidate.trim().toLowerCase() : "";

    if (!currency || seenCurrencies.has(currency) || !allowedCurrencies.has(currency)) {
      return;
    }

    seenCurrencies.add(currency);
    sanitizedCurrencies.push(currency);
  });

  return sanitizedCurrencies;
}

function sanitizeBaseCurrencyValue(candidateBaseCurrencyValue) {
  if (!candidateBaseCurrencyValue || typeof candidateBaseCurrencyValue !== "object" || Array.isArray(candidateBaseCurrencyValue)) {
    return {};
  }

  const allowedCurrencies = new Set(currencyManager.currencies);

  for (const [candidateKey, candidateValue] of Object.entries(candidateBaseCurrencyValue)) {
    const currency = typeof candidateKey === "string" ? candidateKey.trim().toLowerCase() : "";
    const numericValue = Number.parseFloat(candidateValue);

    if (!allowedCurrencies.has(currency) || !Number.isFinite(numericValue)) {
      continue;
    }

    return { [currency]: numericValue };
  }

  return {};
}

function initializeGlobalValues() {
  const urlParams = new URLSearchParams(window.location.search);
  let querySelectedCurrencies = [];
  let queryBaseCurrencyValue = {};

  if (urlParams.toString()) {
    // URLクエリパラメータを優先して読み込む
    const decimalFormat = urlParams.get("d") || "p";
    const locale = decimalFormat === "c" ? "de-DE" : "en-US";

    // currencies パラメータから通貨リストを取得（ハイフンまたはカンマ区切り、互換性のため）
    const currenciesParam = urlParams.get("currencies");
    if (currenciesParam) {
      // ハイフンまたはカンマで分割（混在表記にも対応）
      querySelectedCurrencies = currenciesParam.split(/[-,]/).map(s => s.trim()).filter(Boolean);
    }

    // その他のパラメータから基準通貨の値を取得
    urlParams.forEach((value, key) => {
      if (!RESERVED_QUERY_PARAMS.has(key)) {
        queryBaseCurrencyValue[key] = parseInput(value, locale);
      }
    });
  }

  // ローカルストレージからの読み込み
  let storageSelectedCurrencies = loadJsonFromStorage("selectedCurrenciesLS", []);
  let storageBaseCurrencyValue = loadJsonFromStorage("baseCurrencyValueLS", {});

  querySelectedCurrencies = sanitizeSelectedCurrencies(querySelectedCurrencies);
  storageSelectedCurrencies = sanitizeSelectedCurrencies(storageSelectedCurrencies);
  queryBaseCurrencyValue = sanitizeBaseCurrencyValue(queryBaseCurrencyValue);
  storageBaseCurrencyValue = sanitizeBaseCurrencyValue(storageBaseCurrencyValue);

  // URLクエリパラメータが優先
  selectedCurrencies = querySelectedCurrencies.length ? querySelectedCurrencies : storageSelectedCurrencies;
  replaceBaseCurrencyValue(Object.keys(queryBaseCurrencyValue).length ? queryBaseCurrencyValue : storageBaseCurrencyValue);

  // デフォルト値の設定
  if (!selectedCurrencies.length) {
    selectedCurrencies = [...DEFAULT_SELECTED_CURRENCIES];
    localStorage.setItem("selectedCurrenciesLS", JSON.stringify(selectedCurrencies));
  }

  if (!Object.keys(baseCurrencyValue).length) {
    replaceBaseCurrencyValue({ [selectedCurrencies[0]]: 100 });
  }

  processGlobalValues(Object.keys(queryBaseCurrencyValue).length > 0);

  // URLクエリパラメータの処理後に削除
  if (urlParams.toString()) {
    const currentUrl = new URL(window.location.href);
    const newUrl = `${currentUrl.origin}${currentUrl.pathname}`;
    window.history.replaceState(null, "", newUrl);
  }
}

function processGlobalValues(queryParamsBase) {
  const baseCurrencyKey = Object.keys(baseCurrencyValue)[0];

  if (baseCurrencyKey && !selectedCurrencies.includes(baseCurrencyKey)) {
    if (queryParamsBase) {
      selectedCurrencies = sanitizeSelectedCurrencies([baseCurrencyKey, ...selectedCurrencies]);
    } else {
      // 保存済みの基準通貨が表示対象から外れている場合は、金額の数値だけを
      // 先頭の表示通貨へ引き継ぐ（Issue #60、オーナー判断で選択肢2を採用）
      replaceBaseCurrencyValue({ [selectedCurrencies[0]]: baseCurrencyValue[baseCurrencyKey] });
    }
  }
}

// 単一の input パイプライン（整形 → 基準値更新 → 他通貨再計算）
function handleCurrencyInput(event) {
  markUserEdited();
  // 戻った後にそのまま入力を始めた場合は、以降のクリックで全選択しない
  shouldSelectAllOnNextClick = false;
  const inputElement = event.target;
  const currencyId = inputElement.id;
  const inputValue = formatInputElement(inputElement, selectedLocale);
  calculateValues(currencyId, inputValue);
}

// 現在の入力値をデフォルト値としてローカルストレージに保存
function saveCurrentValuesAsDefault(event) {
  const currentValues = {};

  if (lastUpdatedField) {
    const lastUpdatedElement = getCurrencyInputElement(lastUpdatedField);
    const rawValue = lastUpdatedElement ? lastUpdatedElement.value : "";
    const sanitizedValue = parseInput(rawValue, selectedLocale);
    currentValues[lastUpdatedField] = sanitizedValue;
  }

  localStorage.setItem("baseCurrencyValueLS", JSON.stringify(currentValues));

  // 翻訳を使用
  const message = window.vanilla_i18n_instance.translate("showNotification.setup");
  showNotification(message, event);
}

function getInputValue(id) {
  const element = getCurrencyInputElement(id);
  return element ? parseInput(element.value, selectedLocale) : 0;
}

// 計算前に入力値をフォーマットしインプットフィールドに入れる
function prepareAndCalculate(baseCurrencyValue) {
  // baseCurrencyValue から最初の通貨コードを取得
  const baseCurrency = Object.keys(baseCurrencyValue)[0];
  const currencyValue = Number(baseCurrencyValue[baseCurrency]) || 0;
  const currencyInputField = getCurrencyInputElement(baseCurrency);

  if (baseCurrency && currencyInputField) {
    // 通貨値をフォーマット
    const formattedValue = formatCurrency(currencyValue, baseCurrency, selectedLocale, true);

    // 通貨の入力フィールドにフォーマットされた値を設定（非同期のレート反映時に不要な書き換えをしない）
    if (currencyInputField.value !== formattedValue) {
      currencyInputField.value = formattedValue;
    }

    // calculateValues 関数を呼び出して計算を実行
    calculateValues(baseCurrency, currencyValue);
  } else {
    console.error("Base currency is not valid or element does not exist.");
  }
}

// index.html のインライン属性から呼ばれる、ユーザー操作起点の再計算
function handleUserCurrencyInput(inputField, sourceValue = null) {
  markUserEdited();
  calculateValues(inputField, sourceValue);
}

// 計算
function calculateValues(inputField, sourceValue = null) {
  const inputValue = Number.isFinite(sourceValue) ? sourceValue : parseFloat(getInputValue(inputField)) || 0;
  const inputValues = buildCalculatedValues(inputField, inputValue);
  currentCurrencyValues = inputValues;
  updateBaseCurrencyValue(inputField, inputValue);

  // 最後に更新されたフィールドを記録
  lastUpdatedField = inputField;

  // 有効桁数の計算
  const inputDigits = inputValue.toString().replace(".", "").length;
  const significantDigits = calculateSignificantDigits(inputDigits);

  // 入力フィールドの更新
  selectedCurrencies.forEach((currency) => {
    if (currency === inputField) {
      return;
    }

    const element = getCurrencyInputElement(currency);
    if (!element) {
      return;
    }

    // 値のフォーマットと更新（レートが無い通貨は 0 と誤認させないよう「—」を表示）
    const formattedValue =
      inputValues[currency] === null
        ? "—"
        : formatCurrency(inputValues[currency], currency, selectedLocale, true, significantDigits);
    if (element.value !== formattedValue) {
      element.value = formattedValue;
    }
  });

  changeBackgroundColorFromId(inputField);
}

// 有効桁数を算出する
// 基本桁数8 + 入力桁数 - 1 = 有効桁数(最大10)
function calculateSignificantDigits(inputDigits) {
  let dynamicSignificantDigits = 8;
  if (inputDigits > 1) {
    dynamicSignificantDigits += inputDigits - 1;
  }
  return Math.min(dynamicSignificantDigits, 10);
}

// データ取得日時のunixtimeの変換と表示
function updateLastUpdated(timestamp) {
  const lastUpdatedElement = document.getElementById("last-updated");
  if (!isValidTimestamp(timestamp)) {
    lastUpdatedTimestamp = null;
    if (lastUpdatedElement) {
      lastUpdatedElement.textContent = "";
    }
    return "";
  }

  const updatedAt = new Date(timestamp * 1000);
  const userLocale = navigator.language || navigator.userLanguage;
  const formatter = new Intl.DateTimeFormat(userLocale, {
    ...dateTimeFormatOptions,
    numberingSystem: "latn", // numberingSystemを追加
  });
  const formattedDate = formatter.format(updatedAt);

  if (lastUpdatedElement) {
    lastUpdatedElement.textContent = formattedDate;
  }
  lastUpdatedTimestamp = timestamp;

  return formattedDate;
}

const rateUpdateController = createRateUpdateController({
  getLastUpdatedTimestamp: () => lastUpdatedTimestamp,
  getSelectedCurrencies: () => selectedCurrencies,
  getUpdatePricesElement: () => document.getElementById("update-prices"),
  getLastUpdatedElement: () => document.getElementById("last-updated"),
  isDocumentHidden: () => document.hidden,
  isAutoUpdateEnabled: () => autoUpdateEnabled,
  fetchCurrencyData: () => currencyManager.fetchCurrencyData(selectedCurrencies),
  onAfterRatesUpdated: () => {
    if (lastUpdatedField) {
      calculateValues(lastUpdatedField);
    }
  },
});

// ページ読み込みもしくは表示状態が変わった際の要素更新処理
export function checkAndUpdateElements(options) {
  rateUpdateController.checkAndUpdateElements(options);
}

function handleVisibilityChange() {
  if (document.hidden) {
    shouldSelectAllOnNextClick = true;
  }
  rateUpdateController.handleVisibilityChange();
  // PWA は開いたままになりやすいので、戻ったときに新しい版を確認する（適用はユーザー操作で行う）
  if (!document.hidden) {
    void checkForServiceWorkerUpdates().catch((error) => {
      console.error("An error occurred while checking for updates after returning to the app:", error);
    });
  }
}

function setUpdateBannerVisible(isVisible) {
  const banner = document.getElementById("update-banner");
  if (banner) {
    banner.hidden = !isVisible;
  }
}

function setupUpdateBanner() {
  document.getElementById("update-banner-apply")?.addEventListener("click", () => {
    void applyServiceWorkerUpdate().catch((error) => {
      console.error("An error occurred while applying the update:", error);
    });
  });
  document.getElementById("update-banner-close")?.addEventListener("click", () => setUpdateBannerVisible(false));
}

// レート更新ボタンを押したとき
async function updateElementsBasedOnTimestamp(options) {
  return rateUpdateController.updateElementsBasedOnTimestamp(options);
}

// 選択
function handleFocus(event) {
  event.target.select();
}

// フォーカスしたまま離れて戻った場合は focus だけでは選択が保たれないため、クリックでも全選択する
function handleClickForSelectAll(event) {
  if (!shouldSelectAllOnNextClick) return;
  shouldSelectAllOnNextClick = false;
  const input = event.target;
  // クリックの後にブラウザが選択を解除することがあるので、次のタスクで選択する
  setTimeout(() => input.select(), 0);
}

function handleContextMenu(event) {
  if (isMobileDevice() && event.target.tagName.toLowerCase() === "input") {
    event.preventDefault();
  }
}

function isMobileDevice() {
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
}

//計算元の入力ボックスの色を変更
function changeBackgroundColorFromId(id) {
  const targetInput = getCurrencyInputElement(id);
  if (!targetInput) {
    return;
  }

  if (activeInputElement === targetInput) {
    return;
  }

  activeInputElement?.classList.remove("last-input-field");
  targetInput.classList.add("last-input-field");
  activeInputElement = targetInput;
}

function findDelegatedCurrencyButton(event, container) {
  const rawTarget = event?.target;
  const elementTarget = rawTarget?.closest ? rawTarget : rawTarget?.parentElement;
  const button = elementTarget?.closest?.(".currency-icons, .currency-units");
  if (!button || (container?.contains && !container.contains(button))) {
    return null;
  }
  return button;
}

export function setupLazyLoadedClipboardHandlers(options = {}) {
  let localLoadedModule = null;
  let localInFlightPromise = null;
  const hasCustomLoader = typeof options.loadClipboardShare === "function";
  const {
    container = document.querySelector(".currency-inputs-container"),
    loadClipboardShare = getClipboardShareModule,
    getLoadedClipboardShare = hasCustomLoader ? () => localLoadedModule : () => clipboardShareModule,
    getLocaleSeparators: resolveLocaleSeparators = getLocaleSeparators,
    getSelectedLocale = () => selectedLocale,
    pasteHandler = pasteFromClipboardToInput,
    handleShareViaWebAPI: shareResultsHandler = handleShareViaWebAPI,
    shareResultsButton = document.getElementById("share-results-via-webapi"),
    shareSiteButton = document.getElementById("share-site-via-webapi"),
    copySiteButton = document.getElementById("copy-site-to-clipboard"),
  } = options;

  const resolveClipboardShare = () => {
    const loadedModule = getLoadedClipboardShare();
    if (loadedModule) {
      return Promise.resolve(loadedModule);
    }

    if (!localInFlightPromise) {
      localInFlightPromise = Promise.resolve(loadClipboardShare())
        .then((module) => {
          if (hasCustomLoader) {
            localLoadedModule = module;
          }
          return module;
        })
        .finally(() => {
          localInFlightPromise = null;
        });
    }

    return localInFlightPromise;
  };

  if (container && !delegatedClipboardContainers.has(container)) {
    delegatedClipboardContainers.add(container);
    container.addEventListener("click", (event) => {
      const button = findDelegatedCurrencyButton(event, container);
      if (!button) {
        return;
      }

      event.preventDefault?.();
      event.stopPropagation?.();
      const preservedEvent = {
        pageX: event.pageX,
        pageY: event.pageY,
      };
      const actionOptions = {
        getLocaleSeparators: resolveLocaleSeparators,
        selectedLocale: getSelectedLocale(),
        pasteHandler,
      };

      const loadedModule = getLoadedClipboardShare();
      if (loadedModule) {
        loadedModule.handleCurrencyButtonClick(button, preservedEvent, actionOptions);
        return;
      }

      void resolveClipboardShare()
        .then((clipboardShare) => {
          clipboardShare.handleCurrencyButtonClick(button, preservedEvent, actionOptions);
        })
        .catch((error) => {
          console.error("Failed to handle currency clipboard action:", error);
        });
    });
  }

  if (shareResultsButton) {
    shareResultsButton.addEventListener("click", shareResultsHandler);
  }

  if (shareSiteButton) {
    shareSiteButton.addEventListener("click", (event) => {
      const loadedModule = getLoadedClipboardShare();
      if (loadedModule) {
        loadedModule.shareSiteViaWebAPIEvent(event);
        return;
      }

      void resolveClipboardShare()
        .then((clipboardShare) => clipboardShare.shareSiteViaWebAPIEvent(event))
        .catch((error) => {
          console.error("Failed to share site:", error);
        });
    });
  }

  if (copySiteButton) {
    copySiteButton.addEventListener("click", (event) => {
      const loadedModule = getLoadedClipboardShare();
      if (loadedModule) {
        loadedModule.copySiteToClipboardEvent(event);
        return;
      }

      void resolveClipboardShare()
        .then((clipboardShare) => clipboardShare.copySiteToClipboardEvent(event))
        .catch((error) => {
          console.error("Failed to copy site URL:", error);
        });
    });
  }
}

// クリップボードから貼り付け
export async function pasteFromClipboardToInput(currency, options = {}) {
  const {
    loadClipboardShare = getClipboardShareModule,
    getLoadedClipboardShare = options.loadClipboardShare ? () => null : () => clipboardShareModule,
    handleCurrencyInput: onCurrencyInput = handleCurrencyInput,
    getInputElement = getCurrencyInputElement,
  } = options;

  const clipboardShare = getLoadedClipboardShare() || (await loadClipboardShare());
  const clipboardData = await clipboardShare.readFromClipboard();
  if (clipboardData === null || clipboardData === undefined) {
    return false;
  }

  const inputElement = getInputElement(currency);
  if (!inputElement) {
    return false;
  }

  inputElement.value = clipboardData;
  onCurrencyInput({ target: inputElement });
  return true;
}

// Web Share API イベントハンドラー（clipboardShare.jsのラッパー）
async function handleShareViaWebAPI(event) {
  event?.preventDefault?.();
  event?.stopPropagation?.();
  const clipboardShare = clipboardShareModule || (await getClipboardShareModule());
  return clipboardShare.shareViaWebAPIEvent(
    {
      lastUpdatedField,
      selectedCurrencies,
      parseInput,
      selectedLocale,
      lastUpdatedTimestamp,
      rateSourceName: getRateSource(currencyRates).name,
      getLocaleSeparators,
    },
    event
  );
}

// テーマ変更トグル
function setupThemeToggle() {
  const themeToggle = document.querySelector("#themeToggle");
  themeToggle.addEventListener("change", () => {
    const currentTheme = document.documentElement.getAttribute("data-theme");
    const newTheme = currentTheme === "dark" ? "light" : "dark";
    setTheme(newTheme);
    localStorage.setItem("theme", newTheme);
  });
}

// サイト更新ボタン
async function checkForUpdates(event) {
  lastClickEvent = event; // クリックイベントを保存
  if (isServiceWorkerUpdateBusy) {
    return;
  }

  try {
    const result = isServiceWorkerUpdateReady ? await applyServiceWorkerUpdate() : await checkForServiceWorkerUpdates();

    if (result.status === "no-update") {
      const message = window.vanilla_i18n_instance.translate("showNotification.up");
      showNotification(message, lastClickEvent);
    } else if (result.status === "update-ready") {
      updateUpdateButtonState(true);
    } else if (result.status === "activating" || result.status === "busy") {
      return;
    } else if (result.status === "unavailable") {
      console.warn("No active service worker registration found");
    }
  } catch (error) {
    console.error("An error occurred while checking for updates:", error);
  }
}

function setupLazyLoadedPosDialogHandlers() {
  if (posDialogHandlersInitialized) {
    return;
  }

  posDialogHandlersInitialized = true;

  setupPosDialogHandlers({
    document,
    getPosInstance,
    getLoadedPosInstance: () => loadedPosInstance,
    updateLightningUiPlaceholder,
  });
}

// index.htmlで使用する関数をグローバルスコープで使用できるようにwindowに追加する
window.satsRate = {
  calculateValues: handleUserCurrencyInput,
};

export { updateLightningUiPlaceholder, getTranslatedUpdateButtonText, updateUpdateButtonState };
