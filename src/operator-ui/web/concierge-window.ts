import type { ConciergeNoticeCode } from "../../local-orchestrator/concierge-terminal.ts";

export function createConciergeWindow(
  conversation: HTMLElement,
  fab: HTMLElement,
  closeButton: HTMLElement,
  pip: HTMLElement,
  host: HTMLElement,
  narrow: Pick<MediaQueryList, "matches" | "addEventListener">,
  fitTerminal: () => void,
  focusInput: () => void,
) {
  const { ownerDocument } = conversation;
  const viewport = ownerDocument.defaultView?.visualViewport;
  let responseStartedWhileClosed = false;

  function setUnread(unread: boolean) {
    const label = unread
      ? "Concierge を開く（新しい応答あり）"
      : "Concierge を開く";
    fab.setAttribute("aria-label", label);
    fab.title = label;
    pip.hidden = !unread;
  }

  function fitViewport() {
    if (!narrow.matches || conversation.hidden || !viewport) return;
    const { offsetLeft, offsetTop, width, height } = viewport;
    conversation.style.setProperty("--concierge-left", `${offsetLeft}px`);
    conversation.style.setProperty("--concierge-top", `${offsetTop}px`);
    conversation.style.setProperty("--concierge-width", `${width}px`);
    conversation.style.setProperty("--concierge-height", `${height}px`);
  }

  function updateModal() {
    const modal = narrow.matches && !conversation.hidden;
    host.inert = modal;
    conversation.setAttribute("aria-modal", String(modal));
    fitViewport();
  }

  function open() {
    if (conversation.hidden) {
      conversation.hidden = false;
      fab.hidden = true;
      fab.setAttribute("aria-expanded", "true");
      responseStartedWhileClosed = false;
      setUnread(false);
      updateModal();
      fitTerminal();
      if (narrow.matches) closeButton.focus({ preventScroll: true });
    }
    if (!narrow.matches) focusInput();
  }

  function close() {
    if (conversation.hidden) return;
    const restoreFocus = conversation.contains(ownerDocument.activeElement);
    conversation.hidden = true;
    fab.hidden = false;
    fab.setAttribute("aria-expanded", "false");
    updateModal();
    if (restoreFocus) fab.focus({ preventScroll: true });
  }

  fab.addEventListener("click", open);
  closeButton.addEventListener("click", close);
  narrow.addEventListener("change", () => {
    updateModal();
    if (host.inert && !conversation.contains(ownerDocument.activeElement))
      closeButton.focus({ preventScroll: true });
  });
  viewport?.addEventListener("resize", fitViewport);
  viewport?.addEventListener("scroll", fitViewport);

  // The main area handles confirmations at document level before we see Escape.
  ownerDocument.defaultView?.addEventListener("keydown", (event) => {
    if (
      conversation.hidden ||
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      !closeButton.parentElement?.contains(ownerDocument.activeElement)
    )
      return;
    event.preventDefault();
    close();
  });

  return {
    open,
    close,
    resetResponse() {
      responseStartedWhileClosed = false;
    },
    notice(code: ConciergeNoticeCode) {
      if (code === "response-started") {
        responseStartedWhileClosed = Boolean(conversation.hidden);
      } else if (code === "response-finished") {
        if (responseStartedWhileClosed && conversation.hidden) setUnread(true);
        responseStartedWhileClosed = false;
      }
    },
  };
}
