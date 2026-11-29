import assert from "node:assert/strict";
import { test } from "node:test";
import { loadWorkplaceAssets } from "../src/operator-ui/assets.ts";
import { createConciergeDrawer } from "../src/operator-ui/web/drawer.ts";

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
  assert.match(js, /内容が変わりました。もう一度確認してください/);
  assert.match(js, /資格情報のような文字列を含むため隠しました/);
  assert.doesNotMatch(
    js,
    /(?:createElement|setAttribute)\(["']style["']|\beval\s*\(|\bnew Function\s*\(/,
  );
  const css = read("/app.css", "text/css; charset=utf-8");
  assert.match(css, /\.proposal-text\s*\{[^}]*white-space:\s*pre-wrap/);
  assert.match(css, /\.xterm-helper-textarea\b/);
  assert.doesNotMatch(css, /@import\b/i);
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
