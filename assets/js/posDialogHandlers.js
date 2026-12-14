/**
 * POS 関連ダイアログ（ライトニングアドレス設定 / インボイス表示）のイベントハンドラを設定する。
 * POS モジュール本体（pos.js / lightning-address.js）は静的インポートせず遅延ロードを維持する。
 */
export function setupPosDialogHandlers({
  document,
  getPosInstance,
  getLoadedPosInstance,
  updateLightningUiPlaceholder,
}) {
  /**
   * ライトニングアドレスのダイアログの制御
   */
  const showAddressButton = document.getElementById("show-lightning-address-dialog");
  const lnDialog = document.getElementById("update-lightning-address-dialog");
  const lnDialogCloseButton = document.getElementById("lightning-address-close-button");
  const lnDialogClearButton = document.getElementById("lightning-address-clear-button");
  const lnAddressForm = document.getElementById("lightning-address-form");

  if (showAddressButton && lnDialog && lnDialogCloseButton && lnDialogClearButton && lnAddressForm) {
    // ダイアログを開く
    showAddressButton.addEventListener("click", async () => {
      await getPosInstance();
      if (!lnDialog.open) {
        lnDialog.showModal();
      }
    });

    // ダイアログを閉じる
    lnDialogCloseButton.addEventListener("click", (event) => {
      event.preventDefault(); // フォームを送信しない
      lnDialog.close();
    });

    // フォームをクリアして設定
    lnDialogClearButton.addEventListener("click", async (event) => {
      event.preventDefault(); // フォームを送信しない
      const pos = await getPosInstance();
      pos.clearLnAddress();
      lnDialog.close();
    });

    // ライトニングアドレスのダイアログの外側をクリックして閉じる
    lnDialog.addEventListener("click", (event) => {
      const rect = lnDialog.getBoundingClientRect();
      const isInDialog =
        rect.top <= event.clientY &&
        event.clientY <= rect.bottom &&
        rect.left <= event.clientX &&
        event.clientX <= rect.right;

      if (!isInDialog) {
        lnDialog.close();
      }
    });

    // アドレスを設定する（await の前に同期的に preventDefault して初回設定時のフォーム送信を抑止する）
    lnAddressForm.addEventListener("submit", async (event) => {
      if (!lnAddressForm.checkValidity()) {
        return;
      }

      event.preventDefault();
      const pos = await getPosInstance();
      pos.setLnAddress(lnAddressForm);
      updateLightningUiPlaceholder?.();
      lnDialog.close();
    });
  }

  /**
   * 支払いインボイスのQRコードダイアログの制御
   */
  const showInvoiceButton = document.getElementById("show-invoice-dialog");
  const invoiceDialog = document.getElementById("lightning-invoice-dialog");
  const invoiceDialogCloseButton = document.getElementById("lightning-invoice-close-button");

  if (showInvoiceButton && invoiceDialog && invoiceDialogCloseButton) {
    const cleanupInvoiceDialog = () => {
      if (typeof getLoadedPosInstance === "function") {
        const pos = getLoadedPosInstance();
        if (pos) {
          pos.cancelInvoiceRequest();
          pos.clearMessage();
        }
        return;
      }

      void getPosInstance().then((pos) => {
        pos.cancelInvoiceRequest();
        pos.clearMessage();
      });
    };

    // 閉じるボタン・背景クリック・Escape キーのいずれで閉じた場合も進行中リクエストを中断しメッセージを消去する
    invoiceDialog.addEventListener("close", cleanupInvoiceDialog);

    // ダイアログを開く
    showInvoiceButton.addEventListener("click", async () => {
      const pos = await getPosInstance();
      if (!invoiceDialog.open) {
        invoiceDialog.showModal();
      }
      void pos.showInvoice();
    });

    // ダイアログを閉じる
    invoiceDialogCloseButton.addEventListener("click", (event) => {
      event.preventDefault(); // フォームを送信しない
      invoiceDialog.close();
    });

    // インボイスのダイアログの外側をクリックして閉じる
    invoiceDialog.addEventListener("click", (event) => {
      const rect = invoiceDialog.getBoundingClientRect();
      const isInDialog =
        rect.top <= event.clientY &&
        event.clientY <= rect.bottom &&
        rect.left <= event.clientX &&
        event.clientX <= rect.right;

      if (!isInDialog) {
        invoiceDialog.close();
      }
    });
  }
}
