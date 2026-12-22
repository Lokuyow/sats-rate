import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { defaultSources } from "../lib/btc-fiat-rate.js";
import { getRateSource, isBackupRates, shouldKeepStoredRates } from "../assets/js/rateSources.js";

describe("レートの取得元", () => {
  test("優先順は CoinGecko → CoinLore → mempool.space", () => {
    assert.deepEqual(defaultSources().map(({ id }) => id), ["coingecko", "coinlore", "mempool"]);
  });

  test("getRateSource: source_id がない・未知・データなしなら CoinGecko とする", () => {
    assert.equal(getRateSource({ source_id: "coinlore" }).name, "CoinLore");
    for (const rates of [{ jpy: 1 }, { source_id: "unknown" }, {}, null]) {
      assert.equal(getRateSource(rates).name, "CoinGecko");
    }
  });

  test("isBackupRates: 保存データに source_id がなければ予備とはみなさない", () => {
    assert.equal(isBackupRates({ jpy: 1 }), false);
    assert.equal(isBackupRates({ source_id: "coingecko" }), false);
    assert.equal(isBackupRates({ source_id: "mempool" }), true);
  });

  test("選べる通貨はすべて CoinLore でも扱える", () => {
    const currencies = JSON.parse(fs.readFileSync(new URL("../assets/data/currencies.json", import.meta.url), "utf8"));
    const coinlore = defaultSources().find(({ id }) => id === "coinlore");
    const unsupported = currencies
      .map(({ abbreviation }) => abbreviation)
      .filter((code) => code !== "sats" && code !== "btc" && !coinlore.supports(code));
    assert.deepEqual(unsupported, []);
  });
});

describe("shouldKeepStoredRates", () => {
  const nowMs = 1_800_000_000_000;
  const at = (secondsAgo, rates) => ({ ...rates, last_updated_at: nowMs / 1000 - secondsAgo });
  const keep = (stored, fetched) => shouldKeepStoredRates(stored, fetched, ["jpy", "krw"], nowMs);
  const both = { jpy: 1, krw: 1 };

  test("新しくて通貨もそろっていれば、取得したレートを使う", () => {
    assert.equal(keep(null, at(0, both)), false);
    assert.equal(keep(at(700, both), at(60, both)), false);
    assert.equal(keep(at(700, both), at(700, both)), false);
  });

  test("保存データより古いレートには置き換えない。ただし通貨が増えるなら使う", () => {
    assert.equal(keep(at(700, both), at(3000, both)), true);
    assert.equal(keep(at(700, { jpy: 1 }), at(3000, both)), false);
  });

  test("通貨が減るときは、保存データが90分以内なら保存データを使う", () => {
    assert.equal(keep(at(90 * 60, both), at(0, { jpy: 1 })), true);
    assert.equal(keep(at(90 * 60 + 1, both), at(0, { jpy: 1 })), false);
  });

  test("保存データの時刻が不正なら、取得したレートを使う", () => {
    assert.equal(keep({ ...both, last_updated_at: null }, at(0, { jpy: 1 })), false);
  });
});
