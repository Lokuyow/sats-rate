import { countGroupSeparators, formatCurrency, getLocaleSeparators, getNumberFormatter, parseInput, removeGroupSeparators } from "./numberUtils.js";

// 直接入力時の数値処理（入力欄の値を桁区切り付きに整形し、キャレット位置を補正する）
// main.js から切り出し（Issue #99）。DOM の input 要素のうち value / selectionStart /
// selectionEnd / id だけを使うため、テストでは同じ形のオブジェクトを渡せる。
export function formatInputElement(inputElement, selectedLocale) {
  const originalCaretPos = inputElement.selectionStart;
  const originalSelectionEnd = inputElement.selectionEnd;
  const separators = getLocaleSeparators(selectedLocale);
  const rawValue = inputElement.value;
  const originalValue = parseInput(rawValue, selectedLocale);

  if (originalValue === "") {
    // 欄が実質的に空（空文字・区切り文字・空白だけ）の場合は空欄を維持する
    // （"0" を書き戻さない）。計算側は空欄を 0 として扱う。
    // 一方、解釈できない文字が入っている場合は表示と計算（0扱い）が
    // 食い違うため、従来どおり "0" に戻す。
    const contentWithoutSeparators = removeGroupSeparators(rawValue, separators.groupSeparator).trim();
    if (contentWithoutSeparators !== "") {
      inputElement.value = "0";
      inputElement.selectionStart = 1;
      inputElement.selectionEnd = 1;
    }
    return 0;
  }

  let formattedValue;
  // 整数部が空の場合、整形で先頭に "0" が補われる（"." → "0."）。
  // その 1 文字分、カーソル位置も後ろへずらす必要がある。
  let leadingZeroAdded = false;
  const dotIndex = originalValue.indexOf(".");
  if (dotIndex !== -1) {
    // 小数点を含む編集時は小数部を文字列のまま保持する。
    // formatCurrency は maximumFractionDigits で小数部を丸めるため使わない。
    const integerPart = originalValue.slice(0, dotIndex);
    const decimalPart = originalValue.slice(dotIndex + 1);
    leadingZeroAdded = integerPart === "";
    // 整数部が空（小数点から入力を始めた場合）は 0 として整形する（NaN 表示を防ぐ）
    formattedValue = getNumberFormatter(selectedLocale).format(parseFloat(integerPart) || 0) + separators.decimalSeparator + decimalPart;
  } else {
    formattedValue = formatCurrency(originalValue, inputElement.id, selectedLocale, false);
  }

  if (rawValue !== formattedValue) {
    inputElement.value = formattedValue;

    if (originalCaretPos === 0 && (originalSelectionEnd === rawValue.length || originalSelectionEnd === originalValue.length)) {
      inputElement.selectionStart = 0;
      inputElement.selectionEnd = formattedValue.length;
    } else {
      // 指数表記の展開など、区切り文字の増減では説明できない書き換えが起きたときは、
      // 元のキャレット位置が新しい値に対応しなくなるため、キャレットを末尾に置く
      // （例: "1e-8" を貼り付けると "0.00000001" になり、元の位置 4 のままだと途中に入る）
      const rawLengthWithoutSeparators = removeGroupSeparators(rawValue, separators.groupSeparator).length;
      if (rawLengthWithoutSeparators !== originalValue.length) {
        inputElement.selectionStart = formattedValue.length;
        inputElement.selectionEnd = formattedValue.length;
      } else {
        const preSeparatorCount = countGroupSeparators(rawValue.slice(0, originalCaretPos), separators.groupSeparator);
        const postSeparatorCount = countGroupSeparators(formattedValue.slice(0, originalCaretPos), separators.groupSeparator);
        let newCaretPos = originalCaretPos + (postSeparatorCount - preSeparatorCount);

        // 先頭に "0" を補った場合、小数点より後ろにあったカーソルは補った 1 文字分ずらす。
        // 区切り文字を差し引いた同じ座標系で比較し、ずらさないと "." → "0." で
        // カーソルが小数点の手前に残り、続けて "5" を打つと "5." になるのを防ぐ。
        const caretPosWithoutSeparators = originalCaretPos - preSeparatorCount;
        if (leadingZeroAdded && dotIndex !== -1 && caretPosWithoutSeparators > dotIndex) {
          newCaretPos += 1;
        }

        if (newCaretPos < 0) newCaretPos = 0;
        if (newCaretPos > formattedValue.length) newCaretPos = formattedValue.length;

        inputElement.selectionStart = newCaretPos;
        inputElement.selectionEnd = newCaretPos;
      }
    }
  }

  const numericValue = parseFloat(originalValue);
  return Number.isFinite(numericValue) ? numericValue : 0;
}
