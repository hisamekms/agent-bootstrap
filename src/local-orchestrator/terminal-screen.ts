// Exact input-box matching gates Enter. The filter strips unmodelled ESC 7/8
// and RI. Custom DECSTBM margins, CSI s/u, REP, IRM and embedded C0 controls
// can cause divergence, so they disable verification until reset.
export const SCREEN_UNTRUSTED_REASONS = [
  "unsupported-control",
  "embedded-control",
  "scroll-region",
  "insert-mode",
  "screen-limit",
] as const;

export type ScreenUntrustedReason = (typeof SCREEN_UNTRUSTED_REASONS)[number];

type Cell = Readonly<{ text: string; inverse: boolean; width: 0 | 1 | 2 }>;
type ScreenBuffer = {
  cells: Cell[][];
  col: number;
  row: number;
  wrap: boolean;
};

const blank: Cell = { text: " ", inverse: false, width: 1 };
const mark = /^\p{Mark}$/u;
const format = /^\p{Cf}$/u;
const emoji = /^\p{Emoji_Presentation}$/u;
const maxCols = 500;
const maxRows = 200;
// oxlint-disable-next-line no-control-regex -- C0 controls inside CSI affect xterm state.
const embeddedControl = /[\x00-\x1f]/u;
// The input has already passed through createTerminalFilter.
const tokens =
  // oxlint-disable-next-line no-control-regex -- Match complete CSI sequences and code points.
  /\x1b\[([^@-~]*)([@-~])|[\s\S]/gu;

function isWide(code: number) {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    code === 0x2329 ||
    code === 0x232a ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff01 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x16fe0 && code <= 0x18dff) ||
    (code >= 0x1aff0 && code <= 0x1b2ff) ||
    (code >= 0x1f200 && code <= 0x1f251) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

function dimension(value: number, maximum: number) {
  return Math.min(maximum, Math.max(1, Math.trunc(value) || 1));
}

// Column operations and resizing can split a wide glyph at either edge.
function repairWideCells(cells: Cell[]) {
  for (let col = 0; col < cells.length; col++) {
    const cell = cells[col]!;
    if (
      (cell.width === 2 && cells[col + 1]?.width !== 0) ||
      (cell.width === 0 && cells[col - 1]?.width !== 2)
    )
      cells[col] = blank;
  }
}

export function createTerminalScreen(initialCols: number, initialRows: number) {
  let cols = dimension(initialCols, maxCols);
  let height = dimension(initialRows, maxRows);
  let clamped = cols !== initialCols || height !== initialRows;
  let untrustedReason: ScreenUntrustedReason | undefined = clamped
    ? "screen-limit"
    : undefined;
  let blankRow = makeBlankRow();
  let main = emptyBuffer();
  let alternate: ScreenBuffer | undefined;
  let buffer = main;
  let inverse = false;
  let autowrap = true;
  let synchronizing = false;
  let observation: { pending: Set<number>; seen: WeakSet<Cell[]> } | undefined;

  function makeBlankRow() {
    const cells = Array<Cell>(cols).fill(blank);
    Object.freeze(cells);
    return cells;
  }

  function writableRow(row: number) {
    const cells = buffer.cells[row]!;
    if (cells !== blankRow) return cells;
    return (buffer.cells[row] = blankRow.slice());
  }

  function rowText(cells: readonly Cell[]) {
    if (cells === blankRow) return "";
    return cells
      .map(({ text }) => text)
      .join("")
      .trimEnd();
  }

  function emptyBuffer(): ScreenBuffer {
    return {
      cells: Array<Cell[]>(height).fill(blankRow),
      col: 0,
      row: 0,
      wrap: false,
    };
  }

  function changed(start: number, end = start + 1, edited = true) {
    if (!observation) return;
    for (let row = start; row < end; row++) {
      const cells = buffer.cells[row]!;
      if (edited) observation.seen.delete(cells);
      if (!observation.seen.has(cells)) observation.pending.add(row);
    }
  }

  function move(col: number, row: number) {
    buffer.col = Math.max(0, Math.min(cols - 1, col));
    buffer.row = Math.max(0, Math.min(height - 1, row));
    buffer.wrap = false;
  }

  function scroll(start: number, count: number, down: boolean) {
    const lines = Array<Cell[]>(Math.min(count, height - start)).fill(blankRow);
    if (down) {
      buffer.cells.splice(start, 0, ...lines);
      buffer.cells.length = height;
    } else {
      buffer.cells.splice(start, lines.length);
      buffer.cells.push(...lines);
    }
    changed(start, height, false);
  }

  function lineFeed(col = buffer.col) {
    const row = buffer.row + 1;
    if (row === height) scroll(0, 1, false);
    move(col, row);
  }

  function clearColumns(row: number, start: number, end: number) {
    const cells = buffer.cells[row]!;
    if (cells[start]?.width === 0) start--;
    if (cells[end]?.width === 0) end++;
    if (start === 0 && end === cols) buffer.cells[row] = blankRow;
    else if (cells !== blankRow) cells.fill(blank, start, end);
    changed(row);
  }

  function clearDisplay(mode: number) {
    if (mode === 2) {
      buffer.cells.fill(blankRow);
      changed(0, height);
    } else if (mode === 0 || mode === 1) {
      const { col, row } = buffer;
      clearColumns(row, mode === 0 ? col : 0, mode === 0 ? cols : col + 1);
      const start = mode === 0 ? row + 1 : 0;
      const end = mode === 0 ? height : row;
      buffer.cells.fill(blankRow, start, end);
      changed(start, end);
    }
    // ED 3 clears scrollback, which this screen does not retain.
  }

  function modes(params: string, enabled: boolean) {
    for (const mode of params.split(";")) {
      if (mode === "7") {
        autowrap = enabled;
        buffer.wrap = false;
      } else if (mode === "2026") {
        synchronizing = enabled;
      } else if (mode === "47" || mode === "1047" || mode === "1049") {
        if (enabled === Boolean(alternate)) continue;
        alternate = enabled ? emptyBuffer() : undefined;
        buffer = alternate ?? main;
        changed(0, height);
      }
    }
  }

  function rendition(params: string) {
    const values = params.split(";");
    for (let index = 0; index < values.length; index++) {
      const value = values[index]!;
      if (value.includes(":")) continue;
      const parameter = Number(value);
      if (parameter === 0 || parameter === 27) inverse = false;
      else if (parameter === 7) inverse = true;
      else if (parameter === 38 || parameter === 48 || parameter === 58) {
        // Extended color components are operands, including any 0 or 7.
        if (values[index + 1] === "2") index += 4;
        else if (values[index + 1] === "5") index += 2;
      }
    }
  }

  function csi(params: string, command: string) {
    if (embeddedControl.test(params)) untrustedReason ??= "embedded-control";
    if ((command === "h" || command === "l") && /^\?[\d;]+$/u.test(params)) {
      modes(params.slice(1), command === "h");
      return;
    }
    if (command === "m" && /^[\d;:]*$/u.test(params)) {
      rendition(params);
      return;
    }
    if (!/^[\d;]*$/u.test(params)) {
      // Allow only the private queries and keyboard, cursor-style and modifier
      // modes Claude Code emits. Anything else may change xterm state.
      if (!/^(?:[<>=?][\d;]*[cmnqu]|\d* q)$/u.test(params + command))
        untrustedReason ??= "unsupported-control";
      return;
    }
    const [first = 0, second = 0] = params.split(";").map(Number);
    const count = first || 1;
    const { col, row } = buffer;
    switch (command) {
      case "A":
        return move(col, row - count);
      case "B":
        return move(col, row + count);
      case "C":
        return move(col + count, row);
      case "D":
        return move(col - count, row);
      case "E":
        return move(0, row + count);
      case "F":
        return move(0, row - count);
      case "G":
        return move(count - 1, row);
      case "H":
      case "f":
        return move((second || 1) - 1, count - 1);
      case "d":
        return move(col, count - 1);
      case "J":
        return clearDisplay(first);
      case "K":
        if (first === 0) clearColumns(row, col, cols);
        if (first === 1) clearColumns(row, 0, col + 1);
        if (first === 2) clearColumns(row, 0, cols);
        return;
      case "X":
        return clearColumns(row, col, Math.min(cols, col + count));
      case "@":
      case "P": {
        const cells = buffer.cells[row]!;
        buffer.wrap = false;
        if (cells === blankRow) return;
        const length = Math.min(count, cols - col);
        const blanks = Array<Cell>(length).fill(blank);
        if (command === "@") {
          if (cells[col]?.width === 0) clearColumns(row, col, col + 1);
          cells.splice(col, 0, ...blanks);
          cells.length = cols;
        } else {
          if (cells[col]?.width === 0) cells[col - 1] = blank;
          if (cells[col + length]?.width === 0) cells[col + length] = blank;
          cells.splice(col, length);
          cells.push(...blanks);
        }
        repairWideCells(cells);
        changed(row);
        return;
      }
      case "L":
        return scroll(row, count, true);
      case "M":
        return scroll(row, count, false);
      case "S":
        return scroll(0, count, false);
      case "T":
        return scroll(0, count, true);
      case "r":
        // Claude Code wraps the full-screen margin reset in ESC 7/8, which the
        // filter drops, so leave the cursor where the restore would put it.
        if (first <= 1 && (second === 0 || second >= height)) return;
        untrustedReason ??= "scroll-region";
        return;
      case "h":
      case "l":
        if (params.split(";").some((mode) => Number(mode) === 4))
          untrustedReason ??= "insert-mode"; // IRM
        return;
      case "c": // Device attributes and status reports only reply.
      case "n":
        return;
      default:
        // REP, CSI s/u, tab stops and other unmodelled commands.
        untrustedReason ??= "unsupported-control";
    }
  }

  function print(character: string, flush: () => void) {
    if (format.test(character)) return;
    if (mark.test(character)) {
      const cells = buffer.cells[buffer.row]!;
      let previous = buffer.col - (buffer.wrap ? 0 : 1);
      if (cells[previous]?.width === 0) previous--;
      const cell = cells[previous];
      if (cell && cell.text.trim() && cell.text.length < 32) {
        cells[previous] = { ...cell, text: cell.text + character };
        changed(buffer.row);
      }
      return;
    }

    const width =
      cols > 1 && (isWide(character.codePointAt(0)!) || emoji.test(character))
        ? 2
        : 1;
    if (buffer.wrap || buffer.col + width > cols) {
      flush();
      if (autowrap) lineFeed(0);
      else return;
    }
    const { col, row } = buffer;
    clearColumns(row, col, col + width);
    const cells = writableRow(row);
    cells[col] = { text: character, inverse, width };
    if (width === 2) cells[col + 1] = { text: "", inverse, width: 0 };
    const next = col + width;
    move(next, row);
    buffer.wrap = autowrap && next === cols;
  }

  return {
    get cols() {
      return cols;
    },
    get cursor() {
      return { col: buffer.col, row: buffer.row };
    },
    get synchronizing() {
      return synchronizing;
    },
    get trusted() {
      return untrustedReason === undefined;
    },
    get untrustedReason() {
      return untrustedReason;
    },
    rows() {
      return buffer.cells.map(rowText);
    },
    cells(row: number): readonly Cell[] {
      return buffer.cells[row] ?? [];
    },
    write(text: string, onRowWritten?: (text: string) => void) {
      const current = onRowWritten && {
        pending: new Set<number>(),
        seen: new WeakSet<Cell[]>(),
      };
      observation = current;
      // Report each printable run before an edit can overwrite it. When
      // scrolling, a row already checked in this write keeps its text.
      const flush = () => {
        if (!current?.pending.size) return;
        for (const row of current.pending) {
          const cells = buffer.cells[row]!;
          current.seen.add(cells);
          onRowWritten!(rowText(cells));
        }
        current.pending.clear();
      };
      for (const [token, params, command] of text.matchAll(tokens)) {
        if (command !== undefined) {
          flush();
          csi(params!, command);
          flush();
        } else if (token >= " " && token !== "\x7f") {
          print(token, flush);
        } else {
          flush();
          const { col, row } = buffer;
          if (token === "\r") move(0, row);
          if (token === "\n") lineFeed();
          if (token === "\b") move(col - 1, row);
          if (token === "\t") move(col + 8 - (col % 8), row);
          flush();
        }
      }
      flush();
      observation = undefined;
    },
    resize(newCols: number, newRows: number) {
      const oldCols = cols;
      const oldBlankRow = blankRow;
      cols = dimension(newCols, maxCols);
      height = dimension(newRows, maxRows);
      clamped = cols !== newCols || height !== newRows;
      // Resizing back cannot recover output lost at the clamped dimensions.
      if (clamped) untrustedReason ??= "screen-limit";
      if (cols !== oldCols) blankRow = makeBlankRow();
      for (const target of [main, alternate]) {
        if (!target) continue;
        // Like xterm, drop rows from the top only as far as needed to keep
        // the cursor row on the bottom row.
        const start = target.row >= height ? target.row - height + 1 : 0;
        target.cells = Array.from({ length: height }, (_, row) => {
          const oldCells = target.cells[row + start];
          if (!oldCells || oldCells === oldBlankRow) return blankRow;
          if (cols === oldCols) return oldCells;
          const cells = oldCells.slice(0, cols);
          while (cells.length < cols) cells.push(blank);
          repairWideCells(cells);
          return cells;
        });
        target.col = Math.min(target.col, cols - 1);
        target.row -= start;
        target.wrap = false;
      }
    },
    reset() {
      buffer = main = emptyBuffer();
      alternate = undefined;
      inverse = synchronizing = false;
      autowrap = true;
      untrustedReason = clamped ? "screen-limit" : undefined;
    },
  };
}
