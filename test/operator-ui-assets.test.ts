import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { loadWorkplaceAssets } from "../src/operator-ui/assets.ts";
import {
  createConciergeDrawer,
  createDrawerResizer,
} from "../src/operator-ui/web/drawer.ts";

test("the workplace serves self-contained assets under its strict CSP", async () => {
  const assets = await loadWorkplaceAssets();
  assert.deepEqual([...assets.keys()].sort(), [
    "/app.css",
    "/app.js",
    "/icon-180.png",
    "/icon-512.png",
    "/index.html",
    "/manifest.webmanifest",
    "/sw.js",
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
    '<link rel="manifest" href="/manifest.webmanifest" />',
    '<link rel="apple-touch-icon" href="/icon-180.png" />',
    '<link rel="stylesheet" href="/app.css" />',
  ]);
  assert.match(
    html,
    /<meta name="apple-mobile-web-app-capable" content="yes" \/>/,
  );
  assert.match(
    html,
    /<meta name="apple-mobile-web-app-title" content="Workplace" \/>/,
  );
  assert.match(html, /<meta name="theme-color" content="#101317" \/>/);
  assert.match(html, /id="pairing"[^>]*hidden/);
  assert.match(html, /id="settings-notifications"[^>]*>通知/);
  assert.match(html, /id="notification-settings"[^>]*hidden/);
  assert.match(html, /id="concierge-lifecycle-notice"[^>]*hidden/);
  assert.doesNotMatch(html, /<style\b|\s(?:style|on[a-z]+)\s*=/i);
  assert.match(html, /id="host-tabs" role="tablist"/);
  assert.deepEqual(
    [
      ...html.matchAll(
        /<button[^>]*id="tab-([^"]+)"[^>]*role="tab"[^>]*aria-controls="([^"]+)"/g,
      ),
    ].map(([, tab, panel]) => [tab, panel]),
    [
      ["now", "now"],
      ["decisions", "decisions"],
      ["goals", "goals"],
      ["improvements", "improvements"],
    ],
  );
  assert.match(html, /id="tab-now"[^>]*aria-selected="true"/);
  assert.match(html, /id="decisions"[^>]*hidden/);
  assert.doesNotMatch(html, /id="now"[^>]*hidden/);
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
  assert.match(
    html,
    /id="conversation-content">\s*<div>\s*<div id="terminal-notice" role="status"><\/div>\s*<div id="terminal-draft-queue" hidden>/,
  );
  assert.match(
    html,
    /id="terminal-draft-details" hidden>\s*<summary>詳しく<\/summary>/,
  );
  assert.doesNotMatch(html, /id="divider"/);
  for (const id of [
    "terminal-notice",
    "terminal-draft-summary",
    "inbox-notice",
    "answer-results",
  ])
    assert.match(html, new RegExp(`id="${id}" role="status"`));
  assert.match(
    html,
    /id="settings-toggle"[^>]*aria-pressed="false"[^>]*aria-controls="settings"/,
  );
  assert.match(
    html,
    /class="toolbar-actions">[\s\S]*?id="connection"[\s\S]*?id="workplace-stop"[\s\S]*?id="history-search-open"/,
  );
  assert.match(
    html,
    /id="history-search-open"[^>]*aria-controls="decision-history-view"/,
  );
  assert.ok(!html.includes('id="fullscreen"'));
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
  // Browsers have no Node globals; a shared module must not reach for them.
  assert.doesNotMatch(js, /(?<![\w$.])(?:Buffer|process)\s*\./);
  assert.match(js, /adoptedStyleSheets/);
  assert.match(js, /AI の記述/);
  assert.match(js, /読んだ内容で確定します/);
  assert.match(js, /activity\.subscribe/);
  assert.match(js, /activity\.changed/);
  assert.match(js, /concierge\.restart/);
  assert.match(js, /ホストからの通知を Concierge に送りました/);
  assert.match(js, /Concierge の VM を入れ替えました（会話は継続）/);
  assert.match(js, /agent-bootstrap の main が更新されています/);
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
  const narrowWorkplace = css.match(
    /@container\s+workplace\s*\(width\s*<=\s*520px\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/,
  );
  assert.ok(narrowWorkplace?.[1]);
  assert.match(
    narrowWorkplace[1],
    /\.workplace-row\s*\{[^}]*grid-template-columns:\s*16px\s+var\(--workplace-ref-width\)\s*minmax\(0,\s*1fr\)/,
  );
  assert.match(
    css,
    /\.workplace-row\s*\{[^}]*grid-template-columns:\s*16px\s+minmax\(0,\s*10ch\)\s*var\(--workplace-ref-width\)\s*minmax\(0,\s*1fr\)/,
  );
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
  assert.match(
    css,
    /#conversation-content\s*\{[^}]*padding:\s*var\(--space-group\)/,
  );
  const mobileDrawer = css.match(
    /@media\s*\(max-width:\s*840px\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/,
  );
  assert.ok(mobileDrawer?.[1]);
  const desktopDrawer = css.replace(mobileDrawer[0], "");
  assert.match(
    desktopDrawer,
    /#workplace\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*auto\s*[;}]/,
  );
  assert.doesNotMatch(
    desktopDrawer,
    /#conversation(?::not\(\[data-collapsed=["']?true["']?\]\))?\s*\{[^}]*position:\s*absolute/,
  );
  assert.match(
    mobileDrawer[1],
    /#workplace\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*var\(--conversation-rail\)\s*[;}]/,
  );
  assert.match(mobileDrawer[1], /#conversation\s*\{[^}]*position:\s*absolute/);
  for (const selector of [/\.tabbar/, /#conversation\s*>\s*header/])
    assert.match(
      css,
      new RegExp(`${selector.source}\\s*\\{[^}]*min-height:\\s*45px`),
    );
  const settingsBack = css.match(/#settings-back\s*\{([^}]*)\}/)?.[1];
  assert.ok(settingsBack);
  assert.match(settingsBack, /\bheight:\s*44px\b/);
  assert.match(settingsBack, /\bpadding:\s*0 var\(--space-group\)(?:;|$)/);
});

test("decision evidence shifts into a bottom sheet at the Workplace width", async () => {
  const css = await readFile(
    new URL("../src/operator-ui/web/app.css", import.meta.url),
    "utf8",
  );
  assert.match(css, /#host\s*\{[^}]*container: workplace \/ inline-size/);
  assert.match(css, /\.decision-evidence\s*\{[^}]*grid-area: 1 \/ 2 \/ 3/);
  assert.match(
    css,
    /@container workplace \(width <= 700px\)\s*\{[^]*?\.decision-evidence\s*\{[^}]*grid-area: 3 \/ 1/,
  );
});

test("Workplace CSS uses the design tokens and their documented exceptions", async () => {
  const css = await readFile(
    new URL("../src/operator-ui/web/app.css", import.meta.url),
    "utf8",
  );
  // Read declaration blocks, including rules inside media queries. Check the
  // source so the imported xterm stylesheet is outside the token contract.
  const rules = [
    ...css
      .replace(/\/\*[\s\S]*?\*\/|@import[^;]*;/g, "")
      .matchAll(/([^{}]+)\{([^{}]*)\}/g),
  ].map(([, selector, body]) => ({
    selector: selector!.trim(),
    declarations: [
      ...body!.matchAll(/(?:^|(?<=;))\s*([\w-]+):\s*([^;]+)/g),
    ].map(
      ([, property, value]) =>
        [property!, value!.trim().replace(/\s+/g, " ")] as const,
    ),
  }));
  const tokens = {
    "--space-hairline": "2px",
    "--space-part": "4px",
    "--space-group": "8px",
    "--space-inline": "12px",
    "--space-card": "16px",
    "--space-section": "32px",
    "--type-screen": "600 20px/1.4 var(--font)",
    "--type-heading": "600 16px/1.4 var(--font)",
    "--type-body": "400 14px/1.6 var(--font)",
    "--type-body-strong": "600 14px/1.5 var(--font)",
    "--type-meta": "400 12px/1.5 var(--font)",
    "--type-meta-strong": "600 12px/1.5 var(--font)",
    "--type-code": "400 12px/1.5 var(--mono)",
    "--radius-part": "4px",
    "--radius-control": "8px",
    "--radius-sheet": "12px",
    "--radius-round": "999px",
    "--size-row": "56px",
    "--size-primary-button": "120px",
  };
  const root = rules[0];
  assert.equal(root?.selector, ":root");
  assert.deepEqual(
    Object.fromEntries(
      root.declarations.filter(([property]) =>
        /^--(?:space|type|radius|size)-/.test(property),
      ),
    ),
    tokens,
  );
  assert.doesNotMatch(
    css,
    /--work-(?:space-|card-padding\b|row-height\b|primary-width\b)/,
  );

  const reference = (kind: string) =>
    String.raw`var\((?:${Object.keys(tokens)
      .filter((token) => token.startsWith(`--${kind}-`))
      .join("|")})\)`;
  const spacing = reference("space");
  const radius = reference("radius");
  const dimension = (token: string) => {
    const calc = String.raw`calc\((?:-1 \* )?${token}(?: [+-] ${token})*\)`;
    const part = `(?:0|auto|inherit|50%|${token}|${calc})`;
    return new RegExp(String.raw`^${part}(?:\s+${part}){0,3}$`);
  };
  const spacingValue = dimension(spacing);
  const radiusValue = dimension(radius);
  const fontValue = new RegExp(`^(?:inherit|${reference("type")})$`);

  // See 例外 in docs/operator-ui/design-system.md.
  const exceptions = new Set([
    ".record-event .record-time { padding-top: 1px }",
    ".pairing-code { font: 600 24px/1.4 var(--mono) }",
    "#pairing input { font: 400 16px/1.4 var(--font) }",
    ".rail-pip { line-height: 16px }",
  ]);
  for (const { selector, declarations } of rules) {
    for (const [property, value] of declarations) {
      const declaration = `${selector} { ${property}: ${value} }`;
      if (exceptions.delete(declaration)) continue;
      if (
        /^(?:(?:padding|margin)(?:-[\w-]+)?|(?:row-|column-)?gap)$/.test(
          property,
        )
      )
        assert.match(value, spacingValue, declaration);
      if (/^border(?:-[\w-]+)?-radius$/.test(property))
        assert.match(value, radiusValue, declaration);
      if (
        property === "font" ||
        property === "font-size" ||
        property === "font-weight"
      )
        assert.match(
          value,
          property === "font" ? fontValue : /^inherit$/,
          declaration,
        );
      if (property === "line-height")
        assert.doesNotMatch(value, /px\b/, declaration);
      if (!(selector.startsWith(":root") && property.startsWith("--")))
        assert.doesNotMatch(value, /#[\da-f]{3,8}\b|\brgba?\(/i, declaration);
    }
  }
  assert.deepEqual([...exceptions], [], "documented exceptions still in use");
});

test("Concierge uses readable terminal colors from both Workplace themes", async () => {
  const css = await readFile(
    new URL("../src/operator-ui/web/app.css", import.meta.url),
    "utf8",
  );
  const main = await readFile(
    new URL("../src/operator-ui/web/main.ts", import.meta.url),
    "utf8",
  );
  assert.match(css, /#conversation-content \{[^}]+background: var\(--bg\)/);
  assert.match(
    css,
    /#terminal-notice:not\(:empty\) \{[^}]+color: var\(--text-2\)/,
  );
  assert.match(
    main,
    /function applyTheme\(\)[\s\S]+getComputedStyle\(terminal\)[\s\S]+term\.options\.theme/,
  );
  const theme = /term\.options\.theme = \{([^}]+)\}/.exec(main)?.[1] ?? "";
  const palette = Object.fromEntries(
    [...theme.matchAll(/(\w+): color\("(--[\w-]+)"\)/g)].map(
      ([, name, token]) => [name!, token!],
    ),
  );
  assert.equal(palette.background, "--bg");
  assert.equal(palette.foreground, "--text");
  assert.equal(Object.keys(palette).length, 20);

  function luminance(hex: string) {
    const [r, g, b] = hex.match(/../g)!.map((component) => {
      const value = parseInt(component, 16) / 255;
      return value <= 0.04045
        ? value / 12.92
        : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  }
  for (const scheme of ["dark", "light"]) {
    const declarations = css.split(`:root.${scheme}`)[1]!.split("}")[0]!;
    const colors = Object.fromEntries(
      [...declarations.matchAll(/(--[\w-]+): #([\da-f]{6});/g)].map(
        ([, token, hex]) => [token!, luminance(hex!)],
      ),
    );
    const background = colors[palette.background]!;
    for (const [name, token] of Object.entries(palette)) {
      if (name === "background" || name === "cursorAccent") continue;
      const foreground = colors[token]!;
      const contrast =
        (Math.max(background, foreground) + 0.05) /
        (Math.min(background, foreground) + 0.05);
      assert.ok(contrast >= 4.5, `${scheme} ${name} (${token}): ${contrast}`);
    }
  }
});

test("the Home Screen manifest, icons, and service worker are self-contained", async () => {
  const assets = await loadWorkplaceAssets();
  const manifest = assets.get("/manifest.webmanifest");
  assert.ok(manifest);
  assert.equal(manifest.contentType, "application/manifest+json");
  const decoder = new TextDecoder();
  const sizes = [180, 512];
  assert.deepEqual(JSON.parse(decoder.decode(manifest.body)), {
    name: "Workplace",
    short_name: "Workplace",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#101317",
    theme_color: "#101317",
    icons: sizes.map((size) => ({
      src: `/icon-${size}.png`,
      sizes: `${size}x${size}`,
      type: "image/png",
    })),
  });
  for (const size of sizes) {
    const icon = assets.get(`/icon-${size}.png`);
    assert.ok(icon);
    assert.equal(icon.contentType, "image/png");
    const png = Buffer.from(icon.body);
    assert.deepEqual(
      [...png.subarray(0, 8)],
      [137, 80, 78, 71, 13, 10, 26, 10],
    );
    assert.equal(png.readUInt32BE(8), 13);
    assert.equal(png.toString("ascii", 12, 16), "IHDR");
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
  }
  const worker = assets.get("/sw.js");
  assert.ok(worker);
  assert.equal(worker.contentType, "text/javascript; charset=utf-8");
  const script = decoder.decode(worker.body);
  for (const event of ["install", "activate", "push", "notificationclick"])
    assert.match(
      script,
      new RegExp(String.raw`addEventListener\(["']${event}["']`),
    );
  assert.match(script, /showNotification/);
  assert.doesNotMatch(script, /https?:|["']fetch["']|\.onfetch\b|\bcaches\b/);
});

test("the worker shows malformed pushes and routes notification clicks", async () => {
  const worker = (await loadWorkplaceAssets()).get("/sw.js");
  assert.ok(worker);
  const listeners = new Map<string, (event: object) => void>();
  const calls: unknown[] = [];
  const origin = "https://workplace.example";
  const client = {
    url: origin + "/",
    async focus() {
      calls.push("focus");
      return client;
    },
    postMessage(message: unknown) {
      calls.push(message);
    },
  };
  let windows = [{ ...client, url: "https://other.example/" }, client];
  runInNewContext(new TextDecoder().decode(worker.body), {
    URL,
    location: { origin },
    addEventListener: (type: string, listener: (event: object) => void) =>
      listeners.set(type, listener),
    registration: {
      async showNotification(title: string, options: unknown) {
        calls.push({ title, options });
      },
    },
    clients: {
      async matchAll() {
        return windows;
      },
      async openWindow(url: string) {
        calls.push(url);
      },
    },
  });

  async function emit(type: string, event: object) {
    const listener = listeners.get(type);
    assert.ok(listener);
    let completion: Promise<unknown> | undefined;
    listener({
      ...event,
      waitUntil(work: Promise<unknown>) {
        completion = work;
      },
    });
    assert.ok(completion);
    await completion;
  }

  await emit("push", {
    data: {
      json() {
        throw new SyntaxError();
      },
    },
  });
  await emit("push", {
    data: { json: () => ({ v: 1, k: "auth-renewal", n: 1, t: "decisions" }) },
  });
  const click = (view: string) =>
    emit("notificationclick", {
      notification: { data: { view }, close: () => calls.push("close") },
    });
  await click("problems");
  windows = [windows[0]!];
  await click("//other.example");
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    {
      title: "Workplace",
      options: {
        body: "Workplace に新しい知らせがあります",
        tag: "workplace",
        data: { view: "goals" },
        renotify: true,
      },
    },
    {
      title: "Workplace",
      options: {
        body: "そろそろ認証をやり直してください",
        tag: "auth-renewal",
        data: { view: "decisions" },
        renotify: true,
      },
    },
    "close",
    "focus",
    { type: "workplace-open", view: "problems" },
    "close",
    "/?view=goals",
  ]);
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
    check(width: number | undefined, now: number, max = 441) {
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
  resizer.check(441, 441);
  resizer.drawer.dataset.collapsed = "true";
  assert.equal(resizer.key("Home"), false);
  resizer.drawer.dataset.collapsed = "false";
  resizer.drawer.hidden = true;
  assert.equal(resizer.key("Home"), false);
  assert.equal(resizer.fits, 4);
  assert.deepEqual(
    resizer.writes,
    ["356", "292", "280", "441"].map((width) => [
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
  // Side by side, the drawer leaves the main column at least 560px.
  setupResizer("750").check(441, 441);
  const wide = setupResizer("900");
  wide.check(441, 441);
  wide.resizeViewport(1600);
  wide.check(900, 900, 960);
  wide.resizeViewport(841);
  wide.check(281, 281, 281);
  assert.deepEqual(wide.writes, []);
  const resizer = setupResizer("550", true);
  resizer.check(undefined, 340, 601);
  assert.equal(resizer.key("End"), false);
  assert.equal(resizer.fits, 0);
  resizer.overlay(false);
  resizer.check(441, 441);
  resizer.resizeViewport(901);
  resizer.check(341, 341, 341);
  resizer.overlay(true);
  resizer.resizeViewport(400);
  resizer.check(undefined, 280, 280);
  resizer.resizeViewport(1001);
  resizer.overlay(false);
  resizer.check(441, 441);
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
  resizer.check(441, 441);
  resizer.separator.releasePointerCapture();
  resizer.pointer("lostpointercapture");
  assert.ok(!resizer.workplace.classes.has("drawer-resizing"));
  assert.equal(resizer.fits, 3);
  assert.deepEqual(resizer.writes, [
    ["workplace-concierge-width", "280"],
    ["workplace-concierge-width", "441"],
  ]);

  resizer.pointer("pointerdown", { clientX: 400 });
  resizer.pointer("pointermove", { clientX: 450 });
  resizer.check(391, 391);
  resizer.drawer.dataset.collapsed = "true";
  resizer.resizeViewport(1001);
  assert.equal(resizer.separator.capturedPointer, undefined);
  assert.ok(!resizer.workplace.classes.has("drawer-resizing"));
  resizer.pointer("pointermove", { clientX: 300 });
  assert.equal(resizer.drawer.properties.get("--conversation-width"), "391px");
  assert.deepEqual(resizer.writes.at(-1), ["workplace-concierge-width", "391"]);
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

test("the closed Concierge rail counts new notices and output until opened", () => {
  class Node extends EventTarget {
    readonly dataset: Record<string, string> = {};
    readonly attributes = new Map<string, string>();
    title = "";
    hidden = false;
    inert = false;
    textContent = "";
    readonly ownerDocument = { activeElement: null };
    readonly parts = new Map<string, Node>();
    querySelector(selector: string) {
      return this.parts.get(selector) ?? null;
    }
    contains() {
      return false;
    }
    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
    }
    focus() {}
  }
  const [drawer, content, toggle, host, backdrop] = Array.from(
    { length: 5 },
    () => new Node(),
  ) as Node[];
  const glyph = new Node();
  const pip = new Node();
  toggle!.parts.set(".drawer-glyph", glyph);
  toggle!.parts.set(".rail-pip", pip);
  const saved = new Map([["workplace-concierge-collapsed", "true"]]);
  const controls = createConciergeDrawer(
    drawer as unknown as HTMLElement,
    content as unknown as HTMLElement,
    toggle as unknown as HTMLElement,
    host as unknown as HTMLElement,
    backdrop as unknown as HTMLElement,
    Object.assign(new EventTarget(), { matches: false }),
    () => {},
    () => ({
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
    }),
  );
  assert.equal(controls.collapsed, true);
  assert.equal(pip.hidden, true);
  controls.notice("output");
  controls.notice("output");
  controls.notice("notice");
  assert.equal(pip.hidden, false);
  assert.equal(pip.textContent, "2");
  assert.equal(
    toggle!.attributes.get("aria-label"),
    "Concierge を開く（新しい知らせ 2 件）",
  );
  controls.open();
  assert.equal(pip.hidden, true);
  assert.equal(toggle!.attributes.get("aria-label"), "Concierge をたたむ");
  controls.notice("notice");
  assert.equal(pip.hidden, true);
  controls.close();
  assert.equal(pip.hidden, true);
  assert.equal(toggle!.attributes.get("aria-label"), "Concierge を開く");
});
