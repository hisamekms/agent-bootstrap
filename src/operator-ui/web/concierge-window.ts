export function createConciergeWindow(
  conversation: HTMLElement,
  fab: HTMLElement,
  closeButton: HTMLElement,
  pip: HTMLElement,
  host: HTMLElement,
  narrow: Pick<MediaQueryList, "matches" | "addEventListener">,
  focusInput: () => void,
) {
  const { ownerDocument } = conversation;
  let unseenNotices = 0;
  let unseenOutput = false;

  function updateBadge() {
    const count = unseenNotices + Number(unseenOutput);
    const label = count
      ? `Concierge を開く（新しい知らせ ${count} 件）`
      : "Concierge を開く";
    fab.setAttribute("aria-label", label);
    fab.title = label;
    pip.hidden = count === 0;
    pip.textContent = count > 99 ? "99+" : String(count);
  }

  function updateModal() {
    const modal = narrow.matches && !conversation.hidden;
    host.inert = modal;
    conversation.setAttribute("aria-modal", String(modal));
  }

  function open() {
    conversation.hidden = false;
    fab.hidden = true;
    fab.setAttribute("aria-expanded", "true");
    unseenNotices = 0;
    unseenOutput = false;
    updateBadge();
    updateModal();
    focusInput();
  }

  function close() {
    conversation.hidden = true;
    fab.hidden = false;
    fab.setAttribute("aria-expanded", "false");
    updateModal();
    fab.focus({ preventScroll: true });
  }

  fab.addEventListener("click", open);
  closeButton.addEventListener("click", close);
  narrow.addEventListener("change", () => {
    updateModal();
    if (host.inert && !conversation.contains(ownerDocument.activeElement))
      focusInput();
  });
  function dismissOnEscape(event: KeyboardEvent) {
    if (
      conversation.hidden ||
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.isComposing
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }

  // Inside the window, handle Escape before xterm can forward it to the guest.
  conversation.addEventListener("keydown", dismissOnEscape, { capture: true });
  // From the main area, let its controls and document-level handlers go first.
  ownerDocument.defaultView?.addEventListener("keydown", (event) => {
    if (
      event.key === "Escape" &&
      !ownerDocument.activeElement?.closest(
        "input, textarea, select, [contenteditable]:not([contenteditable=false])",
      )
    )
      dismissOnEscape(event);
  });

  return {
    open,
    close,
    notice(kind: "notice" | "output") {
      if (!conversation.hidden) return;
      if (kind === "output") unseenOutput = true;
      else unseenNotices++;
      updateBadge();
    },
  };
}
