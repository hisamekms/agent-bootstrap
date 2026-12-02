import assert from "node:assert/strict";
import { test } from "node:test";
import { Terminal } from "@xterm/xterm";
import {
  accumulateLines,
  installTerminalTouch,
  isVerticalDrag,
  momentumStep,
  scrollAction,
} from "../src/operator-ui/web/terminal-touch.ts";

test("Concierge touch scroll accumulates small movements in either direction", () => {
  const first = accumulateLines(-7, 16);
  assert.deepEqual(first, { lines: 0, remainder: -7 });
  const second = accumulateLines(first.remainder - 12, 16);
  assert.deepEqual(second, { lines: -1, remainder: -3 });
  assert.deepEqual(accumulateLines(second.remainder + 37, 16), {
    lines: 2,
    remainder: 2,
  });
});

test("Concierge touch handling preserves taps, abandons a pinch, and follows xterm mouse encoding", async (t) => {
  const term = new Terminal({ allowProposedApi: true, cols: 10, rows: 10 });
  t.after(() => term.dispose());
  const ownerDocument = new EventTarget();
  const element = Object.assign(new EventTarget(), {
    ownerDocument,
    querySelector: () => ({
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
      }),
    }),
  });
  const input: string[] = [];
  installTerminalTouch(
    element as unknown as HTMLElement,
    term,
    () => true,
    (text) => input.push(text),
  );
  const write = (text: string) =>
    new Promise<void>((resolve) => term.write(text, resolve));
  function touch(target: EventTarget, type: string, ...ys: number[]) {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      touches: ys.map((clientY, identifier) => ({
        clientX: 12,
        clientY,
        identifier,
      })),
    });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }
  function drag() {
    touch(element, "touchstart", 35);
    assert.ok(touch(element, "touchmove", 25));
  }

  assert.equal(touch(element, "touchstart", 35), false);
  assert.equal(touch(element, "touchmove", 30), false);
  assert.equal(touch(element, "touchend"), false);
  await write("\x1b[?1002;1006h");
  drag();
  assert.deepEqual(input, ["\x1b[<65;2;3M"]);
  assert.equal(touch(ownerDocument, "touchstart", 25, 50), false);
  assert.equal(touch(element, "touchmove", 15), false);
  assert.equal(touch(element, "touchend"), false);

  await write("\x1b[?1016h");
  drag();
  await write("\x1b[?1006;1016h");
  drag();
  await write("\x1b[?1006h\x1b[?1016l");
  drag();
  await write("\x1b[?1006h\x1bc\x1b[?1002h");
  drag();
  assert.deepEqual(input, ["\x1b[<65;2;3M"]);
});

test("Concierge touch scroll starts only after a predominantly vertical drag", () => {
  assert.equal(isVerticalDrag(0, 0), false);
  assert.equal(isVerticalDrag(0, 7), false);
  assert.equal(isVerticalDrag(10, 8), false);
  assert.equal(isVerticalDrag(1, 8), true);
  assert.equal(isVerticalDrag(-1, -8), true);
});

test("Concierge touch momentum decays and stops in either direction", () => {
  for (const direction of [-1, 1]) {
    let velocity = direction;
    let distance = 0;
    for (let frame = 0; velocity && frame < 30; frame++) {
      const step = momentumStep(velocity, 16);
      assert.ok(Math.abs(step.velocity) < Math.abs(velocity));
      assert.equal(Math.sign(step.pixels), direction);
      distance += step.pixels;
      velocity = step.velocity;
    }
    assert.ok(Math.abs(distance) > 16);
    assert.equal(velocity, 0);
  }
});

test("Concierge touch scroll routes local scrollback and SGR wheel input", () => {
  assert.deepEqual(scrollAction(-3, "normal", "none", true, false, 4, 7), {
    kind: "local",
    lines: -3,
  });
  assert.deepEqual(scrollAction(-2, "alternate", "none", true, true, 4, 7), {
    kind: "input",
    text: "\x1b[<64;4;7M\x1b[<64;4;7M",
  });
  assert.deepEqual(scrollAction(1, "normal", "drag", true, true, 5, 8), {
    kind: "input",
    text: "\x1b[<65;5;8M",
  });
  assert.equal(scrollAction(1, "normal", "any", false, true, 5, 8), undefined);
  assert.equal(scrollAction(1, "normal", "any", true, false, 5, 8), undefined);
  assert.equal(
    scrollAction(1, "alternate", "none", false, true, 5, 8),
    undefined,
  );
  assert.equal(
    scrollAction(1, "alternate", "none", true, false, 5, 8),
    undefined,
  );
});
