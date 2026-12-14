// sw.js を Node の vm 上で動かすためのテスト用ハーネス（Issue #100）
// Service Worker のグローバル（self / caches / fetch / clients / registration）を
// 最小限のフェイクで用意し、登録されたイベントリスナーを直接呼び出せるようにする。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import vm from "node:vm";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SW_SOURCE = readFileSync(join(repoRoot, "sw.js"), "utf8");
export const ORIGIN = "https://osats.example";

/**
 * scripts/generate-sw-manifest.js と同じ方式（テキストは CRLF→LF、SHA-256 先頭 12 桁）で
 * アセット内容のハッシュを計算する。テストの manifest.assetHashes を組み立てるのに使う。
 */
export function assetHash(content, { text = true } = {}) {
  const bytes = typeof content === "string" ? Buffer.from(content) : Buffer.from(content);
  const normalized = text ? Buffer.from(bytes.toString("latin1").replace(/\r\n/g, "\n"), "latin1") : bytes;
  return createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

function toKey(input) {
  const url = typeof input === "string" ? input : input.url;
  return new URL(url, ORIGIN).href;
}

// Cache API のフェイク。キーは絶対 URL（クエリ込み）で照合する（実ブラウザと同じ）。
export class FakeCache {
  constructor(fetchImpl) {
    this.entries = new Map();
    this.fetchImpl = fetchImpl;
    this.putCalls = [];
  }

  async match(input) {
    if (input == null) return undefined;
    const response = this.entries.get(toKey(input));
    return response ? response.clone() : undefined;
  }

  async put(input, response) {
    this.putCalls.push(toKey(input));
    this.entries.set(toKey(input), response);
  }

  async add(input) {
    const response = await this.fetchImpl(new URL(input, ORIGIN).href);
    if (!response.ok) {
      throw new TypeError(`Request failed: ${response.status}`);
    }
    await this.put(input, response);
  }

  paths() {
    return Array.from(this.entries.keys()).map((key) => new URL(key).pathname).sort();
  }
}

export class FakeCacheStorage {
  constructor(fetchImpl) {
    this.store = new Map();
    this.fetchImpl = fetchImpl;
    this.openCalls = [];
    this.deleted = [];
  }

  async open(name) {
    this.openCalls.push(name);
    if (!this.store.has(name)) {
      this.store.set(name, new FakeCache(this.fetchImpl));
    }
    return this.store.get(name);
  }

  async keys() {
    return Array.from(this.store.keys());
  }

  async delete(name) {
    this.deleted.push(name);
    return this.store.delete(name);
  }
}

/**
 * @param {object} options
 * @param {{version: string, revision?: string, assets: string[]}} options.manifest
 * @param {(url: URL, request: object) => Response | Promise<Response>} [options.network]
 *   ネットワーク応答。例外を投げるとネットワークエラー扱い。
 */
export function loadServiceWorker({ manifest, network } = {}) {
  const listeners = new Map();
  const fetchCalls = [];
  const warnings = [];
  const state = { skipWaitingCalls: 0, claimCalls: 0, online: true };

  const respond =
    network ||
    ((url) => new Response(`body:${url.pathname}`, { status: 200, headers: { "content-type": "text/plain" } }));

  async function fakeFetch(input) {
    const href = typeof input === "string" ? new URL(input, ORIGIN).href : input.url;
    fetchCalls.push(href);
    if (!state.online) {
      throw new TypeError("Failed to fetch");
    }
    return respond(new URL(href), input);
  }

  const caches = new FakeCacheStorage(fakeFetch);
  const registration = { waiting: null, installing: null };

  const sandbox = {
    URL,
    Response,
    Headers,
    crypto: globalThis.crypto,
    Promise,
    Map,
    Set,
    Array,
    console: { ...console, warn: (...args) => warnings.push(args) },
    location: new URL(`${ORIGIN}/sw.js`),
    caches,
    fetch: fakeFetch,
    registration,
    clients: {
      claim: async () => {
        state.claimCalls += 1;
      },
    },
    skipWaiting: async () => {
      state.skipWaitingCalls += 1;
    },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    importScripts(path) {
      if (path !== "/assets/generated/sw-manifest.js") {
        throw new Error(`Unexpected importScripts: ${path}`);
      }
      sandbox.__OSATS_SW_MANIFEST = structuredClone(manifest);
    },
  };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SW_SOURCE, sandbox, { filename: "sw.js" });

  function dispatch(type, event) {
    for (const listener of listeners.get(type) || []) {
      listener(event);
    }
  }

  async function runExtendable(type, extra = {}) {
    const pending = [];
    dispatch(type, { ...extra, waitUntil: (promise) => pending.push(promise) });
    await Promise.all(pending);
  }

  /**
   * fetch イベントを発火し、respondWith に渡されたレスポンス（または例外）と
   * waitUntil に渡された Promise の完了を待って返す。
   */
  async function dispatchFetch(path, { mode = "no-cors", method = "GET" } = {}) {
    const request = { url: new URL(path, ORIGIN).href, mode, method };
    let responsePromise;
    const extended = [];
    dispatch("fetch", {
      request,
      respondWith: (promise) => {
        responsePromise = promise;
      },
      waitUntil: (promise) => extended.push(promise),
    });
    if (!responsePromise) {
      throw new Error("respondWith was not called");
    }
    try {
      const response = await responsePromise;
      await Promise.all(extended);
      return response;
    } catch (error) {
      await Promise.allSettled(extended);
      throw error;
    }
  }

  const cacheName = `osats-release-${manifest.version}-${manifest.revision || manifest.version}`;

  return {
    sandbox,
    caches,
    fetchCalls,
    warnings,
    state,
    registration,
    cacheName,
    install: () => runExtendable("install"),
    activate: () => runExtendable("activate"),
    dispatchFetch,
    dispatchMessage: (event) => dispatch("message", event),
    setOnline(value) {
      state.online = value;
    },
  };
}
