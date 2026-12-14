const SW_URL = "/sw.js";
const INSTALL_OUTCOME_TIMEOUT_MS = 10000;
const SW_READY_TIMEOUT_MS = 3000;
const SW_VERSION_MESSAGE_TIMEOUT_MS = 3000;

let newVersionAvailable = false;
let isCheckingForUpdates = false;
let isActivatingUpdate = false;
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

function notifyUpdateListeners() {
  updateListeners.forEach((listener) =>
    listener({
      newVersionAvailable,
      isCheckingForUpdates,
      isActivatingUpdate,
    })
  );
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

function observeActivatingWorker(worker) {
  if (!worker || observedActivatingWorkers.has(worker)) {
    return;
  }

  if (worker.state === "activated" || worker.state === "redundant") {
    if (worker.state === "redundant") {
      thisTabRequestedActivation = false;
    }
    updateState({ isActivatingUpdate: false });
    return;
  }

  observedActivatingWorkers.add(worker);

  const handleStateChange = () => {
    if (worker.state !== "activated" && worker.state !== "redundant") {
      return;
    }

    worker.removeEventListener("statechange", handleStateChange);
    if (worker.state === "redundant") {
      thisTabRequestedActivation = false;
    }
    updateState({ isActivatingUpdate: false });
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
    rememberRegistration(registration);
    attachRegistrationListeners(registration);
  }

  return registration;
}

async function waitForInstallationOutcome(installingWorker, timeoutMs = INSTALL_OUTCOME_TIMEOUT_MS) {
  if (!installingWorker) {
    return { status: "no-update" };
  }

  return new Promise((resolve) => {
    let settled = false;
    let timeoutId = null;

    const cleanup = () => {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      installingWorker.removeEventListener("statechange", handleStateChange);
    };

    const finish = (status) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({ status });
    };

    const evaluateState = () => {
      const state = installingWorker.state;

      if (state === "installed") {
        getLatestRegistration()
          .catch(() => null)
          .then((registration) => {
            if (settled) {
              return;
            }

            if (navigator.serviceWorker.controller && registration && registration.waiting) {
              updateState({ newVersionAvailable: true });
              finish("update-ready");
              return;
            }

            if (installingWorker.state === "activating") {
              updateState({ newVersionAvailable: false, isActivatingUpdate: true });
              observeActivatingWorker(installingWorker);
              finish("activating");
              return;
            }

            if (installingWorker.state === "activated") {
              updateState({ newVersionAvailable: false, isActivatingUpdate: false });
              finish("no-update");
              return;
            }

            finish("no-update");
          });
        return;
      }

      if (state === "activating") {
        updateState({ newVersionAvailable: false, isActivatingUpdate: true });
        observeActivatingWorker(installingWorker);
        finish("activating");
        return;
      }

      if (state === "activated") {
        updateState({ newVersionAvailable: false, isActivatingUpdate: false });
        finish("no-update");
        return;
      }

      if (state === "redundant") {
        updateState({ isActivatingUpdate: false });
        finish("no-update");
      }
    };

    const handleStateChange = () => {
      evaluateState();
    };

    installingWorker.addEventListener("statechange", handleStateChange);

    timeoutId = setTimeout(() => {
      finish("timeout");
    }, timeoutMs);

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

async function resolveUpdateReady() {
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
    rememberRegistration(registration);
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
  listener({
    newVersionAvailable,
    isCheckingForUpdates,
    isActivatingUpdate,
  });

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
  if (isCheckingForUpdates || isActivatingUpdate) {
    return { status: "busy" };
  }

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

function waitForReadyRegistration(timeoutMs = SW_READY_TIMEOUT_MS) {
  const readyPromise = navigator.serviceWorker?.ready;
  if (!readyPromise || typeof readyPromise.then !== "function") {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    let settled = false;
    const timeoutId = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(null);
    }, timeoutMs);

    const finish = (registration) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutId);
      resolve(registration);
    };

    readyPromise.then(
      (registration) => finish(registration ?? null),
      () => finish(null)
    );
  });
}

export async function fetchVersionFromSW() {
  const registration = await initializeServiceWorker();
  if (!registration) {
    return null;
  }

  const activeRegistration = registration.active ? registration : await waitForReadyRegistration();
  if (!activeRegistration || !activeRegistration.active) {
    return null;
  }

  return new Promise((resolve, reject) => {
    const messageChannel = new MessageChannel();
    let settled = false;

    const cleanupPort = () => {
      messageChannel.port1.onmessage = null;
      messageChannel.port1.close?.();
    };

    // Fall back to null if the service worker does not respond in time,
    // so the promise never stays pending forever.
    const timeoutId = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupPort();
      resolve(null);
    }, SW_VERSION_MESSAGE_TIMEOUT_MS);

    const settle = (callback, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutId);
      cleanupPort();
      callback(value);
    };

    messageChannel.port1.onmessage = (event) => {
      if (event.data?.error) {
        settle(reject, event.data.error);
      } else {
        settle(resolve, event.data?.version ?? null);
      }
    };

    try {
      activeRegistration.active.postMessage({ type: "GET_VERSION" }, [messageChannel.port2]);
    } catch {
      settle(resolve, null);
    }
  });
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
