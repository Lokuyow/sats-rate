// ライトニングアドレスの正規表現
const addressRegExp = /^[A-Za-z0-9][A-Za-z0-9_\.\-]*@[A-Za-z0-9_\.\-]+\.[A-Za-z0-9]+$/;

export const DEFAULT_FETCH_TIMEOUT_MS = 10000;
export const DEFAULT_METADATA_CACHE_TTL_MS = 5 * 60 * 1000;

function createAbortError() {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function createTimeoutError(message) {
  const error = new Error(message);
  error.name = "TimeoutError";
  return error;
}

/**
 * LUD-06 の payRequest 応答として必要な項目を満たしているか
 * @param {any} data
 * @returns {boolean}
 */
function isPayRequest(data) {
  return Boolean(data && data.tag === "payRequest" && data.callback);
}

/**
 * LUD-06 の `{ status: "ERROR", reason }` 応答ならエラーを投げる。
 * reason が無い場合は技術的な応答内容ではなく汎用の案内文にする。
 * https://github.com/lnurl/luds/blob/luds/06.md
 */
function throwIfLnurlError(data, fallbackMessageKey) {
  if (data?.status !== "ERROR") {
    return;
  }
  throw new Error(data.reason || window.vanilla_i18n_instance.translate(fallbackMessageKey));
}

/**
 * タイムアウトと外部 AbortSignal に対応した JSON 取得。
 * 中断・タイムアウト時は fetch 自体も abort し、応答を待たずに AbortError / TimeoutError で即座に拒否する。
 */
async function fetchJsonWithTimeout(url, { signal, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, httpErrorMessage, timeoutMessage }) {
  if (signal?.aborted) {
    throw createAbortError();
  }

  const controller = new AbortController();
  let rejectInterrupted;
  const interrupted = new Promise((_, reject) => {
    rejectInterrupted = reject;
  });

  // 理由付きエラーで先に決着させてから fetch を中断する（fetch 側の拒否理由に上書きされないようにする）
  const interrupt = (error) => {
    rejectInterrupted(error);
    controller.abort();
  };
  const onExternalAbort = () => interrupt(createAbortError());

  signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timeoutId =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => interrupt(createTimeoutError(timeoutMessage)), timeoutMs)
      : null;

  const request = (async () => {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(httpErrorMessage);
    }
    return res.json();
  })();

  // 競合で先に決着した後に他方の Promise が未処理拒否にならないようにする
  request.catch(() => {});
  interrupted.catch(() => {});

  try {
    return await Promise.race([request, interrupted]);
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
    signal?.removeEventListener("abort", onExternalAbort);
  }
}

export class LightningAddress {
  addressView = window.document.getElementById("lightning-address-output");
  addressInput = window.document.getElementById("lightning-address-input");
  #handleLanguageChange;

  #domain = "";
  #userName = "";
  #LightningAddressStr = "";
  #timeoutMs;
  #metadataCacheTtlMs;
  #now;
  #metadataFetchedAt = null;

  data = {};

  constructor(lightningAddressString, options = {}) {
    this.#LightningAddressStr = addressRegExp.test(lightningAddressString) ? lightningAddressString : "";
    const [userName, domain] = this.#LightningAddressStr.split("@");
    this.#domain = domain;
    this.#userName = userName;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.#metadataCacheTtlMs = options.metadataCacheTtlMs ?? DEFAULT_METADATA_CACHE_TTL_MS;
    this.#now = options.now ?? (() => Date.now());

    this.#updateView();

    // 言語変更イベントのリスナーを追加
    this.#handleLanguageChange = () => {
      this.#updateView();
    };
    window.addEventListener("languageChange", this.#handleLanguageChange);
  }

  dispose() {
    if (this.#handleLanguageChange) {
      window.removeEventListener("languageChange", this.#handleLanguageChange);
      this.#handleLanguageChange = null;
    }

    this.invalidateCache();
  }

  hasValidCachedMetadata() {
    return (
      this.#metadataFetchedAt !== null &&
      isPayRequest(this.data) &&
      this.#now() - this.#metadataFetchedAt < this.#metadataCacheTtlMs
    );
  }

  invalidateCache() {
    this.data = {};
    this.#metadataFetchedAt = null;
  }

  async fetchAddressData({ signal, timeoutMs = this.#timeoutMs, forceRefresh = false } = {}) {
    if (!this.#domain || !this.#userName) {
      return;
    }

    if (!forceRefresh && this.hasValidCachedMetadata()) {
      return this.data;
    }

    try {
      // Document: https://github.com/lnurl/luds/blob/luds/16.md
      const data = await fetchJsonWithTimeout(`https://${this.#domain}/.well-known/lnurlp/${this.#userName}`, {
        signal,
        timeoutMs,
        httpErrorMessage: window.vanilla_i18n_instance.translate("lightningAddress.errors.cannotFetchData"),
        timeoutMessage: window.vanilla_i18n_instance.translate("lightningAddress.errors.timeout"),
      });

      throwIfLnurlError(data, "lightningAddress.errors.invalidAddress");

      if (!isPayRequest(data)) {
        throw new Error(window.vanilla_i18n_instance.translate("lightningAddress.errors.invalidAddress"));
      }

      this.data = data;
      this.#metadataFetchedAt = this.#now();
      return this.data;
    } catch (error) {
      // 中断はメタデータの正否と無関係なので、有効なキャッシュは残す（forceRefresh 中断時など）
      if (error?.name !== "AbortError") {
        this.invalidateCache();
      }
      throw error;
    }
  }

  /**
   * 入力値の数量でインボイスを生成する
   * @param {number} amount ミリサトシ
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
   * @returns {Promise<object>}
   */
  async getInvoice(amount, { signal, timeoutMs = this.#timeoutMs } = {}) {
    if (!isPayRequest(this.data)) {
      throw new Error(window.vanilla_i18n_instance.translate("lightningAddress.errors.invalidAddress"));
    }

    // 数量のバリデーション
    if (amount > this.data.maxSendable || amount < (this.data.minSendable ?? 0)) {
      const minSats = (this.data.minSendable ?? 0) / 1000;
      const maxSats = this.data.maxSendable / 1000;
      const message = window.vanilla_i18n_instance.translate("lightningAddress.errors.invalidAmount", {
        min: minSats,
        max: maxSats,
      });
      throw new Error(message);
    }

    const callbackUrl = new URL(this.data.callback);

    // LNURL 仕様では callback は https が必須（Tor の .onion のみ http を許可）
    const isHttps = callbackUrl.protocol === "https:";
    const isOnionHttp = callbackUrl.protocol === "http:" && callbackUrl.hostname.endsWith(".onion");
    if (!isHttps && !isOnionHttp) {
      const message = window.vanilla_i18n_instance.translate("lightningAddress.errors.insecureCallback");
      throw new Error(message);
    }

    callbackUrl.searchParams.append("amount", amount);

    const invoice = await fetchJsonWithTimeout(callbackUrl, {
      signal,
      timeoutMs,
      httpErrorMessage: window.vanilla_i18n_instance.translate("lightningAddress.errors.cannotGetInvoice"),
      timeoutMessage: window.vanilla_i18n_instance.translate("lightningAddress.errors.timeout"),
    });

    throwIfLnurlError(invoice, "lightningAddress.errors.cannotGetInvoice");

    return invoice;
  }

  toString() {
    return this.#LightningAddressStr;
  }

  hasValidAddress() {
    return !!this.#LightningAddressStr;
  }

  #updateView() {
    const noAddressMessage = window.vanilla_i18n_instance.translate("lightningAddress.errors.noAddressSet");
    if (this.addressView) {
      this.addressView.value = this.#LightningAddressStr || noAddressMessage;
    }
    if (this.addressInput) {
      this.addressInput.value = this.#LightningAddressStr || "";
    }
  }
}
