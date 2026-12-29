# おいくらサッツ

サッツ、サトシ（Sats, Sat, Satoshi）、ビットコイン（bitcoin, BTC）、日本円（JPY）、米ドル（USD）などの複数の通貨を相互に換算できるツールです。

## URL クエリパラメータ

- 「SNS に計算結果を共有」からクエリ付きの URL をコピーできます。

- [利用できる通貨一覧 [abbreviation:]](./assets/data/currencies.json)

### デフォルト入力値のクエリ

通貨名と数値を付けると、任意の通貨とその入力値がセットされた状態でサイトにアクセスできます。

```
https://osats.money/?{通貨名=数値}
```

例：https://osats.money/?jpy=3264

### 表示通貨のクエリ

通貨名を付けると、任意の通貨がセットされた状態でサイトにアクセスできます。

```
https://osats.money/?currencies={通貨名,通貨名,通貨名,…}
```

例：https://osats.money/?currencies=sats,eth,jpy,usd

### 小数点記号のクエリ（省略可）

デフォルト入力値のクエリの記法を判断するためのクエリです。ピリオド「.」が小数点記号でカンマ「,」が桁区切り記号の記法か、その逆の記法かを判断します。

クエリ付き URL を生成する際にブラウザの設定から判断して付加し、アクセスしたときにブラウザの設定に合わせて解釈します。

```
https://osats.money/?{デフォルト入力値のクエリ}&{小数点記号のクエリ}
```

例：https://osats.money/?usd=1.234,56&d=c

- d=p 　小数点（decimal point）はピリオド「.」（period）
- d=c 　小数点（decimal point）はカンマ「,」（comma）
- このクエリを省略した場合、小数点はピリオド

## 価格レート取得先

次の順に試し、最初に使えた取得元のレートを表示します。平均はとらず、複数の取得元のレートを混ぜることもありません。

1. [CoinGecko](https://www.coingecko.com/en/api/)
2. [CoinLore](https://www.coinlore.com/)
3. [mempool.space](https://mempool.space/)（USD、EUR、GBP、CAD、CHF、AUD、JPY のみ）

※ ビットコインに対するレートのみ取得しています。ビットコインが関与しない通貨ペアのレートは、ビットコインとのペアを組み合わせて間接的に算出しており、直接の市場レートとは誤差があります。

例：

- USDJPY = BTCUSD, BTCJPY
- ETHUSD = BTCETH, BTCUSD

## 公開手順

- アプリ本体（GitHub Pages）: `npm run release`
- 共有画像・OGP 用の Cloudflare Worker: `npm run deploy:worker`

どちらも main ブランチで実行します。`workers/` を変更した場合は Worker のデプロイも必要です。初回は `npm install` と `npx wrangler login` を実行してください。

## ライセンスおよび著作権

このリポジトリは以下のライセンスおよび著作権に基づいています。

[MIT License](./LICENSE). Copyright (c) 2023 Lokuyow.

以下のファイルについては個別の著作権宣言が適用されます。

- `./lib/nostr-zap@1.1.0.js`
  - MIT License
  - Copyright (c) 2023 Sam Samskies.
  - https://github.com/SamSamskies/nostr-zap/blob/main/LICENSE
- `./lib/sortable@1.15.2.js`
  - MIT License
  - Copyright (c) 2019 All contributors to Sortable
  - https://github.com/SortableJS/Sortable/blob/master/LICENSE
- `./lib/vanilla-i18n.min.js`
  - MIT License
  - Copyright (c) 2020 Shivam Kumar Jha
  - https://github.com/thealphadollar/vanilla-i18n/blob/master/LICENSE
- `./lib/pulltorefresh.umd.min.js`
  - MIT License
  - Copyright (c) 2016 Box Factura
  - https://github.com/BoxFactura/pulltorefresh.js/blob/master/LICENSE.txt
- `./lib/btc-fiat-rate.js`
  - MIT License
  - Copyright (c) 2026 Lokuyow
- `./assets/images/cryptocurrency-icons`
  - https://github.com/spothq/cryptocurrency-icons/blob/master/LICENSE.md
- `./assets/images/flags`
  - https://github.com/googlefonts/noto-emoji/blob/main/third_party/region-flags/LICENSE
- その他の例外的な著作権宣言については個別にファイルを参照してください。

### ライセンスの例外

以下のファイルはこのリポジトリのライセンスから除外され、特別なライセンスまたは著作権宣言が適用されます。

- `./assets/images/nostr-icon-purple-on-white.svg`
  - CC0-1.0 License
  - https://github.com/mbarulli/nostr-logo/blob/main/LICENSE
- `./assets/images/bitcoin-zukan.webp`
  - © 2024 知っとこ！ビットコイン図鑑
  - https://bitcoin-zukan.com
  - > Any use or reproducion of illustrations are prrohibited.
- `./assets/images/fulgur-favicon.webp`
  - Copyright © フルグル合同会社 All Rights Reserved.
  - https://lostinbitcoin.jp/copyright
- `./assets/images/alby_icon_head_yellow_48x48.svg`
  - Copyright (c) Alby
  - https://github.com/getAlby/media
- `./assets/images/btcmap-logo.svg`
  - Copyright © 2022-2024 BTC Map
  - https://btcmap.org/media
- `./assets/images/robosats-favicon.webp`
  - © 2023 RoboSats.
  - https://github.com/RoboSats/robosats/blob/main/LICENSE
- `./assets/images/mempool-favicon.webp`
  - Copyright (c) 2019-2023 Mempool Space K.K.
  - https://mempool.space/trademark-policy
