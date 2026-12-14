const SW_URL = "/sw.js";
const INSTALL_OUTCOME_TIMEOUT_MS = 10000;
const SW_READY_TIMEOUT_MS = 3000;
const SW_VERSION_MESSAGE_TIMEOUT_MS = 3000;

let newVersionAvailable = false;
let isCheckingForUpdates = false;
let isActivatingUpdate = false;
let isUpdateCheckInFlight = false;
let registrationPromise = null;
let scheduledInitializationPromise = null;
let controllerChangeListenerAttached = false;
let pageExitListenerAttached = false;
let pageWasControlledAtSetup = false;
let hasReloadedAfterControllerChange = false;
let isPageUnloading = false;
let thisTabRequestedActivation = false;
let knownRegistration = null;
const updateListeners = new Set();
const observedRegistrations = new WeakSet();
const observedInstallingWorkers = new WeakSet();
const observedActivatingWorkers = new WeakSet();

function runAfterWindowLoad(callback) {
  if (document.readyState === "complete") {
    callback();
    return;
  }

  window.addEventListener("load", callback, { once: true });
}

function runWhenBrowserIdle(callback) {
  if ("requestIdleCallback" in window) {
    window.requestIdleCallback(() => {
      void callback();
    }, { timeout: 2000 });
    return;
  }

  window.setTimeout(() => {
    void callback();
  }, 0);
}

function isServiceWorkerUsable() {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    console.warn("Service Worker is not supported in this browser.");
    return false;
  }

  if (!globalThis.isSecureContext) {
    console.warn(
      "Service Worker registration skipped: Not in secure context (HTTP + private IP). " +
      "App works in offline-limited mode. For full PWA features, use HTTPS or localhost."
    );
    return false;
  }

  return true;
}

function isFinishedWorkerState(state) {
  return state === "activated" || state === "redundant";
}

function getUpdateStateSnapshot() {
  return {
    newVersionAvailable,
    isCheckingForUpdates,
    isActivatingUpdate,
  };
}

function notifyUpdateListeners() {
  updateListeners.forEach((listener) => listener(getUpdateStateSnapshot()));
}

function updateState(nextState) {
  let hasChanged = false;

  if (typeof nextState.newVersionAvailable === "boolean" && nextState.newVersionAvailable !== newVersionAvailable) {
    newVersionAvailable = nextState.newVersionAvailable;
    hasChanged = true;
  }

  if (typeof nextState.isCheckingForUpdates === "boolean" && nextState.isCheckingForUpdates !== isCheckingForUpdates) {
    isCheckingForUpdates = nextState.isCheckingForUpdates;
    hasChanged = true;
  }

  if (typeof nextState.isActivatingUpdate === "boolean" && nextState.isActivatingUpdate !== isActivatingUpdate) {
    isActivatingUpdate = nextState.isActivatingUpdate;
    hasChanged = true;
  }

  if (hasChanged) {
    notifyUpdateListeners();
  }
}

function rememberRegistration(registration) {
  if (registration) {
    knownRegistration = registration;
  }
}

function promoteWaitingWorkerForNextNavigation() {
  const waitingWorker = knownRegistration?.waiting;
  if (!waitingWorker) {
    return;
  }

  waitingWorker.postMessage({ type: "SKIP_WAITING" });
}

function handlePageExit(event) {
  if (event.type === "pagehide" && event.persisted) {
    return;
  }

  isPageUnloading = true;
  promoteWaitingWorkerForNextNavigation();
}

function ensurePageExitListener() {
  if (pageExitListenerAttached) {
    return;
  }

  window.addEventListener("beforeunload", handlePageExit);
  window.addEventListener("pagehide", handlePageExit);
  pageExitListenerAttached = true;
}

function ensureControllerChangeListener() {
  if (controllerChangeListenerAttached) {
    return;
  }

  pageWasControlledAtSetup = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener("controllerchange", handleControllerChange);
  controllerChangeListenerAttached = true;
}

function reloadOnceAfterControllerChange() {
  // 初回インストール時の有効化では旧ページが存在しないためリロードしない。
  // 離脱中に有効化された場合は、次回表示が自然に新 SW 配下になるためリロードしない。
  // 有効化を要求したのがこのタブ自身でない場合（別タブの起動時有効化や離脱時
  // プロモーションに巻き込まれた場合）は、未保存の入力を失わせないため
  // リロードしない。次回表示・遷移で自然に新 SW 配下になる。
  if (!pageWasControlledAtSetup || hasReloadedAfterControllerChange || isPageUnloading || !thisTabRequestedActivation) {
    return;
  }

  hasReloadedAfterControllerChange = true;
  window.location.reload();
}

function handleControllerChange() {
  updateState({
    newVersionAvailable: false,
    isCheckingForUpdates: false,
    isActivatingUpdate: false,
  });

  void displaySiteVersion().catch((error) => {
    console.error("Failed to refresh the displayed service worker version:", error);
  });

  reloadOnceAfterControllerChange();
  thisTabRequestedActivation = false;
}

// 有効化が完了（activated）または失敗（redundant）したときの後始末。
// controllerchange が発火しないケースでも isActivatingUpdate を確実に解除する。
// 失敗時はこのタブの有効化要求も取り消し、後続の別タブ由来の controllerchange で
// リロードしないようにする。
function finishActivation(worker) {
  if (worker.state === "redundant") {
    thisTabRequestedActivation = false;
  }
  updateState({ isActivatingUpdate: false });
}

function observeActivatingWorker(worker) {
  if (!worker || observedActivatingWorkers.has(worker)) {
    return;
  }

  if (isFinishedWorkerState(worker.state)) {
    finishActivation(worker);
    return;
  }

  observedActivatingWorkers.add(worker);

  const handleStateChange = () => {
    if (!isFinishedWorkerState(worker.state)) {
      return;
    }

    worker.removeEventListener("statechange", handleStateChange);
    finishActivation(worker);
  };

  worker.addEventListener("statechange", handleStateChange);
}

async function getLatestRegistration() {
  if (!isServiceWorkerUsable()) {
    return null;
  }

  if (registrationPromise) {
    await registrationPromise.catch(() => null);
  }

  const registration = await navigator.serviceWorker.getRegistration().catch(() => null);
  if (registration) {
    attachRegistrationListeners(registration);
  }

  return registration;
}

// installing ワーカーの結末を待つ。installed 以外の遷移後状態（activating / activated /
// redundant）や、呼び出し時点で既に到達している状態も扱い、timeoutMs で必ず解決する。
async function waitForInstallationOutcome(installingWorker, timeoutMs = INSTALL_OUTCOME_TIMEOUT_MS) {
  if (!installingWorker) {
    return { status: "no-update" };
  }

  return new Promise((resolve) => {
    let settled = false;

    const finish = (status) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutId);
      installingWorker.removeEventListener("statechange", evaluateState);
      resolve({ status });
    };

    // installed を通過済みのワーカー（または installed で待機していないワーカー）の状態を確定させる。
    const finishWithPostInstallState = () => {
      switch (installingWorker.state) {
        case "activating":
          updateState({ newVersionAvailable: false, isActivatingUpdate: true });
          observeActivatingWorker(installingWorker);
          finish("activating");
          return true;
        case "activated":
          updateState({ newVersionAvailable: false, isActivatingUpdate: false });
          finish("no-update");
          return true;
        case "redundant":
          updateState({ isActivatingUpdate: false });
          finish("no-update");
          return true;
        default:
          return false;
      }
    };

    // installed は「既存 SW 配下で waiting になった（更新あり）」か「初回インストール直後」かを
    // registration から判断する。判定待ちの間に別状態へ遷移していれば、その状態を優先する。
    const finishWithInstalledState = async () => {
      const registration = await getLatestRegistration().catch(() => null);
      if (settled) {
        return;
      }

      if (navigator.serviceWorker.controller && registration?.waiting) {
        updateState({ newVersionAvailable: true });
        finish("update-ready");
        return;
      }

      if (!finishWithPostInstallState()) {
        finish("no-update");
      }
    };

    function evaluateState() {
      if (installingWorker.state === "installed") {
        void finishWithInstalledState();
        return;
      }

      finishWithPostInstallState();
    }

    installingWorker.addEventListener("statechange", evaluateState);
    const timeoutId = setTimeout(() => finish("timeout"), timeoutMs);
    evaluateState();
  });
}

function syncWaitingUpdateState(registration) {
  if (registration.waiting && navigator.serviceWorker.controller && !isActivatingUpdate) {
    updateState({ newVersionAvailable: true });
  }
}

function observeInstallingWorker(registration, installingWorker) {
  if (!installingWorker || observedInstallingWorkers.has(installingWorker)) {
    return;
  }

  if (installingWorker.state === "installed") {
    syncWaitingUpdateState(registration);
    return;
  }

  if (installingWorker.state === "activated" || installingWorker.state === "redundant") {
    return;
  }

  observedInstallingWorkers.add(installingWorker);

  const handleStateChange = () => {
    if (installingWorker.state === "installed") {
      syncWaitingUpdateState(registration);
    }

    if (
      installingWorker.state === "installed" ||
      installingWorker.state === "activated" ||
      installingWorker.state === "redundant"
    ) {
      installingWorker.removeEventListener("statechange", handleStateChange);
    }
  };

  installingWorker.addEventListener("statechange", handleStateChange);
}

function attachRegistrationListeners(registration) {
  rememberRegistration(registration);
  syncWaitingUpdateState(registration);
  observeInstallingWorker(registration, registration.installing);

  if (observedRegistrations.has(registration)) {
    return;
  }

  observedRegistrations.add(registration);

  registration.addEventListener("updatefound", () => {
    observeInstallingWorker(registration, registration.installing);
  });
}

function resolveUpdateReady() {
  updateState({ newVersionAvailable: true });
  return { status: "update-ready" };
}

async function activateWaitingServiceWorker(registration) {
  ensureControllerChangeListener();
  ensurePageExitListener();

  const waitingWorker = registration.waiting;
  if (!waitingWorker) {
    updateState({ newVersionAvailable: false, isActivatingUpdate: false });
    return { status: "no-update" };
  }

  // 初回訪問で後から SW v1 が clients.claim() で制御開始したタブでも、
  // その後に手動で SW v2 を適用する場合は旧ページからの更新としてリロードできるようにする。
  if (navigator.serviceWorker.controller) {
    pageWasControlledAtSetup = true;
  }

  updateState({ newVersionAvailable: false, isActivatingUpdate: true });
  thisTabRequestedActivation = true;
  observeActivatingWorker(waitingWorker);

  try {
    waitingWorker.postMessage({ type: "SKIP_WAITING" });
  } catch (error) {
    thisTabRequestedActivation = false;
    updateState({ isActivatingUpdate: false });
    throw error;
  }

  return { status: "activating" };
}

async function registerServiceWorker() {
  if (!isServiceWorkerUsable()) {
    return null;
  }

  try {
    const registration = await navigator.serviceWorker.register(SW_URL, { updateViaCache: "none" });
    attachRegistrationListeners(registration);
    return registration;
  } catch (error) {
    console.error("Service Worker registration failed:", error);
    return null;
  }
}

export function initializeServiceWorker() {
  if (!isServiceWorkerUsable()) {
    return Promise.resolve(null);
  }

  ensureControllerChangeListener();
  ensurePageExitListener();

  if (!registrationPromise) {
    registrationPromise = registerServiceWorker();
  }

  return registrationPromise;
}

export async function activateWaitingServiceWorkerOnStartup() {
  if (!isServiceWorkerUsable()) {
    return { status: "unavailable" };
  }

  ensureControllerChangeListener();
  ensurePageExitListener();

  const registration = await getLatestRegistration();
  if (!registration) {
    return { status: "unavailable" };
  }

  if (!registration.waiting) {
    return { status: "no-update" };
  }

  return activateWaitingServiceWorker(registration);
}

export function scheduleServiceWorkerInitialization() {
  if (!isServiceWorkerUsable()) {
    return Promise.resolve(null);
  }

  if (registrationPromise) {
    return registrationPromise;
  }

  if (!scheduledInitializationPromise) {
    scheduledInitializationPromise = new Promise((resolve) => {
      runAfterWindowLoad(() => {
        runWhenBrowserIdle(async () => {
          resolve(await initializeServiceWorker());
        });
      });
    });
  }

  return scheduledInitializationPromise;
}

export function subscribeToServiceWorkerUpdates(listener) {
  updateListeners.add(listener);
  listener(getUpdateStateSnapshot());

  return () => {
    updateListeners.delete(listener);
  };
}

export async function applyServiceWorkerUpdate() {
  const registration = (await getLatestRegistration()) || (await initializeServiceWorker());
  if (!registration) {
    return { status: "unavailable" };
  }

  return activateWaitingServiceWorker(registration);
}

export async function checkForServiceWorkerUpdates() {
  // isCheckingForUpdates は registration 取得後に立てるため、それまでの await 中に
  // 並行呼び出し（オンライン復帰と手動ボタンの同時発火など）がガードをすり抜けないよう、
  // 呼び出し直後に同期的に立てる内部フラグでも再入を防ぐ。
  if (isUpdateCheckInFlight || isCheckingForUpdates || isActivatingUpdate) {
    return { status: "busy" };
  }

  isUpdateCheckInFlight = true;
  try {
    return await runUpdateCheck();
  } finally {
    isUpdateCheckInFlight = false;
  }
}

async function runUpdateCheck() {
  const registration = (await initializeServiceWorker()) || (await getLatestRegistration());
  if (!registration) {
    return { status: "unavailable" };
  }

  if (registration.waiting) {
    return resolveUpdateReady();
  }

  updateState({ isCheckingForUpdates: true });

  try {
    await registration.update();

    const latestRegistration = await getLatestRegistration();
    if (!latestRegistration) {
      return { status: "unavailable" };
    }

    if (latestRegistration.waiting) {
      return resolveUpdateReady();
    }

    if (!latestRegistration.installing) {
      updateState({ newVersionAvailable: false });
      return { status: "no-update" };
    }

    const result = await waitForInstallationOutcome(latestRegistration.installing);
    if (result.status === "update-ready") {
      return resolveUpdateReady();
    }

    return result;
  } finally {
    updateState({ isCheckingForUpdates: false });
  }
}

// promise が timeoutMs 以内に解決しなければ fallbackValue で解決する。
function withTimeout(promise, timeoutMs, fallbackValue) {
  let timeoutId;
  const timeout = new Promise((resolve) => {
    timeoutId = setTimeout(() => resolve(fallbackValue), timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

// registration.active が無い場合に navigator.serviceWorker.ready を待つ。
// ready は active ワーカーが現れるまで無期限に待機し得るため、タイムアウトで null に倒す。
function waitForReadyRegistration(timeoutMs = SW_READY_TIMEOUT_MS) {
  const readyPromise = navigator.serviceWorker?.ready;
  if (!readyPromise || typeof readyPromise.then !== "function") {
    return Promise.resolve(null);
  }

  const readyRegistration = readyPromise.then(
    (registration) => registration ?? null,
    () => null
  );
  return withTimeout(readyRegistration, timeoutMs, null);
}

// active ワーカーに GET_VERSION を送り、MessageChannel 経由で応答を受け取る。
// 応答が無い・送信に失敗した場合は null に倒し、Promise が保留され続けないようにする。
async function requestVersionFromWorker(worker) {
  const messageChannel = new MessageChannel();
  const port = messageChannel.port1;
  const response = new Promise((resolve, reject) => {
    port.onmessage = (event) => {
      if (event.data?.error) {
        reject(event.data.error);
      } else {
        resolve(event.data?.version ?? null);
      }
    };
  });

  const closePort = () => {
    port.onmessage = null;
    port.close?.();
  };

  try {
    worker.postMessage({ type: "GET_VERSION" }, [messageChannel.port2]);
  } catch {
    // postMessage 自体の失敗は応答なしと同じ扱いにする。
    closePort();
    return null;
  }

  try {
    return await withTimeout(response, SW_VERSION_MESSAGE_TIMEOUT_MS, null);
  } finally {
    closePort();
  }
}

export async function fetchVersionFromSW() {
  const registration = await initializeServiceWorker();
  if (!registration) {
    return null;
  }

  const activeRegistration = registration.active ? registration : await waitForReadyRegistration();
  if (!activeRegistration?.active) {
    return null;
  }

  return requestVersionFromWorker(activeRegistration.active);
}

export async function displaySiteVersion(elementId = "siteVersion") {
  const target = document.getElementById(elementId);
  if (!target) {
    return;
  }

  const version = await fetchVersionFromSW();
  if (version) {
    target.textContent = version;
  }
}

void scheduleServiceWorkerInitialization();
