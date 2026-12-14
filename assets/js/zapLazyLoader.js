// Zap / Zap一覧ボタン用の外部スクリプト遅延読み込み（Issue #95）
// テストから document / window を差し替えられるよう、依存を引数で受け取る。

export const ZAP_SCRIPT_URLS = {
  zap: "https://cdn.jsdelivr.net/npm/nostr-zap@1",
  zapView: "https://cdn.jsdelivr.net/npm/nostr-zap-view@1",
};

export function createExternalScriptLoader(doc) {
  const externalScriptLoaders = new Map();

  return function loadExternalScript(url, cacheKey) {
    if (externalScriptLoaders.has(cacheKey)) {
      return externalScriptLoaders.get(cacheKey);
    }

    const promise = new Promise((resolve, reject) => {
      const script = doc.createElement("script");
      script.src = url;
      script.async = true;
      script.fetchPriority = "high";
      script.dataset.osatsExternal = cacheKey;
      script.onload = () => {
        script.onload = null;
        script.onerror = null;
        resolve();
      };
      script.onerror = () => {
        script.onload = null;
        script.onerror = null;
        externalScriptLoaders.delete(cacheKey);
        // 失敗した <script> を残すと再試行のたびに増えるため取り除く
        script.remove?.();
        reject(new Error(`Failed to load script: ${cacheKey}`));
      };
      doc.head.appendChild(script);
    });

    externalScriptLoaders.set(cacheKey, promise);
    return promise;
  };
}

// ユーザー操作意図（ホバー・フォーカス・タッチ開始）時にのみ CDN オリジンへ preconnect し、
// 初期ページロード性能を損なわずにクリック時の DNS/TCP/TLS ハンドシェイク遅延を削減する。
export function createOriginPreconnector(doc) {
  const preconnectedOrigins = new Set();

  return function preconnectOrigin(url) {
    if (!doc?.head || typeof doc.createElement !== "function") {
      return false;
    }

    let origin;
    try {
      origin = new URL(url).origin;
    } catch {
      return false;
    }

    if (!origin || origin === "null" || preconnectedOrigins.has(origin)) {
      return false;
    }

    if (doc.head.querySelector?.(`link[rel="preconnect"][href="${origin}"]`)) {
      preconnectedOrigins.add(origin);
      return false;
    }

    const link = doc.createElement("link");
    link.rel = "preconnect";
    link.href = origin;
    if (link.dataset) {
      link.dataset.osatsPreconnect = origin;
    }
    doc.head.appendChild(link);
    preconnectedOrigins.add(origin);
    return true;
  };
}

export function createZapReadyFunctions({ win, loadScript, urls = ZAP_SCRIPT_URLS }) {
  let zapButtonReadyPromise = null;
  let zapViewReadyPromise = null;
  let zapViewInitialized = false;

  function isZapButtonReady() {
    return Boolean(win.nostrZap?.initTargets);
  }

  function isZapViewReady() {
    return zapViewInitialized;
  }

  // nostr-zap は読み込み時に document.readyState を見て自動で initTargets() を実行する。
  // ここで initTargets() を重ねて呼ぶと同じボタンにクリックリスナーが二重登録されるため呼ばない。
  async function ensureZapButtonReady() {
    if (isZapButtonReady()) {
      return;
    }

    if (!zapButtonReadyPromise) {
      zapButtonReadyPromise = (async () => {
        await loadScript(urls.zap, "nostr-zap");

        if (!isZapButtonReady()) {
          throw new Error("nostrZap did not initialize correctly.");
        }
      })().catch((error) => {
        zapButtonReadyPromise = null;
        throw error;
      });
    }

    await zapButtonReadyPromise;
  }

  async function ensureZapViewReady() {
    if (zapViewInitialized) {
      return;
    }

    if (!zapViewReadyPromise) {
      zapViewReadyPromise = (async () => {
        if (!win.nostrZapView) {
          await loadScript(urls.zapView, "nostr-zap-view");
        }

        if (!win.nostrZapView) {
          throw new Error("nostrZapView did not initialize correctly.");
        }

        if (typeof win.nostrZapView.initialize === "function") {
          win.nostrZapView.initialize();
          zapViewInitialized = true;
          return;
        }

        if (typeof win.nostrZapView.nostrZapView === "function") {
          win.nostrZapView.nostrZapView();
          zapViewInitialized = true;
          return;
        }

        throw new Error("nostrZapView does not expose an initialization method.");
      })().catch((error) => {
        zapViewReadyPromise = null;
        throw error;
      });
    }

    await zapViewReadyPromise;
  }

  return { ensureZapButtonReady, ensureZapViewReady, isZapButtonReady, isZapViewReady };
}

export function redispatchDeferredButtonClick(button, schedule = (callback) => queueMicrotask(callback)) {
  schedule(() => {
    button.click();
  });
}

// ボタンへのホバー・フォーカス・タッチ開始を「これから押されそう」という合図として扱う
const INTENT_EVENTS = Object.freeze(["pointerenter", "focus", "touchstart"]);

/**
 * いずれかの操作意図イベントが最初に起きたときに一度だけ callback を呼ぶ。
 * @param {EventTarget} target
 * @param {() => void} callback
 * @returns {() => void} まだ発火していないリスナーを外す関数
 */
export function listenForFirstIntent(target, callback) {
  let fired = false;

  const dispose = () => {
    for (const eventName of INTENT_EVENTS) {
      target.removeEventListener(eventName, handleIntent);
    }
  };

  function handleIntent() {
    if (fired) {
      return;
    }
    fired = true;
    dispose();
    callback();
  }

  for (const eventName of INTENT_EVENTS) {
    target.addEventListener(eventName, handleIntent, { passive: true });
  }

  return dispose;
}

const ButtonState = Object.freeze({
  IDLE: "idle",
  LOADING: "loading",
  READY: "ready",
});

/**
 * @typedef {object} LazyZapButtonOptions
 * @property {(button: HTMLElement) => void} [redispatch] 読み込み完了後にクリックを再発火する処理
 * @property {(error: unknown) => void} [onError] 読み込み失敗時の通知
 * @property {() => boolean} [isReady] ライブラリが初期化済みかを同期で返す（true なら横取りせず素通しする）
 * @property {() => void} [onIntent] 最初の操作意図（ホバー等）で一度だけ呼ばれる。preconnect 用
 */

/**
 * 初回クリックを横取りしてライブラリを読み込み、読み込み後に同じクリックを再発火する。
 * - 既に初期化済み（isReady）なら横取りせず、そのままライブラリのハンドラーに渡す
 * - 読み込み中のクリックは握りつぶす（多重ロード・多重再発火の防止）
 * - 失敗時はリスナーを残し、次のクリックで再試行する
 * - 成功後はリスナーを外し、aria-busy を解除してから再発火する
 * @param {HTMLElement | null} button
 * @param {() => Promise<void>} ensureReady
 * @param {LazyZapButtonOptions} [options]
 */
export function setupLazyLoadedZapButton(button, ensureReady, options = {}) {
  if (!button) {
    return;
  }

  const {
    redispatch = redispatchDeferredButtonClick,
    onError = (error) => console.error("Failed to initialize Zap library:", error),
    isReady = () => false,
    onIntent = null,
  } = options;
  let state = ButtonState.IDLE;
  const disposeIntentListener = typeof onIntent === "function" ? listenForFirstIntent(button, onIntent) : () => {};

  const markReady = () => {
    state = ButtonState.READY;
    disposeIntentListener();
    button.removeEventListener("click", handleClick, { capture: true });
  };

  async function handleClick(event) {
    if (state === ButtonState.READY) {
      return;
    }

    if (state === ButtonState.IDLE && isReady()) {
      markReady();
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();

    if (state === ButtonState.LOADING) {
      return;
    }

    state = ButtonState.LOADING;
    button.setAttribute("aria-busy", "true");

    let loaded = false;
    try {
      await ensureReady();
      loaded = true;
    } catch (error) {
      state = ButtonState.IDLE;
      onError(error);
    } finally {
      button.removeAttribute("aria-busy");
    }

    if (loaded) {
      markReady();
      redispatch(button);
    }
  }

  button.addEventListener("click", handleClick, { capture: true });
}
