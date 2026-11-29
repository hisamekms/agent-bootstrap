const key = "workplace-concierge-collapsed";

export function createConciergeDrawer(
  drawer: HTMLElement,
  content: HTMLElement,
  toggle: HTMLElement,
  host: HTMLElement,
  backdrop: HTMLElement,
  overlay: Pick<MediaQueryList, "matches" | "addEventListener">,
  onChange: (collapsed: boolean) => void,
  storage: () => Pick<Storage, "getItem" | "setItem"> = () => localStorage,
) {
  const glyph = toggle.querySelector("span");
  let collapsed = overlay.matches;
  if (!overlay.matches) {
    try {
      collapsed = storage().getItem(key) === "true";
    } catch {
      // The drawer still works when storage is unavailable.
    }
  }

  function updateOverlay() {
    const open = overlay.matches && !drawer.hidden && !collapsed;
    const moveFocus = open && host.contains(host.ownerDocument.activeElement);
    host.inert = open;
    backdrop.hidden = !open;
    if (moveFocus) toggle.focus({ preventScroll: true });
  }

  function setCollapsed(value: boolean) {
    collapsed = content.hidden = value;
    drawer.dataset.collapsed = String(value);
    const label = value ? "Concierge を開く" : "Concierge をたたむ";
    toggle.setAttribute("aria-expanded", String(!value));
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
    if (glyph) glyph.textContent = value ? "←" : "→";
    updateOverlay();
    onChange(value);
  }

  function setUserChoice(value: boolean) {
    if (collapsed !== value) setCollapsed(value);
    try {
      storage().setItem(key, String(value));
    } catch {
      // Keep the current drawer state for this session.
    }
  }

  function dismiss() {
    setUserChoice(true);
    toggle.focus({ preventScroll: true });
  }

  setCollapsed(collapsed);
  overlay.addEventListener("change", updateOverlay);
  toggle.addEventListener("click", () => {
    if (collapsed) setUserChoice(false);
    else dismiss();
  });
  drawer.querySelector("header")?.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || backdrop.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    dismiss();
  });
  backdrop.addEventListener("click", () => {
    if (!backdrop.hidden) dismiss();
  });

  return {
    get collapsed() {
      return collapsed;
    },
    open() {
      setUserChoice(false);
    },
    close() {
      setUserChoice(true);
    },
    updateOverlay,
  };
}
