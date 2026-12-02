import type { IModes, Terminal } from "@xterm/xterm";

export function isVerticalDrag(dx: number, dy: number) {
  return Math.abs(dy) >= 8 && Math.abs(dy) > Math.abs(dx);
}

export function accumulateLines(pixels: number, cellHeight: number) {
  const lines = Math.trunc(pixels / cellHeight) || 0;
  return { lines, remainder: pixels - lines * cellHeight };
}

const momentumDecayMs = 90;
const momentumCutoff = 0.02;
const releaseTimeoutMs = 100;

export function momentumStep(velocity: number, elapsed: number) {
  const remaining = velocity * Math.exp(-elapsed / momentumDecayMs);
  return {
    pixels: (velocity - remaining) * momentumDecayMs,
    velocity: Math.abs(remaining) >= momentumCutoff ? remaining : 0,
  };
}

export function scrollAction(
  lines: number,
  buffer: "normal" | "alternate",
  tracking: IModes["mouseTrackingMode"],
  sgr: boolean,
  interactive: boolean,
  col: number,
  row: number,
) {
  if (!lines) return;
  if (buffer === "normal" && tracking === "none")
    return { kind: "local", lines } as const;
  if (sgr && interactive)
    return {
      kind: "input",
      text: `\x1b[<${lines < 0 ? 64 : 65};${col};${row}M`.repeat(
        Math.abs(lines),
      ),
    } as const;
}

export function installTerminalTouch(
  element: HTMLElement,
  term: Terminal,
  isInteractive: () => boolean,
  sendInput: (text: string) => void,
) {
  let sgr = false;
  let finger: Touch | undefined;
  let startX = 0;
  let startY = 0;
  let dragging = false;
  let remainder = 0;
  let velocity = 0;
  let lastMove = 0;
  let frame: number | undefined;

  const stop = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    finger = undefined;
    dragging = false;
    remainder = 0;
    velocity = 0;
  };
  const reset = () => {
    stop();
    sgr = false;
  };
  // xterm exposes the tracking protocol via modes, but retains the encoding
  // internally. Observe the mode changes in parser order and let xterm apply them.
  for (const final of ["h", "l"]) {
    term.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
      for (const param of params) {
        if (param === 1006 || param === 1016)
          sgr = final === "h" && param === 1006;
      }
      return false;
    });
  }
  term.parser.registerEscHandler({ final: "c" }, () => {
    reset();
    return false;
  });

  const screen = element.querySelector(".xterm-screen");
  function scroll(pixels: number, touch: Touch) {
    const rect = screen?.getBoundingClientRect();
    if (!rect?.height || !rect.width) return;
    const cellHeight = rect.height / term.rows;
    const { lines, remainder: rest } = accumulateLines(
      pixels + remainder,
      cellHeight,
    );
    remainder = rest;
    if (!lines) return;
    const col = Math.min(
      term.cols,
      Math.max(
        1,
        Math.floor((touch.clientX - rect.left) / (rect.width / term.cols)) + 1,
      ),
    );
    const row = Math.min(
      term.rows,
      Math.max(1, Math.floor((touch.clientY - rect.top) / cellHeight) + 1),
    );
    const action = scrollAction(
      lines,
      term.buffer.active.type,
      term.modes.mouseTrackingMode,
      sgr,
      isInteractive(),
      col,
      row,
    );
    if (action?.kind === "local") term.scrollLines(action.lines);
    if (action?.kind === "input") sendInput(action.text);
  }

  // A second finger can land outside the terminal during a pinch.
  element.ownerDocument.addEventListener(
    "touchstart",
    (event) => {
      if (event.touches.length > 1) stop();
    },
    { capture: true, passive: true },
  );
  element.addEventListener(
    "touchstart",
    (event) => {
      stop();
      if (event.touches.length !== 1) return;
      finger = event.touches[0]!;
      startX = finger.clientX;
      startY = finger.clientY;
      lastMove = event.timeStamp;
    },
    { passive: true },
  );
  element.addEventListener(
    "touchmove",
    (event) => {
      if (event.touches.length !== 1) stop();
      const touch = event.touches[0];
      if (!finger || !touch || touch.identifier !== finger.identifier) return;
      const pixels = finger.clientY - touch.clientY;
      const elapsed = event.timeStamp - lastMove;
      finger = touch;
      lastMove = event.timeStamp;
      velocity = Math.max(-2, Math.min(2, pixels / Math.max(elapsed, 1)));
      const dy = startY - touch.clientY;
      if (!dragging && !isVerticalDrag(touch.clientX - startX, dy)) return;
      event.preventDefault();
      scroll(dragging ? pixels : dy, touch);
      dragging = true;
    },
    { passive: false },
  );
  element.addEventListener(
    "touchend",
    (event) => {
      const touch = finger;
      finger = undefined;
      if (!touch || !dragging || event.touches.length) return;
      event.preventDefault();
      if (
        event.timeStamp - lastMove > releaseTimeoutMs ||
        Math.abs(velocity) < momentumCutoff
      )
        return;
      let time = performance.now();
      const animate = (now: number) => {
        frame = undefined;
        const elapsed = Math.max(0, now - time);
        if (elapsed > releaseTimeoutMs) return;
        time = now;
        const step = momentumStep(velocity, elapsed);
        velocity = step.velocity;
        scroll(step.pixels, touch);
        if (velocity) frame = requestAnimationFrame(animate);
      };
      frame = requestAnimationFrame(animate);
    },
    { passive: false },
  );
  element.addEventListener("touchcancel", stop, { passive: true });
  return reset;
}
