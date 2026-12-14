// setupLazyLoadedZapButton の状態遷移と操作意図リスナーのエッジケース（Issue #95 Step 3）

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { listenForFirstIntent, setupLazyLoadedZapButton } from "../assets/js/zapLazyLoader.js";
import { FakeButton, deferred, flushMacrotasks } from "./helpers/fakeDom.js";

describe("setupLazyLoadedZapButton（状態遷移の順序保証）", () => {
  test("再発火が同期でも、aria-busy を外した後に行われる（スケジューラに依存しない）", async () => {
    const button = new FakeButton();
    const busyAtRedispatch = [];
    setupLazyLoadedZapButton(button, async () => {}, {
      redispatch: (target) => busyAtRedispatch.push(target.hasAttribute("aria-busy")),
    });

    button.click();
    await flushMacrotasks();

    assert.deepEqual(busyAtRedispatch, [false]);
  });

  test("再発火した時点で横取りリスナーは外れている（同期再発火でも二重に横取りしない）", async () => {
    const button = new FakeButton();
    const libraryCalls = [];
    let ensureCalls = 0;
    setupLazyLoadedZapButton(
      button,
      async () => {
        ensureCalls += 1;
        button.addEventListener("click", (event) => libraryCalls.push(event.defaultPrevented));
      },
      { redispatch: (target) => target.click() }
    );

    button.click();
    await flushMacrotasks();

    assert.equal(ensureCalls, 1);
    assert.deepEqual(libraryCalls, [false]);
  });

  test("読み込み中に他のボタン経由で isReady が true になっても、連打は握りつぶされ再発火は 1 回", async () => {
    const button = new FakeButton();
    const gate = deferred();
    let ready = false;
    let redispatched = 0;
    setupLazyLoadedZapButton(
      button,
      async () => {
        await gate.promise;
      },
      {
        isReady: () => ready,
        redispatch: () => {
          redispatched += 1;
        },
      }
    );

    button.click();
    ready = true;
    const duringLoading = button.click();
    assert.equal(duringLoading.defaultPrevented, true);

    gate.resolve();
    await flushMacrotasks();
    assert.equal(redispatched, 1);
    assert.equal(button.hasAttribute("aria-busy"), false);
  });

  test("isReady で素通しした後は onIntent を呼ばず、以降のクリックも横取りしない", () => {
    const button = new FakeButton();
    let intentCalls = 0;
    let ensureCalls = 0;
    setupLazyLoadedZapButton(
      button,
      async () => {
        ensureCalls += 1;
      },
      {
        isReady: () => true,
        onIntent: () => {
          intentCalls += 1;
        },
      }
    );

    const first = button.click();
    button.dispatchEvent(new Event("pointerenter"));
    const second = button.click();

    assert.equal(first.defaultPrevented, false);
    assert.equal(second.defaultPrevented, false);
    assert.equal(intentCalls, 0);
    assert.equal(ensureCalls, 0);
    assert.equal(button.ariaBusyOps, 0);
  });

  test("読み込み失敗後に再試行しても onIntent（preconnect）は繰り返さない", async () => {
    const button = new FakeButton();
    let intentCalls = 0;
    setupLazyLoadedZapButton(
      button,
      async () => {
        throw new Error("offline");
      },
      {
        onError: () => {},
        onIntent: () => {
          intentCalls += 1;
        },
      }
    );

    button.dispatchEvent(new Event("pointerenter"));
    button.click();
    await flushMacrotasks();
    button.dispatchEvent(new Event("focus"));
    button.click();
    await flushMacrotasks();

    assert.equal(intentCalls, 1);
  });
});

describe("listenForFirstIntent", () => {
  test("最初のイベントで一度だけ呼ばれ、残りのイベントには反応しない", () => {
    const target = new EventTarget();
    let calls = 0;
    listenForFirstIntent(target, () => {
      calls += 1;
    });

    target.dispatchEvent(new Event("touchstart"));
    target.dispatchEvent(new Event("pointerenter"));
    target.dispatchEvent(new Event("focus"));

    assert.equal(calls, 1);
  });

  test("dispose 後はどのイベントでも呼ばれない", () => {
    const target = new EventTarget();
    let calls = 0;
    const dispose = listenForFirstIntent(target, () => {
      calls += 1;
    });

    dispose();
    target.dispatchEvent(new Event("pointerenter"));
    target.dispatchEvent(new Event("focus"));
    target.dispatchEvent(new Event("touchstart"));

    assert.equal(calls, 0);
  });

  test("click など対象外のイベントでは呼ばれない", () => {
    const target = new EventTarget();
    let calls = 0;
    listenForFirstIntent(target, () => {
      calls += 1;
    });

    target.dispatchEvent(new Event("click"));
    target.dispatchEvent(new Event("pointerleave"));

    assert.equal(calls, 0);
  });
});
