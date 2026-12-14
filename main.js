import { currencyManager } from "./assets/js/currencyManager.js";
import { formatCurrency, getLocaleSeparators, parseInput, updateCustomOptions } from "./assets/js/numberUtils.js";
import { loadJsonFromStorage } from "./assets/js/storage.js";
import { showNotification } from "./assets/js/notification.js";
import {
  activateWaitingServiceWorkerOnStartup,
  applyServiceWorkerUpdate,
  checkForServiceWorkerUpdates,
  displaySiteVersion,
  scheduleServiceWorkerInitialization,
  subscribeToServiceWorkerUpdates,
} from "./assets/js/serviceWorkerManager.js";

const BASE_URL = "https://osats.money/";
const ZAP_SCRIPT_URLS = {
  zap: "https://cdn.jsdelivr.net/npm/nostr-zap@1",
  zapView: "https://cdn.jsdelivr.net/npm/nostr-zap-view@1",
};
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
let currencyInputFields = [];
let currentCurrencyValues = {};
const externalScriptLoaders = new Map();
let zapButtonReadyPromise = null;
let zapViewReadyPromise = null;
let clipboardShareModulePromise = null;
let clipboardShareModule = null;
const delegatedClipboardContainers = new WeakSet();
let posModulePromise = null;
let posInstancePromise = null;
let posDialogHandlersInitialized = false;
const DEFAULT_SELECTED_CURRENCIES = ["sats", "btc", "jpy", "usd", "eur"];
const RESERVED_QUERY_PARAMS = new Set(["d", "currencies", "ts", "img_id", "lang"]);
let isServiceWorkerUpdateReady = false;
let isServiceWorkerUpdateBusy = false;

// 自動更新モードフラグ（初期値はローカルストレージから取得、未設定の場合はtrue）
const storedAutoUpdateEnabled = loadJsonFromStorage("autoUpdateEnabledLS", true);
let autoUpdateEnabled = typeof storedAutoUpdateEnabled === "boolean" ? storedAutoUpdateEnabled : true;

document.addEventListener("DOMContentLoaded", async () => {
  void activateWaitingServiceWorkerOnStartup().catch((error) => {
    console.error("An error occurred while activating a waiting service worker on startup:", error);
  });

  await initializeApp();
});

function loadExternalScript(url, cacheKey) {
  if (externalScriptLoaders.has(cacheKey)) {
    return externalScriptLoaders.get(cacheKey);
  }

  const promise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = url;
    script.async = true;
    script.dataset.osatsExternal = cacheKey;
    script.onload = () => resolve();
    script.onerror = () => {
      externalScriptLoaders.delete(cacheKey);
      reject(new Error(`Failed to load script: ${cacheKey}`));
    };
    document.head.appendChild(script);
  });

  externalScriptLoaders.set(cacheKey, promise);
  return promise;
}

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
    posModulePromise = import("./assets/js/pos.js");
  }

  return posModulePromise;
}

async function getPosInstance() {
  if (!posInstancePromise) {
    posInstancePromise = getPosModule().then(({ Pos }) => {
      const pos = new Pos();
      pos.initialize();
      return pos;
    });
  }

  return posInstancePromise;
}

async function ensureZapButtonReady() {
  if (window.nostrZap?.initTargets) {
    return;
  }

  if (!zapButtonReadyPromise) {
    zapButtonReadyPromise = loadExternalScript(ZAP_SCRIPT_URLS.zap, "nostr-zap");
  }

  await zapButtonReadyPromise;
}

async function ensureZapViewReady() {
  if (!zapViewReadyPromise) {
    zapViewReadyPromise = (async () => {
      if (!window.nostrZapView) {
        await loadExternalScript(ZAP_SCRIPT_URLS.zapView, "nostr-zap-view");
      }

      if (!window.nostrZapView) {
        throw new Error("nostrZapView did not initialize correctly.");
      }

      if (typeof window.nostrZapView.initialize === "function") {
        window.nostrZapView.initialize();
        return;
      }

      if (typeof window.nostrZapView.nostrZapView === "function") {
        window.nostrZapView.nostrZapView();
        return;
      }

      throw new Error("nostrZapView does not expose an initialization method.");
    })().catch((error) => {
      zapViewReadyPromise = null;
      throw error;
    });
  }

  await zapViewReadyPromise;
}

async function updateLightningUiPlaceholder() {
  const lightningAddressOutput = document.getElementById("lightning-address-output");
  const showInvoiceButton = document.getElementById("show-invoice-dialog");
  if (!lightningAddressOutput || !showInvoiceButton) {
    return;
  }

  const storedLightningAddress = window.localStorage.getItem("POS:LnAddress") ?? "";
  const noAddressMessage = window.vanilla_i18n_instance?.translate("lightningAddress.errors.noAddressSet") || "";
  lightningAddressOutput.value = storedLightningAddress || noAddressMessage;
  showInvoiceButton.disabled = !storedLightningAddress;
}

function setupLazyLoadedZapButton(button, ensureReady) {
  if (!button) {
    return;
  }

  button.addEventListener(
    "click",
    async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      button.setAttribute("aria-busy", "true");

      try {
        await ensureReady();
        redispatchDeferredButtonClick(button);
      } catch (error) {
        console.error("Failed to initialize Zap library:", error);
      } finally {
        button.removeAttribute("aria-busy");
      }
    },
    { capture: true, once: true }
  );
}

function setupLazyLoadedZapHandlers() {
  setupLazyLoadedZapButton(document.getElementById("nostr-zap-target"), ensureZapButtonReady);
  document.querySelectorAll("button[data-nzv-id]").forEach((button) => {
    setupLazyLoadedZapButton(button, ensureZapViewReady);
  });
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

async function initializeApp() {
  // CurrencyManagerのインスタンスを作成
  currencyManager.setRatesUpdateCallback(updateGlobalCurrencyRates);

  // 通貨データをロードし、UIコンポーネントを初期化
  await currencyManager.loadCurrencies();

  initializeGlobalValues();

  await currencyManager.fetchCurrencyData(selectedCurrencies);

  // UIを更新
  currencyManager.updateCurrencyInputs(selectedCurrencies);

  // inputs変数を更新
  currencyInputFields = selectedCurrencies.map((id) => document.getElementById(id));

  // その他の初期化処理
  subscribeToServiceWorkerUpdates(({ newVersionAvailable: updateReady, isCheckingForUpdates, isActivatingUpdate }) => {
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
      await checkForServiceWorkerUpdates();
    })
    .catch((error) => {
      console.error("An error occurred while scheduling service worker initialization:", error);
    });
  setupEventListeners();
  updateLightningUiPlaceholder();
  checkAndUpdateElements();
  document.addEventListener("visibilitychange", handleVisibilityChange);
  window.addEventListener("languageChange", updateLightningUiPlaceholder);
  setupThemeToggle();
  setupLazyLoadedPosDialogHandlers();

  // 計算
  prepareAndCalculate(baseCurrencyValue);
}

function setupEventListeners() {
  setupInputFieldsEventListeners();
  setupLazyLoadedClipboardHandlers();
  setupLazyLoadedZapHandlers();
  document.getElementById("update-prices").addEventListener("click", updateElementsBasedOnTimestamp);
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
      autoUpdateEnabled = event.target.checked;
      localStorage.setItem("autoUpdateEnabledLS", JSON.stringify(autoUpdateEnabled));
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
  if (!window.vanilla_i18n_instance || !window.vanilla_i18n_instance._translationData) {
    return fallbackText;
  }

  return window.vanilla_i18n_instance.translate(translationKey) || fallbackText;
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
}

function setupInputFieldEventListeners(element) {
  element.addEventListener("keyup", handleInputFormatting);
  element.addEventListener("focus", handleFocus);
  element.addEventListener("contextmenu", handleContextMenu);
  element.addEventListener("paste", handleInputFormatting);
  // 右クリックメニューからの貼り付けでは keyup が発生せず、paste イベントは
  // 挿入前に発火するため、貼り付けた内容が整形されない。値の変更後に発火する
  // input イベントでも整形する（Ctrl+V・タイピング時は従来の経路と冪等に重なる）
  element.addEventListener("input", handleInputFormatting);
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
}

function setupInputFieldsEventListeners() {
  currencyInputFields.forEach((element) => {
    if (!element) return; // elementがnullでないことを保証
    setupInputFieldEventListeners(element);
  });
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
  checkAndUpdateElements();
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

// キーボードから入力したときの直接入力フィールドの処理
function handleInputFormatting(event) {
  const inputElement = event.target;
  addCommasToInput(inputElement);

  // 計算元の通貨とその値を保存
  const currencyId = inputElement.id;
  const inputValue = parseFloat(parseInput(inputElement.value, selectedLocale)) || 0;
  updateBaseCurrencyValue(currencyId, inputValue);
}

// 現在の入力値をデフォルト値としてローカルストレージに保存
function saveCurrentValuesAsDefault(event) {
  const currentValues = {};

  if (lastUpdatedField) {
    const rawValue = document.getElementById(lastUpdatedField).value;
    const sanitizedValue = parseInput(rawValue, selectedLocale);
    currentValues[lastUpdatedField] = sanitizedValue;
  }

  localStorage.setItem("baseCurrencyValueLS", JSON.stringify(currentValues));

  // 翻訳を使用
  const message = window.vanilla_i18n_instance.translate("showNotification.setup");
  showNotification(message, event);
}

function getInputValue(id) {
  const element = document.getElementById(id);
  return element ? parseInput(element.value, selectedLocale) : 0;
}

// 計算前に入力値をフォーマットしインプットフィールドに入れる
function prepareAndCalculate(baseCurrencyValue) {
  // baseCurrencyValue から最初の通貨コードを取得
  const baseCurrency = Object.keys(baseCurrencyValue)[0];
  const currencyValue = Number(baseCurrencyValue[baseCurrency]) || 0;
  const currencyInputField = document.getElementById(baseCurrency);

  if (baseCurrency && currencyInputField) {
    // 通貨値をフォーマット
    const formattedValue = formatCurrency(currencyValue, baseCurrency, selectedLocale, true);

    // 通貨の入力フィールドにフォーマットされた値を設定
    currencyInputField.value = formattedValue;

    // calculateValues 関数を呼び出して計算を実行
    calculateValues(baseCurrency, currencyValue);
  } else {
    console.error("Base currency is not valid or element does not exist.");
  }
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
    const element = document.getElementById(currency);

    if (element) {
      // 直接入力ボックス
      if (currency === inputField) {
        // カーソル位置の維持
        const caretPos = element.selectionStart;
        element.setSelectionRange(caretPos, caretPos);
      } else {
        // 値のフォーマットと更新（レートが無い通貨は 0 と誤認させないよう「—」を表示）
        const formattedValue =
          inputValues[currency] === null
            ? "—"
            : formatCurrency(inputValues[currency], currency, selectedLocale, true, significantDigits);
        if (element.value !== formattedValue) {
          element.value = formattedValue;
        }
      }
    }
  });

  changeBackgroundColorFromId(inputField);
}

// 直接入力時の数値処理
function addCommasToInput(inputElement) {
  const originalCaretPos = inputElement.selectionStart;
  const originalSelectionEnd = inputElement.selectionEnd;
  const separators = getLocaleSeparators(selectedLocale);
  const rawValue = inputElement.value;
  const originalValue = parseInput(inputElement.value, selectedLocale);

  if (originalValue === "") {
    // 欄が実質的に空（空文字・区切り文字・空白だけ）の場合は空欄を維持する
    // （"0" を書き戻さない）。計算側は空欄を 0 として扱う。
    // 一方、解釈できない文字が入っている場合は表示と計算（0扱い）が
    // 食い違うため、従来どおり "0" に戻す。
    const contentWithoutSeparators = rawValue.replace(new RegExp(`\\${separators.groupSeparator}`, "g"), "").trim();
    if (contentWithoutSeparators !== "") {
      inputElement.value = "0";
      inputElement.selectionStart = 1;
      inputElement.selectionEnd = 1;
    }
    return;
  }

  let preSeparatorCount = (inputElement.value.slice(0, originalCaretPos).match(new RegExp(`\\${separators.groupSeparator}`, "g")) || []).length;

  let formattedValue;
  // 整数部が空の場合、整形で先頭に "0" が補われる（"." → "0."）。
  // その 1 文字分、カーソル位置も後ろへずらす必要がある。
  let leadingZeroAdded = false;
  if (originalValue.endsWith(".") || (originalValue.includes(".") && originalCaretPos > originalValue.indexOf("."))) {
    const parts = originalValue.split(".");
    const integerPart = parts[0];
    leadingZeroAdded = integerPart === "";
    // 整数部が空（小数点から入力を始めた場合）は 0 として整形する（NaN 表示を防ぐ）
    formattedValue = new Intl.NumberFormat(selectedLocale, { numberingSystem: "latn" }).format(parseFloat(integerPart) || 0);

    if (parts[1] !== undefined) {
      formattedValue += separators.decimalSeparator + parts[1];
    } else if (originalValue.endsWith(".")) {
      formattedValue += separators.decimalSeparator;
    }
  } else if (originalValue.includes(".")) {
    // 編集中（カーソルが小数点より前）は小数部を文字列のまま保持する。
    // formatCurrency は maximumFractionDigits で小数部を丸めるため使わない。
    const parts = originalValue.split(".");
    const integerPart = parts[0];
    leadingZeroAdded = integerPart === "";
    formattedValue = new Intl.NumberFormat(selectedLocale, { numberingSystem: "latn" }).format(parseFloat(integerPart) || 0);
    formattedValue += separators.decimalSeparator + parts[1];
  } else {
    const currencyId = inputElement.id;
    formattedValue = formatCurrency(originalValue, currencyId, selectedLocale, false);
  }

  let postSeparatorCount = (formattedValue.slice(0, originalCaretPos).match(new RegExp(`\\${separators.groupSeparator}`, "g")) || []).length;
  let diffSeparatorCount = postSeparatorCount - preSeparatorCount;

  if (inputElement.value !== formattedValue) {
    inputElement.value = formattedValue;

    if (originalCaretPos === 0 && originalSelectionEnd === originalValue.length) {
      inputElement.selectionStart = 0;
      inputElement.selectionEnd = formattedValue.length;
      return;
    }

    // 指数表記の展開など、区切り文字の増減では説明できない書き換えが起きたときは、
    // 元のキャレット位置が新しい値に対応しなくなるため、キャレットを末尾に置く
    // （例: "1e-8" を貼り付けると "0.00000001" になり、元の位置 4 のままだと途中に入る）
    const rawLengthWithoutSeparators = rawValue.replace(new RegExp(`\\${separators.groupSeparator}`, "g"), "").length;
    if (rawLengthWithoutSeparators !== originalValue.length) {
      inputElement.selectionStart = formattedValue.length;
      inputElement.selectionEnd = formattedValue.length;
      return;
    }

    let newCaretPos = originalCaretPos + diffSeparatorCount;

    // 先頭に "0" を補った場合、小数点より後ろにあったカーソルは補った 1 文字分ずらす。
    // ずらさないと "." → "0." でカーソルが小数点の手前に残り、続けて "5" を打つと "5." になる。
    if (leadingZeroAdded && originalCaretPos > originalValue.indexOf(".")) {
      newCaretPos += 1;
    }

    if (newCaretPos < 0) newCaretPos = 0;
    if (newCaretPos > formattedValue.length) newCaretPos = formattedValue.length;

    inputElement.selectionStart = newCaretPos;
    inputElement.selectionEnd = newCaretPos;
  }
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
  const updatedAt = new Date(timestamp * 1000);
  const userLocale = navigator.language || navigator.userLanguage;
  const formatter = new Intl.DateTimeFormat(userLocale, {
    ...dateTimeFormatOptions,
    numberingSystem: "latn", // numberingSystemを追加
  });
  const formattedDate = formatter.format(updatedAt);

  document.getElementById("last-updated").textContent = formattedDate;
  lastUpdatedTimestamp = timestamp;

  return formattedDate;
}

// ページ読み込みもしくは表示状態が変わった際の要素更新処理
export function checkAndUpdateElements() {
  // 端末時計がサーバー時刻より遅れていると負になるため、0にクランプする
  const diffTime = Math.max(0, Math.floor(Date.now() / 1000) - lastUpdatedTimestamp);
  const updatePricesElement = document.getElementById("update-prices");
  const lastUpdatedElement = document.getElementById("last-updated");

  updateElementClass(updatePricesElement, diffTime >= 610);
  updateElementClass(lastUpdatedElement, diffTime >= 610);

  // 既存のタイマーをクリア
  if (updateTimer) {
    clearTimeout(updateTimer);
  }

  // 610秒経過していない場合、残り時間をタイマーにセット
  if (diffTime < 610) {
    const remainingTime = (610 - diffTime) * 1000 + 1000; // ミリ秒に変換して1秒追加
    updateTimer = setTimeout(() => {
      checkAndUpdateElements();
    }, remainingTime);
  }
}

// タイマーのIDを保持するための変数を追加
let updateTimer = null;

function handleVisibilityChange() {
  if (document.hidden) {
    // 画面が非表示になったらタイマーをクリア
    if (updateTimer) {
      clearTimeout(updateTimer);
      updateTimer = null;
    }
    return;
  }

  // 画面が表示された時の処理
  checkAndUpdateElements();
}

// レート更新ボタンを押したとき
async function updateElementsBasedOnTimestamp() {
  // 端末時計がサーバー時刻より遅れていると負になるため、0にクランプする
  const diffTime = Math.max(0, Math.floor(Date.now() / 1000) - lastUpdatedTimestamp);

  const updatePricesElement = document.getElementById("update-prices");
  const lastUpdatedElement = document.getElementById("last-updated");

  if (diffTime >= 610) {
    // すぐにアニメーションを開始
    let svg = updatePricesElement.querySelector("svg");
    if (svg && !svg.classList.contains("rotated")) {
      svg.classList.add("rotated");
    }

    // 更新中の状態を設定
    updatePricesElement.classList.add("updating");

    // アニメーション開始時刻を記録
    const animationStartTime = Date.now();

    try {
      // データを取得
      await currencyManager.fetchCurrencyData(selectedCurrencies);
      const updatedDiffTime = Math.max(0, Math.floor(Date.now() / 1000) - lastUpdatedTimestamp);

      // 計算処理
      if (lastUpdatedField) {
        calculateValues(lastUpdatedField);
      }

      // 最低アニメーション持続時間を保証
      const animationDuration = Date.now() - animationStartTime;
      if (animationDuration < 800) {
        await new Promise((resolve) => setTimeout(resolve, 800 - animationDuration));
      }

      // 要素のクラスを更新
      updateElementClass(updatePricesElement, updatedDiffTime >= 610);
      updateElementClass(lastUpdatedElement, updatedDiffTime >= 610);
    } catch (error) {
      console.error("データの更新中にエラーが発生しました:", error);

      // エラー時も最低アニメーション時間を保証
      const animationDuration = Date.now() - animationStartTime;
      if (animationDuration < 800) {
        await new Promise((resolve) => setTimeout(resolve, 800 - animationDuration));
      }

      // エラー状態の表示
      updatePricesElement.classList.add("outdated");
      updatePricesElement.classList.remove("recent");
    } finally {
      // アニメーションを終了
      if (svg) {
        svg.classList.remove("rotated");
      }
      // 更新中の状態を解除
      updatePricesElement.classList.remove("updating");
    }
  }
}

// 変更後のupdateElementClass関数
function updateElementClass(element, isOutdated) {
  if (isOutdated) {
    element.classList.add("outdated");
    element.classList.remove("recent");
    // 自動更新が有効かつ更新中でなければ、直ちに更新処理を実行
    if (element.id === "update-prices" && autoUpdateEnabled && !element.classList.contains("updating")) {
      element.classList.add("updating");
      void updateElementsBasedOnTimestamp();
    }
  } else {
    element.classList.remove("outdated");
    element.classList.add("recent");
    element.classList.remove("updating");
  }
  element.style.visibility = "visible";
}

// 選択
function handleFocus(event) {
  event.target.select();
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
  currencyInputFields.forEach((input) => input.classList.remove("last-input-field"));

  const targetInput = document.getElementById(id);
  targetInput.classList.add("last-input-field");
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
    handleInputFormatting: formatInput = handleInputFormatting,
    calculateValues: recalculateValues = calculateValues,
  } = options;

  const clipboardShare = getLoadedClipboardShare() || (await loadClipboardShare());
  const clipboardData = await clipboardShare.readFromClipboard();
  if (clipboardData === null || clipboardData === undefined) {
    return false;
  }

  const inputElement = document.getElementById(currency);
  if (!inputElement) {
    return false;
  }

  inputElement.value = clipboardData;
  lastUpdatedField = currency;
  formatInput({ target: inputElement });
  recalculateValues(currency);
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

function prepareReloadAfterServiceWorkerControllerChange() {
  if (!("serviceWorker" in navigator)) {
    return { cancel: () => {} };
  }

  const reloadPage = () => {
    navigator.serviceWorker.removeEventListener("controllerchange", reloadPage);
    window.location.reload();
  };

  navigator.serviceWorker.addEventListener("controllerchange", reloadPage);
  return {
    cancel: () => {
      navigator.serviceWorker.removeEventListener("controllerchange", reloadPage);
    },
  };
}

// サイト更新ボタン
async function checkForUpdates(event) {
  lastClickEvent = event; // クリックイベントを保存
  if (isServiceWorkerUpdateBusy) {
    return;
  }

  const reloadAfterUpdate = isServiceWorkerUpdateReady ? prepareReloadAfterServiceWorkerControllerChange() : null;

  try {
    const result = isServiceWorkerUpdateReady ? await applyServiceWorkerUpdate() : await checkForServiceWorkerUpdates();

    if (result.status === "no-update") {
      reloadAfterUpdate?.cancel();
      const message = window.vanilla_i18n_instance.translate("showNotification.up");
      showNotification(message, lastClickEvent);
    } else if (result.status === "update-ready") {
      reloadAfterUpdate?.cancel();
      updateUpdateButtonState(true);
    } else if (result.status === "activating" || result.status === "busy") {
      return;
    } else if (result.status === "unavailable") {
      reloadAfterUpdate?.cancel();
      console.warn("No active service worker registration found");
    }
  } catch (error) {
    reloadAfterUpdate?.cancel();
    console.error("An error occurred while checking for updates:", error);
  }
}

function setupLazyLoadedPosDialogHandlers() {
  if (posDialogHandlersInitialized) {
    return;
  }

  posDialogHandlersInitialized = true;

  /**
   * ライトニングアドレスのダイアログの制御
   */
  const showAddressButton = document.getElementById("show-lightning-address-dialog");
  const lnDialog = document.getElementById("update-lightning-address-dialog");
  const lnDialogSubmitButton = document.getElementById("lightning-address-submit-button");
  const lnDialogCloseButton = document.getElementById("lightning-address-close-button");
  const lnDialogClearButton = document.getElementById("lightning-address-clear-button");
  const lnAddressForm = document.getElementById("lightning-address-form");

  if (!showAddressButton || !lnDialog || !lnDialogSubmitButton || !lnDialogCloseButton || !lnDialogClearButton || !lnAddressForm) {
    return;
  }

  // ダイアログを開く
  showAddressButton.addEventListener("click", async () => {
    await getPosInstance();
    lnDialog.showModal();
  });

  // ダイアログを閉じる
  lnDialogCloseButton.addEventListener("click", (event) => {
    event.preventDefault(); // フォームを送信しない
    lnDialog.close();
  });

  // フォームをクリアして設定
  lnDialogClearButton.addEventListener("click", async (event) => {
    event.preventDefault(); // フォームを送信しない
    const pos = await getPosInstance();
    pos.clearLnAddress();
    lnDialog.close();
  });

  // ライトニングアドレスのダイアログの外側をクリックして閉じる
  lnDialog.addEventListener("click", (event) => {
    const rect = lnDialog.getBoundingClientRect();
    const isInDialog = rect.top <= event.clientY && event.clientY <= rect.bottom && rect.left <= event.clientX && event.clientX <= rect.right;

    if (!isInDialog) {
      lnDialog.close();
    }
  });

  // アドレスを設定する
  lnDialogSubmitButton.addEventListener("click", async (event) => {
    const isValid = lnAddressForm.checkValidity();
    if (!isValid) {
      return;
    }

    const pos = await getPosInstance();
    pos.setLnAddress(lnAddressForm);
    updateLightningUiPlaceholder();
    event.preventDefault(); // フォームを送信しない
    lnDialog.close();
  });

  /**
   * 支払いインボイスのQRコードダイアログの制御
   */
  const showInvoiceButton = document.getElementById("show-invoice-dialog");
  const invoiceDialog = document.getElementById("lightning-invoice-dialog");
  const invoiceDialogCloseButton = document.getElementById("lightning-invoice-close-button");

  if (!showInvoiceButton || !invoiceDialog || !invoiceDialogCloseButton) {
    return;
  }

  // ダイアログを開く
  showInvoiceButton.addEventListener("click", async () => {
    const pos = await getPosInstance();
    invoiceDialog.showModal();
    pos.showInvoice();
  });

  // ダイアログを閉じる
  invoiceDialogCloseButton.addEventListener("click", async (event) => {
    event.preventDefault(); // フォームを送信しない
    invoiceDialog.close();
    const pos = await getPosInstance();
    pos.clearMessage();
  });

  // インボイスのダイアログの外側をクリックして閉じる
  invoiceDialog.addEventListener("click", (event) => {
    const rect = invoiceDialog.getBoundingClientRect();
    const isInDialog =
      rect.top <= event.clientY &&
      event.clientY <= rect.bottom &&
      rect.left <= event.clientX &&
      event.clientX <= rect.right;

    if (!isInDialog) {
      invoiceDialog.close();
      void getPosInstance().then((pos) => {
        pos.clearMessage();
      });
    }
  });
}

// index.htmlで使用する関数をグローバルスコープで使用できるようにwindowに追加する
window.satsRate = {
  calculateValues,
};
