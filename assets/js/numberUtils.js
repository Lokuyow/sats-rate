let customOptions = {
  sats: { maximumFractionDigits: 0, minimumFractionDigits: 0 },
  btc: { maximumFractionDigits: 8, minimumFractionDigits: 0 },
};

const numberFormatCache = new Map();
const localeSeparatorsCache = new Map();
const normalizedSeparatorsCache = new Map();
const NON_NUMERIC_CHARS_REGEX = /[^0-9.eE+-]/g;
const EXPONENTIAL_NOTATION_REGEX = /^(?:\d+(?:\.\d*)?|\.\d+)[eE][+-]?\d+$/;
const INVALID_SIGN_OR_EXP_REGEX = /[eE+-]/;

/**
 * ロケールと小数桁数ごとに Intl.NumberFormat をキャッシュして返す（Issue #99）。
 * 数字は常にラテン数字（numberingSystem: "latn"）で整形する。
 * キャッシュキーに含まれるのはここで受け取る 2 つの桁数だけなので、整形オプションを
 * 増やすときはキャッシュキーにも加えること。
 *
 * @param {string} locale
 * @param {{ minimumFractionDigits?: number, maximumFractionDigits?: number }} [fractionDigits]
 * @returns {Intl.NumberFormat}
 */
export function getNumberFormatter(locale, { minimumFractionDigits, maximumFractionDigits } = {}) {
  const cacheKey = `${locale}|${minimumFractionDigits ?? ""}|${maximumFractionDigits ?? ""}`;
  let formatter = numberFormatCache.get(cacheKey);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { numberingSystem: "latn", minimumFractionDigits, maximumFractionDigits });
    numberFormatCache.set(cacheKey, formatter);
  }
  return formatter;
}

export function getLocaleSeparators(locale) {
  if (localeSeparatorsCache.has(locale)) {
    return localeSeparatorsCache.get(locale);
  }

  const parts = getNumberFormatter(locale).formatToParts(1000000.1);
  const separators = {
    groupSeparator: parts.find((part) => part.type === "group")?.value ?? "",
    decimalSeparator: parts.find((part) => part.type === "decimal")?.value ?? ".",
  };

  localeSeparatorsCache.set(locale, separators);
  return separators;
}

// 入力値と同じ NFKC 正規化形の区切り文字（parseInput 用）
function getNormalizedLocaleSeparators(locale) {
  if (normalizedSeparatorsCache.has(locale)) {
    return normalizedSeparatorsCache.get(locale);
  }

  const { groupSeparator, decimalSeparator } = getLocaleSeparators(locale);
  const normalized = {
    groupSeparator: groupSeparator.normalize("NFKC"),
    decimalSeparator: decimalSeparator.normalize("NFKC"),
  };
  normalizedSeparatorsCache.set(locale, normalized);
  return normalized;
}

// 桁区切り文字を取り除く。区切り文字が空のロケールでも RegExp を組み立てないので
// 構文エラーにならない（Issue #99）
export function removeGroupSeparators(value, groupSeparator) {
  const str = String(value);
  if (!groupSeparator || !str.includes(groupSeparator)) {
    return str;
  }
  return str.replaceAll(groupSeparator, "");
}

// 文字列中の桁区切り文字の個数を数える（区切り文字が空なら 0）
export function countGroupSeparators(value, groupSeparator) {
  if (!groupSeparator) {
    return 0;
  }

  const str = String(value);
  let count = 0;
  let searchIndex = 0;
  while (true) {
    const foundIndex = str.indexOf(groupSeparator, searchIndex);
    if (foundIndex === -1) {
      return count;
    }
    count += 1;
    searchIndex = foundIndex + groupSeparator.length;
  }
}

// 指数表記の数値を通常の10進表記に展開する（例: "1e-8" → "0.00000001"）
function expandExponentialNotation(numericString) {
  const value = Number(numericString);
  if (!Number.isFinite(value)) return "";

  const str = String(value);
  if (!str.includes("e") && !str.includes("E")) return str;

  const [mantissa, exponentPart] = str.split(/[eE]/);
  const exponent = parseInt(exponentPart, 10);
  const isNegative = mantissa.startsWith("-");
  const mantissaDigits = mantissa.replace("-", "");
  const dotIndex = mantissaDigits.indexOf(".");
  const integerDigitCount = dotIndex === -1 ? mantissaDigits.length : dotIndex;
  const digits = mantissaDigits.replace(".", "");
  const newDotIndex = integerDigitCount + exponent;

  let expanded;
  if (newDotIndex <= 0) {
    expanded = "0." + "0".repeat(-newDotIndex) + digits;
  } else if (newDotIndex >= digits.length) {
    expanded = digits + "0".repeat(newDotIndex - digits.length);
  } else {
    expanded = digits.slice(0, newDotIndex) + "." + digits.slice(newDotIndex);
  }

  return (isNegative ? "-" : "") + expanded;
}

export function parseInput(inputValue, locale) {
  // 全角数字・記号を半角にそろえる（例: "１００" → "100"）。区切り文字も同じ正規化形で照合する
  const { groupSeparator, decimalSeparator } = getNormalizedLocaleSeparators(locale);
  const normalized = removeGroupSeparators(String(inputValue ?? "").normalize("NFKC"), groupSeparator).replace(decimalSeparator, ".");

  // 数字・小数点・指数表記に使う文字以外（通貨記号など）は除去する
  let cleaned = normalized.replace(NON_NUMERIC_CHARS_REGEX, "");

  // 小数点が複数ある場合は最初の 1 つだけを小数点として残し、残りは捨てる。
  // 残したままだと整形時に 2 つ目以降の小数点より後ろの数字が消えてしまう
  // （例: "1.2.3" → "1.2"）。小数点記号が "." 以外のロケールでは 2 つ目以降が
  // 上の除去で既に捨てられており、その挙動にそろえる（Issue #99）
  const firstDotIndex = cleaned.indexOf(".");
  if (firstDotIndex !== -1) {
    cleaned = cleaned.slice(0, firstDotIndex + 1) + cleaned.slice(firstDotIndex + 1).replaceAll(".", "");
  }

  // 指数表記は文字を落として別の値にせず、通常の10進表記に展開して正しく解釈する
  if (EXPONENTIAL_NOTATION_REGEX.test(cleaned)) {
    return expandExponentialNotation(cleaned);
  }

  // 負の値と、解釈できない "e" や "+" を含む入力は無効（値なし）として扱う
  if (INVALID_SIGN_OR_EXP_REGEX.test(cleaned)) return "";

  return cleaned;
}

export function updateCustomOptions(rates) {
  for (const [key, value] of Object.entries(rates)) {
    if (key === "sats" || key === "btc" || key === "last_updated_at" || key === "source_id") continue;

    let integerDigits = Math.floor(value).toString().length;
    let maximumFractionDigits = 11 - integerDigits;
    maximumFractionDigits = Math.max(0, maximumFractionDigits);

    customOptions[key] = {
      maximumFractionDigits,
      minimumFractionDigits: 0,
    };
  }
}

export function formatCurrency(num, id, selectedLocale, shouldRound = true, significantDigits) {
  if (typeof num !== "number") {
    num = parseFloat(num);
    if (isNaN(num)) {
      console.error("Invalid type for num:", num);
      return;
    }
  }

  // significantDigits 未指定時の toPrecision(undefined) は丸めないので、そのまま使う
  let roundedNum = shouldRound && significantDigits !== undefined ? Number(num.toPrecision(significantDigits)) : num;
  // -0 は "-0" と表示されるため 0 にそろえる（-0 === 0 は true なので、この代入で符号だけが消える）
  if (roundedNum === 0) {
    roundedNum = 0;
  }

  // 通貨ごとの最大小数桁数を超える小数部は toFixed で丸めてから整形する
  // （小数部の桁数は toString の結果の "." より後ろの文字数で数える）
  const currencyOption = customOptions[id];
  const maximumFractionDigits = currencyOption?.maximumFractionDigits;
  if (maximumFractionDigits !== undefined) {
    const roundedStr = roundedNum.toString();
    const dotIndex = roundedStr.indexOf(".");
    if (dotIndex !== -1 && roundedStr.length - dotIndex - 1 > maximumFractionDigits) {
      roundedNum = Number(roundedNum.toFixed(maximumFractionDigits));
    }
  }

  return getNumberFormatter(selectedLocale, currencyOption).format(roundedNum);
}