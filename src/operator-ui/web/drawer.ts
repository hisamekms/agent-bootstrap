const key = "workplace-concierge-collapsed";
const widthKey = "workplace-concierge-width";
const minWidth = 280;
// Keep in step with the #conversation max-inline-size in app.css.
const mainMinWidth = 560;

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
  const glyph = toggle.querySelector(".drawer-glyph");
  const pip = toggle.querySelector<HTMLElement>(".rail-pip");
  // New Concierge notices and output while the drawer is closed.
  let unseenNotices = 0;
  let unseenOutput = false;
  const unseen = () => unseenNotices + (unseenOutput ? 1 : 0);

  function label() {
    const count = unseen();
    const text = collapsed
      ? count
        ? `Concierge を開く（新しい知らせ ${count} 件）`
        : "Concierge を開く"
      : "Concierge をたたむ";
    toggle.setAttribute("aria-label", text);
    toggle.title = text;
    if (pip) {
      pip.hidden = !collapsed || !count;
      pip.textContent = count > 99 ? "99+" : String(count);
    }
  }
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
    if (!value) {
      unseenNotices = 0;
      unseenOutput = false;
    }
    toggle.setAttribute("aria-expanded", String(!value));
    label();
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
    /** Count Concierge activity the person has not seen in the closed drawer. */
    notice(kind: "notice" | "output") {
      if (!collapsed) return;
      if (kind === "output") unseenOutput = true;
      else unseenNotices++;
      label();
    },
    updateOverlay,
  };
}

export function createDrawerResizer(
  drawer: HTMLElement,
  separator: HTMLElement,
  workplace: HTMLElement,
  overlay: Pick<MediaQueryList, "matches" | "addEventListener">,
  onResize: () => void,
  storage: () => Pick<Storage, "getItem" | "setItem"> = () => localStorage,
  viewportWidth: () => number = () => window.innerWidth,
) {
  let preferredWidth: number | undefined;
  try {
    const saved = storage().getItem(widthKey);
    if (saved && /^\d+$/.test(saved)) {
      const pixels = Number(saved);
      if (Number.isSafeInteger(pixels) && pixels > 0) preferredWidth = pixels;
    }
  } catch {
    // The width is still adjustable for this session.
  }

  let appliedWidth: number | undefined;
  let drag:
    | { id: number; startX: number; startWidth: number; changed: boolean }
    | undefined;
  // Side by side, the main column keeps at least mainMinWidth beside the drawer.
  const maxWidth = () => {
    const viewport = viewportWidth();
    const share = Math.round(viewport * 0.6);
    return Math.max(
      minWidth,
      overlay.matches ? share : Math.min(share, viewport - mainMinWidth),
    );
  };
  const clamp = (width: number) =>
    Math.min(maxWidth(), Math.max(minWidth, Math.round(width)));
  const currentWidth = () =>
    appliedWidth ?? clamp(drawer.getBoundingClientRect().width);
  const canResize = () =>
    !overlay.matches && !drawer.hidden && drawer.dataset.collapsed !== "true";

  function persist() {
    try {
      storage().setItem(widthKey, String(preferredWidth));
    } catch {
      // The current width is kept for this session.
    }
  }

  function finishDrag(id: number) {
    if (drag?.id !== id) return;
    const { changed } = drag;
    drag = undefined;
    workplace.classList.remove("drawer-resizing");
    if (separator.hasPointerCapture(id)) separator.releasePointerCapture(id);
    if (changed) persist();
  }

  function update() {
    if (drag && !canResize()) finishDrag(drag.id);
    const width =
      overlay.matches || preferredWidth === undefined
        ? undefined
        : clamp(preferredWidth);
    if (width !== appliedWidth) {
      appliedWidth = width;
      if (width === undefined)
        drawer.style.removeProperty("--conversation-width");
      else drawer.style.setProperty("--conversation-width", `${width}px`);
      onResize();
    }
    separator.setAttribute("aria-valuemin", String(minWidth));
    separator.setAttribute("aria-valuemax", String(maxWidth()));
    const now = currentWidth();
    separator.setAttribute("aria-valuenow", String(now));
    separator.setAttribute("aria-valuetext", `${now} ピクセル`);
  }

  function resize(width: number) {
    const next = clamp(width);
    if (next === currentWidth()) return false;
    preferredWidth = next;
    update();
    return true;
  }

  separator.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0 || drag || !canResize()) return;
    separator.setPointerCapture(event.pointerId);
    drag = {
      id: event.pointerId,
      startX: event.clientX,
      startWidth: currentWidth(),
      changed: false,
    };
    workplace.classList.add("drawer-resizing");
  });
  separator.addEventListener("pointermove", (event) => {
    if (
      drag?.id !== event.pointerId ||
      !separator.hasPointerCapture(event.pointerId) ||
      !canResize()
    )
      return;
    if (resize(drag.startWidth + drag.startX - event.clientX))
      drag.changed = true;
  });
  for (const type of [
    "pointerup",
    "pointercancel",
    "lostpointercapture",
  ] as const)
    separator.addEventListener(type, (event) => finishDrag(event.pointerId));

  separator.addEventListener("keydown", (event) => {
    if (!canResize() || event.isComposing) return;
    const step = event.shiftKey ? 64 : 16;
    let width: number;
    switch (event.key) {
      case "ArrowLeft":
        width = currentWidth() + step;
        break;
      case "ArrowRight":
        width = currentWidth() - step;
        break;
      case "Home":
        width = minWidth;
        break;
      case "End":
        width = maxWidth();
        break;
      default:
        return;
    }
    event.preventDefault();
    if (resize(width)) persist();
  });

  overlay.addEventListener("change", update);
  update();
  return { update };
}
