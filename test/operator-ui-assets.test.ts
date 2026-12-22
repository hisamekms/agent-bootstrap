import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { loadWorkplaceAssets } from "../src/operator-ui/assets.ts";
import { createConciergeWindow } from "../src/operator-ui/web/concierge-window.ts";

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
  assert.doesNotMatch(html, /id="host-tabs"|role="tab(?:list|panel)?"/);
  assert.match(html, /id="home"[^>]*aria-label="ホーム"[^>]*>/);
  assert.match(
    html,
    /<p id="home-decision-change" class="meta" role="status"><\/p>/,
  );
  assert.match(
    html,
    /id="screen-navigation" hidden>\s*<button[^>]*id="screen-back"[^>]*>← 戻る/,
  );
  assert.match(
    html,
    /id="decision-queue"[\s\S]*id="home-goals-heading"[\s\S]*id="home-problems"/,
  );
  assert.ok(html.indexOf('id="host"') < html.indexOf('id="conversation"'));
  assert.doesNotMatch(html, /id="drawer-(?:backdrop|resizer|toggle)"/);
  assert.match(
    html,
    /<button\s+type="button"[^>]*id="concierge-fab"[^>]*aria-label="Concierge を開く"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"[^>]*aria-controls="conversation"[^>]*>\s*<svg[^]*?id="concierge-pip"[^>]*hidden/,
  );
  assert.match(
    html,
    /<section\s+id="conversation"\s+role="dialog"\s+aria-labelledby="concierge-title"\s+hidden\s*>\s*<header>\s*<h2 id="concierge-title">Concierge<\/h2>\s*<button[^>]*id="concierge-close"[^>]*>\s*閉じる/,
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
  const header = html.match(
    /class="workplace-header">([\s\S]*?)<div class="screen-navigation"/,
  )?.[1];
  assert.ok(header);
  assert.match(
    header,
    /class="workplace-name">Workplace<\/span>[\s\S]*?id="connection"[\s\S]*?id="connection-label"[\s\S]*?class="toolbar-actions">[\s\S]*?id="history-search-open"[\s\S]*?id="workplace-more"/,
  );
  assert.doesNotMatch(header, /settings-toggle|stop-button/);
  assert.match(
    header,
    /id="history-search-open"[^>]*aria-label="履歴を検索"[^>]*aria-controls="decision-history-view"[^>]*>\s*<svg/,
  );
  assert.match(
    header,
    /id="workplace-more"[^>]*aria-haspopup="menu"[^>]*aria-expanded="false"[^>]*aria-controls="workplace-menu"/,
  );
  const menu = header.match(
    /id="workplace-menu"[^>]*role="menu"[^>]*hidden\s*>([\s\S]*?)<\/div>\s*<div id="workplace-stop"/,
  )?.[1];
  assert.ok(menu);
  assert.doesNotMatch(header, /id="workplace-menu"[^>]*tabindex=/);
  assert.deepEqual(
    Array.from(
      menu.matchAll(/role="menuitem"[^>]*>\s*([^<]+?)\s*</g),
      ([, label]) => label,
    ),
    [
      "すべての Goal",
      "改善と修理の記録",
      "最近の動き",
      "設定",
      "Workplace を全停止…",
    ],
  );
  assert.match(
    menu,
    /<hr\s*\/?>\s*<button[^>]*id="workplace-stop-open"[^>]*aria-describedby="workplace-stop-description"[^>]*aria-disabled="true"[^>]*>\s*Workplace を全停止…\s*<span id="workplace-stop-description"\s*>\s*ホストに接続されていません。\s*<\/span\s*>\s*<\/button>/,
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
    /<section[^>]*id="workplace-settings"[^>]*>[\s\S]*?id="workplace-controls"[\s\S]*?id="workplace-settings-stop"/,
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
  assert.match(
    css,
    /\.workplace-header\s*>\s*\.toolbar-actions\s*\{[^}]*margin-inline-start:\s*auto/,
  );
  assert.match(header, /id="workplace-stop"\s+class="workplace-stop"/);
  assert.match(
    css,
    /\.workplace-stop,\s*\.workplace-stop\s*>\s*\.stack\s*\{[^}]*display:\s*contents/,
  );
  assert.match(css, /\.workplace-header\s*\{[^}]*position:\s*relative/);
  assert.match(
    css,
    /\.workplace-stop \.confirm,\s*\.workplace-stop [^{]+\{[^}]*position:\s*absolute/,
  );
  assert.match(css, /\.proposal-text\s*\{[^}]*white-space:\s*pre-wrap/);
  assert.match(
    css,
    /#terminal \.xterm-helper-textarea\s*\{[^}]*font:\s*var\(--type-heading\)/,
  );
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
  assert.match(
    css,
    /@media\s*\((?:min-width:\s*840\.001px|width\s*>\s*840px)\)\s*\{[^{}]*#home-layout[^{}]*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*minmax\(0,\s*1fr\)/,
  );
  assert.match(css, /#host\s*>\s*\.content,\s*#home\s*\{[^}]*grid-row:\s*4/);
  assert.match(
    css,
    /#home-goal-rows\s*\{[^}]*container:\s*home-goals\s*\/\s*inline-size/,
  );
  assert.match(
    css,
    /@container home-goals[^{]*\{(?:[^{}]|\{[^}]*\})*?\.home-goal-name\s*\{[^}]*grid-area:\s*2\s*\/\s*1\s*\/\s*3\s*\/\s*-1/,
  );
  assert.match(
    css,
    /\.home-problem-band\s*\{[^}]*background:\s*var\(--danger-soft\);[^}]*color:\s*var\(--danger\)/,
  );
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
  assert.doesNotMatch(css, /--conversation-(?:rail|width)|drawer-resizer/);
  assert.match(
    css,
    /#concierge-fab\s*\{[^}]*position:\s*fixed[^}]*inline-size:\s*var\(--size-concierge-fab\)[^}]*block-size:\s*var\(--size-concierge-fab\)[^}]*border-radius:\s*50%/,
  );
  const desktopWindow = css.match(/#conversation\s*\{([^}]*)\}/)?.[1];
  assert.ok(desktopWindow);
  for (const declaration of [
    /position:\s*fixed/,
    /inline-size:\s*420px/,
    /block-size:\s*560px/,
  ])
    assert.match(desktopWindow, declaration);
  const mobileWindow = css.match(
    /@media\s*\(max-width:\s*840px\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/,
  )?.[1];
  assert.ok(mobileWindow);
  const mobileConversation = mobileWindow.match(
    /#conversation\s*\{([^}]*)\}/,
  )?.[1];
  assert.ok(mobileConversation);
  for (const declaration of [
    /inset:\s*var\(--concierge-top,\s*0\)\s*0 0 var\(--concierge-left,\s*0\)/,
    /inline-size:\s*var\(--concierge-width,\s*auto\)/,
    /block-size:\s*var\(--concierge-height,\s*auto\)/,
  ])
    assert.match(mobileConversation, declaration);
  assert.match(
    mobileWindow,
    /#conversation-content\s*>\s*:first-child\s*\{[^}]*overflow:\s*auto/,
  );
  assert.match(
    mobileWindow,
    /#terminal-notice:not\(:empty\)\s*\{[^}]*margin:\s*0 0 var\(--space-group\)/,
  );
  assert.match(
    css,
    /\.content\s*\{[^}]*[;\s]padding-block-end:\s*var\(--space-fab-clearance\)/,
  );
  // The Goal detail view removes the outer content padding.
  assert.match(
    css,
    /(?:^|[{}])\.goal-detail\s*\{[^}]*[;\s]padding:\s*var\(--space-card\)\s*var\(--space-card\)\s*var\(--space-fab-clearance\)(?:;|})/,
  );
  assert.match(css, /#conversation\s*>\s*header\s*\{[^}]*min-height:\s*45px/);
  assert.match(css, /#screen-back\s*\{[^}]*min-height:\s*44px/);
});

test("the Workplace menu is painted above a pending stop confirmation", async () => {
  const css = await readFile(
    new URL("../src/operator-ui/web/app.css", import.meta.url),
    "utf8",
  );
  assert.match(
    css,
    /#workplace-menu\s*\{[^}]*\bz-index:\s*var\(--layer-workplace-menu\)/,
  );
  assert.match(
    css,
    /\.workplace-stop \.confirm,[^{]*\{[^}]*\bz-index:\s*var\(--layer-confirm\)/,
  );
  const menuLayer = css.match(/--layer-workplace-menu:\s*(\d+);/)?.[1];
  const stopLayer = css.match(/--layer-confirm:\s*(\d+);/)?.[1];
  assert.ok(Number(menuLayer) > Number(stopLayer));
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

test("the home decision change status reserves one line with or without text", async () => {
  const css = await readFile(
    new URL("../src/operator-ui/web/app.css", import.meta.url),
    "utf8",
  );
  const rule = css.match(/#home-decision-change\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(rule, /min-height:\s*1lh/);
  assert.match(rule, /white-space:\s*nowrap/);
  assert.match(rule, /text-overflow:\s*ellipsis/);
  assert.doesNotMatch(css, /#home-decision-change:empty/);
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
        [
          property!,
          value!
            .trim()
            .replace(/\s+/g, " ")
            .replace(/\(\s+/g, "(")
            .replace(/\s+\)/g, ")"),
        ] as const,
    ),
  }));
  const tokens = {
    "--space-hairline": "2px",
    "--space-part": "4px",
    "--space-group": "8px",
    "--space-inline": "12px",
    "--space-card": "16px",
    "--space-section": "32px",
    "--space-fab-clearance":
      "calc(var(--size-concierge-fab) + 2 * var(--space-card))",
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
    "--size-concierge-fab": "56px",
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

test("the home and Concierge use readable colors in both Workplace themes", async () => {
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
    for (const [foreground, background, minimum] of [
      ["--danger", "--danger-soft", 4.5],
      ["--done", "--neutral-soft", 3],
    ] as const) {
      const light = Math.max(colors[foreground]!, colors[background]!);
      const dark = Math.min(colors[foreground]!, colors[background]!);
      assert.ok(
        (light + 0.05) / (dark + 0.05) >= minimum,
        `${scheme} ${foreground} on ${background}`,
      );
    }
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
    navigator: {
      async setAppBadge(count: number) {
        calls.push(count);
      },
      async clearAppBadge() {
        calls.push("clear-badge");
      },
    },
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
  await emit("push", {
    data: {
      json: () => ({ v: 1, k: "decision", n: 2, t: "decisions", b: 2, h: 5 }),
    },
  });
  await emit("push", {
    data: { json: () => ({ v: 1, k: "failure", n: 1, t: "problems", b: 0 }) },
  });
  const click = (view: string) =>
    emit("notificationclick", {
      notification: { data: { view }, close: () => calls.push("close") },
    });
  await click("decisions");
  await click("delegation");
  windows = [windows[0]!];
  await click("delegation");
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
    {
      title: "判断待ち 2 件（いちばん古いもの 5 時間）",
      options: {
        body: "",
        tag: "decision-digest",
        data: { view: "decisions" },
        renotify: true,
      },
    },
    2,
    {
      title: "Workplace",
      options: {
        body: "新たに失敗した Task が 1 件あります",
        tag: "failure",
        data: { view: "problems" },
        renotify: true,
      },
    },
    "clear-badge",
    "close",
    "focus",
    { type: "workplace-open", view: "decisions" },
    "close",
    "focus",
    { type: "workplace-open", view: "delegation" },
    "close",
    "/?view=delegation",
    "close",
    "/?view=goals",
  ]);
});

function setupConcierge(narrow = false) {
  const viewport = Object.assign(new EventTarget(), {
    scale: 1,
    width: 390,
    height: 844,
    offsetLeft: 0,
    offsetTop: 0,
  });
  const ownerDocument = Object.assign(new EventTarget(), {
    activeElement: null as ConciergeElement | null,
    defaultView: Object.assign(new EventTarget(), { visualViewport: viewport }),
  });

  class ConciergeElement extends EventTarget {
    readonly ownerDocument = ownerDocument;
    readonly attributes = new Map<string, string>();
    hidden = false;
    inert = false;
    title = "";
    parentElement: ConciergeElement | null = null;
    children: ConciergeElement[] = [];
    readonly style = {
      setProperty: (name: string, value: string) =>
        this.styles.set(name, value),
    };
    readonly styles = new Map<string, string>();
    readonly tag: string;

    constructor(tag = "") {
      super();
      this.tag = tag;
    }

    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
    }

    focus() {
      assert.equal(this.hidden, false);
      ownerDocument.activeElement = this;
    }

    contains(target: ConciergeElement | null): boolean {
      return (
        this === target || this.children.some((child) => child.contains(target))
      );
    }

    append(...children: ConciergeElement[]) {
      for (const child of children) child.parentElement = this;
      this.children.push(...children);
    }

    click() {
      this.dispatchEvent(new Event("click"));
    }

    asElement() {
      return this as unknown as HTMLElement;
    }
  }

  const conversation = new ConciergeElement();
  const fab = new ConciergeElement();
  const close = new ConciergeElement();
  const pip = new ConciergeElement();
  const host = new ConciergeElement();
  const input = new ConciergeElement("textarea");
  const menu = new ConciergeElement("button");
  const field = new ConciergeElement("input");
  const header = new ConciergeElement("header");
  header.append(close);
  conversation.append(header, input);
  host.append(menu, field);
  conversation.hidden = pip.hidden = true;
  fab.setAttribute("aria-expanded", "false");
  const media = Object.assign(new EventTarget(), { matches: narrow });
  let fits = 0;
  const controls = createConciergeWindow(
    conversation.asElement(),
    fab.asElement(),
    close.asElement(),
    pip.asElement(),
    host.asElement(),
    media,
    () => {
      assert.equal(conversation.hidden, false);
      fits++;
    },
    () => input.focus(),
  );
  return {
    controls,
    conversation,
    fab,
    close,
    pip,
    host,
    input,
    menu,
    field,
    ownerDocument,
    viewport,
    get fits() {
      return fits;
    },
    resize(narrow: boolean) {
      media.matches = narrow;
      media.dispatchEvent(new Event("change"));
    },
    escape({ isComposing = false, keyCode = 27 } = {}) {
      let stopped = false;
      const event = Object.assign(
        new Event("keydown", { bubbles: true, cancelable: true }),
        {
          key: "Escape",
          isComposing,
          keyCode,
          stopPropagation() {
            stopped = true;
          },
        },
      );
      // EventTarget has no DOM ancestry. Follow the keyboard event's path.
      const target = ownerDocument.activeElement;
      if (conversation.contains(target)) conversation.dispatchEvent(event);
      if (!stopped) target?.dispatchEvent(event);
      if (!stopped) ownerDocument.dispatchEvent(event);
      if (!stopped) ownerDocument.defaultView.dispatchEvent(event);
      return event.defaultPrevented;
    },
  };
}

test("the Concierge FAB opens a non-modal window and closing it returns focus", () => {
  const ui = setupConcierge();
  assert.equal(ui.conversation.hidden, true);
  assert.equal(ui.fab.hidden, false);
  assert.equal(ui.escape(), false);
  ui.fab.click();
  assert.equal(ui.fab.hidden, true);
  assert.equal(ui.fab.attributes.get("aria-expanded"), "true");
  assert.equal(ui.fits, 1);
  assert.equal(ui.ownerDocument.activeElement, ui.input);
  assert.equal(ui.host.inert, false);
  assert.equal(ui.conversation.attributes.get("aria-modal"), "false");
  ui.close.click();
  assert.equal(ui.conversation.hidden, true);
  assert.equal(ui.fab.hidden, false);
  assert.equal(ui.fab.attributes.get("aria-expanded"), "false");
  assert.equal(ui.ownerDocument.activeElement, ui.fab);

  ui.fab.click();
  assert.equal(ui.fits, 2);
  assert.equal(ui.ownerDocument.activeElement, ui.input);
  let terminalKeys = 0;
  ui.input.addEventListener("keydown", () => terminalKeys++);
  assert.equal(ui.escape(), false);
  assert.equal(terminalKeys, 1);
  assert.equal(ui.conversation.hidden, false);
  assert.equal(ui.ownerDocument.activeElement, ui.input);

  ui.close.focus();
  assert.equal(ui.escape({ isComposing: true }), false);
  assert.equal(ui.escape({ keyCode: 229 }), false);
  assert.equal(ui.conversation.hidden, false);
  assert.equal(ui.escape(), true);
  assert.equal(terminalKeys, 1);
  assert.equal(ui.conversation.hidden, true);
  assert.equal(ui.ownerDocument.activeElement, ui.fab);
});

test("opening an already visible Concierge focuses input only at wide widths", () => {
  for (const narrow of [false, true]) {
    const ui = setupConcierge(narrow);
    ui.controls.open();
    ui.close.focus();
    ui.controls.open();
    assert.equal(ui.ownerDocument.activeElement, narrow ? ui.close : ui.input);
    assert.equal(ui.fits, 1);
  }
});

test("full-screen Concierge makes the main content inert only while open", () => {
  const ui = setupConcierge(true);
  assert.equal(ui.host.inert, false);
  ui.fab.click();
  assert.equal(ui.host.inert, true);
  assert.equal(ui.conversation.attributes.get("aria-modal"), "true");
  assert.equal(ui.ownerDocument.activeElement, ui.close);

  ui.resize(false);
  assert.equal(ui.host.inert, false);
  ui.host.focus();
  ui.resize(true);
  assert.equal(ui.host.inert, true);
  assert.equal(ui.ownerDocument.activeElement, ui.close);
  assert.equal(ui.escape(), true);
  assert.equal(ui.host.inert, false);
  assert.equal(ui.ownerDocument.activeElement, ui.fab);
});

test("the Concierge uses the visible mobile viewport as the keyboard opens and pans", () => {
  const ui = setupConcierge(true);
  ui.fab.click();
  assert.equal(ui.ownerDocument.activeElement, ui.close);
  const { styles } = ui.conversation;
  assert.equal(styles.get("--concierge-height"), "844px");
  assert.equal(styles.get("--concierge-width"), "390px");
  assert.equal(styles.get("--concierge-top"), "0px");
  assert.equal(styles.get("--concierge-left"), "0px");

  ui.input.focus();
  ui.viewport.scale = 1.005;
  ui.viewport.height = 480;
  ui.viewport.dispatchEvent(new Event("resize"));
  assert.equal(styles.get("--concierge-height"), "480px");
  assert.equal(ui.ownerDocument.activeElement, ui.input);
  ui.viewport.offsetTop = 112;
  ui.viewport.dispatchEvent(new Event("scroll"));
  assert.equal(styles.get("--concierge-top"), "112px");

  ui.viewport.height = 844;
  ui.viewport.offsetTop = 0;
  ui.viewport.dispatchEvent(new Event("resize"));
  assert.equal(styles.get("--concierge-height"), "844px");
  assert.equal(styles.get("--concierge-top"), "0px");
});

test("the Concierge yields Escape to main-area menus and confirmations", () => {
  const ui = setupConcierge();
  ui.fab.click();

  let menuOpen = true;
  ui.menu.addEventListener("keydown", (event) => {
    event.preventDefault();
    menuOpen = false;
  });
  ui.menu.focus();
  assert.equal(ui.escape(), true);
  assert.equal(menuOpen, false);
  assert.equal(ui.conversation.hidden, false);
  assert.equal(ui.ownerDocument.activeElement, ui.menu);

  let confirming = true;
  ui.ownerDocument.addEventListener(
    "keydown",
    (event) => {
      event.preventDefault();
      confirming = false;
    },
    { once: true },
  );
  ui.close.focus();
  assert.equal(ui.escape(), true);
  assert.equal(confirming, false);
  assert.equal(ui.conversation.hidden, false);

  ui.field.focus();
  assert.equal(ui.escape(), false);
  assert.equal(ui.conversation.hidden, false);
  assert.equal(ui.ownerDocument.activeElement, ui.field);

  ui.host.focus();
  assert.equal(ui.escape(), false);
  assert.equal(ui.conversation.hidden, false);
  ui.controls.close();
  assert.equal(ui.conversation.hidden, true);
  assert.equal(ui.ownerDocument.activeElement, ui.host);
});

test("the Concierge keeps its viewport size during pinch zoom", () => {
  const ui = setupConcierge(true);
  ui.controls.open();
  const { styles } = ui.conversation;
  for (const scale of [1.5, 2]) {
    Object.assign(ui.viewport, {
      scale,
      width: 390 / scale,
      height: 844 / scale,
      offsetLeft: 15,
    });
    ui.viewport.dispatchEvent(new Event("resize"));
    ui.viewport.dispatchEvent(new Event("scroll"));
    assert.equal(styles.get("--concierge-width"), "390px");
    assert.equal(styles.get("--concierge-height"), "844px");
    assert.equal(styles.get("--concierge-left"), "0px");
  }
  Object.assign(ui.viewport, { scale: 1, width: 400, offsetLeft: 0 });
  ui.viewport.dispatchEvent(new Event("resize"));
  assert.equal(styles.get("--concierge-width"), "400px");
});

test("the Concierge FAB marks a response if the window is closed at completion", () => {
  const ui = setupConcierge();
  for (const code of [
    "response-started",
    "terminal-ready",
    "input-transferred",
    "concierge-idle",
    "host-signal",
    "recycle-finished",
  ] as const)
    ui.controls.notice(code);
  assert.equal(ui.pip.hidden, true);

  ui.fab.click();
  ui.controls.notice("response-started");
  ui.close.click();
  ui.controls.notice("response-finished");
  assert.equal(ui.pip.hidden, false);

  // Opening mid-response clears the earlier unread dot.
  ui.controls.notice("response-started");
  ui.fab.click();
  ui.controls.notice("response-finished");
  ui.close.click();
  assert.equal(ui.pip.hidden, true);

  // A client can receive the finish of a response it did not see start.
  ui.controls.notice("response-finished");
  assert.equal(ui.pip.hidden, false);
  assert.equal(
    ui.fab.attributes.get("aria-label"),
    "Concierge を開く（新しい応答あり）",
  );
  ui.fab.click();
  assert.equal(ui.pip.hidden, true);
  assert.equal(ui.fab.attributes.get("aria-label"), "Concierge を開く");
});
