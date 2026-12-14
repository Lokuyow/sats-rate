// assets/js/inputFormatting.js の単体テスト（Issue #99 Step 1）
// 入力欄のリアルタイム整形（桁区切り付与・キャレット位置補正）の既存仕様と
// エッジケースを固定する。DOM は使わず、input 要素と同じプロパティ
// （value / selectionStart / selectionEnd / id）を持つオブジェクトで検証する。

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { formatInputElement } from "../assets/js/inputFormatting.js";

// 入力欄を模したオブジェクトを作り、整形後の [値, 選択開始, 選択終了] を返す
function format(value, caret, { selectionEnd = caret, locale = "en-US", id = "usd" } = {}) {
  const element = { id, value, selectionStart: caret, selectionEnd };
  formatInputElement(element, locale);
  return [element.value, element.selectionStart, element.selectionEnd];
}

describe("formatInputElement: 桁区切りとキャレット位置", () => {
  test("末尾で入力すると桁区切りが付き、キャレットは区切り 1 つ分後ろへずれる", () => {
    assert.deepEqual(format("1000", 4), ["1,000", 5, 5]);
    assert.deepEqual(format("10000", 5), ["10,000", 6, 6]);
  });

  test("区切り位置が変わる入力では区切りを付け直し、キャレットは数字の後ろに保つ", () => {
    assert.deepEqual(format("1,0000", 6), ["10,000", 6, 6]);
  });

  test("整形済みの値は変更しない（キャレットもそのまま）", () => {
    assert.deepEqual(format("1,000", 1), ["1,000", 1, 1]);
    assert.deepEqual(format("1,000", 2), ["1,000", 2, 2]);
  });

  test("先頭の区切り文字を消すように付け直すと、キャレットは先頭に戻る", () => {
    assert.deepEqual(format(",1000", 1), ["1,000", 0, 0]);
  });

  test("先頭の 0 は除去され、キャレットは値の末尾に収まる", () => {
    assert.deepEqual(format("0001", 4), ["1", 1, 1]);
  });

  test("全選択状態は整形後も全選択のまま保つ", () => {
    assert.deepEqual(format("1000", 0, { selectionEnd: 4 }), ["1,000", 0, 5]);
    assert.deepEqual(format("10000", 0, { selectionEnd: 5 }), ["10,000", 0, 6]);
  });

  // Issue #99 Step 3: 全選択の判定は区切り込みの値の長さで行う。区切りを除いた長さと
  // 比べていたため、先頭からの部分選択を全選択と誤認していた
  test("先頭からの部分選択は全選択として扱わない", () => {
    assert.deepEqual(format("1,0000", 0, { selectionEnd: 5 }), ["10,000", 0, 0]);
  });

  test("同じ値に 2 回続けて整形しても結果は変わらない（paste・input・keyup の重複発火に対して冪等）", () => {
    const element = { id: "usd", value: "1234567", selectionStart: 7, selectionEnd: 7 };
    formatInputElement(element, "en-US");
    const first = [element.value, element.selectionStart, element.selectionEnd];
    formatInputElement(element, "en-US");
    assert.deepEqual([element.value, element.selectionStart, element.selectionEnd], first);
    assert.deepEqual(first, ["1,234,567", 9, 9]);
  });
});

describe("formatInputElement: 空欄と無効な入力", () => {
  test("空欄は空欄のまま保ち、\"0\" を書き戻さない", () => {
    assert.deepEqual(format("", 0), ["", 0, 0]);
  });

  test("空白だけ・区切り文字だけの欄も \"0\" を書き戻さない", () => {
    assert.deepEqual(format(" ", 1), [" ", 1, 1]);
    assert.deepEqual(format(",", 1), [",", 1, 1]);
  });

  test("解釈できない文字だけの入力は \"0\" に戻し、キャレットを末尾に置く", () => {
    assert.deepEqual(format("abc", 3), ["0", 1, 1]);
  });

  test("負の値は無効入力として \"0\" に戻す", () => {
    assert.deepEqual(format("-5", 2), ["0", 1, 1]);
  });

  test("数字に混ざった無効な文字は取り除く", () => {
    assert.deepEqual(format("1,23a4", 5), ["1,234", 5, 5]);
  });
});

describe("formatInputElement: 小数の入力", () => {
  test("\".\" は \"0.\" に補い、キャレットは小数点の後ろに置く", () => {
    assert.deepEqual(format(".", 1), ["0.", 2, 2]);
  });

  test("de-DE の \",\" も \"0,\" に補い、キャレットは小数点の後ろに置く", () => {
    assert.deepEqual(format(",", 1, { locale: "de-DE" }), ["0,", 2, 2]);
  });

  test("末尾の小数点は保持する", () => {
    assert.deepEqual(format("1000.", 5), ["1,000.", 6, 6]);
    assert.deepEqual(format("1000,", 5, { locale: "de-DE" }), ["1.000,", 6, 6]);
  });

  test("小数部の末尾 0 を保持する（編集途中の値を丸めない）", () => {
    assert.deepEqual(format("1.50", 4), ["1.50", 4, 4]);
    assert.deepEqual(format("0.0", 3), ["0.0", 3, 3]);
  });

  test("小数部は通貨の最大小数桁数で丸めず、入力どおりに保持する", () => {
    assert.deepEqual(format("1.23456789012345", 16), ["1.23456789012345", 16, 16]);
    assert.deepEqual(format("1000.5", 6, { id: "sats" }), ["1,000.5", 7, 7]);
  });

  test("小数点より前を編集すると整数部だけ区切り直す", () => {
    assert.deepEqual(format("1234.5", 6), ["1,234.5", 7, 7]);
    // 区切り込みの文字列で小数点の直前にキャレットがある場合も値は変えない
    assert.deepEqual(format("1,234.5", 5), ["1,234.5", 5, 5]);
    assert.deepEqual(format("12345.67", 2), ["12,345.67", 2, 2]);
  });

  // Issue #99 で修正: 2 つ目の小数点を打つと、それより後ろの数字が消えていた
  // （"1.2.3" → "1.2"、"1..23" → "1."）。2 つ目以降の小数点を無視して値を保つ。
  test("2 つ目の小数点を入力しても数字は消えない", () => {
    assert.equal(format("1.2.3", 4)[0], "1.23");
    assert.equal(format("1..23", 2)[0], "1.23");
    assert.equal(format("1.23.", 5)[0], "1.23");
  });

  test("de-DE で 2 つ目の小数点記号を入力しても数字は消えない", () => {
    assert.equal(format("1,2,3", 4, { locale: "de-DE" })[0], "1,23");
  });
});

describe("formatInputElement: 貼り付け相当の入力", () => {
  test("指数表記は 10 進表記に展開し、キャレットを末尾へ移す", () => {
    assert.deepEqual(format("1e-8", 4), ["0.00000001", 10, 10]);
    assert.deepEqual(format("1e5", 3), ["100,000", 7, 7]);
  });

  test("全角数字を半角にして整形する", () => {
    assert.deepEqual(format("１０００", 4, { locale: "ja-JP" }), ["1,000", 5, 5]);
  });

  test("通貨記号付きの値を貼り付けても数値として整形する", () => {
    assert.equal(format("$1,234.56", 9)[0], "1,234.56");
  });
});

describe("formatInputElement: ロケール別の区切り", () => {
  test("de-DE は桁区切りがピリオド", () => {
    assert.deepEqual(format("1000", 4, { locale: "de-DE" }), ["1.000", 5, 5]);
    assert.deepEqual(format("1.000,5", 7, { locale: "de-DE" }), ["1.000,5", 7, 7]);
  });

  test("fr-FR は桁区切りが狭いノーブレークスペース", () => {
    assert.deepEqual(format("1000", 4, { locale: "fr-FR" }), ["1 000", 5, 5]);
  });

  test("es-ES は 4 桁を区切らない", () => {
    assert.deepEqual(format("1000", 4, { locale: "es-ES" }), ["1000", 4, 4]);
    assert.deepEqual(format("10000", 5, { locale: "es-ES" }), ["10.000", 6, 6]);
  });

  test("sats も桁区切りを付ける", () => {
    assert.deepEqual(format("12345", 5, { id: "sats" }), ["12,345", 6, 6]);
  });
});
