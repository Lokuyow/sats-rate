import { loadJsonFromStorage } from "./storage.js";

/**
 * 通貨選択・並び替えページの UI コントローラを生成する。
 * DOM / ブラウザ API は deps 経由で差し替え可能（Node 単体テスト対応）。
 */
export function createCurrenciesPageController(deps = {}) {
  const doc = deps.document ?? globalThis.document;
  const win = deps.window ?? globalThis.window;
  const loadJson = deps.loadJson ?? loadJsonFromStorage;
  const getFetch = () => deps.fetch ?? win?.fetch?.bind(win) ?? globalThis.fetch;
  const getStorage = () => deps.localStorage ?? win?.localStorage ?? globalThis.localStorage;
  const getRaf = () =>
    deps.requestAnimationFrame ??
    win?.requestAnimationFrame?.bind(win) ??
    globalThis.requestAnimationFrame ??
    ((callback) => setTimeout(callback, 0));
  const getSortable = () => deps.Sortable ?? win?.Sortable ?? globalThis.Sortable;
  const navigate =
    deps.navigate ??
    ((url) => {
      if (win?.location) {
        win.location.href = url;
      }
    });

  let currentOrder = [];
  let currencyDetails = {};
  const sortItemElements = new Map();
  const checkboxElements = new Map();
  let resizeRafId = null;
  let resizeListenerRegistered = false;

  async function initializeApp() {
    const { currencies, currencyDetails: details } = await loadCurrencies();
    currencyDetails = details;
    generateCurrencyCheckboxes(currencies);
    updateCheckboxStates();
    addCheckButtonListeners();
    loadOrderFromLocalStorage();
    displaySelectedCurrencies();
    initializeSortable();
    addSaveButtonListener();
    addCheckboxChangeListeners();
    addScrollButtonListeners();
    checkScrollButtonVisibility();
    addDragOverEffects();
    addResizeListener();
  }

  async function loadCurrencies() {
    try {
      const response = await getFetch()("../assets/data/currencies.json");
      const data = await response.json();
      return data.reduce(
        (acc, item) => {
          acc.currencies.push(item.abbreviation);
          acc.currencyDetails[item.abbreviation] = {
            name: item.name,
            emoji: item.emoji,
          };
          return acc;
        },
        { currencies: [], currencyDetails: {} }
      );
    } catch (error) {
      console.error("Failed to load currency data:", error);
      return { currencies: [], currencyDetails: {} };
    }
  }

  function getStoredSelectedCurrencies() {
    const stored = loadJson("selectedCurrenciesLS", []);
    return Array.isArray(stored) ? stored : [];
  }

  function getCheckedCurrencySet() {
    const checkedCheckboxes = doc.querySelectorAll('input[name="currency"]:checked');
    const checkedSet = new Set();
    checkedCheckboxes.forEach((el) => {
      checkedSet.add(el.value);
    });
    return checkedSet;
  }

  function getOrderFromSortContainer(sortContainer) {
    return Array.from(sortContainer.querySelectorAll(".sort-item"))
      .map((el) => el.querySelector(".sort-icon")?.dataset?.currency)
      .filter(Boolean);
  }

  function generateCurrencyCheckboxes(currencies) {
    const container = doc.getElementById("currency-container");
    if (!container) {
      return;
    }

    container.innerHTML = "";
    checkboxElements.clear();

    const fragment = doc.createDocumentFragment();
    for (const currency of currencies) {
      const currencyData = currencyDetails[currency];
      if (!currencyData) {
        continue;
      }
      const rowLabel = createRowLabel(currency, currencyData);
      fragment.appendChild(rowLabel);
    }
    container.appendChild(fragment);
  }

  function createRowLabel(currency, currencyData) {
    const rowLabel = doc.createElement("label");
    rowLabel.className = "currency-row";

    const checkbox = doc.createElement("input");
    checkbox.className = "currencies-checkbox";
    checkbox.type = "checkbox";
    checkbox.value = currency;
    checkbox.name = "currency";
    checkboxElements.set(currency, checkbox);

    const emojiLabel = createEmojiLabel(currencyData.emoji);
    const abbreviationLabel = createAbbreviationLabel(currency);
    const nameLabel = createNameLabel(currencyData.name);

    rowLabel.append(checkbox, emojiLabel, abbreviationLabel, nameLabel);
    return rowLabel;
  }

  function createEmojiLabel(emoji) {
    const emojiLabel = doc.createElement("span");
    emojiLabel.className = "currencies-emojiLabel";
    if (typeof emoji === "string" && emoji.startsWith("/")) {
      const img = doc.createElement("img");
      img.src = emoji;
      img.loading = "lazy";
      emojiLabel.appendChild(img);
    } else {
      emojiLabel.appendChild(doc.createTextNode(emoji ?? ""));
    }
    return emojiLabel;
  }

  function createAbbreviationLabel(currency) {
    const abbreviationLabel = doc.createElement("span");
    abbreviationLabel.className = "currencies-abbreviationLabel";
    abbreviationLabel.appendChild(doc.createTextNode(currency === "sats" ? currency : currency.toUpperCase()));
    return abbreviationLabel;
  }

  function createNameLabel(name) {
    const nameLabel = doc.createElement("span");
    nameLabel.className = "currencies-name";
    nameLabel.appendChild(doc.createTextNode(name));
    return nameLabel;
  }

  function updateCheckboxStates() {
    const selectedCurrencySet = new Set(getStoredSelectedCurrencies());
    const checkboxes = doc.querySelectorAll('input[name="currency"]');
    checkboxes.forEach((checkbox) => {
      checkbox.checked = selectedCurrencySet.has(checkbox.value);
    });
  }

  function addCheckButtonListeners() {
    doc.getElementById("checkAllButton")?.addEventListener("click", checkAll);
    doc.getElementById("uncheckAllButton")?.addEventListener("click", uncheckAll);
    doc.getElementById("defaultSelectionButton")?.addEventListener("click", selectDefaultCurrencies);
  }

  function checkAll() {
    const checkboxes = doc.querySelectorAll('input[name="currency"]');
    const nextOrder = [];
    checkboxes.forEach((checkbox) => {
      checkbox.checked = true;
      nextOrder.push(checkbox.value);
    });
    currentOrder = nextOrder;
    displaySelectedCurrencies();
  }

  function uncheckAll() {
    const checkboxes = doc.querySelectorAll('input[name="currency"]');
    checkboxes.forEach((checkbox) => {
      checkbox.checked = false;
    });
    currentOrder = [];
    displaySelectedCurrencies();
  }

  function selectDefaultCurrencies() {
    const defaultCurrencies = ["sats", "btc", "jpy", "usd", "eur"];
    const checkboxes = doc.querySelectorAll('input[name="currency"]');
    const checkboxByCurrency = new Map();

    // まずすべてのチェックボックスを外しつつ参照をマップに集約する
    checkboxes.forEach((checkbox) => {
      checkbox.checked = false;
      checkboxByCurrency.set(checkbox.value, checkbox);
    });

    currentOrder = defaultCurrencies.filter((currency) => {
      const checkbox = checkboxByCurrency.get(currency);
      if (!checkbox) {
        return false;
      }

      checkbox.checked = true;
      return true;
    });

    displaySelectedCurrencies();
  }

  function initializeSortable() {
    const SortableCtor = getSortable();
    const sortContainer = doc.querySelector(".sort-container");
    const trashContainer = doc.querySelector("#trash-container");
    if (!SortableCtor || !sortContainer || !trashContainer) {
      return;
    }

    new SortableCtor(sortContainer, {
      group: "shared",
      animation: 150,
      forceFallback: true, // ゴースト要素の表示を維持するためにフォールバックを強制
      fallbackOnBody: true, // ゴースト要素をbody直下に配置
      onMove: (evt) => {
        // ドラッグ中のアイテムがtrash-container上にある場合のみ
        if (evt.to === trashContainer) {
          trashContainer.classList.add("drag-over");

          // trash-container上でのみsort-iconを非表示にする
          const sortIcon = evt.dragged?.querySelector(".sort-icon");
          if (sortIcon) {
            sortIcon.style.visibility = "hidden";
          }
        } else {
          trashContainer.classList.remove("drag-over");

          // trash-container以外では通常の半透明表示に戻す
          const sortIcon = evt.dragged?.querySelector(".sort-icon");
          if (sortIcon) {
            sortIcon.style.visibility = "visible";
          }
        }
      },
      onEnd: (evt) => {
        // ドラッグ終了時にすべての状態をリセット
        trashContainer.classList.remove("drag-over");

        // すべてのsort-iconの表示状態をリセット
        const allSortIcons = doc.querySelectorAll(".sort-icon");
        allSortIcons.forEach((icon) => {
          icon.style.visibility = "";
        });

        // trash-container ドロップ時は onAdd 側で順序を更新するため二重走査しない
        if (evt.to === sortContainer) {
          currentOrder = getOrderFromSortContainer(sortContainer);
        }
      },
    });

    new SortableCtor(trashContainer, {
      group: "shared",
      animation: 150,
      sort: false,
      forceFallback: true, // こちらにも念のため追加
      fallbackOnBody: true, // こちらにも念のため追加
      onAdd: (evt) => {
        const item = evt.item;
        const currency = item?.querySelector(".sort-icon")?.dataset?.currency;

        if (currency) {
          const checkbox =
            checkboxElements.get(currency) ??
            doc.querySelector(`input[name="currency"][value="${currency}"]`);
          if (checkbox) {
            checkbox.checked = false;
          }
          sortItemElements.delete(currency);
        }

        item?.remove();
        currentOrder = getOrderFromSortContainer(sortContainer);
        checkScrollButtonVisibility();
      },
    });
  }

  function displaySelectedCurrencies() {
    const sortContainer = doc.querySelector(".sort-container");
    if (!sortContainer) {
      return;
    }

    const checkedCheckboxes = doc.querySelectorAll('input[name="currency"]:checked');
    const selectedCurrencies = [];
    const selectedCurrencySet = new Set();
    checkedCheckboxes.forEach((el) => {
      selectedCurrencies.push(el.value);
      selectedCurrencySet.add(el.value);
    });

    const orderedSelectedCurrencies =
      currentOrder.length > 0
        ? currentOrder.filter((currency) => selectedCurrencySet.has(currency))
        : selectedCurrencies;

    for (const [currency, sortItem] of sortItemElements.entries()) {
      if (selectedCurrencySet.has(currency)) {
        continue;
      }
      sortItem.remove();
      sortItemElements.delete(currency);
    }

    // 既存要素と順序が一致している箇所は DOM 操作せず、ずれや追加分のみ反映する
    let trailingFragment = null;
    for (let index = 0; index < orderedSelectedCurrencies.length; index++) {
      const currency = orderedSelectedCurrencies[index];
      const sortItem = getOrCreateSortItem(currency);
      const currentChild = sortContainer.children[index];

      if (currentChild === sortItem) {
        continue;
      }

      if (currentChild) {
        sortContainer.insertBefore(sortItem, currentChild);
      } else if (index === orderedSelectedCurrencies.length - 1 && !trailingFragment) {
        sortContainer.appendChild(sortItem);
      } else {
        if (!trailingFragment) {
          trailingFragment = doc.createDocumentFragment();
        }
        trailingFragment.appendChild(sortItem);
      }
    }

    if (trailingFragment) {
      sortContainer.appendChild(trailingFragment);
    }

    const raf = getRaf();
    raf(() => {
      checkScrollButtonVisibility();
      raf(updatePosition);
    });
  }

  function getOrCreateSortItem(currency) {
    if (sortItemElements.has(currency)) {
      return sortItemElements.get(currency);
    }

    const emoji = currencyDetails[currency]?.emoji ?? "";
    const floatingItemContainer = doc.createElement("div");
    floatingItemContainer.classList.add("sort-item");
    floatingItemContainer.classList.add("normal-btn");

    const dragIndicator = doc.createElement("div");
    dragIndicator.classList.add("drag-indicator");

    const floatingItem = doc.createElement("div");
    floatingItem.classList.add("sort-icon");
    floatingItem.dataset.currency = currency;
    if (typeof emoji === "string" && emoji.startsWith("/")) {
      const img = doc.createElement("img");
      img.src = emoji;
      img.loading = "lazy";
      floatingItem.appendChild(img);
    } else {
      floatingItem.textContent = emoji;
    }

    floatingItemContainer.appendChild(dragIndicator);
    floatingItemContainer.appendChild(floatingItem);
    sortItemElements.set(currency, floatingItemContainer);
    return floatingItemContainer;
  }

  function updateSelectedCurrencies(currency, isChecked) {
    if (isChecked) {
      if (!currentOrder.includes(currency)) {
        currentOrder.push(currency);
      }
    } else {
      currentOrder = currentOrder.filter((item) => item !== currency);
    }
    displaySelectedCurrencies();
  }

  function addCheckboxChangeListeners() {
    const container = doc.getElementById("currency-container");
    if (!container) {
      return;
    }

    container.addEventListener("change", (event) => {
      const target = event.target;
      if (
        !target ||
        target.tagName?.toUpperCase() !== "INPUT" ||
        target.type !== "checkbox" ||
        target.name !== "currency"
      ) {
        return;
      }
      updateSelectedCurrencies(target.value, target.checked);
    });
  }

  function checkScrollButtonVisibility() {
    const scrollUpButton = doc.getElementById("scrollUpButton");
    const scrollDownButton = doc.getElementById("scrollDownButton");
    const sortContainer = doc.querySelector(".sort-container");
    if (!scrollUpButton || !scrollDownButton || !sortContainer) {
      return;
    }

    if (win.innerWidth <= 767) {
      const isScrollable = sortContainer.scrollHeight > sortContainer.clientHeight;

      if (isScrollable) {
        scrollUpButton.style.display = "block";
        scrollDownButton.style.display = "block";
        sortContainer.classList.remove("no-scroll-button");
      } else {
        scrollUpButton.style.display = "none";
        scrollDownButton.style.display = "none";
        sortContainer.classList.add("no-scroll-button");
      }
    } else {
      scrollUpButton.style.display = "none";
      scrollDownButton.style.display = "none";
      sortContainer.classList.add("no-scroll-button");
    }
  }

  function loadOrderFromLocalStorage() {
    const storedOrder = getStoredSelectedCurrencies().filter((item) => typeof item === "string" && item !== "");
    currentOrder = Array.from(new Set(storedOrder));
  }

  function addSaveButtonListener() {
    doc.getElementById("saveSelectedCurrenciesBtn")?.addEventListener("click", saveSelectedCurrenciesBtn);
  }

  function saveSelectedCurrenciesBtn() {
    const checkedCurrencySet = getCheckedCurrencySet();
    const orderedSelectedCurrencies = currentOrder.filter((currency) => checkedCurrencySet.has(currency));

    getStorage().setItem("selectedCurrenciesLS", JSON.stringify(orderedSelectedCurrencies));
    navigate("/");
  }

  function addScrollButtonListeners() {
    const scrollUpButton = doc.getElementById("scrollUpButton");
    const scrollDownButton = doc.getElementById("scrollDownButton");

    scrollUpButton?.addEventListener("click", () => {
      const sortContainer = doc.querySelector(".sort-container");
      sortContainer?.scrollBy({
        top: -sortContainer.clientHeight,
        left: 0,
        behavior: "smooth",
      });
    });

    scrollDownButton?.addEventListener("click", () => {
      const sortContainer = doc.querySelector(".sort-container");
      sortContainer?.scrollBy({
        top: sortContainer.clientHeight,
        left: 0,
        behavior: "smooth",
      });
    });
  }

  function updatePosition() {
    const parentElement = doc.querySelector(".currencies-main");
    const floatingField = doc.querySelector(".floating-field");
    if (!parentElement || !floatingField) {
      return;
    }

    const parentRect = parentElement.getBoundingClientRect();
    const parentRightEdge = parentRect.right;

    // 親要素の右端に固定
    floatingField.style.right = `${doc.documentElement.clientWidth - parentRightEdge}px`;
  }

  function handleResize() {
    if (resizeRafId !== null) {
      return;
    }

    const raf = getRaf();
    resizeRafId = raf(() => {
      resizeRafId = null;
      checkScrollButtonVisibility();
      updatePosition();
    });
  }

  function addResizeListener() {
    if (resizeListenerRegistered || !win) {
      return;
    }
    win.addEventListener("resize", handleResize);
    resizeListenerRegistered = true;
  }

  function addDragOverEffects() {
    const trashContainer = doc.querySelector("#trash-container");
    if (!trashContainer) {
      return;
    }

    // デスクトップ用のドラッグオーバー効果（マウスドラッグ対応）
    trashContainer.addEventListener("dragover", (e) => {
      e.preventDefault();
      trashContainer.classList.add("drag-over");
    });

    trashContainer.addEventListener("dragleave", (e) => {
      if (!trashContainer.contains(e.relatedTarget)) {
        trashContainer.classList.remove("drag-over");
      }
    });

    trashContainer.addEventListener("drop", () => {
      trashContainer.classList.remove("drag-over");
    });
  }

  return {
    initializeApp,
    loadCurrencies,
    generateCurrencyCheckboxes,
    createRowLabel,
    createEmojiLabel,
    updateCheckboxStates,
    addCheckButtonListeners,
    checkAll,
    uncheckAll,
    selectDefaultCurrencies,
    initializeSortable,
    displaySelectedCurrencies,
    getOrCreateSortItem,
    updateSelectedCurrencies,
    addCheckboxChangeListeners,
    checkScrollButtonVisibility,
    loadOrderFromLocalStorage,
    addSaveButtonListener,
    saveSelectedCurrenciesBtn,
    addScrollButtonListeners,
    updatePosition,
    handleResize,
    addResizeListener,
    addDragOverEffects,
    getState: () => ({
      currentOrder: [...currentOrder],
      sortItemKeys: Array.from(sortItemElements.keys()),
      sortItemCount: sortItemElements.size,
    }),
  };
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  const controller = createCurrenciesPageController();

  window.addEventListener("load", () => {
    controller.handleResize();
  });

  document.addEventListener("DOMContentLoaded", () => {
    controller.initializeApp();
  });
}
