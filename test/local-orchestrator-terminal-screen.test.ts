import assert from "node:assert/strict";
import { test } from "node:test";
import { createTerminalScreen } from "../src/local-orchestrator/terminal-screen.ts";

test("screen applies absolute and relative cursor moves, tab, backspace and CR", () => {
  const screen = createTerminalScreen(12, 4);
  screen.write("ab\t!\b?\rZ\x1b[2B\x1b[2Cmiddle");
  screen.write("\x1b[3D\x1b[1A+\x1b[3G*\x1b[4d#");
  screen.write("\x1b[F>\x1b[E<\x1b[2;10f!\x1b[4;6H@");
  assert.deepEqual(screen.rows(), [
    "Zb      ?",
    "  *   +  !",
    ">  middle",
    "<  # @",
  ]);
  assert.deepEqual(screen.cursor, { col: 6, row: 3 });
  screen.write("\x1b[9999B\x1b[9999C");
  assert.deepEqual(screen.cursor, { col: 11, row: 3 });
  // The full-screen margin reset arrives without its ESC 7/8 wrapper.
  screen.write("\x1b[r");
  assert.deepEqual(screen.cursor, { col: 11, row: 3 });
  assert.equal(screen.trusted, true);
});

test("screen wraps only on the next printable cell and scrolls at the bottom", () => {
  const screen = createTerminalScreen(5, 2);
  screen.write("12345\x1b[31m");
  assert.deepEqual(screen.rows(), ["12345", ""]);
  assert.deepEqual(screen.cursor, { col: 4, row: 0 });
  screen.write("x6789\r\nA");
  assert.deepEqual(screen.rows(), ["x6789", "A"]);
  screen.write("\x1b[?7l\x1b[5Gxyz");
  assert.deepEqual(screen.rows(), ["x6789", "A   z"]);
  screen.write("\x1b[?7hYZ");
  assert.deepEqual(screen.rows(), ["A   Y", "Z"]);
});

test("screen tracks SGR inverse by cell and keeps color operands out of SGR modes", () => {
  const screen = createTerminalScreen(10, 1);
  screen.write(
    "\x1b[1;7mA\x1b[38;2;0;7;0m \x1b[48;5;7mB\x1b[27;1mC\x1b[7mD\x1b[mE\x1b[7mF\x1b[0mG",
  );
  assert.deepEqual(screen.rows(), ["A BCDEFG"]);
  assert.deepEqual(
    screen.cells(0).map(({ inverse }) => inverse),
    [true, true, true, false, true, false, true, false, false, false],
  );
});

test("screen erases and shifts cells without moving the cursor", () => {
  const screen = createTerminalScreen(8, 2);
  screen.write("abcdefgh\x1b[3G\x1b[2@");
  assert.deepEqual(screen.rows(), ["ab  cdef", ""]);
  screen.write("\x1b[2P\x1b[2X");
  assert.deepEqual(screen.rows(), ["ab  ef", ""]);
  screen.write("\x1b[1K\x1b[6G\x1b[K");
  assert.deepEqual(screen.rows(), ["    e", ""]);
  assert.deepEqual(screen.cursor, { col: 5, row: 0 });
  screen.write("\x1b[2K");
  assert.deepEqual(screen.rows(), ["", ""]);
});

test("screen erases the selected part of the display and has no scrollback", () => {
  const screen = createTerminalScreen(5, 3);
  const text = "\x1b[Habc\r\ndef\r\nghi\x1b[2;2H";
  screen.write(text + "\x1b[J");
  assert.deepEqual(screen.rows(), ["abc", "d", ""]);
  screen.write(text + "\x1b[1J\x1b[3J");
  assert.deepEqual(screen.rows(), ["", "  f", "ghi"]);
  screen.write("\x1b[2J");
  assert.deepEqual(screen.rows(), ["", "", ""]);
  assert.deepEqual(screen.cursor, { col: 1, row: 1 });
});

test("screen inserts, deletes and scrolls lines", () => {
  const screen = createTerminalScreen(5, 4);
  screen.write("A\r\nB\r\nC\r\nD\x1b[2;1H\x1b[L");
  assert.deepEqual(screen.rows(), ["A", "", "B", "C"]);
  screen.write("\x1b[M\x1b[S");
  assert.deepEqual(screen.rows(), ["B", "C", "", ""]);
  screen.write("\x1b[T");
  assert.deepEqual(screen.rows(), ["", "B", "C", ""]);
});

for (const mode of [47, 1047, 1049]) {
  test(`screen mode ${mode} preserves the main buffer and enters a cleared alternate buffer`, () => {
    const screen = createTerminalScreen(8, 3);
    screen.write(`main\x1b[?${mode}h`);
    assert.deepEqual(screen.rows(), ["", "", ""]);
    assert.deepEqual(screen.cursor, { col: 0, row: 0 });
    screen.write(`alt\x1b[?${mode}h`);
    assert.deepEqual(screen.rows(), ["alt", "", ""]);
    screen.write(`\x1b[?${mode}l`);
    assert.deepEqual(screen.rows(), ["main", "", ""]);
    assert.deepEqual(screen.cursor, { col: 4, row: 0 });
    screen.write(`\x1b[?${mode}h`);
    assert.deepEqual(screen.rows(), ["", "", ""]);
  });
}

test("screen reports a changed row before it is erased", () => {
  const screen = createTerminalScreen(20, 3);
  const seen: string[] = [];
  screen.write("\x1b[?2026h\x1b[2;4Hask\x1b[2K", (row) => seen.push(row));
  assert.equal(screen.synchronizing, true);
  assert.deepEqual(seen, ["   ask", ""]);
  screen.write("\x1b[?2026l");
  assert.equal(screen.synchronizing, false);
});

test("screen accounts for wide cells, combining marks and overwritten halves", () => {
  const screen = createTerminalScreen(8, 2);
  screen.write("\u0301e\u0301界🙂!");
  assert.deepEqual(screen.rows(), ["e\u0301界🙂!", ""]);
  assert.deepEqual(screen.cursor, { col: 6, row: 0 });
  screen.write("\x1b[3Gx");
  assert.deepEqual(screen.rows(), ["e\u0301 x🙂!", ""]);
  screen.write("\x1b[1;8H界");
  assert.deepEqual(screen.rows(), ["e\u0301 x🙂!", "界"]);
});

test("screen drops zero-width format characters without advancing the cursor", () => {
  const screen = createTerminalScreen(8, 2);
  screen.write("\u200bA\u200dB\ufeffC");
  assert.deepEqual(screen.rows(), ["ABC", ""]);
  assert.deepEqual(screen.cursor, { col: 3, row: 0 });
});

for (const command of ["@", "P"]) {
  test(`screen clears pending wrap after CSI ${command}`, () => {
    const screen = createTerminalScreen(3, 2);
    screen.write(`abc\x1b[${command}d`);
    assert.deepEqual(screen.rows(), ["abd", ""]);
  });
}

test("screen resizing crops without reflow, pads and clamps both buffers", () => {
  const screen = createTerminalScreen(8, 3);
  screen.write("\x1b[2;1Hab界123\x1b[3;8H!\x1b[?1049hALT");
  screen.resize(3, 2);
  assert.deepEqual(screen.rows(), ["ALT", ""]);
  screen.write("\x1b[?1049l");
  assert.deepEqual(screen.rows(), ["ab", ""]);
  assert.deepEqual(screen.cursor, { col: 2, row: 1 });
  screen.resize(Number.POSITIVE_INFINITY, 1e12);
  assert.equal(screen.cols, 500);
  assert.equal(screen.rows().length, 200);
  assert.equal(screen.trusted, false);
  assert.equal(screen.untrustedReason, "screen-limit");
  assert.equal(screen.rows()[0], "ab");
  screen.resize(0, Number.NaN);
  screen.write("\x1b[?2026h\x1b[7m");
  screen.reset();
  screen.write("z");
  assert.deepEqual(screen.rows(), ["z"]);
  assert.equal(screen.cells(0)[0]!.inverse, false);
  assert.equal(screen.synchronizing, false);
});

test("screen shrinking drops top rows only until the cursor row fits, like xterm", () => {
  const screen = createTerminalScreen(8, 5);
  screen.write("A\r\nB\r\nC\r\nD\r\nE\x1b[4;2H");
  screen.resize(8, 3);
  assert.deepEqual(screen.rows(), ["B", "C", "D"]);
  assert.deepEqual(screen.cursor, { col: 1, row: 2 });
});

test("screen trusts only the CSI commands it models or that only reply", () => {
  for (const sequence of [
    "\x1b[>0q",
    "\x1b[?u",
    "\x1b[<u",
    "\x1b[>5u",
    "\x1b[>4;2m",
    "\x1b[c",
    "\x1b[6n",
    "\x1b[2 q",
    "\x1b[r",
  ]) {
    const screen = createTerminalScreen(10, 3);
    screen.write(sequence);
    assert.equal(screen.trusted, true, JSON.stringify(sequence));
  }
  for (const sequence of [
    "\x1b[?2J",
    "\x1b[?K",
    "\x1b[!p",
    "\x1b[3g",
    "\x1b[2I",
    "\x1b[5`",
    "\x1b[3b",
    "\x1b[s",
    "\x1b[2;3r",
    "\x1b[4h",
  ]) {
    const screen = createTerminalScreen(10, 3);
    screen.write(sequence);
    assert.equal(screen.trusted, false, JSON.stringify(sequence));
    screen.reset();
    assert.equal(screen.trusted, true);
  }
});

test("screen remembers its first loss of trust until reset", () => {
  for (const [sequence, reason] of [
    ["\x1b[5b", "unsupported-control"],
    ["\x1b[1\x072H", "embedded-control"],
    ["\x1b[2;3r", "scroll-region"],
    ["\x1b[4h", "insert-mode"],
  ]) {
    const screen = createTerminalScreen(10, 3);
    screen.write(sequence!);
    assert.equal(screen.untrustedReason, reason);
    screen.write("\x1b[?2J");
    screen.resize(501, 3);
    assert.equal(screen.untrustedReason, reason);
    screen.resize(10, 3);
    assert.equal(screen.untrustedReason, reason);
    screen.reset();
    assert.equal(screen.untrustedReason, undefined);
  }
});
