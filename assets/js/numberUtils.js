let customOptions = {
  sats: { maximumFractionDigits: 0, minimumFractionDigits: 0 },
  btc: { maximumFractionDigits: 8, minimumFractionDigits: 0 },
};

const localeSeparatorsCache = new Map();

export function getLocaleSeparators(locale) {
  if (localeSeparatorsCache.has(locale)) {
    return localeSeparatorsCache.get(locale);
  }

  const parts = new Intl.NumberFormat(locale, { numberingSystem: "latn" }).formatToParts(1000000.1);
  const separators = {
    groupSeparator: parts.find((part) => part.type === "group")?.value ?? "",
    decimalSeparator: parts.find((part) => part.type === "decimal")?.value ?? ".",
  };

  localeSeparatorsCache.set(locale, separators);
  return separators;
}

// 桁区切り文字を取り除く。区切り文字が空のロケールでも RegExp を組み立てないので
// 構文エラーにならない（Issue #99）
export function removeGroupSeparators(value, groupSeparator) {
  return groupSeparator ? String(value).split(groupSeparator).join("") : String(value);
}

// 文字列中の桁区切り文字の個数を数える（区切り文字が空なら 0）
export function countGroupSeparators(value, groupSeparator) {
  return groupSeparator ? String(value).split(groupSeparator).length - 1 : 0;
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
  const separators = getLocaleSeparators(locale);
  // 全角数字・記号を半角にそろえる（例: "１００" → "100"）。区切り文字も同じ正規化形で照合する
  const groupSeparator = separators.groupSeparator.normalize("NFKC");
  const decimalSeparator = separators.decimalSeparator.normalize("NFKC");
  const normalized = removeGroupSeparators(String(inputValue ?? "").normalize("NFKC"), groupSeparator).replace(decimalSeparator, ".");

  // 数字・小数点・指数表記に使う文字以外（通貨記号など）は除去する
  let cleaned = normalized.replace(/[^0-9.eE+-]/g, "");

  // 小数点が複数ある場合は最初の 1 つだけを小数点として残し、残りは捨てる。
  // 残したままだと整形時に 2 つ目以降の小数点より後ろの数字が消えてしまう
  // （例: "1.2.3" → "1.2"）。小数点記号が "." 以外のロケールでは 2 つ目以降が
  // 上の除去で既に捨てられており、その挙動にそろえる（Issue #99）
  const firstDotIndex = cleaned.indexOf(".");
  if (firstDotIndex !== -1) {
    cleaned = cleaned.slice(0, firstDotIndex + 1) + cleaned.slice(firstDotIndex + 1).replaceAll(".", "");
  }

  // 指数表記は文字を落として別の値にせず、通常の10進表記に展開して正しく解釈する
  if (/^(?:\d+(?:\.\d*)?|\.\d+)[eE][+-]?\d+$/.test(cleaned)) {
    return expandExponentialNotation(cleaned);
  }

  // 負の値と、解釈できない "e" や "+" を含む入力は無効（値なし）として扱う
  if (/[eE+-]/.test(cleaned)) return "";

  return cleaned;
}

export function updateCustomOptions(rates) {
  for (const [key, value] of Object.entries(rates)) {
    if (key === "sats" || key === "btc" || key === "last_updated_at") continue;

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

  let roundedNum = shouldRound ? Number(num.toPrecision(significantDigits)) : num;
  const formatOptions = {
    ...customOptions[id],
    numberingSystem: "latn",
  };
  const maximumFractionDigits = formatOptions.maximumFractionDigits;
  const numFractionDigits = (roundedNum.toString().split(".")[1] || "").length;

  if (numFractionDigits > maximumFractionDigits) {
    roundedNum = Number(roundedNum.toFixed(maximumFractionDigits));
  }

  return roundedNum.toLocaleString(selectedLocale, formatOptions);
}