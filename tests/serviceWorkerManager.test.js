import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SW_MANAGER_URL = new URL("../assets/js/serviceWorkerManager.js", import.meta.url).href;

let moduleCaseSeq = 0;

const originalGlobals = {
  window: Object.getOwnPropertyDescriptor(globalThis, "window"),
  document: Object.getOwnPropertyDescriptor(globalThis, "document"),
  navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  isSecureContext: Object.getOwnPropertyDescriptor(globalThis, "isSecureContext"),
};

function restoreGlobals() {
  for (const [key, descriptor] of Object.entries(originalGlobals)) {
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      delete globalThis[key];
    }
  }
}

function createEmitter() {
  const listeners = new Map();

  return {
    addEventListener(type, listener, options) {
      if (!listeners.has(type)) {
        listeners.set(type, []);
      }
      listeners.get(type).push({
        listener,
        once: Boolean(options && options.once),
      });
    },
    removeEventListener(type, listener) {
      const entries = listeners.get(type);
      if (!entries) {
        return;
      }
      listeners.set(
        type,
        entries.filter((entry) => entry.listener !== listener)
      );
    },
    dispatchEvent(event) {
      const entries = [...(listeners.get(event.type) || [])];
      for (const entry of entries) {
        if (entry.once) {
          this.removeEventListener(event.type, entry.listener);
        }
        entry.listener.call(this, event);
      }
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    },
  };
}

function createMockWorker(state = "installing", { onPostMessage } = {}) {
  const emitter = createEmitter();
  const messages = [];

  return {
    ...emitter,
    get state() {
      return state;
    },
    set state(nextState) {
      state = nextState;
    },
    messages,
    postMessage(data, transfer) {
      messages.push({ data, transfer });
      if (onPostMessage) {
        onPostMessage(data, transfer);
      }
    },
    transitionTo(nextState) {
      state = nextState;
      this.dispatchEvent({ type: "statechange" });
    },
  };
}

function createMockRegistration({ active = null, waiting = null, installing = null, onUpdate } = {}) {
  const emitter = createEmitter();
  let updateCount = 0;

  const registration = {
    ...emitter,
    active,
    waiting,
    installing,
    get updateCount() {
      return updateCount;
    },
    async update() {
      updateCount += 1;
      if (onUpdate) {
        await onUpdate(registration);
      }
      return registration;
    },
    triggerUpdateFound(worker) {
      registration.installing = worker;
      registration.dispatchEvent({ type: "updatefound" });
    },
  };

  return registration;
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

// MessageChannel の応答など、マクロタスク経由で反映される状態を待つ。
// 固定時間の待機は CI の負荷で間に合わないことがあるため、条件成立までポーリングする。
async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor: condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function setupSwTestEnv({
  controller = null,
  registration = null,
  readyPromise,
  registerImpl,
  getRegistrationImpl,
  readyState = "complete",
  deferIdle = false,
  isSecureContext = true,
  hasServiceWorker = true,
  siteVersionElement = null,
} = {}) {
  const windowEmitter = createEmitter();
  const swEmitter = createEmitter();
  const pendingIdleCallbacks = [];
  let reloadCount = 0;
  let registerCount = 0;

  const serviceWorker = {
    ...swEmitter,
    controller,
    ready: readyPromise !== undefined ? readyPromise : Promise.resolve(registration),
    async register(url, options) {
      registerCount += 1;
      if (registerImpl) {
        return registerImpl(url, options);
      }
      return registration;
    },
    async getRegistration() {
      if (getRegistrationImpl) {
        return getRegistrationImpl();
      }
      return registration;
    },
  };

  const mockWindow = {
    ...windowEmitter,
    location: {
      reload() {
        reloadCount += 1;
      },
    },
    requestIdleCallback(callback) {
      if (deferIdle) {
        pendingIdleCallbacks.push(callback);
        return pendingIdleCallbacks.length;
      }
      queueMicrotask(() => callback());
      return 1;
    },
    setTimeout(callback, delay) {
      return globalThis.setTimeout(callback, delay);
    },
  };

  const elements = new Map();
  if (siteVersionElement) {
    elements.set("siteVersion", siteVersionElement);
  }

  const mockDocument = {
    readyState,
    getElementById(id) {
      return elements.get(id) ?? null;
    },
  };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: mockWindow,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: mockDocument,
  });
  Object.defineProperty(globalThis, "isSecureContext", {
    configurable: true,
    writable: true,
    value: isSecureContext,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: hasServiceWorker ? { serviceWorker } : {},
  });

  const mod = await import(`${SW_MANAGER_URL}?case=${++moduleCaseSeq}`);

  return {
    mod,
    window: mockWindow,
    serviceWorker,
    registration,
    getReloadCount: () => reloadCount,
    getRegisterCount: () => registerCount,
    async runIdleCallbacks() {
      const callbacks = pendingIdleCallbacks.splice(0);
      for (const callback of callbacks) {
        await callback();
      }
    },
    dispatchControllerChange(nextController) {
      if (nextController !== undefined) {
        serviceWorker.controller = nextController;
      }
      swEmitter.dispatchEvent({ type: "controllerchange" });
    },
  };
}

afterEach(() => {
  restoreGlobals();
});

describe("serviceWorkerManager: waitForInstallationOutcome と checkForServiceWorkerUpdates のハング解消", () => {
  test("installing -> installed（controller あり・waiting あり）で update-ready になり isCheckingForUpdates が戻る", async () => {
    const active = createMockWorker("activated");
    const installing = createMockWorker("installing");
    let registration;
    registration = createMockRegistration({
      active,
      onUpdate: () => {
        registration.installing = installing;
      },
    });

    const { mod } = await setupSwTestEnv({ controller: active, registration });
    await flushMicrotasks();

    const states = [];
    mod.subscribeToServiceWorkerUpdates((state) => states.push({ ...state }));

    const checkPromise = mod.checkForServiceWorkerUpdates();
    await flushMicrotasks();

    registration.installing = null;
    registration.waiting = installing;
    installing.transitionTo("installed");

    const result = await checkPromise;
    assert.deepEqual(result, { status: "update-ready" });
    assert.equal(states.at(-1).newVersionAvailable, true);
    assert.equal(states.at(-1).isCheckingForUpdates, false);
  });

  test("installing -> installed（初回インストールで controller なし）で no-update になる", async () => {
    const installing = createMockWorker("installing");
    let registration;
    registration = createMockRegistration({
      onUpdate: () => {
        registration.installing = installing;
      },
    });

    const { mod } = await setupSwTestEnv({ controller: null, registration });
    await flushMicrotasks();

    const checkPromise = mod.checkForServiceWorkerUpdates();
    await flushMicrotasks();

    registration.installing = null;
    registration.waiting = installing;
    installing.transitionTo("installed");

    const result = await checkPromise;
    assert.deepEqual(result, { status: "no-update" });

    const states = [];
    mod.subscribeToServiceWorkerUpdates((state) => states.push({ ...state }));
    assert.equal(states[0].newVersionAvailable, false);
    assert.equal(states[0].isCheckingForUpdates, false);
  });

  test("installing -> activating（skipWaiting 等）に遷移してもハングせず activating を返し、activated 遷移で isActivatingUpdate が解除される", async () => {
    const active = createMockWorker("activated");
    const installing = createMockWorker("installing");
    let registration;
    registration = createMockRegistration({
      active,
      onUpdate: () => {
        registration.installing = installing;
      },
    });

    const { mod } = await setupSwTestEnv({ controller: active, registration });
    await flushMicrotasks();

    const states = [];
    mod.subscribeToServiceWorkerUpdates((state) => states.push({ ...state }));

    const checkPromise = mod.checkForServiceWorkerUpdates();
    await flushMicrotasks();

    installing.transitionTo("activating");
    const result = await checkPromise;

    assert.deepEqual(result, { status: "activating" });
    assert.equal(states.at(-1).isCheckingForUpdates, false);
    assert.equal(states.at(-1).isActivatingUpdate, true);
    assert.equal(states.at(-1).newVersionAvailable, false);

    // controllerchange を伴わない環境でも activated 遷移で isActivatingUpdate が false に戻る
    installing.transitionTo("activated");
    assert.equal(states.at(-1).isActivatingUpdate, false);
  });

  test("installing -> activated に直接遷移した場合もハングせず no-update で解決する", async () => {
    const active = createMockWorker("activated");
    const installing = createMockWorker("installing");
    let registration;
    registration = createMockRegistration({
      active,
      onUpdate: () => {
        registration.installing = installing;
      },
    });

    const { mod } = await setupSwTestEnv({ controller: active, registration });
    await flushMicrotasks();

    const checkPromise = mod.checkForServiceWorkerUpdates();
    await flushMicrotasks();

    installing.transitionTo("activated");
    const result = await checkPromise;

    assert.deepEqual(result, { status: "no-update" });

    const latest = [];
    mod.subscribeToServiceWorkerUpdates((s) => latest.push(s));
    assert.equal(latest[0].isCheckingForUpdates, false);
    assert.equal(latest[0].isActivatingUpdate, false);
  });

  test("installing -> redundant に遷移した場合もハングせず no-update で解決する", async () => {
    const active = createMockWorker("activated");
    const installing = createMockWorker("installing");
    let registration;
    registration = createMockRegistration({
      active,
      onUpdate: () => {
        registration.installing = installing;
      },
    });

    const { mod } = await setupSwTestEnv({ controller: active, registration });
    await flushMicrotasks();

    const checkPromise = mod.checkForServiceWorkerUpdates();
    await flushMicrotasks();

    installing.transitionTo("redundant");
    const result = await checkPromise;
    assert.deepEqual(result, { status: "no-update" });

    const latest = [];
    mod.subscribeToServiceWorkerUpdates((s) => latest.push(s));
    assert.equal(latest[0].isCheckingForUpdates, false);
  });

  for (const [preState, expectedStatus, hasWaiting] of [
    ["installed", "update-ready", true],
    ["activating", "activating", false],
    ["activated", "no-update", false],
    ["redundant", "no-update", false],
  ]) {
    test(`呼び出し時点で既に ${preState} のワーカーでも即座に解決しハングしない`, async () => {
      const active = createMockWorker("activated");
      const worker = createMockWorker(preState);
      let registration;
      registration = createMockRegistration({
        active,
        onUpdate: () => {
          registration.installing = worker;
          if (hasWaiting) {
            registration.waiting = worker;
          }
        },
      });

      const { mod } = await setupSwTestEnv({ controller: active, registration });
      await flushMicrotasks();

      // checkForServiceWorkerUpdates は latestRegistration.waiting があれば先に resolveUpdateReady() を返すため、
      // installed かつ waiting がまだ反映される前のレースを再現するケースも含め両方でハングしないことを検証する
      if (preState === "installed") {
        registration.waiting = null;
        const origGetReg = navigator.serviceWorker.getRegistration;
        let getRegCalls = 0;
        navigator.serviceWorker.getRegistration = async () => {
          getRegCalls += 1;
          if (getRegCalls >= 2) {
            registration.waiting = worker;
          }
          return origGetReg();
        };
      }

      const result = await mod.checkForServiceWorkerUpdates();
      assert.deepEqual(result, { status: expectedStatus });

      const latest = [];
      mod.subscribeToServiceWorkerUpdates((s) => latest.push(s));
      assert.equal(latest[0].isCheckingForUpdates, false);
    });
  }

  test("installing 状態のまま停滞した場合はタイムアウト（10000ms）で timeout を返し isCheckingForUpdates を解除する", async (t) => {
    const active = createMockWorker("activated");
    const installing = createMockWorker("installing");
    let registration;
    registration = createMockRegistration({
      active,
      onUpdate: () => {
        registration.installing = installing;
      },
    });

    const { mod } = await setupSwTestEnv({ controller: active, registration, deferIdle: true });
    await mod.initializeServiceWorker();

    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const checkPromise = mod.checkForServiceWorkerUpdates();
      await flushMicrotasks();

      assert.equal(installing.listenerCount("statechange"), 2);

      t.mock.timers.tick(10000);
      const result = await checkPromise;

      assert.deepEqual(result, { status: "timeout" });
      assert.equal(installing.listenerCount("statechange"), 1);

      const latest = [];
      mod.subscribeToServiceWorkerUpdates((s) => latest.push(s));
      assert.equal(latest[0].isCheckingForUpdates, false);
    } finally {
      t.mock.timers.reset();
    }
  });

  test("registration.update() が失敗しても finally で isCheckingForUpdates が false に戻る", async () => {
    const active = createMockWorker("activated");
    const registration = createMockRegistration({
      active,
      onUpdate: async () => {
        throw new Error("Network failure");
      },
    });

    const { mod } = await setupSwTestEnv({ controller: active, registration });
    await flushMicrotasks();

    await assert.rejects(() => mod.checkForServiceWorkerUpdates(), /Network failure/);

    const latest = [];
    mod.subscribeToServiceWorkerUpdates((s) => latest.push(s));
    assert.equal(latest[0].isCheckingForUpdates, false);
  });

  test("更新確認中・更新適用中の再入呼び出しは registration.update() を呼ばず busy を返す", async () => {
    const active = createMockWorker("activated");
    const installing = createMockWorker("installing");
    let registration;
    registration = createMockRegistration({
      active,
      onUpdate: () => {
        registration.installing = installing;
      },
    });

    const { mod } = await setupSwTestEnv({ controller: active, registration });
    await flushMicrotasks();

    const firstCheck = mod.checkForServiceWorkerUpdates();
    await flushMicrotasks();

    const secondCheck = await mod.checkForServiceWorkerUpdates();
    assert.deepEqual(secondCheck, { status: "busy" });
    assert.equal(registration.updateCount, 1);

    installing.transitionTo("redundant");
    await firstCheck;
  });

  test("同一ティックでの並行呼び出し（オンライン復帰と手動ボタンの同時発火など）でも registration.update() は 1 回だけで、後発は busy を返す", async () => {
    const active = createMockWorker("activated");
    const registration = createMockRegistration({ active });

    const { mod } = await setupSwTestEnv({ controller: active, registration });
    await flushMicrotasks();

    const [first, second] = await Promise.all([
      mod.checkForServiceWorkerUpdates(),
      mod.checkForServiceWorkerUpdates(),
    ]);

    assert.deepEqual(first, { status: "no-update" });
    assert.deepEqual(second, { status: "busy" });
    assert.equal(registration.updateCount, 1);

    // 完了後は再度チェックできる（内部フラグが解除されている）
    const third = await mod.checkForServiceWorkerUpdates();
    assert.deepEqual(third, { status: "no-update" });
    assert.equal(registration.updateCount, 2);
  });

  test("installed 判定の registration 取得待ちの間に activating へ遷移した場合は activating を返す", async () => {
    const active = createMockWorker("activated");
    const installing = createMockWorker("installing");
    let registration;
    registration = createMockRegistration({
      active,
      onUpdate: () => {
        registration.installing = installing;
      },
    });

    let holdGetRegistration = false;
    let releaseGetRegistration;
    const { mod } = await setupSwTestEnv({
      controller: active,
      registration,
      getRegistrationImpl: () => {
        if (!holdGetRegistration) {
          return registration;
        }
        return new Promise((resolve) => {
          releaseGetRegistration = () => resolve(registration);
        });
      },
    });
    await flushMicrotasks();

    const states = [];
    mod.subscribeToServiceWorkerUpdates((state) => states.push({ ...state }));

    const checkPromise = mod.checkForServiceWorkerUpdates();
    await flushMicrotasks();

    holdGetRegistration = true;
    installing.transitionTo("installed");
    await flushMicrotasks();

    // 別タブの skipWaiting で waiting を経ずに activating へ進んだ状況
    registration.installing = null;
    registration.active = installing;
    installing.state = "activating";
    releaseGetRegistration();

    const result = await checkPromise;
    assert.deepEqual(result, { status: "activating" });
    assert.equal(states.at(-1).newVersionAvailable, false);
    assert.equal(states.at(-1).isActivatingUpdate, true);
    assert.equal(states.at(-1).isCheckingForUpdates, false);

    installing.transitionTo("activated");
    assert.equal(states.at(-1).isActivatingUpdate, false);
  });
});

describe("serviceWorkerManager: 起動時二重更新チェック削減と単独読み込み", () => {
  test("単独インポート時（/currencies/ や /what-are-zaps/ 相当）に 1 回だけ register し registration.update() を呼ばない", async () => {
    const active = createMockWorker("activated");
    const registration = createMockRegistration({ active });

    const { mod, window, getRegisterCount, runIdleCallbacks } = await setupSwTestEnv({
      controller: active,
      registration,
      readyState: "loading",
      deferIdle: true,
    });

    assert.equal(getRegisterCount(), 0);
    window.dispatchEvent({ type: "load" });
    await runIdleCallbacks();
    await mod.scheduleServiceWorkerInitialization();

    assert.equal(getRegisterCount(), 1);
    assert.equal(registration.updateCount, 0);
  });

  test("起動時の register() 時点で waiting が存在する場合、update() なしで newVersionAvailable=true かつ busy 点滅しない", async () => {
    const active = createMockWorker("activated");
    const waiting = createMockWorker("installed");
    const registration = createMockRegistration({ active, waiting });

    const { mod, getRegisterCount } = await setupSwTestEnv({ controller: active, registration });

    const busyValues = [];
    const updateReadyValues = [];
    mod.subscribeToServiceWorkerUpdates((state) => {
      busyValues.push(state.isCheckingForUpdates);
      updateReadyValues.push(state.newVersionAvailable);
    });

    await mod.scheduleServiceWorkerInitialization();

    assert.equal(getRegisterCount(), 1);
    assert.equal(registration.updateCount, 0);
    assert.equal(busyValues.includes(true), false);
    assert.equal(updateReadyValues.at(-1), true);
  });

  test("起動時の register() 時点で既に installing 中の場合、installed 遷移で update() なしに newVersionAvailable=true になる", async () => {
    const active = createMockWorker("activated");
    const installing = createMockWorker("installing");
    const registration = createMockRegistration({ active, installing });

    const { mod } = await setupSwTestEnv({ controller: active, registration });

    const states = [];
    mod.subscribeToServiceWorkerUpdates((state) => states.push({ ...state }));

    await mod.scheduleServiceWorkerInitialization();
    assert.equal(registration.updateCount, 0);
    assert.equal(states.at(-1).newVersionAvailable, false);

    registration.installing = null;
    registration.waiting = installing;
    installing.transitionTo("installed");

    assert.equal(states.at(-1).newVersionAvailable, true);
    assert.equal(states.some((s) => s.isCheckingForUpdates), false);
  });

  test("起動後に updatefound が非同期発火した場合も update() なしに newVersionAvailable=true になる", async () => {
    const active = createMockWorker("activated");
    const registration = createMockRegistration({ active });

    const { mod } = await setupSwTestEnv({ controller: active, registration });

    const states = [];
    mod.subscribeToServiceWorkerUpdates((state) => states.push({ ...state }));

    await mod.scheduleServiceWorkerInitialization();

    const installing = createMockWorker("installing");
    registration.triggerUpdateFound(installing);
    registration.installing = null;
    registration.waiting = installing;
    installing.transitionTo("installed");

    assert.equal(states.at(-1).newVersionAvailable, true);
    assert.equal(registration.updateCount, 0);
    assert.equal(states.some((s) => s.isCheckingForUpdates), false);
  });

  test("初回訪問（controller === null）で installing / updatefound が installed になっても newVersionAvailable は true にならない", async () => {
    const registration = createMockRegistration();
    const { mod } = await setupSwTestEnv({ controller: null, registration });

    const states = [];
    mod.subscribeToServiceWorkerUpdates((state) => states.push({ ...state }));

    await mod.scheduleServiceWorkerInitialization();

    const installing = createMockWorker("installing");
    registration.triggerUpdateFound(installing);
    registration.installing = null;
    registration.waiting = installing;
    installing.transitionTo("installed");

    assert.equal(states.at(-1).newVersionAvailable, false);
  });
});

describe("serviceWorkerManager: controllerchange リロード一本化とマルチタブ保護（Issue #16 / PR #82）", () => {
  test("起動時の待機中 SW 自動有効化（activateWaitingServiceWorkerOnStartup）は 1 回だけリロードする", async () => {
    const active = createMockWorker("activated");
    const waiting = createMockWorker("installed");
    const registration = createMockRegistration({ active, waiting });

    const { mod, getReloadCount, dispatchControllerChange } = await setupSwTestEnv({
      controller: active,
      registration,
    });

    const result = await mod.activateWaitingServiceWorkerOnStartup();
    assert.deepEqual(result, { status: "activating" });
    assert.deepEqual(waiting.messages[0].data, { type: "SKIP_WAITING" });

    dispatchControllerChange(waiting);
    dispatchControllerChange(waiting);
    assert.equal(getReloadCount(), 1);
  });

  test("手動適用（applyServiceWorkerUpdate）は有効化したタブだけを 1 回だけリロードする", async () => {
    const active = createMockWorker("activated");
    const waiting = createMockWorker("installed");
    const registration = createMockRegistration({ active, waiting });

    const { mod, serviceWorker, getReloadCount, dispatchControllerChange } = await setupSwTestEnv({
      controller: active,
      registration,
      deferIdle: true,
    });

    const result = await mod.applyServiceWorkerUpdate();
    assert.deepEqual(result, { status: "activating" });
    assert.equal(serviceWorker.listenerCount("controllerchange"), 1);

    dispatchControllerChange(waiting);
    assert.equal(getReloadCount(), 1);

    dispatchControllerChange(waiting);
    assert.equal(getReloadCount(), 1);
  });

  test("初回訪問後に SW v1 が後から制御開始したタブでも、続く手動更新（v2）適用時はリロードされる", async () => {
    const v1 = createMockWorker("activated");
    const v2 = createMockWorker("installed");
    const registration = createMockRegistration({ active: v1 });

    const { mod, serviceWorker, getReloadCount, dispatchControllerChange } = await setupSwTestEnv({
      controller: null,
      registration,
    });
    await flushMicrotasks();

    // 初回インストール時の claim による controllerchange はリロードしない
    dispatchControllerChange(v1);
    assert.equal(getReloadCount(), 0);
    assert.equal(serviceWorker.controller, v1);

    // その後 v2 が waiting になり、手動で適用した場合はリロードされる
    registration.waiting = v2;
    await mod.applyServiceWorkerUpdate();
    dispatchControllerChange(v2);
    assert.equal(getReloadCount(), 1);
  });

  test("傍観タブ（有効化を要求していない別タブ）は controllerchange でリロードせず状態とバージョン表示を更新する", async () => {
    const v1 = createMockWorker("activated", {
      onPostMessage(data, transfer) {
        if (data?.type === "GET_VERSION") {
          transfer[0].postMessage({ version: "2.41.0" });
        }
      },
    });
    const v2 = createMockWorker("activated", {
      onPostMessage(data, transfer) {
        if (data?.type === "GET_VERSION") {
          transfer[0].postMessage({ version: "2.42.0" });
        }
      },
    });
    const waiting = createMockWorker("installed");
    const registration = createMockRegistration({ active: v1, waiting });
    const siteVersionEl = { textContent: "" };

    const { mod, getReloadCount, dispatchControllerChange } = await setupSwTestEnv({
      controller: v1,
      registration,
      siteVersionElement: siteVersionEl,
    });

    await mod.scheduleServiceWorkerInitialization();

    const states = [];
    mod.subscribeToServiceWorkerUpdates((state) => states.push({ ...state }));
    assert.equal(states.at(-1).newVersionAvailable, true);

    // 別タブの更新に巻き込まれて controllerchange が発生
    registration.active = v2;
    registration.waiting = null;
    dispatchControllerChange(v2);
    await waitFor(() => siteVersionEl.textContent === "2.42.0");

    assert.equal(getReloadCount(), 0);
    assert.equal(states.at(-1).newVersionAvailable, false);
    assert.equal(states.at(-1).isActivatingUpdate, false);
    assert.equal(siteVersionEl.textContent, "2.42.0");
  });

  test("ページ離脱（beforeunload / pagehide persisted=false）で SKIP_WAITING を送り、その後の controllerchange ではリロードしない", async () => {
    const active = createMockWorker("activated");
    const waiting = createMockWorker("installed");
    const registration = createMockRegistration({ active, waiting });

    const { mod, window, getReloadCount, dispatchControllerChange } = await setupSwTestEnv({
      controller: active,
      registration,
    });

    await mod.scheduleServiceWorkerInitialization();

    window.dispatchEvent({ type: "pagehide", persisted: false });
    assert.deepEqual(waiting.messages[0].data, { type: "SKIP_WAITING" });

    dispatchControllerChange(waiting);
    assert.equal(getReloadCount(), 0);
  });

  test("BFCache 退避（pagehide persisted=true）では SKIP_WAITING を送らず、復帰後の手動適用でリロードできる", async () => {
    const active = createMockWorker("activated");
    const waiting = createMockWorker("installed");
    const registration = createMockRegistration({ active, waiting });

    const { mod, window, getReloadCount, dispatchControllerChange } = await setupSwTestEnv({
      controller: active,
      registration,
    });

    await mod.scheduleServiceWorkerInitialization();

    window.dispatchEvent({ type: "pagehide", persisted: true });
    assert.equal(waiting.messages.length, 0);

    await mod.applyServiceWorkerUpdate();
    dispatchControllerChange(waiting);
    assert.equal(getReloadCount(), 1);
  });

  test("applyServiceWorkerUpdate() 後に待機ワーカーが redundant で失敗した場合、フラグが解除され後続の別タブ由来 controllerchange でリロードしない", async () => {
    const active = createMockWorker("activated");
    const waiting = createMockWorker("installed");
    const registration = createMockRegistration({ active, waiting });

    const { mod, getReloadCount, dispatchControllerChange } = await setupSwTestEnv({
      controller: active,
      registration,
    });
    await mod.scheduleServiceWorkerInitialization();

    const states = [];
    mod.subscribeToServiceWorkerUpdates((state) => states.push({ ...state }));

    await mod.applyServiceWorkerUpdate();
    assert.equal(states.at(-1).isActivatingUpdate, true);

    waiting.transitionTo("redundant");
    assert.equal(states.at(-1).isActivatingUpdate, false);

    // 後の別イベントで controllerchange が起きても誤リロードしない
    dispatchControllerChange(active);
    assert.equal(getReloadCount(), 0);
  });
});

describe("serviceWorkerManager: fetchVersionFromSW / displaySiteVersion と ready タイムアウト", () => {
  test("active ワーカーからバージョンを取得して displaySiteVersion で DOM に反映する", async () => {
    const active = createMockWorker("activated", {
      onPostMessage(data, transfer) {
        if (data?.type === "GET_VERSION") {
          transfer[0].postMessage({ version: "2.41.0" });
        }
      },
    });
    const registration = createMockRegistration({ active });
    const siteVersionEl = { textContent: "" };

    const { mod } = await setupSwTestEnv({
      controller: active,
      registration,
      siteVersionElement: siteVersionEl,
    });

    await mod.displaySiteVersion();
    assert.equal(siteVersionEl.textContent, "2.41.0");
  });

  test("registration.active が無くても serviceWorker.ready が時間内に解決すればバージョンを取得できる", async () => {
    const active = createMockWorker("activated", {
      onPostMessage(data, transfer) {
        if (data?.type === "GET_VERSION") {
          transfer[0].postMessage({ version: "2.41.1" });
        }
      },
    });
    const initialReg = createMockRegistration({ active: null });
    const readyReg = createMockRegistration({ active });

    const { mod } = await setupSwTestEnv({
      controller: null,
      registration: initialReg,
      readyPromise: Promise.resolve(readyReg),
    });

    const version = await mod.fetchVersionFromSW();
    assert.equal(version, "2.41.1");
  });

  test("registration.active が無く serviceWorker.ready が無期限待機になった場合は 3000ms で安全に null を返す", async (t) => {
    const registration = createMockRegistration({ active: null });
    const siteVersionEl = { textContent: "initial" };

    const { mod } = await setupSwTestEnv({
      controller: null,
      registration,
      readyPromise: new Promise(() => {}),
      deferIdle: true,
      siteVersionElement: siteVersionEl,
    });
    await mod.initializeServiceWorker();

    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const displayPromise = mod.displaySiteVersion();
      await flushMicrotasks();

      t.mock.timers.tick(3000);
      await displayPromise;
      assert.equal(siteVersionEl.textContent, "initial");
    } finally {
      t.mock.timers.reset();
    }
  });

  test("serviceWorker.ready が reject された場合は安全に null を返す", async () => {
    const registration = createMockRegistration({ active: null });
    const rejectedReady = Promise.reject(new Error("ready rejected"));
    rejectedReady.catch(() => {});

    const { mod } = await setupSwTestEnv({
      controller: null,
      registration,
      readyPromise: rejectedReady,
    });

    const version = await mod.fetchVersionFromSW();
    assert.equal(version, null);
  });

  test("GET_VERSION への応答が返らない場合は 3000ms タイムアウトで null を返す", async (t) => {
    const active = createMockWorker("activated");
    const registration = createMockRegistration({ active });

    const { mod } = await setupSwTestEnv({
      controller: active,
      registration,
      deferIdle: true,
    });
    await mod.initializeServiceWorker();

    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const versionPromise = mod.fetchVersionFromSW();
      await flushMicrotasks();

      t.mock.timers.tick(3000);
      const version = await versionPromise;
      assert.equal(version, null);
    } finally {
      t.mock.timers.reset();
    }
  });

  test("GET_VERSION の postMessage 自体が例外を投げた場合は null を返す", async () => {
    const active = createMockWorker("activated", {
      onPostMessage() {
        throw new Error("postMessage failed");
      },
    });
    const registration = createMockRegistration({ active });

    const { mod } = await setupSwTestEnv({ controller: active, registration });

    const version = await mod.fetchVersionFromSW();
    assert.equal(version, null);
  });

  test("GET_VERSION にエラー応答が返った場合は reject し、displaySiteVersion は表示を変えない", async () => {
    const active = createMockWorker("activated", {
      onPostMessage(data, transfer) {
        if (data?.type === "GET_VERSION") {
          transfer[0].postMessage({ error: "version unavailable" });
        }
      },
    });
    const registration = createMockRegistration({ active });
    const siteVersionEl = { textContent: "initial" };

    const { mod } = await setupSwTestEnv({
      controller: active,
      registration,
      siteVersionElement: siteVersionEl,
    });

    await assert.rejects(mod.fetchVersionFromSW(), (error) => error === "version unavailable");
    await assert.rejects(mod.displaySiteVersion());
    assert.equal(siteVersionEl.textContent, "initial");
  });
});

describe("serviceWorkerManager / main.js / sw.js / サブページ統合契約", () => {
  test("手動更新フロー: 最新確認 -> 更新検知 -> 2回目押下で適用し 1 回だけリロード", async () => {
    const active = createMockWorker("activated");
    const nextWorker = createMockWorker("installing");
    let registration;
    registration = createMockRegistration({
      active,
      onUpdate: () => {
        registration.installing = nextWorker;
      },
    });

    const { mod, getReloadCount, dispatchControllerChange } = await setupSwTestEnv({
      controller: active,
      registration,
    });
    await flushMicrotasks();

    // 1回目: 更新ありを検知
    const checkPromise = mod.checkForServiceWorkerUpdates();
    await flushMicrotasks();
    registration.installing = null;
    registration.waiting = nextWorker;
    nextWorker.transitionTo("installed");
    assert.deepEqual(await checkPromise, { status: "update-ready" });

    // 2回目: 更新を適用して controllerchange で 1 回リロード
    assert.deepEqual(await mod.applyServiceWorkerUpdate(), { status: "activating" });
    dispatchControllerChange(nextWorker);
    assert.equal(getReloadCount(), 1);
  });

  test("main.js に二重の controllerchange リスナーと起動時二重 checkForServiceWorkerUpdates() が残っていない", () => {
    const mainSource = readFileSync(resolve(REPO_ROOT, "main.js"), "utf8");

    assert.equal(mainSource.includes("prepareReloadAfterServiceWorkerControllerChange"), false);
    assert.equal(mainSource.includes('addEventListener("controllerchange"'), false);

    const startupBlockMatch = mainSource.match(/scheduleServiceWorkerInitialization\(\)[\s\S]*?\.catch\(/);
    assert.ok(startupBlockMatch, "main.js should schedule service worker initialization");
    assert.equal(startupBlockMatch[0].includes("checkForServiceWorkerUpdates"), false);
    assert.equal(startupBlockMatch[0].includes("displaySiteVersion"), true);

    // オンライン復帰・アプリへの復帰・手動更新ボタンでは引き続き利用する
    assert.equal(mainSource.includes("handleOnline"), true);
    assert.equal(mainSource.includes("checkForUpdates"), true);
    assert.equal(mainSource.match(/checkForServiceWorkerUpdates\(/g)?.length, 3);
  });

  test("/currencies/ と /what-are-zaps/ の HTML が serviceWorkerManager.js を読み込んでいる", () => {
    const currenciesHtml = readFileSync(resolve(REPO_ROOT, "currencies/index.html"), "utf8");
    const zapsHtml = readFileSync(resolve(REPO_ROOT, "what-are-zaps/index.html"), "utf8");

    assert.match(currenciesHtml, /<script[^>]*src="\/assets\/js\/serviceWorkerManager\.js"/);
    assert.match(zapsHtml, /<script[^>]*src="\/assets\/js\/serviceWorkerManager\.js"/);
  });

  test("sw.js の message ハンドラは SKIP_WAITING / GET_VERSION を維持し、未使用の CHECK_UPDATE_STATUS を持たない", async () => {
    const swSource = readFileSync(resolve(REPO_ROOT, "sw.js"), "utf8");
    const manifestSource = readFileSync(resolve(REPO_ROOT, "assets/generated/sw-manifest.js"), "utf8");

    const listeners = new Map();
    let skipWaitingCalls = 0;

    const sandbox = {
      URL,
      Set,
      Map,
      Promise,
      console,
      location: { origin: "https://osats.money" },
      caches: {
        async keys() {
          return [];
        },
        async open() {
          return {
            async add() {},
            async match() {
              return null;
            },
          };
        },
        async delete() {
          return true;
        },
      },
      clients: {
        async claim() {},
      },
      registration: {
        waiting: { state: "installed" },
        installing: null,
      },
      skipWaiting() {
        skipWaitingCalls += 1;
        return Promise.resolve();
      },
      addEventListener(type, handler) {
        if (!listeners.has(type)) {
          listeners.set(type, []);
        }
        listeners.get(type).push(handler);
      },
      importScripts() {
        vm.runInContext(manifestSource, context);
      },
    };
    sandbox.self = sandbox;

    const context = vm.createContext(sandbox);
    vm.runInContext(swSource, context);

    const messageHandlers = listeners.get("message") || [];
    assert.equal(messageHandlers.length, 1);
    const onMessage = messageHandlers[0];

    // SKIP_WAITING & "skipWaiting"
    onMessage({ data: { type: "SKIP_WAITING" } });
    onMessage({ data: "skipWaiting" });
    assert.equal(skipWaitingCalls, 2);

    // GET_VERSION & action: "getVersion"
    const postedVersions = [];
    const portMock = {
      postMessage(payload) {
        postedVersions.push(payload);
      },
    };
    onMessage({ data: { type: "GET_VERSION" }, ports: [portMock] });
    onMessage({ data: { action: "getVersion" }, ports: [portMock] });
    assert.equal(postedVersions.length, 2);
    assert.equal(postedVersions[0].version, sandbox.__OSATS_SW_MANIFEST.version);
    assert.equal(postedVersions[1].version, sandbox.__OSATS_SW_MANIFEST.version);

    // 未使用の CHECK_UPDATE_STATUS は削除済み
    assert.equal(swSource.includes("CHECK_UPDATE_STATUS"), false);
    const sourceMessages = [];
    onMessage({
      data: "CHECK_UPDATE_STATUS",
      source: {
        postMessage(payload) {
          sourceMessages.push(payload);
        },
      },
    });
    assert.equal(sourceMessages.length, 0);
  });
});
