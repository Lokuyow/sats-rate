import { loadJsonFromStorage } from "./storage.js";
import { showNotification } from "./notification.js";
import { isRateOutdated } from "./rateFreshness.js";
import { fetchRates, getRateSource, isBackupRates, shouldKeepStoredRates } from "./rateSources.js";

const RATES_STORAGE_KEY = "currencyRatesLS";
const NON_EXTERNAL_CURRENCIES = new Set(["sats", "btc"]);
// 保存データのうち、通貨コードではないキー
const RATE_METADATA_KEYS = new Set(["last_updated_at", "source_id"]);

function isValidStoredRates(data) {
  return data !== null && typeof data === "object" && !Array.isArray(data);
}

// 保存済みレートを読み出す。壊れたデータ（配列・プリミティブ）は「保存なし」として扱う
function loadStoredRates() {
  const storedData = loadJsonFromStorage(RATES_STORAGE_KEY, null);
  return isValidStoredRates(storedData) ? storedData : null;
}

export class CurrencyManager {
  #inFlightFetchCurrencyData = null;

  constructor() {
    if (CurrencyManager.instance) {
      return CurrencyManager.instance;
    }

    this.currencies = [];
    this.currencySymbols = {};
    this.currencyRates = {};
    this.onRatesUpdate = null;
    this.notifiedUnavailableCurrencies = [];

    CurrencyManager.instance = this;
  }

  async loadCurrencies() {
    try {
      const response = await fetch("./assets/data/currencies.json");
      const data = await response.json();
      this.currencies = data.map((item) => item.abbreviation);
      this.currencySymbols = data.reduce((acc, item) => {
        acc[item.abbreviation] = item.symbol;
        return acc;
      }, {});
    } catch (error) {
      console.error("Failed to load currency data:", error);
    }
  }

  setRatesUpdateCallback(callback) {
    this.onRatesUpdate = callback;
  }

  getExternalCurrencies(selectedCurrencies) {
    return selectedCurrencies.filter((currency) => !NON_EXTERNAL_CURRENCIES.has(currency));
  }

  // localStorage に保存済みの過去レートがあれば同期的に反映し、API 取得の要否を返す（Stale-While-Revalidate）
  hydrateCachedRates(selectedCurrencies) {
    const storedData = loadStoredRates();
    const externalCurrencies = this.getExternalCurrencies(selectedCurrencies);
    const hasExternalCurrencies = externalCurrencies.length > 0;

    if (storedData) {
      this.updateCurrencyRates(storedData);
      return {
        hasCachedRates: true,
        needsFetch: hasExternalCurrencies && this.doesNeedFetchAPI(storedData, externalCurrencies),
      };
    }

    this.currencyRates = {};
    return { hasCachedRates: false, needsFetch: hasExternalCurrencies };
  }

  // 実行中の取得があれば、その Promise をそのまま返して二重リクエストを防ぐ。
  // 呼び出し元は3か所（初期化・オンライン復帰・手動／自動更新）とも同じ
  // selectedCurrencies を渡すため、重なった呼び出しの引数が異なることはない。
  // 万一引数が異なる呼び出しが重なった場合は、先行する呼び出しが優先され、
  // 後続の呼び出し元にも先行側の結果（戻り値・例外）がそのまま返る。
  fetchCurrencyData(selectedCurrencies) {
    if (this.#inFlightFetchCurrencyData) {
      return this.#inFlightFetchCurrencyData;
    }

    const promise = this.#performFetchCurrencyData(selectedCurrencies).finally(() => {
      // 成功・失敗のどちらでもクリアし、次回の呼び出しで再取得できるようにする
      if (this.#inFlightFetchCurrencyData === promise) {
        this.#inFlightFetchCurrencyData = null;
      }
    });
    this.#inFlightFetchCurrencyData = promise;
    return promise;
  }

  async #performFetchCurrencyData(selectedCurrencies) {
    const storedData = loadStoredRates();
    const filteredCurrencies = this.getExternalCurrencies(selectedCurrencies);

    // sats / btc のみ表示の場合は外部レートが不要なため、APIを呼ばずに完了する
    if (filteredCurrencies.length === 0) {
      if (storedData) {
        this.updateCurrencyRates(storedData);
      } else {
        this.currencyRates = {};
      }
      return { status: "skipped-no-external" };
    }

    const needFetchAPI = this.doesNeedFetchAPI(storedData, filteredCurrencies);

    if (needFetchAPI) {
      try {
        const currencyData = await fetchRates(filteredCurrencies);
        if (shouldKeepStoredRates(storedData, currencyData, filteredCurrencies)) {
          throw new Error(`Stored rates are better than the rates from ${getRateSource(currencyData).name}`);
        }
        this.updateCurrencyRates(currencyData);
        localStorage.setItem(RATES_STORAGE_KEY, JSON.stringify(currencyData));
        const unavailableCurrencies = this.saveUnavailableCurrencies(filteredCurrencies, currencyData);
        // 自動更新のたびに同じ通知を出さないよう、新しく表示できなくなった通貨があるときだけ知らせる
        if (unavailableCurrencies.some((currency) => !this.notifiedUnavailableCurrencies.includes(currency))) {
          void this.notifyUnavailableCurrencies(unavailableCurrencies, currencyData);
        }
        this.notifiedUnavailableCurrencies = unavailableCurrencies;
        return { status: "fetched" };
      } catch (error) {
        console.error("Error fetching currency data:", error);
        await this.handleFetchError(storedData, filteredCurrencies);
        return { status: "error", error };
      }
    } else {
      console.log("Local storage data is up-to-date. Skipping API request.");
      this.updateCurrencyRates(storedData);
      return { status: "cache-hit" };
    }
  }

  doesNeedFetchAPI(storedData, filteredCurrencies) {
    if (!storedData) {
      return true;
    }
    const lastUpdatedAt = storedData.last_updated_at;
    const storedCurrencies = Object.keys(storedData).filter((key) => !RATE_METADATA_KEYS.has(key));
    // 予備の取得元にない通貨は、ほかの取得元が使えるようになっていれば取れるので、開き直すたびに試す
    const unavailableCurrencies = isBackupRates(storedData) ? [] : this.loadUnavailableCurrencies(lastUpdatedAt);
    const hasMissingCurrency = filteredCurrencies.some(
      (currency) => !storedCurrencies.includes(currency) && !unavailableCurrencies.includes(currency)
    );
    return hasMissingCurrency || this.isDataOutdated(lastUpdatedAt);
  }

  // API に要求してもレスポンスに含まれなかった通貨を、そのレスポンスの
  // last_updated_at と紐付けて記録する。返ってこない通貨があるせいで
  // doesNeedFetchAPI が毎回「要取得」と判定するのを防ぐため。
  saveUnavailableCurrencies(requestedCurrencies, currencyData) {
    const unavailableCurrencies = requestedCurrencies.filter((currency) => !(currency in currencyData));
    if (unavailableCurrencies.length === 0) {
      localStorage.removeItem("unavailableCurrenciesLS");
      return unavailableCurrencies;
    }
    localStorage.setItem(
      "unavailableCurrenciesLS",
      JSON.stringify({
        currencies: unavailableCurrencies,
        last_updated_at: currencyData.last_updated_at,
      })
    );
    return unavailableCurrencies;
  }

  loadUnavailableCurrencies(lastUpdatedAt) {
    const stored = loadJsonFromStorage("unavailableCurrenciesLS", null);
    if (!stored || stored.last_updated_at !== lastUpdatedAt || !Array.isArray(stored.currencies)) {
      return [];
    }
    return stored.currencies;
  }

  updateCurrencyRates(currencyData) {
    this.currencyRates = currencyData;
    this.onRatesUpdate?.(this.currencyRates);
  }

  async waitForI18n() {
    const i18n = window.vanilla_i18n_instance;
    if (i18n?.ready && !i18n.isReady) {
      await i18n.ready;
    }
    return i18n;
  }

  // 予備の取得元は一部の通貨しか扱わないことがあるため、金額を表示できない通貨を知らせる
  async notifyUnavailableCurrencies(unavailableCurrencies, currencyData) {
    const i18n = await this.waitForI18n();
    const source = getRateSource(currencyData).name;
    const currencies = unavailableCurrencies.map((currency) => currency.toUpperCase()).join(", ");
    const message =
      i18n?.translate("alerts.sourceMissingRates", { source, currencies }) ||
      `取得元（${source}）にレートがないため、次の通貨の金額を表示できません: ${currencies}`;
    showNotification(message, undefined, "right", { dismissible: true, position: "top" });
  }

  async handleFetchError(storedData, requestedCurrencies = []) {
    if (storedData) {
      this.updateCurrencyRates(storedData);
    }

    const i18n = await this.waitForI18n();

    if (storedData) {
      let message = i18n?.translate("alerts.fetchErrorWithData") || "最新価格レートの取得に失敗しました。過去のデータを表示しています。";

      // 保存データに無い通貨は金額を表示できないため、その旨もあわせて知らせる
      const missingCurrencies = requestedCurrencies.filter((currency) => !(Number(storedData[currency]) > 0));
      if (missingCurrencies.length > 0) {
        const formattedCurrencies = missingCurrencies.map((currency) => currency.toUpperCase()).join(", ");
        const missingMessage =
          i18n?.translate("alerts.fetchErrorMissingRates", {
            currencies: formattedCurrencies,
          }) || `次の通貨のレートが保存データにないため、金額を表示できません: ${formattedCurrencies}`;
        message = `${message}\n${missingMessage}`;
      }

      console.log(message);
      console.log(this.currencyRates);
      // 失敗の通知は読むのに時間がかかるため、閉じるボタンで消すまで表示し続ける
      // 表示位置は金額欄に被らないよう画面上部にする（オーナー要望）
      showNotification(message, undefined, "right", { dismissible: true, position: "top" });
    } else {
      const message = i18n?.translate("alerts.fetchErrorNoData") || "価格レートの取得に失敗しました。時間をおいてリロードをして下さい。";
      alert(message);
    }
  }

  isDataOutdated(lastUpdatedAt) {
    return isRateOutdated(lastUpdatedAt);
  }

  // 通貨ごとの入力行を描画し、通貨コード → 入力欄（<input>）の Map を返す
  updateCurrencyInputs(selectedCurrencies) {
    const container = document.querySelector(".currency-inputs-container");
    container.innerHTML = "";
    const batchFragment = document.createDocumentFragment();
    const inputElementMap = new Map();
    let renderedRows = 0;

    selectedCurrencies.forEach((currency) => {
      const currencyInputField = this.createCurrencyInputField(currency);
      if (!currencyInputField) {
        return;
      }

      const inputElement = currencyInputField.querySelector("input.currency-input");
      if (inputElement) {
        inputElementMap.set(currency, inputElement);
      }

      batchFragment.appendChild(currencyInputField);
      renderedRows += 1;
    });

    container.appendChild(batchFragment);
    container.style.gridTemplateRows = `repeat(${renderedRows}, 1fr)`;
    return inputElementMap;
  }

  createCurrencyInputField(currency) {
    const currencySymbol = this.currencySymbols[currency];
    const hasBuiltInIcon = currency === "btc" || currency === "sats";

    if (!hasBuiltInIcon && typeof currencySymbol !== "string") {
      console.warn(`Skipping unknown currency code: ${currency}`);
      return null;
    }

    // 左側のボタン（ペースト）
    const leftButton = document.createElement("button");
    leftButton.className = "currency-icons normal-btn";
    leftButton.id = `paste-${currency}`;
    leftButton.dataset.currency = currency;
    const currencyDisplay = currency === "sats" ? "sats" : currency.toUpperCase();
    leftButton.setAttribute("aria-label", `Paste the value of ${currencyDisplay}`);

    // 通貨シンボルを表示するための span 要素
    const symbolSpan = document.createElement("span");
    symbolSpan.className = "currency-icon-span";

    if (hasBuiltInIcon) {
      const bitcoinIconDiv = document.createElement("div");
      bitcoinIconDiv.className = "bitcoin-icon";
      symbolSpan.appendChild(bitcoinIconDiv);
    } else {
      symbolSpan.textContent = currencySymbol;
    }

    leftButton.appendChild(symbolSpan);

    // スタイル調整
    if (typeof currencySymbol === "string") {
      switch (currencySymbol.length) {
        case 2:
          leftButton.style.fontWeight = "500";
          leftButton.style.fontSize = "1.2rem";
          leftButton.style.letterSpacing = "-1px";
          break;
        case 3:
          leftButton.style.fontWeight = "700";
          leftButton.style.fontSize = "0.9rem";
          leftButton.style.letterSpacing = "-1px";
          break;
        case 4:
          leftButton.style.fontWeight = "700";
          leftButton.style.fontSize = "0.82rem";
          leftButton.style.letterSpacing = "-1px";
        default:
          break;
      }
    }

    // 入力フィールド
    const input = document.createElement("input");
    input.className = "currency-input";
    if (currency === "sats") {
      input.classList.add("currency-input-sats");
    } else if (currency === "btc") {
      input.classList.add("currency-input-btc");
    } else {
      input.classList.add("currency-input-other");
    }
    input.type = "text";
    input.id = currency;
    input.setAttribute("aria-label", `Amount of ${currencyDisplay}`);
    input.inputMode = "decimal";

    // 右側のボタン（コピー）
    const rightButton = document.createElement("button");
    rightButton.className = "currency-units dark-btn";
    rightButton.id = `copy-${currency}`;
    rightButton.dataset.currency = currency;
    rightButton.setAttribute("aria-label", `Copy the value of ${currencyDisplay}`);
    rightButton.textContent = currencyDisplay;

    // 要素をフラグメントに追加
    const fragment = document.createDocumentFragment();
    fragment.appendChild(leftButton);
    fragment.appendChild(input);
    fragment.appendChild(rightButton);

    return fragment;
  }
}

export const currencyManager = new CurrencyManager();
