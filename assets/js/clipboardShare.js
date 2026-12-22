// =====================================================
// クリップボード/共有/OGP連携ロジック
// =====================================================

import { showNotification } from "./notification.js";

let ogpGeneratorModulePromise = null;
let isSharingResults = false;
let isSharingSite = false;
let lastUploadedOgp = null;
const delegatedCurrencyContainers = new WeakSet();

function getOgpGeneratorModule() {
    if (!ogpGeneratorModulePromise) {
        ogpGeneratorModulePromise = import("./ogpGenerator.js").catch((error) => {
            ogpGeneratorModulePromise = null;
            throw error;
        });
    }

    return ogpGeneratorModulePromise;
}

/**
 * テスト用にモジュール内部状態を初期化する
 */
export function resetClipboardShareState() {
    ogpGeneratorModulePromise = null;
    isSharingResults = false;
    isSharingSite = false;
    lastUploadedOgp = null;
}

// -----------------------------------------------------
// 定数定義
// -----------------------------------------------------

const SITE_URL = "https://osats.money/";

/**
 * サイトURLを取得（英語設定の場合は lang=en を付与）
 * @returns {string} サイトURL
 */
function getSiteUrl() {
    try {
        const langKey = window.location.host + "-vanilla-i18n";
        const storedLang = localStorage.getItem(langKey);
        if (storedLang === "English") {
            return SITE_URL + "?lang=en";
        }
    } catch (e) {
        // localStorage にアクセスできない環境でもフェイルセーフ
    }
    return SITE_URL;
}

// -----------------------------------------------------
// 通知表示
// -----------------------------------------------------

// -----------------------------------------------------
// クリップボード操作
// -----------------------------------------------------

/**
 * テキストをクリップボードにコピー
 * @param {string} text - コピーするテキスト
 * @param {Event} event - イベントオブジェクト
 * @param {string} align - 通知の配置
 */
/**
 * フォールバック: textarea と execCommand("copy") でクリップボードへコピー
 * @param {string} text - コピーするテキスト
 * @param {Event} event - イベントオブジェクト
 * @param {object} [options]
 * @param {string} [options.align="right"] - 通知の配置
 * @param {string} [options.noticeKey="showNotification.copy"] - 通知メッセージキー
 * @param {string} [options.errorLabel="Fallback copy failed:"] - エラーログ接頭辞
 */
function copyTextWithExecCommandFallback(
    text,
    event,
    { align = "right", noticeKey = "showNotification.copy", errorLabel = "Fallback copy failed:" } = {}
) {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.left = "-9999px";
    textarea.style.top = "-9999px";
    document.body.appendChild(textarea);

    try {
        textarea.select();
        document.execCommand("copy");
        const message = window.vanilla_i18n_instance.translate(noticeKey);
        showNotification(message, event, align);
    } catch (err) {
        console.error(errorLabel, err);
    } finally {
        document.body.removeChild(textarea);
    }
}

/**
 * テキストをクリップボードにコピー
 * @param {string} text - コピーするテキスト
 * @param {Event} event - イベントオブジェクト
 * @param {string} align - 通知の配置
 */
export function copyToClipboard(text, event, align = "right") {
    // Secure context check (HTTPS or localhost)
    if (!globalThis.isSecureContext || !navigator.clipboard?.writeText) {
        copyTextWithExecCommandFallback(text, event, { align });
        return;
    }

    return navigator.clipboard
        .writeText(text)
        .then(() => {
            const message = window.vanilla_i18n_instance.translate("showNotification.copy");
            showNotification(message, event, align);
        })
        .catch((err) => {
            console.error("Failed to copy to clipboard", err);
            copyTextWithExecCommandFallback(text, event, { align });
        });
}

/**
 * クリップボードからテキストを読み取り
 * @returns {Promise<string|null>} クリップボードのテキスト
 */
export async function readFromClipboard() {
    try {
        if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
            return null;
        }
        return await navigator.clipboard.readText();
    } catch (error) {
        console.error("Failed to read from clipboard:", error);
        return null;
    }
}

// -----------------------------------------------------
// 通貨ボタンのイベントリスナー設定
// -----------------------------------------------------

/**
 * クリックイベントから通貨ボタン要素（コピー／ペースト）を特定する
 * @param {Event} event
 * @param {Element} container
 * @returns {Element|null}
 */
function findCurrencyButtonTarget(event, container) {
    const rawTarget = event?.target;
    const elementTarget = rawTarget?.closest ? rawTarget : rawTarget?.parentElement;
    const button = elementTarget?.closest?.(".currency-icons, .currency-units");
    if (!button || (container?.contains && !container.contains(button))) {
        return null;
    }
    return button;
}

/**
 * 通貨ボタン（コピー／ペースト）のクリック処理を実行する
 * @param {Element} button
 * @param {Event} event
 * @param {object} [options]
 * @param {function} [options.getLocaleSeparators]
 * @param {string} [options.selectedLocale]
 * @param {function} [options.pasteHandler]
 */
export function handleCurrencyButtonClick(
    button,
    event,
    { getLocaleSeparators, selectedLocale, pasteHandler } = {}
) {
    const currency = button?.dataset?.currency;
    if (!currency) {
        return false;
    }

    if (button.id?.startsWith("copy-")) {
        copySingleCurrencyToClipboard(button, event, getLocaleSeparators, selectedLocale);
        return true;
    }

    if (button.id?.startsWith("paste-") && typeof pasteHandler === "function") {
        return pasteHandler(currency);
    }

    return false;
}

/**
 * 通貨ボタンのイベントリスナーを設定（コンテナ上のイベント委譲 1 本）
 * @param {string[]} selectedCurrencies - 選択された通貨の配列
 * @param {function} getLocaleSeparators - ロケール区切り文字取得関数
 * @param {string} selectedLocale - 選択されたロケール
 * @param {function} pasteHandler - ペーストハンドラー関数
 * @param {Element|null} [container] - 委譲先コンテナ
 */
export function setupEventListenersForCurrencyButtons(
    selectedCurrencies,
    getLocaleSeparators,
    selectedLocale,
    pasteHandler,
    container = document.querySelector(".currency-inputs-container")
) {
    if (!container || delegatedCurrencyContainers.has(container)) {
        return;
    }

    delegatedCurrencyContainers.add(container);
    container.addEventListener("click", (event) => {
        const button = findCurrencyButtonTarget(event, container);
        if (!button) {
            return;
        }

        handleCurrencyButtonClick(button, event, {
            getLocaleSeparators,
            selectedLocale,
            pasteHandler,
        });
    });
}

/**
 * 単一通貨をクリップボードにコピー
 * @param {Element} target - コピーボタン要素
 * @param {Event} event - クリックイベント
 * @param {function} getLocaleSeparators - ロケール区切り文字取得関数
 * @param {string} selectedLocale - 選択されたロケール
 */
function copySingleCurrencyToClipboard(target, event, getLocaleSeparators, selectedLocale) {
    const currency = target?.dataset?.currency;
    if (!currency) {
        console.warn("Copy button clicked without currency dataset.");
        return;
    }

    const inputElement = document.getElementById(currency);
    if (!inputElement) {
        console.warn(`No input element found for currency: ${currency}`);
        return;
    }

    const inputValue = inputElement.value;
    const separators = getLocaleSeparators(selectedLocale);
    const sanitizedValue = separators.groupSeparator
        ? inputValue.replaceAll(separators.groupSeparator, "")
        : inputValue;
    copyToClipboard(sanitizedValue, event, "left");
}

// -----------------------------------------------------
// Web Share API
// -----------------------------------------------------

function isAbortError(error) {
    return error?.name === "AbortError";
}

function buildOgpCacheKey(lastUpdatedField, baseNormalized, outputData, lastUpdatedTimestamp) {
    return JSON.stringify({
        baseKey: lastUpdatedField,
        baseNormalized,
        outputData,
        timestamp: lastUpdatedTimestamp,
    });
}

/**
 * Web Share APIで共有（OGP画像生成付き）
 * @param {object} options - オプション
 * @param {string} options.lastUpdatedField - 最後に更新されたフィールド
 * @param {string[]} options.selectedCurrencies - 選択された通貨の配列
 * @param {function} options.parseInput - 入力値パース関数
 * @param {string} options.selectedLocale - 選択されたロケール
 * @param {number} options.lastUpdatedTimestamp - 最終更新タイムスタンプ
 * @param {string} options.rateSourceName - レートの取得元の名前
 * @param {function} options.getLocaleSeparators - ロケール区切り文字取得関数
 * @param {function} [options.loadOgpGeneratorModule] - テスト用 OGP モジュールローダー
 * @param {Event} event - イベントオブジェクト
 */
export async function shareViaWebAPIEvent(options, event) {
    const {
        lastUpdatedField,
        selectedCurrencies,
        parseInput,
        selectedLocale,
        lastUpdatedTimestamp,
        rateSourceName,
        getLocaleSeparators,
        loadOgpGeneratorModule = getOgpGeneratorModule,
    } = options;

    // イベント伝播を防止
    if (event) {
        event.preventDefault?.();
        event.stopPropagation?.();
    }

    if (isSharingResults) {
        return;
    }

    isSharingResults = true;
    try {
        let queryParams;
        try {
            const { generateAndUploadOgpImage, prepareOgpData } = await loadOgpGeneratorModule();

            // OGP画像を生成してR2にアップロード（同一内容の連続共有時は既存 img_id を再利用）
            const { baseNormalized, outputData } = prepareOgpData(
                lastUpdatedField,
                selectedCurrencies,
                parseInput,
                selectedLocale
            );
            const cacheKey = buildOgpCacheKey(
                lastUpdatedField,
                baseNormalized,
                outputData,
                lastUpdatedTimestamp
            );

            let imgId;
            if (lastUploadedOgp && lastUploadedOgp.key === cacheKey) {
                imgId = lastUploadedOgp.imgId;
            } else {
                imgId = await generateAndUploadOgpImage(
                    lastUpdatedField,
                    baseNormalized,
                    outputData,
                    lastUpdatedTimestamp,
                    rateSourceName
                );
                if (imgId) {
                    lastUploadedOgp = { key: cacheKey, imgId };
                }
            }

            queryParams = generateQueryStringFromValues(
                lastUpdatedField,
                selectedCurrencies,
                getLocaleSeparators,
                selectedLocale,
                parseInput,
                imgId
            );
        } catch (error) {
            console.error("Failed to generate OGP image:", error);
            console.error("Error stack:", error.stack);
            alert(window.vanilla_i18n_instance?.translate("alerts.ogpGenerationFailed") || "共有リンク用画像の生成に失敗しました。");
            // フォールバック: img_idなしで共有
            queryParams = generateQueryStringFromValues(
                lastUpdatedField,
                selectedCurrencies,
                getLocaleSeparators,
                selectedLocale,
                parseInput,
                null
            );
        }

        await shareViaWebAPI(queryParams, event);
    } finally {
        isSharingResults = false;
    }
}

/**
 * サイトをWeb Share APIで共有
 * @param {Event} event - イベントオブジェクト
 */
export async function shareSiteViaWebAPIEvent(event) {
    const siteText = window.vanilla_i18n_instance.translate("shareSite.text");
    const siteUrl = getSiteUrl();
    const fallbackText = `${siteText}\n${siteUrl}`;

    if (!globalThis.isSecureContext || !navigator.share) {
        // Web Share 非対応時は、コピーの完了通知ではなく非対応の案内を出す（Issue #66）
        fallbackShareViaClipboard(fallbackText, event, "alerts.shareNotSupported");
        return;
    }

    if (isSharingSite) {
        return;
    }

    isSharingSite = true;
    try {
        await navigator.share({ title: siteText, url: siteUrl });
    } catch (error) {
        if (isAbortError(error)) {
            return;
        }
        console.log("Sharing failed", error);
        fallbackShareViaClipboard(fallbackText, event);
    } finally {
        isSharingSite = false;
    }
}

/**
 * サイトURLをクリップボードにコピー（名称＋URLの2行）
 * @param {Event} event - イベントオブジェクト
 */
export function copySiteToClipboardEvent(event) {
    const siteText = window.vanilla_i18n_instance.translate("shareSite.text");
    const siteUrl = getSiteUrl();
    const textToCopy = `${siteText}\n${siteUrl}`;
    copyToClipboard(textToCopy, event, "right");
}

/**
 * Web Share APIで共有
 * @param {string} queryParams - クエリパラメータ
 * @param {Event} event - イベントオブジェクト
 */
async function shareViaWebAPI(queryParams, event) {
    const shareUrl = `${SITE_URL}${queryParams}`;

    if (!globalThis.isSecureContext || !navigator.share) {
        // Web Share 非対応時は、コピーの完了通知ではなく非対応の案内を出す（Issue #66）
        fallbackShareViaClipboard(shareUrl, event, "alerts.shareNotSupported");
        return;
    }

    try {
        await navigator.share({
            url: shareUrl,
        });
    } catch (error) {
        if (isAbortError(error)) {
            return;
        }
        console.error("Sharing failed", error);
        fallbackShareViaClipboard(shareUrl, event);
    }
}

// -----------------------------------------------------
// フォールバック共有関数
// -----------------------------------------------------

/**
 * フォールバック: 共有用テキストをクリップボードにコピー
 * @param {string} text - コピーするテキスト
 * @param {Event} event - イベントオブジェクト
 * @param {string} [noticeKey="showNotification.copy"] - 通知メッセージキー
 */
function fallbackShareViaClipboard(text, event, noticeKey = "showNotification.copy") {
    copyTextWithExecCommandFallback(text, event, {
        align: "left",
        noticeKey,
        errorLabel: "Fallback share failed:",
    });
}

// -----------------------------------------------------
// クエリ文字列生成
// -----------------------------------------------------

/**
 * 共有用クエリ文字列を生成
 * @param {string} lastUpdatedField - 最後に更新されたフィールド
 * @param {string[]} selectedCurrencies - 選択された通貨の配列
 * @param {function} getLocaleSeparators - ロケール区切り文字取得関数
 * @param {string} selectedLocale - 選択されたロケール
 * @param {function} parseInput - 入力値パース関数
 * @param {string|null} imgId - OGP画像ID
 * @returns {string} クエリ文字列
 */
export function generateQueryStringFromValues(
    lastUpdatedField,
    selectedCurrencies,
    getLocaleSeparators,
    selectedLocale,
    parseInput,
    imgId = null
) {
    if (!lastUpdatedField || !selectedCurrencies.length) return "";

    const baseKey = lastUpdatedField;
    const separators = getLocaleSeparators(selectedLocale);
    const decimalFormat = separators.decimalSeparator === "," ? "c" : "p";

    // 画面に表示されている値を取得し、URLに適した形式に変換
    const baseDisplayValue = document.getElementById(baseKey).value;
    const baseNormalized = parseInput(baseDisplayValue, selectedLocale);
    const baseValue = baseNormalized.replace(".", separators.decimalSeparator);

    // currencies パラメータ（全選択通貨、ハイフン区切り）
    const currencies = selectedCurrencies.join("-");

    // 各通貨のkey=valueペアを構築（入力値のみ）
    const params = new URLSearchParams();
    params.set(baseKey, baseValue);
    params.set("currencies", currencies);

    // img_idがあれば追加
    if (imgId) {
        params.set("img_id", imgId);
    }

    params.set("d", decimalFormat);

    // サイトの言語が "English" に設定されている場合、共有 URL に lang=en を付与
    try {
        const langKey = window.location.host + "-vanilla-i18n";
        const storedLang = localStorage.getItem(langKey);
        if (storedLang === "English") {
            params.set("lang", "en");
        }
    } catch (e) {
        // localStorage にアクセスできない環境でもフェイルセーフ
    }

    return `?${params.toString()}`;
}
