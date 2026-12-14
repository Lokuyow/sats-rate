import { formatCurrency, parseInput } from "./numberUtils.js";
import { LightningAddress } from "./lightning-address.js";

export const QR_CODE_STYLING_SCRIPT_URL = "https://cdn.jsdelivr.net/npm/qr-code-styling@1.9.2/lib/qr-code-styling.js";
export const QR_CODE_STYLING_INTEGRITY = "sha384-P7sw4KeI1SDhOs6wYFsBysIIHFqMTgG4y9vunEfL8ZuV0WhnHsh9MRu9Rso17MtY";
let qrCodeStylingPromise = null;

export function loadQrCodeStyling() {
  if (window.QRCodeStyling) {
    return Promise.resolve(window.QRCodeStyling);
  }

  if (!qrCodeStylingPromise) {
    qrCodeStylingPromise = new Promise((resolve, reject) => {
      const script = window.document.createElement("script");
      script.src = QR_CODE_STYLING_SCRIPT_URL;
      script.integrity = QR_CODE_STYLING_INTEGRITY;
      script.crossOrigin = "anonymous";
      script.async = true;
      script.dataset.osatsExternal = "qr-code-styling";
      script.onload = () => {
        if (window.QRCodeStyling) {
          qrCodeStylingPromise = null;
          resolve(window.QRCodeStyling);
          return;
        }

        qrCodeStylingPromise = null;
        script.remove?.();
        reject(new Error("QRCodeStyling did not initialize correctly."));
      };
      script.onerror = () => {
        qrCodeStylingPromise = null;
        script.remove?.();
        reject(new Error("Failed to load QRCodeStyling."));
      };

      window.document.head.appendChild(script);
    });
  }

  return qrCodeStylingPromise;
}

/**
 * POS機能
 * ライトニングアドレスを保管して入力された金額のインボイスのQRコードの表示を行う。
 */
export class Pos {
  localStorageKey = "POS:LnAddress";
  #getQrCodeConfig(data) {
    return {
      width: 360,
      height: 360,
      type: "svg",
      data,
      image: "./assets/images/icon.svg",
      margin: 6,
      dotsOptions: {
        color: "#000000",
        type: "rounded",
      },
      backgroundOptions: {
        color: "#ffffff",
      },
      imageOptions: {
        imageSize: 0.3,
        crossOrigin: "anonymous",
        margin: 6,
      },
    };
  }

  // LightningAddressクラスのインスタンス
  #lnAddress;

  #qrWrapper = window.document.getElementById("lightning-pos-qr-box");
  #messageArea = window.document.getElementById("pos-message");
  #posPayButton = window.document.getElementById("show-invoice-dialog");
  #loader = window.document.querySelector?.("#lightning-invoice-dialog .loader") ?? null;

  // 進行中のインボイス取得を世代番号と AbortController で管理する
  #requestGeneration = 0;
  #abortController = null;
  #isRequesting = false;
  #lightningAddressOptions = {};

  constructor(options = {}) {
    this.#lightningAddressOptions = options.lightningAddressOptions ?? {};
  }

  get isRequesting() {
    return this.#isRequesting;
  }

  cancelInvoiceRequest() {
    this.#requestGeneration += 1;
    if (this.#abortController) {
      this.#abortController.abort();
      this.#abortController = null;
    }
    this.#isRequesting = false;
    this.#setLoading(false);
  }

  #setLightningAddressInstance(lightningAddress) {
    this.cancelInvoiceRequest();
    this.#lnAddress?.dispose?.();
    this.#lnAddress = lightningAddress;
  }

  initialize() {
    // ローカルストレージからアドレスを取得
    this.#setLightningAddressInstance(
      new LightningAddress(window.localStorage.getItem(this.localStorageKey) ?? "", this.#lightningAddressOptions)
    );

    this.#updatePosPayButton();
  }

  setLnAddress(form) {
    const formData = new FormData(form);

    this.#setLightningAddressInstance(
      new LightningAddress(formData.get("lightning-address") ?? "", this.#lightningAddressOptions)
    );

    if (!this.#lnAddress.hasValidAddress()) {
      console.warn(`Pos: invalid address: ${formData.get("lightning-address")}`);

      return;
    }

    this.#updatePosPayButton();

    window.localStorage.setItem(this.localStorageKey, this.#lnAddress.toString());
  }

  get selectedLocale() {
    return window.selectedLocale;
  }

  get currencyRates() {
    return window.currencyRates;
  }

  get baseCurrencyValue() {
    return window.baseCurrencyValue;
  }

  #getResolvedLocale() {
    return (
      this.selectedLocale ||
      window.navigator?.language ||
      window.navigator?.languages?.[0] ||
      globalThis.navigator?.language ||
      globalThis.navigator?.languages?.[0]
    );
  }

  getBaseCurrency() {
    return Object.keys(this.baseCurrencyValue || {})[0];
  }

  getBaseCurrencyAmount() {
    const currency = this.getBaseCurrency();
    return Number(this.baseCurrencyValue[currency]);
  }

  getCurrencyRate(currency) {
    return this.currencyRates[currency];
  }

  calculateSatsValue() {
    // satsの値を直接取得できるか確認
    const satsInput = window.document.getElementById("sats");
    if (satsInput) {
      const selectedLocale = this.#getResolvedLocale();
      const satsAmount = parseInt(parseInput(satsInput.value, selectedLocale), 10);
      // 「—」表示や空欄など数値化できない入力は NaN になるため、金額として扱わず null を返す
      return Number.isFinite(satsAmount) ? satsAmount : null;
    }

    // 取得できなかった場合、計算
    const currency = this.getBaseCurrency();
    const value = this.getBaseCurrencyAmount();

    if (!currency || value === undefined || value === null) {
      console.error("Missing data for calculation");
      return null;
    }

    let satsAmount;

    if (currency === "sats") {
      satsAmount = Math.round(value);
    } else if (currency === "btc") {
      satsAmount = Math.round(value * 1e8);
    } else {
      const rate = this.getCurrencyRate(currency);
      if (!rate) {
        console.error("Rate not found for currency:", currency);
        return null;
      }
      satsAmount = Math.round(value / (rate / 1e8));
    }

    // 非有限の値（NaN / Infinity）が金額として下流に渡らないようにする
    if (!Number.isFinite(satsAmount)) {
      return null;
    }

    return satsAmount || null;
  }

  async showInvoice() {
    this.cancelInvoiceRequest();
    this.clearMessage();
    this.#clearQrCode();

    const satsAmount = this.calculateSatsValue();
    if (satsAmount === null) {
      this.#clearCurrentAmounts();
      this.#setLoading(false);
      this.#setMessage(window.vanilla_i18n_instance.translate("pos.errors.invalidAmount"));
      return;
    }

    this.#showCurrentAmounts(satsAmount);

    if (!this.#lnAddress || !this.#lnAddress.hasValidAddress()) {
      this.#setLoading(false);
      return;
    }

    this.#setLoading(true);
    const qrCodeLibraryPromise = loadQrCodeStyling();
    // リクエスト中断時に未処理拒否にならないようにする
    qrCodeLibraryPromise.catch(() => {});

    await this.#generateInvoice(satsAmount, qrCodeLibraryPromise);
  }

  #isCurrentGeneration(generation, signal) {
    return this.#requestGeneration === generation && !signal.aborted;
  }

  // 支払いボタン押下時
  async #generateInvoice(satsAmount, qrCodeLibraryPromise) {
    const generation = ++this.#requestGeneration;
    const abortController = new AbortController();
    this.#abortController = abortController;
    this.#isRequesting = true;

    try {
      await this.#lnAddress.fetchAddressData({ signal: abortController.signal });
      if (!this.#isCurrentGeneration(generation, abortController.signal)) {
        return;
      }

      const invoice = await this.#lnAddress.getInvoice(satsAmount * 1000, { signal: abortController.signal });
      if (!this.#isCurrentGeneration(generation, abortController.signal)) {
        return;
      }

      const QRCodeStyling = await (qrCodeLibraryPromise || loadQrCodeStyling());
      if (!this.#isCurrentGeneration(generation, abortController.signal)) {
        return;
      }

      this.#clearQrCode();
      const qrCode = new QRCodeStyling(this.#getQrCodeConfig(invoice.pr));
      qrCode.append(this.#qrWrapper);
    } catch (error) {
      if (!this.#isCurrentGeneration(generation, abortController.signal)) {
        return;
      }

      let message;

      // 翻訳されたメッセージを取得
      const translatedMessage = window.vanilla_i18n_instance.translate("pos.errors.invoiceCreationFailed");

      if (error.message) {
        message = error.message;
      } else if (typeof error === "object") {
        message = JSON.stringify(error);
      } else {
        message = `Error: ${translatedMessage}`;
      }

      this.#setMessage(`${translatedMessage} error: ${message}`);
    } finally {
      if (this.#requestGeneration === generation) {
        this.#abortController = null;
        this.#isRequesting = false;
        this.#setLoading(false);
      }
    }
  }

  clearLnAddress() {
    this.#setLightningAddressInstance(new LightningAddress("", this.#lightningAddressOptions));
    this.#updatePosPayButton();
    window.localStorage.removeItem(this.localStorageKey);
    this.#clearQrCode();
  }

  #showCurrentAmounts(satsAmount) {
    const satsInput = window.document.getElementById("sats");
    let satsFormatAmount;

    if (satsInput) {
      satsFormatAmount = satsInput.value;
    } else {
      satsFormatAmount = formatCurrency(satsAmount, "sats", this.#getResolvedLocale());
    }

    const baseCurrency = this.getBaseCurrency();
    let baseCurrencyValue = "";
    const baseUnitElement = window.document.getElementById("base-unit");

    // 'sats'の場合はbaseCurrencyとbaseCurrencyValueを空欄にする
    if (baseCurrency && baseCurrency !== "sats") {
      baseCurrencyValue = window.document.getElementById(baseCurrency)?.value || "";
      if (baseUnitElement) {
        baseUnitElement.innerText = baseCurrency.toUpperCase();
      }
    } else if (baseUnitElement) {
      baseUnitElement.innerText = "";
    }

    const currentSatsElement = window.document.getElementById("current-sats");
    if (currentSatsElement) {
      currentSatsElement.innerText = satsFormatAmount;
    }
    const currentBaseElement = window.document.getElementById("current-base");
    if (currentBaseElement) {
      currentBaseElement.innerText = baseCurrencyValue;
    }
  }

  #clearCurrentAmounts() {
    const currentSatsElement = window.document.getElementById("current-sats");
    if (currentSatsElement) {
      currentSatsElement.innerText = "";
    }
    const currentBaseElement = window.document.getElementById("current-base");
    if (currentBaseElement) {
      currentBaseElement.innerText = "";
    }
    const baseUnitElement = window.document.getElementById("base-unit");
    if (baseUnitElement) {
      baseUnitElement.innerText = "";
    }
  }

  #setLoading(isLoading) {
    if (this.#loader) {
      this.#loader.hidden = !isLoading;
    }
  }

  #clearQrCode() {
    if (this.#qrWrapper) {
      this.#qrWrapper.innerHTML = "";
    }
  }

  // エラーメッセージなどを表示する
  #setMessage(message) {
    if (!this.#messageArea) {
      return;
    }

    this.#messageArea.innerHTML = "";
    const p = window.document.createElement("p");
    p.innerText = message;

    this.#messageArea.appendChild(p);
  }

  clearMessage() {
    if (this.#messageArea) {
      this.#messageArea.innerHTML = "";
    }
  }

  // 請求書を表示のボタンの状態を切り替える
  #updatePosPayButton() {
    if (this.#posPayButton) {
      this.#posPayButton.disabled = !this.#lnAddress || !this.#lnAddress.hasValidAddress();
    }
  }
}
