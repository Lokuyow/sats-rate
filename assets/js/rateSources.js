import { defaultSources, fetchBtcRates } from "../../lib/btc-fiat-rate.js";

// レートの取得元（優先順）: CoinGecko → CoinLore → mempool.space
const RATE_SOURCES = defaultSources();

// 取得元ごとに応答を待つ上限（ミリ秒）。遅い回線でも CoinGecko の応答を待てる長さにする
const FETCH_TIMEOUT_MS = 10000;

// 保存済みレートを、通貨の欠けた新しいレートより優先する期間（ライブラリが「古い」とみなす既定値と同じ90分）
const STORED_RATES_PREFERRED_SECONDS = 90 * 60;

/**
 * 優先順にレートを取得し、保存・表示に使う形（{ 通貨コード: レート, last_updated_at, source_id }）で返す。
 * 1つの結果に複数の取得元の値は混ざらない。どの取得元も使えない場合は例外を投げる。
 */
export async function fetchRates(codes) {
  const { rates, updatedAt, source, errors } = await fetchBtcRates({ codes, sources: RATE_SOURCES, timeoutMs: FETCH_TIMEOUT_MS });
  if (errors.length > 0) {
    console.warn(`Using ${source.name}. Skipped rate sources:`, errors);
  }
  return { ...rates, last_updated_at: Math.floor(updatedAt / 1000), source_id: source.id };
}

/**
 * レートの取得元を返す。source_id のないデータは、取得元が CoinGecko だけだった版で保存されたもの。
 */
export function getRateSource(rates) {
  return RATE_SOURCES.find(({ id }) => id === rates?.source_id) ?? RATE_SOURCES[0];
}

/**
 * 最優先の取得元ではなく、予備の取得元のレートかを判定する。
 */
export function isBackupRates(rates) {
  return getRateSource(rates) !== RATE_SOURCES[0];
}

/**
 * 予備の取得元の結果より、保存済みのレートを表示し続けるほうがよいかを判定する。
 * 予備は時刻が古いことや、一部の通貨しか扱わないことがあるため。
 */
export function shouldKeepStoredRates(storedRates, fetchedRates, codes, nowMs = Date.now()) {
  if (!storedRates) {
    return false;
  }

  const countRates = (rates) => codes.filter((code) => Number(rates[code]) > 0).length;
  const storedCount = countRates(storedRates);
  const fetchedCount = countRates(fetchedRates);
  if (storedCount < fetchedCount) {
    return false;
  }
  if (storedRates.last_updated_at > fetchedRates.last_updated_at) {
    return true;
  }
  return storedCount > fetchedCount && nowMs / 1000 - storedRates.last_updated_at <= STORED_RATES_PREFERRED_SECONDS;
}
