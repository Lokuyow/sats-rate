// assets/js/numberUtils.js の単体テスト（Issue #39）
// 実行: npm test （Node 標準の node --test を使用、追加の依存なし）
//
// 既知の不具合に触れるケースは、正しい期待値のまま test.skip で入れている。
// 対応する修正 PR がマージされたら、skip を外して有効化すること。
// バグった現行挙動を期待値として固定するテストは書かない方針。

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  getLocaleSeparators,
  parseInput,
  formatCurrency,
  updateCustomOptions,
  removeGroupSeparators,
  countGroupSeparators,
  getNumberFormatter,
} from "../assets/js/numberUtils.js";

describe("getLocaleSeparators", () => {
  test("en-US: 桁区切りはカンマ、小数点はピリオド", () => {
    assert.deepEqual(getLocaleSeparators("en-US"), {
      groupSeparator: ",",
      decimalSeparator: ".",
    });
  });

  test("ja-JP: 桁区切りはカンマ、小数点はピリオド", () => {
    assert.deepEqual(getLocaleSeparators("ja-JP"), {
      groupSeparator: ",",
      decimalSeparator: ".",
    });
  });

  test("de-DE: 桁区切りはピリオド、小数点はカンマ", () => {
    assert.deepEqual(getLocaleSeparators("de-DE"), {
      groupSeparator: ".",
      decimalSeparator: ",",
    });
  });

  test("fr-FR: 桁区切りは狭いノーブレークスペース、小数点はカンマ", () => {
    assert.deepEqual(getLocaleSeparators("fr-FR"), {
      groupSeparator: "\u202F",
      decimalSeparator: ",",
    });
  });

  // Issue #7: 4桁を区切らないロケールでは format(1000.1) の固定インデックスが
  // 数字を拾ってしまい、区切り文字が壊れていた。PR #23 で修正済み。
  test("es-ES: 桁区切りはピリオド、小数点はカンマ", () => {
    assert.deepEqual(getLocaleSeparators("es-ES"), {
      groupSeparator: ".",
      decimalSeparator: ",",
    });
  });

  test("pt-PT: 桁区切りはノーブレークスペース、小数点はカンマ", () => {
    assert.deepEqual(getLocaleSeparators("pt-PT"), {
      groupSeparator: "\u00A0",
      decimalSeparator: ",",
    });
  });

  test("it-IT: 桁区切りはピリオド、小数点はカンマ", () => {
    assert.deepEqual(getLocaleSeparators("it-IT"), {
      groupSeparator: ".",
      decimalSeparator: ",",
    });
  });

  test("hu-HU: 桁区切りはノーブレークスペース、小数点はカンマ", () => {
    assert.deepEqual(getLocaleSeparators("hu-HU"), {
      groupSeparator: "\u00A0",
      decimalSeparator: ",",
    });
  });
});

describe("parseInput", () => {
  test("桁区切りを除去する（en-US）", () => {
    assert.equal(parseInput("1,000", "en-US"), "1000");
  });

  test("桁区切りと小数を変換する（en-US）", () => {
    assert.equal(parseInput("1,000.5", "en-US"), "1000.5");
  });

  test("桁区切りと小数を変換する（de-DE）", () => {
    assert.equal(parseInput("1.000,5", "de-DE"), "1000.5");
  });

  test("通貨記号を取り除く（$）", () => {
    assert.equal(parseInput("$1,234.56", "en-US"), "1234.56");
  });

  test("通貨記号を取り除く（¥）", () => {
    assert.equal(parseInput("¥12,345", "ja-JP"), "12345");
  });

  test("空文字は空文字のまま", () => {
    assert.equal(parseInput("", "en-US"), "");
  });

  test("小数点のみの入力はそのまま返す", () => {
    assert.equal(parseInput(".", "en-US"), ".");
  });

  test("null / undefined は空文字になる", () => {
    assert.equal(parseInput(null, "en-US"), "");
    assert.equal(parseInput(undefined, "en-US"), "");
  });

  test("数字と区切り以外は取り除かれる", () => {
    assert.equal(parseInput("abc", "en-US"), "");
  });

  test("btc の最小単位（8桁小数）を保持する", () => {
    assert.equal(parseInput("0.00000001", "en-US"), "0.00000001");
  });

  test("数値型の入力も受け付ける", () => {
    assert.equal(parseInput(1000, "en-US"), "1000");
  });

  // Issue #8: 現行実装は指数表記・全角数字・負号を無言で別の値に変換する
  // （例: "1e-8" が "18" になる）。仕様判断により、指数表記は通常の10進表記に
  // 展開して解釈し、全角数字は半角に解釈して受け付け、負号は無効入力として
  // 空文字を返す。
  // 修正は PR #26（マージ済み）。以下のテストは PR #26 の仕様を固定する。
  test("指数表記を展開して解釈する", () => {
    assert.equal(parseInput("1e-8", "en-US"), "0.00000001");
    assert.equal(parseInput("1e5", "en-US"), "100000");
  });

  test("全角数字を受け付ける", () => {
    assert.equal(parseInput("１００", "ja-JP"), "100");
  });

  test("負の値は無効として空文字を返す", () => {
    assert.equal(parseInput("-100", "en-US"), "");
  });

  // Issue #99 で修正: 2 つ目以降の小数点が残り、整形時にその後ろの数字が消えていた。
  // 最初の小数点だけを残す（小数点記号が "," の de-DE と同じ挙動）。
  test("小数点が複数ある場合は最初の 1 つだけを残す（en-US）", () => {
    assert.equal(parseInput("1.2.3", "en-US"), "1.23");
    assert.equal(parseInput("1..23", "en-US"), "1.23");
    assert.equal(parseInput("..", "en-US"), ".");
  });

  test("小数点記号が複数ある場合は最初の 1 つだけを残す（de-DE）", () => {
    assert.equal(parseInput("1,2,3", "de-DE"), "1.23");
  });

  test("区切り文字・空白だけの入力は空文字になる", () => {
    assert.equal(parseInput(",", "en-US"), "");
    assert.equal(parseInput(" ", "en-US"), "");
    assert.equal(parseInput("\u202F", "fr-FR"), "");
  });

  test("ノーブレークスペースの桁区切りを除去する（fr-FR / pt-PT）", () => {
    assert.equal(parseInput("1\u202F000,5", "fr-FR"), "1000.5");
    assert.equal(parseInput("1\u00A0000,5", "pt-PT"), "1000.5");
  });

  test("指数表記の大文字 E と小数の仮数も展開する", () => {
    assert.equal(parseInput("1.5E3", "en-US"), "1500");
    assert.equal(parseInput(".5e-2", "en-US"), "0.005");
  });

  test("解釈できない指数表記は無効として空文字を返す", () => {
    assert.equal(parseInput("1e", "en-US"), "");
    assert.equal(parseInput("e5", "en-US"), "");
    assert.equal(parseInput("+5", "en-US"), "");
  });

  // Issue #9（ロケールと逆の小数点記号を小数として解釈する）は「設計上の
  // 割り切り」としてクローズされ、対応 PR #24 も未マージでクローズされた
  // ため、そのテスト2件は削除した。入力は表示ロケールの形式に厳密に従って
  // 解釈する（桁区切り記号は除去され、小数点はロケールの記号のみ）のが仕様。
});

describe("removeGroupSeparators / countGroupSeparators", () => {
  test("桁区切りを取り除き、個数を数える", () => {
    assert.equal(removeGroupSeparators("1,234,567", ","), "1234567");
    assert.equal(countGroupSeparators("1,234,567", ","), 2);
  });

  test("正規表現の特殊文字（.）も文字どおりに扱う", () => {
    assert.equal(removeGroupSeparators("1.234.567,5", "."), "1234567,5");
    assert.equal(countGroupSeparators("1.234.567,5", "."), 2);
  });

  test("区切り文字が空の場合は何も除去せず、個数は 0", () => {
    assert.equal(removeGroupSeparators("1,234", ""), "1,234");
    assert.equal(countGroupSeparators("1,234", ""), 0);
  });
});

// Issue #99 で修正: 桁区切り文字が空のロケールでは new RegExp("\\", "g") を組み立てて
// SyntaxError になっていた。formatToParts が group を返さないロケールを模して確認する。
describe("桁区切り文字が空のロケール", () => {
  const locale = "en-x-nogroup";
  const originalFormatToParts = Intl.NumberFormat.prototype.formatToParts;
  Intl.NumberFormat.prototype.formatToParts = function (...args) {
    return originalFormatToParts.apply(this, args).filter((part) => part.type !== "group");
  };
  try {
    getLocaleSeparators(locale); // 区切り文字が空の結果をキャッシュさせる
  } finally {
    Intl.NumberFormat.prototype.formatToParts = originalFormatToParts;
  }

  test("getLocaleSeparators は空の桁区切りを返す", () => {
    assert.deepEqual(getLocaleSeparators(locale), { groupSeparator: "", decimalSeparator: "." });
  });

  test("parseInput が例外を投げずに数値を解釈する", () => {
    assert.equal(parseInput("1000.5", locale), "1000.5");
    assert.equal(parseInput("", locale), "");
  });
});

describe("getNumberFormatter", () => {
  test("アラビア語圏などのロケールでもラテン数字で整形する", () => {
    assert.equal(getNumberFormatter("ar-EG").format(1234.5), "1,234.5");
  });

  test("小数桁数を指定しないときは Intl の既定（最大 3 桁）で整形する", () => {
    assert.equal(getNumberFormatter("en-US").format(1.23456), "1.235");
  });

  test("小数桁数の指定を反映する", () => {
    assert.equal(getNumberFormatter("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(1), "1.00");
  });
});

describe("formatCurrency", () => {
  test("sats は整数に整形し桁区切りを付ける", () => {
    assert.equal(formatCurrency(1000, "sats", "en-US"), "1,000");
  });

  test("sats は小数以下を丸める", () => {
    assert.equal(formatCurrency(1234.56, "sats", "en-US"), "1,235");
  });

  test("btc は小数8桁まで表示する", () => {
    assert.equal(formatCurrency(0.5, "btc", "en-US"), "0.5");
    assert.equal(formatCurrency(1, "btc", "en-US"), "1");
    assert.equal(formatCurrency(0.00000001, "btc", "en-US"), "0.00000001");
  });

  test("ロケールに応じた区切りで整形する（ja-JP）", () => {
    assert.equal(formatCurrency(1500.5, "btc", "ja-JP"), "1,500.5");
  });

  test("数値に解釈できない値は undefined を返す", () => {
    const originalError = console.error;
    console.error = () => {};
    try {
      assert.equal(formatCurrency("abc", "sats", "en-US"), undefined);
    } finally {
      console.error = originalError;
    }
  });

  test("有効桁数を指定すると丸めてから整形する", () => {
    assert.equal(formatCurrency(123456789, "sats", "en-US", true, 3), "123,000,000");
  });

  test("0 は \"0\" に整形する", () => {
    assert.equal(formatCurrency(0, "sats", "en-US"), "0");
    assert.equal(formatCurrency(0, "btc", "en-US"), "0");
  });

  test("-0 も \"-0\" ではなく \"0\" に整形する", () => {
    assert.equal(formatCurrency(-0, "btc", "en-US"), "0");
    assert.equal(formatCurrency(-0, "btc", "en-US", true, 8), "0");
  });

  test("ロケールにかかわらずラテン数字で整形する", () => {
    assert.equal(formatCurrency(1234, "sats", "ar-EG"), "1,234");
  });

  test("文字列の数値も整形できる", () => {
    assert.equal(formatCurrency("1000", "sats", "en-US"), "1,000");
  });
});

describe("formatCurrency と parseInput の往復", () => {
  test("en-US: 整形→パースで元の値に戻る", () => {
    const formatted = formatCurrency(1000, "sats", "en-US");
    assert.equal(Number(parseInput(formatted, "en-US")), 1000);
  });

  test("de-DE: 整形→パースで元の値に戻る", () => {
    const formatted = formatCurrency(1000.5, "btc", "de-DE");
    assert.equal(formatted, "1.000,5");
    assert.equal(Number(parseInput(formatted, "de-DE")), 1000.5);
  });

  test("ja-JP: 整形→パースで元の値に戻る", () => {
    const formatted = formatCurrency(1234.56, "btc", "ja-JP");
    assert.equal(Number(parseInput(formatted, "ja-JP")), 1234.56);
  });
});

describe("updateCustomOptions", () => {
  test("レートの桁数に応じて表示する小数桁数が変わる", () => {
    // 更新前: usd の整形オプションは未設定で、デフォルトの小数3桁まで
    assert.equal(formatCurrency(0.123456789012, "usd", "en-US"), "0.123");

    // 1.2345 は整数部1桁 → 小数部は 11 - 1 = 10桁まで
    updateCustomOptions({ usd: 1.2345 });
    assert.equal(formatCurrency(0.123456789012, "usd", "en-US"), "0.123456789");
  });

  test("整数部の桁数が大きい通貨は小数桁数が減る", () => {
    // 150000 は整数部6桁 → 小数部は 11 - 6 = 5桁まで
    updateCustomOptions({ jpy: 150000 });
    assert.equal(formatCurrency(1.123456, "jpy", "en-US"), "1.12346");
  });

  test("sats / btc / last_updated_at / source_id は更新対象に含まれない", () => {
    updateCustomOptions({ sats: 99999, btc: 99999, last_updated_at: 123, source_id: "coinlore" });
    // sats の整形（小数0桁）が変わっていないこと
    assert.equal(formatCurrency(1000.5, "sats", "en-US"), "1,001");
  });
});
