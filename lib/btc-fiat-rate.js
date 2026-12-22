/**
 * btc-fiat-rate 0.3.1: ビットコインの対法定通貨レートを、複数の取得元から優先順に取得する。
 *
 * @license MIT
 * Copyright (c) 2026 Lokuyow
 *
 * ライセンスはこのコードだけのもの。取得元の API には別の規約があり、既定の取得元のままなら非商用向け。
 * 使う前に README の「取得元の規約」を読むこと。
 *
 * - 平均はしない。優先順に1つずつ試し、最初に使えた取得元の値をそのまま返す。
 * - 1つの結果に複数の取得元の値を混ぜない。出典を1つに決められるようにするため。
 * - 依存パッケージなし。ブラウザ、Cloudflare Workers、Node.js 22 以降で動く。
 *
 * レートはすべて「1 BTC あたりの額」。通貨コードは小文字で扱う。
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** 1つの取得元を待つ上限 */
const DEFAULT_TIMEOUT_MS = 5_000;
/**
 * 取得元の時刻がこれより古い値は「古い」とみなし、次の取得元を試す。
 * mempool.space の更新は、公開ソースの初期値だと1時間に1回なので、30分の余裕を持たせている。
 */
const DEFAULT_MAX_AGE_MS = 90 * MINUTE_MS;
/** 古く見える2つの取得元の時刻がこの差以内なら、端末の時計のほうが進んでいるとみなす */
const CLOCK_AGREE_MS = 10 * MINUTE_MS;

/* ------------------------------------------------------------------ *
 * 取得元
 * ------------------------------------------------------------------ */

/**
 * 取得元。この形のオブジェクトを自分で書いて sources に加えてもよい。
 *
 * @typedef {object} RateSource
 * @property {string} id 保存データに残す識別子
 * @property {string} name 画面に出す名前
 * @property {{text: string, url: string}} credit 出典表示
 * @property {(code: string) => boolean} supports その通貨を扱えるか
 * @property {(codes: string[], fetchJson: (url: string) => Promise<any>) => Promise<{rates: Record<string, any>, updatedAt: number}>} fetch
 *   rates は小文字の通貨コードごとの値、updatedAt は取得元が示す時刻（ミリ秒）
 */

/**
 * @typedef {object} RateResult
 * @property {Record<string, number>} rates 1 BTC あたりの額
 * @property {string[]} missing 使った取得元にレートがなかった通貨
 * @property {number} updatedAt 取得元が示す時刻（ミリ秒）
 * @property {RateSource} source 使った取得元
 */

/** @typedef {{source: string, message: string}} SourceError 取得元の id と、使えなかった理由 */

/**
 * CoinGecko のキーなし公開 API。出典表示が必要。回数制限が厳しく、超えると 429 が返る
 * @returns {RateSource}
 */
export function coingecko() {
  return {
    id: "coingecko",
    name: "CoinGecko",
    credit: { text: "Powered by CoinGecko API", url: "https://www.coingecko.com/en/api/" },
    supports: () => true,
    async fetch(codes, fetchJson) {
      const query = `ids=bitcoin&vs_currencies=${codes.join(",")}&include_last_updated_at=true&precision=full`;
      const body = await fetchJson(`https://api.coingecko.com/api/v3/simple/price?${query}`);
      const { last_updated_at: updatedAt, ...rates } = body.bitcoin;
      return { rates, updatedAt: updatedAt * 1000 };
    },
  };
}

const COINLORE_FIAT = new Set(
  ("aed afn all amd ang aoa ars aud awg azn bam bbd bdt bgn bhd bif bmd bnd bob brl bsd btn bwp byn bzd cad cdf chf clf clp " +
    "cnh cny cop crc cup cve czk djf dkk dop dzd egp ern etb eur fjd fkp gbp gel ggp ghs gip gmd gnf gtq gyd hkd hnl htg huf " +
    "idr ils imp inr iqd irr isk jep jmd jod jpy kes kgs khr kmf kpw krw kwd kyd kzt lak lbp lkr lrd lsl lyd mad mdl mga mkd " +
    "mmk mnt mop mru mur mvr mwk mxn myr mzn nad ngn nio nok npr nzd omr pab pen pgk php pkr pln pyg qar ron rsd rub rwf sar " +
    "sbd scr sdg sek sgd shp sle sos srd ssp stn svc syp szl thb tjs tmt tnd top try ttd twd tzs uah ugx usd uyu uzs ves vnd " +
    "vuv wst xaf xag xau xcd xdr xof xpf yer zar zmw").split(" ")
);
const COINLORE_BTC_ID = "90";
/** 暗号資産は通貨として指定できないため、USD 建ての価格の比から求める */
const COINLORE_CRYPTO_IDS = {
  eth: "80", ltc: "1", bch: "2321", bnb: "2710", eos: "2679",
  xrp: "58", xlm: "89", link: "2751", dot: "45219", yfi: "44710",
};
/** 1回に指定できる通貨の上限 */
const COINLORE_MAX_VS = 10;

/**
 * CoinLore。キー不要。出典リンクが必要
 * @returns {RateSource}
 */
export function coinlore() {
  // Object.hasOwn は Safari 15.3 以前などにない
  const isCrypto = (code) => Object.prototype.hasOwnProperty.call(COINLORE_CRYPTO_IDS, code);
  return {
    id: "coinlore",
    name: "CoinLore",
    credit: { text: "Data provided by CoinLore", url: "https://www.coinlore.com/" },
    supports: (code) => COINLORE_FIAT.has(code) || isCrypto(code),
    async fetch(codes, fetchJson) {
      const cryptos = codes.filter(isCrypto);
      const fiats = codes.filter((code) => !isCrypto(code));
      if (cryptos.length > 0 && !fiats.includes("usd")) fiats.push("usd");

      // 10通貨を超えたら、USD 建ての価格と為替の一覧から求める。何通貨でも問い合わせは2件で済む
      const useTable = fiats.length > COINLORE_MAX_VS;
      const ids = [COINLORE_BTC_ID, ...cryptos.map((code) => COINLORE_CRYPTO_IDS[code])];
      const [{ data, meta }, table] = await Promise.all([
        fetchJson(`https://api.coinlore.net/api/v2/price/?ids=${ids.join(",")}&vs=${useTable ? "usd" : fiats.join(",")}`),
        useTable ? fetchJson("https://api.coinlore.net/api/v2/currencies/") : { data: [] },
      ]);

      // 値が欠けていれば計算結果が 0 や Infinity になり、readSource で除かれる
      const { prices } = data[COINLORE_BTC_ID];
      const btcUsd = toRate(prices.USD);
      const rates = {};
      for (const { code, rate_per_usd: perUsd } of table.data) rates[code.toLowerCase()] = btcUsd * toRate(perUsd);
      for (const [code, price] of Object.entries(prices)) rates[code.toLowerCase()] = toRate(price);
      for (const code of cryptos) rates[code] = btcUsd / toRate(data[COINLORE_CRYPTO_IDS[code]]?.prices.USD);
      return { rates, updatedAt: Date.parse(meta.synced_at) };
    },
  };
}

const MEMPOOL_CURRENCIES = new Set(["usd", "eur", "gbp", "cad", "chf", "aud", "jpy"]);

/**
 * mempool.space。キー不要。7通貨だけ
 * @returns {RateSource}
 */
export function mempoolSpace() {
  return {
    id: "mempool",
    name: "mempool.space",
    credit: { text: "mempool.space", url: "https://mempool.space/" },
    supports: (code) => MEMPOOL_CURRENCIES.has(code),
    async fetch(codes, fetchJson) {
      const body = await fetchJson("https://mempool.space/api/v1/prices");
      return {
        rates: Object.fromEntries(codes.map((code) => [code, body[code.toUpperCase()]])),
        updatedAt: body.time * 1000,
      };
    },
  };
}

/**
 * 既定の取得元。先頭ほど優先
 * @returns {RateSource[]}
 */
export function defaultSources() {
  return [coingecko(), coinlore(), mempoolSpace()];
}

/* ------------------------------------------------------------------ *
 * 取得（保存なし）
 * ------------------------------------------------------------------ */

/** どの取得元からも使える値が得られなかったときのエラー。errors に取得元ごとの理由が入る */
export class BtcRateError extends Error {
  /** @param {SourceError[]} errors */
  constructor(errors) {
    super(`BTC rate unavailable (${errors.map(({ source, message }) => `${source}: ${message}`).join("; ")})`);
    this.name = "BtcRateError";
    this.errors = errors;
  }
}

/**
 * 優先順に取得し、必要な通貨がそろった最初の取得元の値を返す。
 *
 * @param {object} options
 * @param {string[]} options.codes 通貨コード（例: ["jpy", "usd"]）
 * @param {RateSource[]} [options.sources] 取得元。先頭ほど優先
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxAgeMs]
 * @param {typeof fetch} [options.fetch]
 * @param {() => number} [options.now]
 * @returns {Promise<RateResult & {stale: boolean, errors: SourceError[]}>}
 *   stale は、古い値しか得られなかったとき true。errors は、使えなかった取得元とその理由。
 */
export async function fetchBtcRates({
  codes,
  sources = defaultSources(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  fetch: fetchFn = (...args) => globalThis.fetch(...args),
  now = Date.now,
}) {
  const wanted = normalizeCodes(codes);
  const errors = [];
  let bestPartial = null;
  const staleResults = [];

  for (const source of orderByCoverage(sources, wanted)) {
    let result;
    try {
      result = await readSource(source, wanted, (url) => fetchJson(url, fetchFn, timeoutMs));
    } catch (error) {
      errors.push({ source: source.id, message: error.message });
      continue;
    }

    if (now() - result.updatedAt > maxAgeMs) {
      errors.push({ source: source.id, message: "stale data" });
      // 別々の取得元が同じころに止まることは考えにくいので、時刻がそろえば端末の時計のずれとみなす
      const twin = staleResults.find((other) => Math.abs(other.updatedAt - result.updatedAt) <= CLOCK_AGREE_MS);
      if (twin) return { ...(twin.missing.length <= result.missing.length ? twin : result), stale: false, errors };
      staleResults.push(result);
      continue;
    }

    if (result.missing.length > 0) {
      // 足りない通貨がある。全部そろう取得元がほかになければ、欠けがいちばん少ないものを使う
      errors.push({ source: source.id, message: `missing ${result.missing.join(", ")}` });
      if (!bestPartial || result.missing.length < bestPartial.missing.length) bestPartial = result;
      continue;
    }

    return { ...result, stale: false, errors };
  }

  if (bestPartial) return { ...bestPartial, stale: false, errors };
  if (staleResults.length > 0) {
    const newest = staleResults.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));
    return { ...newest, stale: true, errors };
  }
  throw new BtcRateError(errors);
}

/** 必要な通貨をすべて扱える取得元を先に、一部だけ扱える取得元を後に並べる */
function orderByCoverage(sources, codes) {
  const full = sources.filter((source) => codes.every((code) => source.supports(code)));
  const partial = sources.filter((source) => !full.includes(source) && codes.some((code) => source.supports(code)));
  return [...full, ...partial];
}

async function readSource(source, codes, fetchJsonForSource) {
  const { rates: rawRates, updatedAt } = await source.fetch(codes.filter((code) => source.supports(code)), fetchJsonForSource);
  if (!Number.isFinite(updatedAt)) throw new Error("invalid timestamp");

  const rates = {};
  const missing = [];
  for (const code of codes) {
    const rate = toRate(rawRates[code]);
    if (rate === null) missing.push(code);
    else rates[code] = rate;
  }
  if (Object.keys(rates).length === 0) throw new Error("no usable rates");
  return { rates, missing, updatedAt, source };
}

async function fetchJson(url, fetchFn, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
  try {
    const response = await fetchFn(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/** 正の有限の数だけを通す。CoinLore は数値を文字列で返す */
function toRate(value) {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number > 0 ? number : null;
}

function normalizeCodes(codes) {
  const normalized = [...new Set(codes.map((code) => code.toLowerCase()))];
  if (normalized.length === 0) throw new TypeError("codes must not be empty");
  return normalized;
}

/* ------------------------------------------------------------------ *
 * 取得（保存あり）
 * ------------------------------------------------------------------ */

/**
 * 取得した値を保存し、新しいうちは使い回すクライアントを作る。
 *
 * @param {object} [options]
 * @param {RateSource[]} [options.sources] 取得元。先頭ほど優先
 * @param {Storage|null} [options.storage] getItem / setItem / removeItem を持つもの。既定は localStorage
 * @param {string} [options.storageKey]
 * @param {number} [options.refreshMs] 取得してからこの時間は再取得しない
 * @param {number} [options.retryMs] 新しい値が得られなかったあと、この時間は再取得しない
 * @param {number} [options.keepMs] 新しい値が得られないとき、この時間までの値なら古い値として返す。
 *   CoinGecko の規約が保存データを24時間以内に更新するよう求めているので、既定より長くしない
 * @param {(errors: SourceError[]) => void} [options.onErrors] 失敗した取得元があったときに呼ぶ。ここで起きた例外は取得に影響しない
 * 残りの項目は fetchBtcRates と同じ。
 */
export function createRateClient({
  sources = defaultSources(),
  storage = defaultStorage(),
  storageKey = "btcFiatRate",
  refreshMs = 10 * MINUTE_MS,
  retryMs = MINUTE_MS,
  keepMs = 24 * HOUR_MS,
  onErrors = () => {},
  now = Date.now,
  ...fetchOptions
} = {}) {
  const inFlight = new Map();
  /** 通貨ごとの、新しい値が得られなかった時刻。ページを開き直せばすぐ試せるように、保存はしない */
  const failedAt = new Map();
  // 保存できない環境でも、ページを開いている間は使い回す
  let cached = load();

  function load() {
    try {
      const saved = JSON.parse(storage.getItem(storageKey));
      const source = sources.find(({ id }) => id === saved.sourceId);
      // localStorage は同じドメインのほかのアプリや古い版とも共有なので、壊れた値を表示しないように確かめる
      const values = Object.values(saved.rates);
      const valid = source && values.length > 0 && values.every((value) => typeof value === "number" && toRate(value) !== null) &&
        Array.isArray(saved.missing) && Number.isFinite(saved.updatedAt) && Number.isFinite(saved.fetchedAt);
      return valid ? { ...saved, source } : null;
    } catch {
      return null;
    }
  }

  function save(entry) {
    cached = entry;
    try {
      const { source, ...rest } = entry;
      storage.setItem(storageKey, JSON.stringify({ ...rest, sourceId: source.id }));
    } catch {
      // 容量不足やプライベートモード。メモリ上の値で続ける
    }
  }

  function dropExpired() {
    // 端末の時計がずれていても使えるように、新しい値は取得した時刻から数える
    const validFrom = cached?.stale ? cached.updatedAt : cached?.fetchedAt;
    if (!cached || isWithin(validFrom, keepMs)) return;
    cached = null;
    try {
      storage.removeItem(storageKey);
    } catch {
      // 消せなくても、期限切れの値は次も使わない
    }
  }

  /** 頼まれた通貨だけを取り出す。1つもなければ null */
  function present(entry, codes, status) {
    const rates = {};
    for (const code of codes) {
      if (entry.rates[code] !== undefined) rates[code] = entry.rates[code];
    }
    if (Object.keys(rates).length === 0) return null;
    return {
      rates,
      missing: codes.filter((code) => rates[code] === undefined),
      updatedAt: entry.updatedAt,
      source: entry.source,
      status,
    };
  }

  function isFresh(entry, codes) {
    const covered = codes.every((code) => entry.rates[code] !== undefined || entry.missing.includes(code));
    return !entry.stale && covered && isWithin(entry.fetchedAt, refreshMs);
  }

  function isPaused(codes) {
    return codes.every((code) => failedAt.has(code) && isWithin(failedAt.get(code), retryMs));
  }

  function isWithin(time, limitMs) {
    const age = now() - time;
    return age >= 0 && age < limitMs;
  }

  function report(errors) {
    try {
      if (errors.length > 0) onErrors(errors);
    } catch (error) {
      console.error(error);
    }
  }

  async function refresh(codes) {
    // 保存は1件だけなので、保存中の通貨もまとめて取り直す。別々の通貨を交互に頼まれても、毎回の再取得にならない
    const allCodes = [...codes, ...Object.keys(cached?.rates ?? {})];
    try {
      const { errors, ...result } = await fetchBtcRates({ ...fetchOptions, codes: allCodes, sources, now });
      report(errors);
      if (result.stale) {
        codes.forEach((code) => failedAt.set(code, now()));
        const saved = cached && present(cached, codes, "stale");
        if (saved && saved.updatedAt >= result.updatedAt) return saved;
        if (now() - result.updatedAt > keepMs) return null;
      }
      save({ ...result, fetchedAt: now() });
      return present(result, codes, result.stale ? "stale" : "live");
    } catch (error) {
      if (!(error instanceof BtcRateError)) throw error;
      report(error.errors);
      codes.forEach((code) => failedAt.set(code, now()));
      return cached && present(cached, codes, "stale");
    }
  }

  return {
    /**
     * @param {string[]} codes
     * @param {{force?: boolean}} [options] force: 保存した値が新しくても、失敗した直後でも取り直す
     * @returns {Promise<(RateResult & {status: 'live'|'cached'|'stale'})|null>}
     *   頼んだ通貨の keepMs 以内の値がどこからも得られなければ null
     */
    async getRates(codes, { force = false } = {}) {
      const wanted = normalizeCodes(codes);
      dropExpired();
      if (!force && cached && isFresh(cached, wanted)) return present(cached, wanted, "cached");
      if (!force && isPaused(wanted)) return cached && present(cached, wanted, "stale");

      const key = [...wanted].sort().join(",");
      if (!inFlight.has(key)) inFlight.set(key, refresh(wanted).finally(() => inFlight.delete(key)));
      return inFlight.get(key);
    },
  };
}

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
