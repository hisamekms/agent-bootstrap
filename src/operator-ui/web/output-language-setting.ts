import type { OutputLanguage } from "../../output-language.ts";
import type { WorkplaceChannel } from "./channel.ts";
import { action, group, sectionTitle, textElement } from "./dom.ts";
import type { Methods } from "./protocol.ts";

type Settings = Methods["settings.getOutputLanguage"]["result"];

const title = "AI が書く文の言語";
const labels = { ja: "日本語", en: "English" };
const configFiles = {
  user: "config.json",
  approved: "project.json",
  local: "local.json",
};

export function outputLanguageSetting(
  channel: Pick<WorkplaceChannel, "request">,
) {
  const effective = textElement("small", "読み込み中…");
  const status = textElement("p", "", "policy-status");
  status.setAttribute("role", "status");
  const options = [
    [null, "設定ファイルどおり"],
    ["ja", labels.ja],
    ["en", labels.en],
  ] as const;
  const buttons = options.map(([language, label]) => ({
    language,
    button: action(
      label,
      `output-language-${language ?? "config"}`,
      () => void save(language),
      "",
    ),
  }));
  const control = group("div", "seg", ...buttons.map(({ button }) => button));
  control.setAttribute("role", "group");
  control.setAttribute("aria-label", title);
  const element = group(
    "section",
    "stack",
    sectionTitle(title),
    group(
      "div",
      "card",
      group(
        "div",
        "setting",
        group(
          "div",
          "label",
          textElement(
            "small",
            "AI が人に向けて書く文に使います。コミットの件名は除きます。",
          ),
          effective,
        ),
        control,
      ),
      status,
    ),
  );

  let settings: Settings | undefined;
  let saving = false;
  let revision = 0;
  function render() {
    for (const { button, language } of buttons) {
      button.disabled = saving || !settings;
      button.setAttribute(
        "aria-pressed",
        String(settings?.workplace === language),
      );
    }
    if (!settings) return;
    const { workplace, config, effective: language } = settings;
    const source = workplace
      ? "Workplace"
      : config && `設定ファイル ${configFiles[config.source]}`;
    effective.textContent = language
      ? `いま：${labels[language]}（${source}）`
      : "いま：指定なし";
  }

  async function read() {
    const current = ++revision;
    try {
      const value = await channel.request("settings.getOutputLanguage", {});
      if (current !== revision) return;
      settings = value;
      status.textContent = "";
      render();
    } catch (error) {
      if (current === revision) throw error;
    }
  }

  async function load() {
    if (saving) return;
    try {
      await read();
    } catch {
      if (!settings) effective.textContent = "";
      status.textContent = "言語の設定を読み込めませんでした。";
    }
  }

  async function save(language: OutputLanguage | null) {
    if (saving || !settings) return;
    saving = true;
    revision++;
    status.textContent = "";
    render();
    try {
      await channel.request("settings.setOutputLanguage", { language });
      await read();
    } catch {
      status.textContent = "言語を変えられませんでした。";
    } finally {
      saving = false;
      render();
    }
  }

  render();
  return { element, load };
}
