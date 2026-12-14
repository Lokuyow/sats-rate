import { countGroupSeparators, formatCurrency, getLocaleSeparators, getNumberFormatter, parseInput, removeGroupSeparators } from "./numberUtils.js";

/**
 * 整形で値を書き換える入力欄。DOM の HTMLInputElement のうち、ここで使うプロパティだけを表す
 * （テストでは同じ形のオブジェクトを渡せる）。
 * @typedef {{ id: string, value: string, selectionStart: number | null, selectionEnd: number | null }} FormattableInput
 */

/**
 * 直接入力された金額を桁区切り付きに整形し、キャレット位置を補正する（Issue #99 で main.js から切り出し）。
 *
 * - 欄が実質的に空（空文字・区切り文字・空白だけ）なら空欄のまま保つ（"0" を書き戻さない）
 * - 解釈できない文字だけなら "0" に戻す（表示と計算の 0 扱いを一致させる）
 * - 小数点を含む値は小数部を文字列のまま保つ（編集途中の値を丸めない）
 *
 * @param {FormattableInput} inputElement
 * @param {string} locale 表示ロケール
 * @returns {number} 整形後の値が表す数値。空欄・無効な入力は 0
 */
export function formatInputElement(inputElement, locale) {
  const rawValue = inputElement.value;
  const parsedValue = parseInput(rawValue, locale);
  const { groupSeparator } = getLocaleSeparators(locale);

  if (parsedValue === "") {
    if (removeGroupSeparators(rawValue, groupSeparator).trim() !== "") {
      setCaret(inputElement, "0", 1);
    }
    return 0;
  }

  const { formattedValue, leadingZeroAdded } = formatParsedValue(parsedValue, inputElement.id, locale);
  if (rawValue !== formattedValue) {
    const selectionStart = inputElement.selectionStart ?? rawValue.length;
    const selectionEnd = inputElement.selectionEnd ?? selectionStart;

    if (selectionStart === 0 && selectionEnd === rawValue.length) {
      // 全選択状態は整形後も全選択のまま保つ
      inputElement.value = formattedValue;
      inputElement.selectionStart = 0;
      inputElement.selectionEnd = formattedValue.length;
    } else {
      const caretPos = calculateCaretPosition({ rawValue, parsedValue, formattedValue, caretPos: selectionStart, groupSeparator, leadingZeroAdded });
      setCaret(inputElement, formattedValue, caretPos);
    }
  }

  const numericValue = parseFloat(parsedValue);
  return Number.isFinite(numericValue) ? numericValue : 0;
}

// parseInput 済みの値（小数点は "."）を表示ロケールの形式に整形する
function formatParsedValue(parsedValue, currencyId, locale) {
  const dotIndex = parsedValue.indexOf(".");
  if (dotIndex === -1) {
    return { formattedValue: formatCurrency(parsedValue, currencyId, locale, false), leadingZeroAdded: false };
  }

  // formatCurrency は maximumFractionDigits で小数部を丸めるため、整数部だけを整形して小数部はそのままつなぐ。
  // 整数部が空（小数点から入力を始めた場合）は 0 として整形し、先頭に "0" を補う（"." → "0."）
  const integerPart = parsedValue.slice(0, dotIndex);
  const fractionPart = parsedValue.slice(dotIndex + 1);
  const { decimalSeparator } = getLocaleSeparators(locale);
  const formattedInteger = getNumberFormatter(locale).format(parseFloat(integerPart) || 0);
  return { formattedValue: formattedInteger + decimalSeparator + fractionPart, leadingZeroAdded: integerPart === "" };
}

// 整形前のキャレット位置を、整形後の文字列上の位置に変換する
function calculateCaretPosition({ rawValue, parsedValue, formattedValue, caretPos, groupSeparator, leadingZeroAdded }) {
  // 指数表記の展開など、区切り文字の増減では説明できない書き換えが起きたときは、
  // 元のキャレット位置が新しい値に対応しなくなるため、末尾に置く
  // （例: "1e-8" を貼り付けると "0.00000001" になり、元の位置 4 のままだと途中に入る）
  if (removeGroupSeparators(rawValue, groupSeparator).length !== parsedValue.length) {
    return formattedValue.length;
  }

  const separatorsBefore = countGroupSeparators(rawValue.slice(0, caretPos), groupSeparator);
  const separatorsAfter = countGroupSeparators(formattedValue.slice(0, caretPos), groupSeparator);
  let newCaretPos = caretPos + (separatorsAfter - separatorsBefore);

  // 先頭に "0" を補った場合、小数点より後ろにあったキャレットは補った 1 文字分ずらす。
  // ずらさないと "." → "0." でキャレットが小数点の手前に残り、続けて "5" を打つと "5." になる。
  // 小数点の位置は parseInput 済みの値（区切り文字なし）のものなので、キャレットも同じ座標系で比べる
  if (leadingZeroAdded && caretPos - separatorsBefore > parsedValue.indexOf(".")) {
    newCaretPos += 1;
  }

  return Math.min(Math.max(newCaretPos, 0), formattedValue.length);
}

function setCaret(inputElement, value, caretPos) {
  inputElement.value = value;
  inputElement.selectionStart = caretPos;
  inputElement.selectionEnd = caretPos;
}
