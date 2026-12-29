// =====================================================
// Cloudflare Worker for sats-rate OGP
// R2を使用した動的PNG OGP画像配信
// =====================================================

// -----------------------------------------------------
// 定数
// -----------------------------------------------------
const DEFAULT_TITLE = "おいくらサッツ";
const DEFAULT_DESCRIPTION = "ビットコイン、サッツ、日本円、米ドルなど複数通貨間換算ツール";
const DEFAULT_TITLE_EN = "OikuraSats";
const DEFAULT_DESCRIPTION_EN = "Multi-currency converter for bitcoin, sats, USD, EUR and more.";
const STATIC_OGP_PATH = "/assets/images/ogp.png";
const STATIC_OGP_PATH_EN = "/assets/images/ogp_en.png";
const MAX_FILE_BYTES = 2 * 1024 * 1024;  // 2MB
const MULTIPART_OVERHEAD_BYTES = 64 * 1024; // multipart の境界・パートヘッダー分の余裕
const MAX_REQUEST_BYTES = MAX_FILE_BYTES + MULTIPART_OVERHEAD_BYTES; // Content-Length 事前チェック用
const CACHE_MAX_AGE = 31536000;           // 1年（秒）

// CORS ヘッダーを動的に生成（オリジン検証付き）
function getCorsHeaders(origin) {
    const allowedOrigin = isAllowedOrigin(origin) ? origin : 'null';
    return {
        "Access-Control-Allow-Origin": allowedOrigin,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
    };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PNG_MAGIC_BYTES = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
const MAX_TEXT_LENGTH = 200; // メタタグの最大長

// 許可されたオリジン（本番環境では実際のドメインに変更）
const ALLOWED_ORIGINS = [
    'https://osats.money',
    'https://www.osats.money'
];

// -----------------------------------------------------
// レスポンス生成ヘルパー
// -----------------------------------------------------
const jsonResponse = (data, status = 200, origin = null) => new Response(
    JSON.stringify(data),
    { status, headers: { "Content-Type": "application/json", ...getCorsHeaders(origin) } }
);

const errorResponse = (message, status, origin = null) => jsonResponse({ error: message }, status, origin);

const corsPreflightResponse = (origin) => new Response(null, {
    status: 204,
    headers: { ...getCorsHeaders(origin), "Access-Control-Max-Age": "86400" }
});

// -----------------------------------------------------
// ユーティリティ関数
// -----------------------------------------------------
const formatCurrencyCode = (code) => code === 'sats' ? 'sats' : code.toUpperCase();

const parseCurrencyList = (currencies) => {
    const separator = currencies.includes('-') ? '-' : ',';
    return currencies.split(separator).map(s => s.trim()).filter(Boolean);
};

const isLegacyQuery = (params) => params.get('currencies')?.includes(',') ?? false;

// 動的OGP書き換えの対象はトップページのみ
// （換算パラメータ付きの共有URLはトップページ宛てに生成される）
const isTopPagePath = (pathname) => pathname === '/' || pathname === '/index.html';


const isValidUuid = (id) => UUID_PATTERN.test(id);

function generateUuidV4() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function computeSha256Hex(uint8arr) {
    const hashBuffer = await crypto.subtle.digest('SHA-256', uint8arr.buffer);
    return [...new Uint8Array(hashBuffer)]
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
}

// テキストの長さを正規化・切り詰め
// HTMLRewriter の setAttribute / setInnerContent（デフォルト html: false）が
// 自動で HTML エスケープを行うため、ここで HTML エスケープすると二重エスケープになる
function sanitizeText(text, maxLength = MAX_TEXT_LENGTH) {
    if (!text) return '';
    const str = String(text).trim();
    return str.length > maxLength ? str.substring(0, maxLength) : str;
}

// PNGファイルの検証（マジックバイト）
function isPngFile(bytes) {
    if (!bytes || bytes.length < PNG_MAGIC_BYTES.length) return false;
    for (let i = 0; i < PNG_MAGIC_BYTES.length; i++) {
        if (bytes[i] !== PNG_MAGIC_BYTES[i]) return false;
    }
    return true;
}

// オリジンの検証
function isAllowedOrigin(origin) {
    if (!origin) return false;
    // 開発環境の判定（localhost）: URLとしてパースし、ホスト名が完全一致する場合のみ許可
    try {
        const { hostname } = new URL(origin);
        if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]') return true;
    } catch (error) {
        // パースできないオリジンは開発環境として扱わない
    }
    return ALLOWED_ORIGINS.includes(origin);
}

// -----------------------------------------------------
// メインハンドラー
// -----------------------------------------------------
export default {
    async fetch(request, env, ctx) {
        return handleRequest(request, env, ctx);
    }
};

async function handleRequest(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    const origin = request.headers.get('origin');

    // CORS プリフライト
    if (request.method === "OPTIONS") {
        return corsPreflightResponse(origin);
    }

    // API: OGP画像保存
    if (pathname === "/api/save-ogp" && request.method === "POST") {
        return handleSaveOgp(request, env);
    }

    // OGP画像配信
    // /og-image または /og-image/<uuid>.png を受け付ける
    if (pathname.startsWith("/og-image")) {
        return handleOgImage(url, env, request, ctx);
    }

    // 静的アセット（画像、CSS、JS、フォントなど）はそのままパススルー
    if (pathname.match(/\.(png|jpg|jpeg|gif|svg|webp|css|js|ico|woff|woff2|ttf|eot|json)$/i)) {
        return fetch(request);
    }

    // オリジンからレスポンス取得
    const originRes = await fetch(request);

    // HTML以外のレスポンスはそのまま返す
    const contentType = originRes.headers.get("content-type") || "";
    if (!contentType.includes("text/html")) {
        return originRes;
    }

    // サブページは固有の title / OGP を保持するため、書き換えはトップページのみ
    if (!isTopPagePath(pathname)) {
        return originRes;
    }

    // クエリが空なら動的パラメータは存在しないため、静的OGPを使用
    let imgId = null;
    if (url.search) {
        // 旧式クエリ（カンマ区切り）は静的PNGを使用
        imgId = isLegacyQuery(url.searchParams) ? null : url.searchParams.get('img_id');
        // img_idの検証 - 無効な場合はnullにフォールバック
        if (imgId && !isValidUuid(imgId)) {
            console.warn('[handleRequest] Invalid img_id format, using static OGP');
            imgId = null;
        }
    }
    return rewriteOgpMeta(originRes, url, imgId);
}

// -----------------------------------------------------
// OGP画像保存 API
// -----------------------------------------------------
async function handleSaveOgp(request, env) {
    const origin = request.headers.get('origin');

    // オリジン検証（開発環境ではlocalhostを許可）
    if (!isAllowedOrigin(origin)) {
        console.warn('[handleSaveOgp] Forbidden origin:', origin);
        return errorResponse('Forbidden', 403, origin);
    }

    const contentType = (request.headers.get('content-type') || '').toLowerCase();

    // multipart/form-data のみ受け付け
    if (!contentType.includes('multipart/form-data')) {
        console.error('[handleSaveOgp] Unsupported Content-Type:', contentType);
        return errorResponse('Unsupported Media Type. Send multipart/form-data with field "file".', 415, origin);
    }

    // Content-Length の事前チェック（ボディを読み込む前に過大なリクエストを拒否）
    // ヘッダが無い・解釈できない場合は、読み込み後の実サイズチェックで担保する
    const contentLength = Number(request.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
        console.error('[handleSaveOgp] Request too large (Content-Length):', contentLength);
        return errorResponse('File too large', 413, origin);
    }

    try {
        const extracted = await extractFileFromFormData(request);
        if (!extracted) {
            return errorResponse('file missing', 400, origin);
        }
        const { bytes } = extracted;

        if (bytes.length > MAX_FILE_BYTES) {
            console.error('[handleSaveOgp] File too large:', bytes.length);
            return errorResponse('File too large', 413, origin);
        }

        // パートに宣言された Content-Type があれば image/png のみ許可
        // （最終判定は下の PNG マジックバイト検証）
        if (extracted.contentType && extracted.contentType !== 'image/png') {
            console.error('[handleSaveOgp] Invalid file Content-Type:', extracted.contentType);
            return errorResponse('Invalid file format. Only PNG images are allowed.', 415, origin);
        }

        // PNG形式の検証（SVG等を拒否）
        if (!isPngFile(bytes)) {
            console.error('[handleSaveOgp] Invalid file format - only PNG allowed');
            return errorResponse('Invalid file format. Only PNG images are allowed.', 415, origin);
        }

        if (!env.OGP_IMAGES) {
            console.error('[handleSaveOgp] R2 binding OGP_IMAGES not found!');
            return errorResponse('R2 binding not configured', 500, origin);
        }

        // 重複チェック
        const hash = await computeSha256Hex(bytes);
        const existingImgId = await findExistingImageByHash(env, hash);
        if (existingImgId) {
            console.log('[handleSaveOgp] Duplicate detected, reusing img_id:', existingImgId);
            return jsonResponse({ img_id: existingImgId }, 200, origin);
        }

        // 新規保存
        const imgId = await saveImageToR2(env, bytes, hash);
        console.log('[handleSaveOgp] Successfully saved:', imgId);
        return jsonResponse({ img_id: imgId }, 200, origin);

    } catch (error) {
        console.error('[handleSaveOgp] Error:', error.message, error.stack);
        return errorResponse('Internal server error', 500, origin);
    }
}

async function extractFileFromFormData(request) {
    const form = await request.formData();
    const file = form.get('file') || form.get('image');
    // フィールドが文字列など File でない場合は null（呼び出し側で 400 を返す）
    if (!file || typeof file.arrayBuffer !== 'function') return null;

    const buffer = await file.arrayBuffer();
    return { bytes: new Uint8Array(buffer), contentType: file.type || '' };
}

async function findExistingImageByHash(env, hash) {
    const mappingKey = `hashes/${hash}.json`;
    const existingMapping = await env.OGP_IMAGES.head(mappingKey);
    return existingMapping?.customMetadata?.img_id || null;
}

async function saveImageToR2(env, bytes, hash) {
    const imgId = generateUuidV4();
    const key = `${imgId}.png`;

    // 画像を保存
    await env.OGP_IMAGES.put(key, bytes, {
        httpMetadata: {
            contentType: 'image/png',
            cacheControl: `public, max-age=${CACHE_MAX_AGE}, immutable`
        },
        customMetadata: {
            createdAt: Date.now().toString()
        }
    });

    // ハッシュマッピングを保存
    const mappingKey = `hashes/${hash}.json`;
    await env.OGP_IMAGES.put(mappingKey, '', {
        httpMetadata: { contentType: 'application/json' },
        customMetadata: {
            img_id: imgId,
            hash,
            createdAt: Date.now().toString()
        }
    });

    return imgId;
}

// -----------------------------------------------------
// エッジキャッシュ ヘルパー
// -----------------------------------------------------
function getDefaultCache() {
    return typeof caches !== 'undefined' && caches?.default ? caches.default : null;
}

async function matchCache(cache, cacheKey) {
    try {
        return await cache.match(cacheKey);
    } catch (error) {
        console.warn('[cache] match failed:', error);
        return undefined;
    }
}

function putInCache(cache, cacheKey, response, ctx) {
    const putPromise = Promise.resolve()
        .then(() => cache.put(cacheKey, response))
        .catch((error) => {
            console.warn('[cache] put failed:', error);
        });

    if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(putPromise);
    }
}

function toHeadResponse(response, ctx) {
    if (response.body && typeof response.body.cancel === 'function') {
        const cancelPromise = response.body.cancel().catch(() => {});
        if (ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(cancelPromise);
        }
    }
    return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: new Headers(response.headers)
    });
}

function buildOgImageHeaders(imgId, size) {
    const headers = {
        "Content-Type": "image/png",
        // Long cache + immutable for content-addressed images
        "Cache-Control": `public, max-age=${CACHE_MAX_AGE}, immutable`,
        "X-Content-Type-Options": "nosniff",
        "X-Image-Id": imgId
    };
    if (typeof size === 'number' && Number.isFinite(size) && size >= 0) {
        headers["Content-Length"] = String(size);
    }
    return headers;
}

// -----------------------------------------------------
// OGP画像配信
// -----------------------------------------------------
async function handleOgImage(url, env, request, ctx) {
    // img_id はクエリパラメータまたはパス (/og-image/<uuid>.png) から取得可能
    let imgId = url.searchParams.get('img_id');
    if (!imgId) {
        const m = url.pathname.match(/^\/og-image\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.png)?$/i);
        if (m) imgId = m[1];
    }

    const lang = (url.searchParams.get('lang') || '').toLowerCase();

    // img_idがない、または無効な形式の場合は静的OGPを直接返す（Twitterbotはリダイレクトを追跡しないため）
    if (!imgId || !isValidUuid(imgId)) {
        return fetchStaticOgp(url.origin, request, lang, ctx);
    }

    const isGet = request.method === 'GET';
    const isHead = request.method === 'HEAD';
    const cache = (isGet || isHead) ? getDefaultCache() : null;
    // GET と HEAD、およびクエリ形式・パス形式の揺れを単一のキャッシュキーへ正規化
    const cacheKey = cache ? new Request(`${url.origin}/og-image/${imgId}.png`, { method: 'GET' }) : null;

    if (cache && cacheKey) {
        const cached = await matchCache(cache, cacheKey);
        if (cached) {
            return isHead ? toHeadResponse(cached, ctx) : cached;
        }
    }

    try {
        const key = `${imgId}.png`;

        // HEAD リクエスト時は本体を読み出さずメタデータのみ取得し、GET キャッシュは汚染しない
        if (isHead) {
            const object = await env.OGP_IMAGES.head(key);
            if (!object) {
                return fetchStaticOgp(url.origin, request, lang, ctx);
            }
            return new Response(null, {
                headers: buildOgImageHeaders(imgId, object.size)
            });
        }

        const object = await env.OGP_IMAGES.get(key);
        if (!object) {
            return fetchStaticOgp(url.origin, request, lang, ctx);
        }

        // TTLはR2のライフサイクルに任せる（期限切れオブジェクトはR2側で自動削除され、存在しない場合は上で静的OGPを返す）
        const response = new Response(object.body, {
            headers: buildOgImageHeaders(imgId, object.size)
        });

        if (isGet && cache && cacheKey) {
            putInCache(cache, cacheKey, response.clone(), ctx);
        }

        return response;
    } catch (error) {
        console.error('[handleOgImage] Error:', error);
        return fetchStaticOgp(url.origin, request, lang, ctx);
    }
}

// 静的OGP画像を直接フェッチして返す（リダイレクトではなく、Twitterbot対応）
async function fetchStaticOgp(origin, request, lang = '', ctx = null) {
    const ogpPath = lang === 'en' ? STATIC_OGP_PATH_EN : STATIC_OGP_PATH;
    const staticUrl = `${origin}${ogpPath}`;
    const isGet = request.method === 'GET';
    const isHead = request.method === 'HEAD';
    const cache = (isGet || isHead) ? getDefaultCache() : null;
    const cacheKey = cache ? new Request(staticUrl, { method: 'GET' }) : null;

    if (cache && cacheKey) {
        const cached = await matchCache(cache, cacheKey);
        if (cached) {
            return isHead ? toHeadResponse(cached, ctx) : cached;
        }
    }

    try {
        const response = await fetch(staticUrl, {
            method: isHead ? 'HEAD' : 'GET',
            headers: {
                'User-Agent': request.headers.get('User-Agent') || ''
            }
        });

        if (!response.ok) {
            // フェッチに失敗した場合のみリダイレクトにフォールバック（リダイレクトはキャッシュしない）
            return Response.redirect(staticUrl, 302);
        }

        const headers = {
            "Content-Type": "image/png",
            "Cache-Control": "public, max-age=86400",
            "X-Content-Type-Options": "nosniff"
        };
        const contentLength = response.headers.get('content-length');
        if (contentLength) {
            headers["Content-Length"] = contentLength;
        }

        if (isHead) {
            if (response.body && typeof response.body.cancel === 'function') {
                const cancelPromise = response.body.cancel().catch(() => {});
                if (ctx && typeof ctx.waitUntil === 'function') {
                    ctx.waitUntil(cancelPromise);
                }
            }
            return new Response(null, { headers });
        }

        // 画像を直接返す（リダイレクトなし）
        const staticResponse = new Response(response.body, { headers });

        if (isGet && cache && cacheKey) {
            putInCache(cache, cacheKey, staticResponse.clone(), ctx);
        }

        return staticResponse;
    } catch (error) {
        console.error('[fetchStaticOgp] Error:', error);
        return Response.redirect(staticUrl, 302);
    }
}

// -----------------------------------------------------
// OGPメタタグ書き換え
// -----------------------------------------------------
function rewriteOgpMeta(originRes, url, imgId) {
    const params = url.searchParams;
    const isEn = (params.get('lang') || '').toLowerCase() === 'en';
    const { title, description, siteName } = buildOgMetaFromParams(params, isEn);
    const currentUrl = url.toString();
    const staticOgpPath = isEn ? STATIC_OGP_PATH_EN : STATIC_OGP_PATH;
    // 可能なら拡張子付きのパス形式を使う（bots が拡張子のないURLを嫌うケースを回避）
    const ogImageUrl = imgId
        ? `${url.origin}/og-image/${imgId}.png`
        : `${url.origin}${staticOgpPath}`;

    // lang=en の場合は en_US、それ以外は ja_JP
    const ogLocale = isEn ? 'en_US' : 'ja_JP';
    // lang=en の場合は代替言語を ja_JP、それ以外は en_US
    const ogLocaleAlternate = isEn ? 'ja_JP' : 'en_US';

    return new HTMLRewriter()
        .on('meta[property="og:title"]', new MetaContentRewriter(title))
        .on('meta[property="og:description"]', new MetaContentRewriter(description))
        .on('meta[property="og:site_name"]', new MetaContentRewriter(siteName))
        .on('meta[property="og:image"]', new MetaContentRewriter(ogImageUrl))
        .on('meta[property="og:url"]', new MetaContentRewriter(currentUrl))
        .on('meta[name="twitter:card"]', new MetaContentRewriter("summary_large_image"))
        .on('meta[property="og:locale"]', new MetaContentRewriter(ogLocale))
        .on('meta[property="og:locale:alternate"]', new MetaContentRewriter(ogLocaleAlternate))
        .on('title', new TitleRewriter(title))
        .on('head', new HeadInjector())
        .transform(originRes);
}

// -----------------------------------------------------
// OGPテキスト生成
// -----------------------------------------------------
function buildOgMetaFromParams(params, isEn = (params.get('lang') || '').toLowerCase() === 'en') {
    const currencies = params.get('currencies');

    const siteName = isEn ? DEFAULT_TITLE_EN : DEFAULT_TITLE;

    if (!currencies) {
        return {
            title: isEn ? DEFAULT_TITLE_EN : DEFAULT_TITLE,
            description: isEn ? DEFAULT_DESCRIPTION_EN : DEFAULT_DESCRIPTION,
            siteName
        };
    }

    const baseCurrency = findBaseCurrency(params);

    if (!baseCurrency) {
        return {
            title: isEn ? DEFAULT_TITLE_EN : DEFAULT_TITLE,
            description: isEn ? DEFAULT_DESCRIPTION_EN : DEFAULT_DESCRIPTION,
            siteName
        };
    }

    const currencyList = parseCurrencyList(currencies);
    const { key, value } = baseCurrency;
    const formattedValue = formatNumberWithLocale(value, params);
    const currencyCode = formatCurrencyCode(key);

    // タイトルと説明をトリム・長さ制限（HTMLRewriter側で自動エスケープ）
    if (isEn) {
        return {
            title: sanitizeText(`${formattedValue} ${currencyCode} | ${DEFAULT_TITLE_EN}`),
            description: sanitizeText(`${formattedValue} ${currencyCode} across ${currencyList.length} currencies`),
            siteName
        };
    }

    return {
        title: sanitizeText(`${formattedValue} ${currencyCode} | ${DEFAULT_TITLE}`),
        description: sanitizeText(`${formattedValue} ${currencyCode} を含む ${currencyList.length} 通貨間の計算結果`),
        siteName
    };
}

function findBaseCurrency(params) {
    const SKIP_PARAMS = new Set(['currencies', 'img_id', 'd', 'lang', 'ts']);
    const CURRENCY_CODE_PATTERN = /^[a-z]{2,4}$/i;

    for (const [key, value] of params.entries()) {
        if (SKIP_PARAMS.has(key)) continue;
        if (CURRENCY_CODE_PATTERN.test(key) && value) {
            return { key, value };
        }
    }
    return null;
}

function formatNumberWithLocale(valueStr, params) {
    const s = String(valueStr).trim();
    if (!s) return s;

    // 区切り文字の解釈はアプリ本体（assets/js/numberUtils.js の parseInput）にそろえる
    // d=c はカンマが小数点でピリオドが桁区切り、それ以外（省略を含む）はその逆
    const isDecimalComma = params.get('d') === 'c';
    const groupSeparator = isDecimalComma ? '.' : ',';
    const decimalSeparator = isDecimalComma ? ',' : '.';
    const normalized = s.normalize('NFKC')
        .replaceAll(groupSeparator, '')
        .replace(decimalSeparator, '.');
    if (!normalized) return s;

    const num = Number(normalized);
    if (Number.isNaN(num)) return s;

    const locale = isDecimalComma ? 'de-DE' : 'en-US';
    const parts = normalized.split('.');
    const fracLength = Math.min(parts[1]?.length || 0, 8);

    return new Intl.NumberFormat(locale, {
        minimumFractionDigits: 0,
        maximumFractionDigits: fracLength,
        useGrouping: true
    }).format(num);
}

// -----------------------------------------------------
// HTMLRewriter クラス
// -----------------------------------------------------
class MetaContentRewriter {
    constructor(content) {
        this.content = content;
    }
    element(el) {
        el.setAttribute("content", this.content);
    }
}

class TitleRewriter {
    constructor(title) {
        this.title = title;
    }
    element(el) {
        el.setInnerContent(this.title);
    }
}

const OGP_IMAGE_META_TAGS = [
    `<meta property="og:image:type" content="image/png">`,
    `<meta property="og:image:width" content="1200">`,
    `<meta property="og:image:height" content="630">`
].join('');

// head に追加の OGP 画像メタを挿入する
class HeadInjector {
    element(el) {
        el.append(OGP_IMAGE_META_TAGS, { html: true });
    }
}

