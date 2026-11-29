import assert from "node:assert/strict";
import { test } from "node:test";
import { loadWorkplaceAssets } from "../src/operator-ui/assets.ts";
import {
  createConciergeDrawer,
  createDrawerResizer,
} from "../src/operator-ui/web/drawer.ts";

test("the workplace serves three self-contained assets under its strict CSP", async () => {
  const assets = await loadWorkplaceAssets();
  assert.deepEqual([...assets.keys()].sort(), [
    "/app.css",
    "/app.js",
    "/index.html",
  ]);
  const decoder = new TextDecoder();
  function read(path: string, contentType: string) {
    const asset = assets.get(path);
    assert.ok(asset);
    assert.equal(asset.contentType, contentType);
    assert.ok(asset.body instanceof Uint8Array);
    const text = decoder.decode(asset.body);
    // Only the GitHub pull request link origin may appear (navigation only).
    assert.doesNotMatch(
      text.replaceAll('"https://github.com"', '""'),
      /https?:/,
      path,
    );
    return text;
  }

  const html = read("/index.html", "text/html; charset=utf-8");
  assert.deepEqual(html.match(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi), [
    '<script type="module" src="/app.js"></script>',
  ]);
  assert.deepEqual(html.match(/<link\b[^>]*>/gi), [
    '<link rel="stylesheet" href="/app.css" />',
  ]);
  assert.doesNotMatch(html, /<style\b|\s(?:style|on[a-z]+)\s*=/i);
  assert.match(html, /id="host-tabs" role="tablist"/);
  assert.deepEqual(
    [
      ...html.matchAll(
        /<button[^>]*id="tab-([^"]+)"[^>]*role="tab"[^>]*aria-controls="([^"]+)"/g,
      ),
    ].map(([, tab, panel]) => [tab, panel]),
    [
      ["goals", "goals"],
      ["decisions", "decisions"],
      ["problems", "problems"],
    ],
  );
  assert.match(html, /id="tab-goals"[^>]*aria-selected="true"/);
  assert.match(html, /id="decisions"[^>]*hidden/);
  assert.doesNotMatch(html, /id="goals"[^>]*hidden/);
  assert.ok(html.indexOf('id="host"') < html.indexOf('id="conversation"'));
  assert.match(html, /id="drawer-backdrop" aria-hidden="true" hidden/);
  assert.match(html, /<aside id="conversation" aria-label="Concierge"/);
  assert.match(
    html,
    /<aside id="conversation"[^>]*>\s*<div\s+id="drawer-resizer"\s+role="separator"\s+aria-orientation="vertical"\s+aria-label="Concierge の幅"\s+aria-controls="conversation"\s+tabindex="0"\s+aria-valuemin="280"\s+aria-valuemax="\d+"\s+aria-valuenow="\d+"[^>]*><\/div>\s*<header>/,
  );
  assert.match(
    html,
    /<button\s+type="button"[^>]*id="drawer-toggle"[^>]*aria-label="Concierge をたたむ"[^>]*aria-expanded="true"[^>]*aria-controls="conversation-content"/,
  );
  assert.match(html, /id="conversation-content">\s*<div id="terminal"/);
  assert.doesNotMatch(html, /id="divider"/);
  for (const id of ["terminal-notice", "inbox-notice", "answer-results"])
    assert.match(html, new RegExp(`id="${id}" role="status"`));
  assert.match(
    html,
    /id="settings-toggle"[^>]*aria-pressed="false"[^>]*aria-controls="settings"/,
  );
  assert.match(
    html,
    /id="now-toggle"[^>]*aria-controls="now-popover"[^>]*aria-expanded="false"[^>]*aria-haspopup="dialog"/,
  );
  assert.match(
    html,
    /id="now-popover"[^>]*role="dialog"[^>]*tabindex="-1"[^>]*hidden/,
  );
  assert.ok(html.indexOf('id="now-toggle"') < html.indexOf('id="fullscreen"'));
  const connection = html.match(/<span\b[^>]*id="connection"[^>]*>/)?.[0];
  assert.ok(connection);
  assert.match(connection, /role="img"/);
  assert.match(connection, /aria-label="接続しています"/);
  assert.match(connection, /title="接続しています"/);
  assert.doesNotMatch(connection, /tabindex=/i);
  assert.match(html, /<button[^>]*id="settings-workplace"[^>]*>\s*Workplace/);
  assert.match(
    html,
    /<section[^>]*id="workplace-settings"[^>]*>[\s\S]*?id="workplace-controls"/,
  );
  assert.match(html, /id="theme-system" aria-pressed="true"/);
  for (const id of [
    "connection-project",
    "connection-repository",
    "connection-reconnect",
  ])
    assert.match(html, new RegExp(`id="${id}"`));
  const js = read("/app.js", "text/javascript; charset=utf-8");
  assert.match(js, /adoptedStyleSheets/);
  assert.match(js, /AI の記述/);
  assert.match(js, /読んだ内容で確定します/);
  assert.match(js, /activity\.subscribe/);
  assert.match(js, /activity\.changed/);
  assert.doesNotMatch(js, /接続の詳細を開く/);
  assert.match(js, /内容が変わりました。もう一度確認してください/);
  assert.match(js, /資格情報のような文字列を含むため隠しました/);
  assert.doesNotMatch(
    js,
    /(?:createElement|setAttribute)\(["']style["']|\beval\s*\(|\bnew Function\s*\(/,
  );
  const css = read("/app.css", "text/css; charset=utf-8");
  assert.match(css, /\.proposal-text\s*\{[^}]*white-space:\s*pre-wrap/);
  assert.match(css, /\.xterm-helper-textarea\b/);
  const selectedTab = css.match(
    /\.tab\[aria-selected=["']?true["']?\]\s*\{([^}]*)\}/,
  )?.[1];
  assert.ok(selectedTab);
  assert.match(selectedTab, /border-bottom-color:\s*var\(--action\)/);
  assert.doesNotMatch(selectedTab, /(?:font(?:-weight)?|padding[\w-]*):/);
  assert.doesNotMatch(css, /@import\b/i);
  const terminal = css.match(/#terminal\s*\{([^}]*)\}/)?.[1];
  assert.ok(terminal);
  for (const [, padding] of terminal.matchAll(
    /\bpadding(?:-[\w-]+)?:\s*([^;]+)/g,
  )) {
    assert.ok(padding);
    assert.match(padding.trim(), /^0(?:px)?(?:\s+0(?:px)?){0,3}$/);
  }
  assert.match(css, /#conversation-content\s*\{[^}]*padding:\s*8px/);
  for (const selector of [/\.tabbar/, /#conversation\s*>\s*header/])
    assert.match(
      css,
      new RegExp(`${selector.source}\\s*\\{[^}]*min-height:\\s*45px`),
    );
  assert.match(
    css,
    /#settings-back\s*\{[^}]*height:\s*44px[^}]*padding:\s*0 10px/,
  );
});

function setupResizer(savedWidth?: string, overlayMode = false) {
  class ResizerElement extends EventTarget {
    readonly attributes = new Map<string, string>();
    readonly properties = new Map<string, string>();
    readonly dataset: Record<string, string> = {};
    readonly style = {
      setProperty: (name: string, value: string) =>
        this.properties.set(name, value),
      removeProperty: (name: string) => this.properties.delete(name),
    };
    readonly classes = new Set<string>();
    readonly classList = {
      add: (name: string) => this.classes.add(name),
      remove: (name: string) => this.classes.delete(name),
    };
    hidden = false;
    capturedPointer: number | undefined;

    getBoundingClientRect() {
      return { width: 340, right: viewport };
    }

    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
    }

    setPointerCapture(id: number) {
      this.capturedPointer = id;
    }

    hasPointerCapture(id: number) {
      return this.capturedPointer === id;
    }

    releasePointerCapture() {
      this.capturedPointer = undefined;
    }

    asElement() {
      return this as unknown as HTMLElement;
    }
  }

  let viewport = 1001;
  let fits = 0;
  const writes: [string, string][] = [];
  const drawer = new ResizerElement();
  const separator = new ResizerElement();
  const workplace = new ResizerElement();
  const media = Object.assign(new EventTarget(), { matches: overlayMode });
  const controls = createDrawerResizer(
    drawer.asElement(),
    separator.asElement(),
    workplace.asElement(),
    media,
    () => fits++,
    () => ({
      getItem: (key) =>
        key === "workplace-concierge-width" ? (savedWidth ?? null) : null,
      setItem: (key, value) => writes.push([key, value]),
    }),
    () => viewport,
  );

  return {
    drawer,
    separator,
    workplace,
    writes,
    get fits() {
      return fits;
    },
    key(key: string, shiftKey = false) {
      const event = Object.assign(new Event("keydown", { cancelable: true }), {
        key,
        shiftKey,
      });
      separator.dispatchEvent(event);
      return event.defaultPrevented;
    },
    pointer(type: string, props: Partial<PointerEvent> = {}) {
      separator.dispatchEvent(
        Object.assign(
          new Event(type),
          { pointerId: 1, button: 0, isPrimary: true },
          props,
        ),
      );
    },
    resizeViewport(width: number) {
      viewport = width;
      controls.update();
    },
    overlay(matches: boolean) {
      media.matches = matches;
      media.dispatchEvent(new Event("change"));
    },
    check(width: number | undefined, now: number, max = 601) {
      assert.equal(
        drawer.properties.get("--conversation-width"),
        width === undefined ? undefined : `${width}px`,
      );
      assert.equal(separator.attributes.get("aria-valuemin"), "280");
      assert.equal(separator.attributes.get("aria-valuemax"), String(max));
      assert.equal(separator.attributes.get("aria-valuenow"), String(now));
      assert.equal(
        separator.attributes.get("aria-valuetext"),
        `${now} ピクセル`,
      );
    },
  };
}

test("the Concierge separator supports keyboard sizing and persists changed widths", () => {
  const resizer = setupResizer();
  resizer.check(undefined, 340);
  assert.equal(resizer.key("Enter"), false);
  assert.ok(resizer.key("ArrowLeft"));
  resizer.check(356, 356);
  assert.ok(resizer.key("ArrowRight", true));
  resizer.check(292, 292);
  assert.ok(resizer.key("Home"));
  resizer.check(280, 280);
  assert.ok(resizer.key("ArrowRight"));
  assert.ok(resizer.key("End"));
  resizer.check(601, 601);
  resizer.drawer.dataset.collapsed = "true";
  assert.equal(resizer.key("Home"), false);
  resizer.drawer.dataset.collapsed = "false";
  resizer.drawer.hidden = true;
  assert.equal(resizer.key("Home"), false);
  assert.equal(resizer.fits, 4);
  assert.deepEqual(
    resizer.writes,
    ["356", "292", "280", "601"].map((width) => [
      "workplace-concierge-width",
      width,
    ]),
  );
});

test("the Concierge separator restores and clamps saved widths only on desktop", () => {
  for (const invalid of [
    "",
    "0",
    "-1",
    "440px",
    "NaN",
    "Infinity",
    "9007199254740992",
  ])
    setupResizer(invalid).check(undefined, 340);
  setupResizer("200").check(280, 280);
  setupResizer("750").check(601, 601);
  const resizer = setupResizer("550", true);
  resizer.check(undefined, 340);
  assert.equal(resizer.key("End"), false);
  assert.equal(resizer.fits, 0);
  resizer.overlay(false);
  resizer.check(550, 550);
  resizer.resizeViewport(901);
  resizer.check(541, 541, 541);
  resizer.overlay(true);
  resizer.resizeViewport(400);
  resizer.check(undefined, 280, 280);
  resizer.resizeViewport(1001);
  resizer.overlay(false);
  resizer.check(550, 550);
  assert.equal(resizer.fits, 4);
  assert.deepEqual(resizer.writes, []);
});

test("the Concierge separator tracks a captured primary pointer and saves on drag completion", () => {
  const resizer = setupResizer();
  resizer.pointer("pointerdown", { button: 2 });
  resizer.pointer("pointerdown", { isPrimary: false });
  assert.equal(resizer.separator.capturedPointer, undefined);
  resizer.pointer("pointerdown", { clientX: 655 });
  assert.equal(resizer.separator.capturedPointer, 1);
  assert.ok(resizer.workplace.classes.has("drawer-resizing"));
  resizer.pointer("pointermove", { pointerId: 2, clientX: 580 });
  resizer.check(undefined, 340);
  resizer.pointer("pointermove", { clientX: 580 });
  resizer.check(415, 415);
  resizer.pointer("pointermove", { clientX: 990 });
  resizer.check(280, 280);
  assert.deepEqual(resizer.writes, []);
  resizer.pointer("pointerup");
  resizer.pointer("lostpointercapture");
  assert.equal(resizer.separator.capturedPointer, undefined);
  assert.ok(!resizer.workplace.classes.has("drawer-resizing"));

  resizer.pointer("pointerdown", { clientX: 721 });
  resizer.pointer("pointermove", { clientX: 100 });
  resizer.check(601, 601);
  resizer.separator.releasePointerCapture();
  resizer.pointer("lostpointercapture");
  assert.ok(!resizer.workplace.classes.has("drawer-resizing"));
  assert.equal(resizer.fits, 3);
  assert.deepEqual(resizer.writes, [
    ["workplace-concierge-width", "280"],
    ["workplace-concierge-width", "601"],
  ]);

  resizer.pointer("pointerdown", { clientX: 400 });
  resizer.pointer("pointermove", { clientX: 450 });
  resizer.check(551, 551);
  resizer.drawer.dataset.collapsed = "true";
  resizer.resizeViewport(1001);
  assert.equal(resizer.separator.capturedPointer, undefined);
  assert.ok(!resizer.workplace.classes.has("drawer-resizing"));
  resizer.pointer("pointermove", { clientX: 300 });
  assert.equal(resizer.drawer.properties.get("--conversation-width"), "551px");
  assert.deepEqual(resizer.writes.at(-1), ["workplace-concierge-width", "551"]);
});

test("Concierge drawer restores the saved choice only on desktop and persists user actions", () => {
  class DrawerElement extends EventTarget {
    readonly dataset: Record<string, string> = {};
    readonly attributes = new Map<string, string>();
    readonly glyph = { textContent: "" };
    title = "";
    hidden = false;
    inert = false;
    focused = false;
    readonly ownerDocument = { activeElement: null };
    header?: EventTarget;

    querySelector(selector: string) {
      return selector === "header" ? this.header : this.glyph;
    }

    contains(target: DrawerElement | null) {
      return target === this;
    }

    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
    }

    focus() {
      this.focused = true;
    }

    asElement() {
      return this as unknown as HTMLElement;
    }
  }

  const saved = new Map<string, string>();
  const storage = () => ({
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
  function setup(overlayMode: boolean) {
    const drawer = new DrawerElement();
    const content = new DrawerElement();
    const button = new DrawerElement();
    const host = new DrawerElement();
    const backdrop = new DrawerElement();
    const header = (drawer.header = new EventTarget());
    const media = Object.assign(new EventTarget(), { matches: overlayMode });
    let fitted = 0;
    const controls = createConciergeDrawer(
      drawer.asElement(),
      content.asElement(),
      button.asElement(),
      host.asElement(),
      backdrop.asElement(),
      media,
      (collapsed) => {
        if (!collapsed) fitted++;
      },
      storage,
    );
    return {
      click: () => button.dispatchEvent(new Event("click")),
      open: controls.open,
      close: controls.close,
      hide(hidden: boolean) {
        drawer.hidden = hidden;
        controls.updateOverlay();
      },
      escape(target = header) {
        const event = Object.assign(
          new Event("keydown", { cancelable: true }),
          {
            key: "Escape",
          },
        );
        target.dispatchEvent(event);
        return event.defaultPrevented;
      },
      outsideClick: () => backdrop.dispatchEvent(new Event("click")),
      check(collapsed: boolean, expectedFits: number) {
        const label = collapsed ? "Concierge を開く" : "Concierge をたたむ";
        assert.equal(controls.collapsed, collapsed);
        assert.equal(content.hidden, collapsed);
        assert.equal(drawer.dataset.collapsed, String(collapsed));
        assert.equal(
          button.attributes.get("aria-expanded"),
          String(!collapsed),
        );
        assert.equal(button.attributes.get("aria-label"), label);
        assert.equal(button.title, label);
        assert.equal(button.glyph.textContent, collapsed ? "←" : "→");
        assert.equal(fitted, expectedFits);
        const overlayOpen = overlayMode && !collapsed && !drawer.hidden;
        assert.equal(host.inert, overlayOpen);
        assert.equal(backdrop.hidden, !overlayOpen);
      },
      button,
      content,
    };
  }

  setup(true).check(true, 0);
  const desktop = setup(false);
  desktop.check(false, 1);
  desktop.click();
  desktop.check(true, 1);
  assert.ok(desktop.button.focused);
  const reloaded = setup(false);
  reloaded.check(true, 0);
  reloaded.open();
  reloaded.check(false, 1);
  setup(false).check(false, 1);
  const overlay = setup(true);
  overlay.check(true, 0);
  setup(false).check(false, 1);
  overlay.open();
  overlay.check(false, 1);
  overlay.close();
  overlay.check(true, 1);
  setup(false).check(true, 0);
  overlay.click();
  overlay.hide(true);
  overlay.check(false, 2);
  setup(false).check(false, 1);
  overlay.hide(false);
  overlay.check(false, 2);
  assert.equal(overlay.escape(overlay.content), false);
  overlay.check(false, 2);
  assert.equal(overlay.escape(), true);
  overlay.check(true, 2);
  assert.ok(overlay.button.focused);
  setup(false).check(true, 0);
  overlay.open();
  overlay.button.focused = false;
  overlay.outsideClick();
  overlay.check(true, 3);
  assert.ok(overlay.button.focused);
  setup(false).check(true, 0);
  assert.equal(reloaded.escape(), false);
  reloaded.check(false, 1);
});
