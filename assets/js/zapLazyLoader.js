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
      script.dataset.osatsExternal = cacheKey;
      script.onload = () => resolve();
      script.onerror = () => {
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

export function createZapReadyFunctions({ win, loadScript, urls = ZAP_SCRIPT_URLS }) {
  let zapButtonReadyPromise = null;
  let zapViewReadyPromise = null;

  // nostr-zap は読み込み時に document.readyState を見て自動で initTargets() を実行する。
  // ここで initTargets() を重ねて呼ぶと同じボタンにクリックリスナーが二重登録されるため呼ばない。
  async function ensureZapButtonReady() {
    if (win.nostrZap?.initTargets) {
      return;
    }

    if (!zapButtonReadyPromise) {
      zapButtonReadyPromise = (async () => {
        await loadScript(urls.zap, "nostr-zap");

        if (!win.nostrZap?.initTargets) {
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
          return;
        }

        if (typeof win.nostrZapView.nostrZapView === "function") {
          win.nostrZapView.nostrZapView();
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

  return { ensureZapButtonReady, ensureZapViewReady };
}

export function redispatchDeferredButtonClick(button, schedule = (callback) => setTimeout(callback, 0)) {
  schedule(() => {
    button.click();
  });
}

// 初回クリックを横取りしてライブラリを読み込み、読み込み後に同じクリックを再発火する。
// - 読み込み中のクリックは握りつぶす（多重ロード・多重再発火の防止）
// - 失敗時はリスナーを残し、次のクリックで再試行する
// - 成功後はリスナーを外し、以降のクリックはライブラリ側のハンドラーに任せる
export function setupLazyLoadedZapButton(button, ensureReady, options = {}) {
  if (!button) {
    return;
  }

  const {
    redispatch = redispatchDeferredButtonClick,
    onError = (error) => console.error("Failed to initialize Zap library:", error),
  } = options;
  let state = "idle"; // idle | loading | ready

  const handleClick = async (event) => {
    if (state === "ready") {
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();

    if (state === "loading") {
      return;
    }

    state = "loading";
    button.setAttribute("aria-busy", "true");

    try {
      await ensureReady();
      state = "ready";
      button.removeEventListener("click", handleClick, { capture: true });
      redispatch(button);
    } catch (error) {
      state = "idle";
      onError(error);
    } finally {
      button.removeAttribute("aria-busy");
    }
  };

  button.addEventListener("click", handleClick, { capture: true });
}
