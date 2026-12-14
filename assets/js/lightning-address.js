// ライトニングアドレスの正規表現
const addressRegExp = /^[A-Za-z0-9][A-Za-z0-9_\.\-]*@[A-Za-z0-9_\.\-]+\.[A-Za-z0-9]+$/;

export const DEFAULT_FETCH_TIMEOUT_MS = 10000;
export const DEFAULT_METADATA_CACHE_TTL_MS = 5 * 60 * 1000;

function createErrorWithName(message, name) {
  const error = new Error(message);
  error.name = name;
  return error;
}

async function fetchJsonWithTimeout(url, { signal, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, httpErrorMessage, timeoutMessage }) {
  if (signal?.aborted) {
    throw createErrorWithName("Aborted", "AbortError");
  }

  const controller = new AbortController();
  let timedOut = false;
  let timeoutId = null;
  let rejectRace;

  const racePromise = new Promise((_, reject) => {
    rejectRace = reject;
  });

  const onExternalAbort = () => {
    controller.abort();
    rejectRace(createErrorWithName("Aborted", "AbortError"));
  };

  if (signal) {
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
      rejectRace(createErrorWithName(timeoutMessage, "TimeoutError"));
    }, timeoutMs);
  }

  const requestPromise = (async () => {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(httpErrorMessage);
    }
    return res.json();
  })();

  // 競合で先に決着した後に他方の Promise が未処理拒否にならないようにする
  requestPromise.catch(() => {});
  racePromise.catch(() => {});

  try {
    return await Promise.race([requestPromise, racePromise]);
  } catch (error) {
    if (timedOut) {
      throw createErrorWithName(timeoutMessage, "TimeoutError");
    }
    if (signal?.aborted) {
      throw createErrorWithName("Aborted", "AbortError");
    }
    throw error;
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
    if (signal) {
      signal.removeEventListener("abort", onExternalAbort);
    }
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
      Boolean(this.data && this.data.tag === "payRequest" && this.data.callback) &&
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

      if (data?.status === "ERROR") {
        // 仕様上this.data.reasonが存在するはずなのでエラー理由をスローする
        // https://github.com/lnurl/luds/blob/luds/06.md
        if (data.reason) {
          throw new Error(data.reason);
        }
        // reason が無い場合は、技術的な応答内容ではなく汎用の案内文にする
        const message = window.vanilla_i18n_instance.translate("lightningAddress.errors.invalidAddress");
        throw new Error(message);
      }

      if (!data || data.tag !== "payRequest" || !data.callback) {
        const message = window.vanilla_i18n_instance.translate("lightningAddress.errors.invalidAddress");
        throw new Error(message);
      }

      this.data = data;
      this.#metadataFetchedAt = this.#now();
      return this.data;
    } catch (error) {
      this.invalidateCache();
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
    if (!this.data || this.data.tag !== "payRequest" || !this.data.callback) {
      const message = window.vanilla_i18n_instance.translate("lightningAddress.errors.invalidAddress");
      throw new Error(message);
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

    if (invoice?.status === "ERROR") {
      // 仕様上this.data.reasonが存在するはずなのでエラー理由をスローする
      // https://github.com/lnurl/luds/blob/luds/06.md
      if (invoice.reason) {
        throw new Error(invoice.reason);
      }
      // reason が無い場合は、技術的な応答内容ではなく汎用の案内文にする
      throw new Error(window.vanilla_i18n_instance.translate("lightningAddress.errors.cannotGetInvoice"));
    }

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
