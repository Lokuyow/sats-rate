import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { setupPosDialogHandlers } from "../assets/js/posDialogHandlers.js";

function createElement(id, extras = {}) {
  const listeners = new Map();
  return {
    id,
    open: false,
    listeners,
    addEventListener(type, fn) {
      if (!listeners.has(type)) {
        listeners.set(type, []);
      }
      listeners.get(type).push(fn);
    },
    async dispatch(type, event = {}) {
      for (const fn of listeners.get(type) ?? []) {
        await fn(event);
      }
    },
    ...extras,
  };
}

function createDialogHarness({ posFactory } = {}) {
  const calls = [];
  let loadedPos = null;

  const defaultPos = {
    setLnAddress(form) {
      calls.push(["setLnAddress", form.id]);
    },
    clearLnAddress() {
      calls.push(["clearLnAddress"]);
    },
    showInvoice() {
      calls.push(["showInvoice"]);
    },
    cancelInvoiceRequest() {
      calls.push(["cancelInvoiceRequest"]);
    },
    clearMessage() {
      calls.push(["clearMessage"]);
    },
  };

  let resolvePos = null;
  const posPromise = new Promise((resolve) => {
    resolvePos = () => {
      loadedPos = posFactory ? posFactory(calls) : defaultPos;
      resolve(loadedPos);
    };
  });

  const showAddressButton = createElement("show-lightning-address-dialog");
  const lnDialog = createElement("update-lightning-address-dialog", {
    showModal() {
      this.open = true;
      calls.push(["lnDialog.showModal"]);
    },
    close() {
      if (!this.open) return;
      this.open = false;
      calls.push(["lnDialog.close"]);
    },
    getBoundingClientRect: () => ({ top: 100, bottom: 300, left: 100, right: 400 }),
  });
  const lnDialogCloseButton = createElement("lightning-address-close-button");
  const lnDialogClearButton = createElement("lightning-address-clear-button");
  let formValid = true;
  const lnAddressForm = createElement("lightning-address-form", {
    checkValidity: () => formValid,
  });

  const showInvoiceButton = createElement("show-invoice-dialog");
  const invoiceDialog = createElement("lightning-invoice-dialog", {
    showModal() {
      this.open = true;
      calls.push(["invoiceDialog.showModal"]);
    },
    close() {
      if (!this.open) return;
      this.open = false;
      calls.push(["invoiceDialog.close"]);
      for (const fn of this.listeners.get("close") ?? []) {
        fn({ type: "close" });
      }
    },
    getBoundingClientRect: () => ({ top: 100, bottom: 300, left: 100, right: 400 }),
  });
  const invoiceDialogCloseButton = createElement("lightning-invoice-close-button");

  const elementMap = new Map([
    ["show-lightning-address-dialog", showAddressButton],
    ["update-lightning-address-dialog", lnDialog],
    ["lightning-address-close-button", lnDialogCloseButton],
    ["lightning-address-clear-button", lnDialogClearButton],
    ["lightning-address-form", lnAddressForm],
    ["show-invoice-dialog", showInvoiceButton],
    ["lightning-invoice-dialog", invoiceDialog],
    ["lightning-invoice-close-button", invoiceDialogCloseButton],
  ]);

  setupPosDialogHandlers({
    document: { getElementById: (id) => elementMap.get(id) ?? null },
    getPosInstance: () => {
      calls.push(["getPosInstance"]);
      return posPromise;
    },
    getLoadedPosInstance: () => loadedPos,
    updateLightningUiPlaceholder: () => calls.push(["updateLightningUiPlaceholder"]),
  });

  return {
    calls,
    resolvePos,
    setFormValid: (v) => {
      formValid = v;
    },
    elements: {
      showAddressButton,
      lnDialog,
      lnDialogCloseButton,
      lnDialogClearButton,
      lnAddressForm,
      showInvoiceButton,
      invoiceDialog,
      invoiceDialogCloseButton,
    },
  };
}

describe("setupPosDialogHandlers", () => {
  test("アドレスフォーム submit 時に await の前で同期的に preventDefault() を呼び、設定・UI更新・クローズを行う", async () => {
    const harness = createDialogHarness();
    const { lnDialog, lnAddressForm } = harness.elements;
    lnDialog.open = true;

    let preventedSynchronously = false;
    const submitPromise = lnAddressForm.dispatch("submit", {
      preventDefault() {
        preventedSynchronously = true;
      },
    });

    // getPosInstance() が解決する前から preventDefault() が完了していること
    assert.equal(preventedSynchronously, true);
    assert.deepEqual(harness.calls, [["getPosInstance"]]);

    harness.resolvePos();
    await submitPromise;

    assert.deepEqual(harness.calls, [
      ["getPosInstance"],
      ["setLnAddress", "lightning-address-form"],
      ["updateLightningUiPlaceholder"],
      ["lnDialog.close"],
    ]);
    assert.equal(lnDialog.open, false);
  });

  test("アドレスフォームがバリデーション不正のときは getPosInstance も setLnAddress も呼ばない", async () => {
    const harness = createDialogHarness();
    harness.setFormValid(false);

    let prevented = false;
    await harness.elements.lnAddressForm.dispatch("submit", {
      preventDefault() {
        prevented = true;
      },
    });

    assert.equal(prevented, false);
    assert.deepEqual(harness.calls, []);
  });

  test("インボイスダイアログを閉じるボタン・背景クリック・Escape（closeイベント）のいずれで閉じても即座にキャンセルとメッセージ消去を行う", async () => {
    const harness = createDialogHarness();
    harness.resolvePos();
    const { showInvoiceButton, invoiceDialog, invoiceDialogCloseButton } = harness.elements;

    // 1. 閉じるボタン
    await showInvoiceButton.dispatch("click");
    assert.equal(invoiceDialog.open, true);
    await invoiceDialogCloseButton.dispatch("click", { preventDefault() {} });
    assert.equal(invoiceDialog.open, false);

    // 2. 背景クリック（矩形外）
    await showInvoiceButton.dispatch("click");
    await invoiceDialog.dispatch("click", { clientX: 50, clientY: 50 });
    assert.equal(invoiceDialog.open, false);

    // 3. Escape キー等によるネイティブ close イベント
    await showInvoiceButton.dispatch("click");
    invoiceDialog.open = false;
    await invoiceDialog.dispatch("close");

    assert.deepEqual(harness.calls, [
      ["getPosInstance"],
      ["invoiceDialog.showModal"],
      ["showInvoice"],
      ["invoiceDialog.close"],
      ["cancelInvoiceRequest"],
      ["clearMessage"],
      ["getPosInstance"],
      ["invoiceDialog.showModal"],
      ["showInvoice"],
      ["invoiceDialog.close"],
      ["cancelInvoiceRequest"],
      ["clearMessage"],
      ["getPosInstance"],
      ["invoiceDialog.showModal"],
      ["showInvoice"],
      ["cancelInvoiceRequest"],
      ["clearMessage"],
    ]);
  });

  test("インボイスダイアログ内側クリックでは閉じずキャンセルもしない", async () => {
    const harness = createDialogHarness();
    harness.resolvePos();
    const { showInvoiceButton, invoiceDialog } = harness.elements;

    await showInvoiceButton.dispatch("click");
    await invoiceDialog.dispatch("click", { clientX: 200, clientY: 200 });

    assert.equal(invoiceDialog.open, true);
    assert.deepEqual(harness.calls, [["getPosInstance"], ["invoiceDialog.showModal"], ["showInvoice"]]);
  });

  test("invoiceDialog が既に open のときは showModal() を二重呼び出ししない", async () => {
    const harness = createDialogHarness();
    harness.resolvePos();
    const { showInvoiceButton, invoiceDialog } = harness.elements;

    invoiceDialog.open = true;
    await showInvoiceButton.dispatch("click");

    assert.deepEqual(harness.calls, [["getPosInstance"], ["showInvoice"]]);
  });

  test("POS 未ロードのままインボイスダイアログが閉じられても、POS モジュールをロードしない", async () => {
    const harness = createDialogHarness();
    const { invoiceDialog } = harness.elements;

    await invoiceDialog.dispatch("close");

    assert.deepEqual(harness.calls, []);
  });
});
