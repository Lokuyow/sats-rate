// Zap 遅延読み込みテスト用の最小限の DOM 代替（Issue #95）
// DOM は使わず、Node 組み込みの EventTarget / Event でボタンと document を模擬する。

export class FakeButton extends EventTarget {
  constructor() {
    super();
    this.attributes = new Map();
    // aria-busy の付け外しの回数（不要な DOM 操作が無いことの確認用）
    this.ariaBusyOps = 0;
  }

  setAttribute(name, value) {
    if (name === "aria-busy") {
      this.ariaBusyOps += 1;
    }
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    if (name === "aria-busy") {
      this.ariaBusyOps += 1;
    }
    this.attributes.delete(name);
  }

  click() {
    const event = new Event("click", { cancelable: true });
    this.dispatchEvent(event);
    return event;
  }
}

// head に追加された要素を記録する document。preconnect の重複確認用に querySelector も持つ
export function createFakeDocument({ existingPreconnectOrigins = [] } = {}) {
  const appended = [];
  const preconnectOrigins = new Set(existingPreconnectOrigins);
  const doc = {
    head: {
      querySelector(selector) {
        const match = selector.match(/^link\[rel="preconnect"\]\[href="([^"]+)"\]$/);
        return match && preconnectOrigins.has(match[1]) ? { rel: "preconnect", href: match[1] } : null;
      },
      appendChild(element) {
        appended.push(element);
        if (element.rel === "preconnect" && element.href) {
          preconnectOrigins.add(element.href);
        }
      },
    },
    createElement(tagName) {
      return {
        tagName,
        dataset: {},
        removed: false,
        remove() {
          this.removed = true;
        },
      };
    },
  };
  return { doc, appended };
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export const flushMicrotasks = () => new Promise((resolve) => queueMicrotask(resolve));
export const flushMacrotasks = () => new Promise((resolve) => setImmediate(resolve));
