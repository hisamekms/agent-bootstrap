import { createHash } from "node:crypto";
import { calendarDateMs } from "../auth-notice-settings.ts";
import { readLayer, type Config } from "../config/layers.ts";
import { siwcGrantSavedAt } from "../siwc.ts";
import type { InboxItem } from "./inbox.ts";
import { shellWord } from "./secret-test-record.ts";

const dayMs = 86_400_000;
const codexAuthorizeCommand = "agent-bootstrap codex authorize";
const codexForgetCommand = "agent-bootstrap codex forget";
const authConfigCommand = (project: string) =>
  `agent-bootstrap config edit --project ${shellWord(project)}`;

type NoticeConfig = Pick<Config, "authNotices" | "secretEnv">;

export function authNoticeStatus(
  { authNotices, secretEnv }: NoticeConfig,
  savedAt: number | undefined,
  now = Date.now(),
) {
  const today = new Date(now);
  const midnight = new Date(0);
  midnight.setUTCFullYear(
    today.getFullYear(),
    today.getMonth(),
    today.getDate(),
  );
  const elapsedDays =
    savedAt === undefined || savedAt > now
      ? undefined
      : Math.floor((now - savedAt) / dayMs);
  const ungrantedVariables: string[] = [];
  const expiries = Object.entries(authNotices?.secretEnv ?? {}).flatMap(
    ([variable, date]) => {
      if (!secretEnv || !Object.hasOwn(secretEnv, variable)) {
        ungrantedVariables.push(variable);
        return [];
      }
      const expiry = calendarDateMs(date);
      return expiry === undefined
        ? []
        : [{ variable, date, daysLeft: (expiry - midnight.getTime()) / dayMs }];
    },
  );
  return { elapsedDays, expiries, ungrantedVariables };
}

export function authExpiryStage(daysLeft: number) {
  if (daysLeft <= 0) return 0;
  if (daysLeft <= 3) return 3;
  if (daysLeft <= 14) return 14;
}

export function authExpiryTiming(daysLeft: number) {
  if (daysLeft < 0) return "期限切れ";
  if (daysLeft === 0) return "期限当日";
  return `あと ${daysLeft} 日`;
}

function notice(
  identity: readonly (number | string)[],
  title: string,
  workplaceNext: string,
  next: string,
): InboxItem {
  // Only registration time or configured variable name, date and stage.
  const key = createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex");
  return {
    id: `auth-renewal:${key}`,
    kind: "auth-renewal",
    weight: "action",
    subject: {},
    title,
    workplaceNext,
    next,
    at: null,
    state: "open",
  };
}

export function authRenewalNotices(
  config: NoticeConfig,
  project: string,
  savedAt: number | undefined,
  now = Date.now(),
) {
  if (!config.authNotices) return [];
  const { elapsedDays, expiries } = authNoticeStatus(config, savedAt, now);
  const threshold = config.authNotices.codexAfterDays;
  const codex =
    savedAt !== undefined &&
    elapsedDays !== undefined &&
    threshold !== undefined &&
    elapsedDays >= threshold
      ? [
          notice(
            ["codex", savedAt],
            `Codex の認可から ${elapsedDays} 日経過`,
            `更新時期の目安です。正確な期限は分かりません。${codexForgetCommand} を実行してから再認可してください。`,
            codexAuthorizeCommand,
          ),
        ]
      : [];
  return [
    ...codex,
    ...expiries.flatMap(({ variable, date, daysLeft }) => {
      const stage = authExpiryStage(daysLeft);
      if (stage === undefined) return [];
      return [
        notice(
          ["secretEnv", variable, date, stage],
          `${variable} の有効期限 ${date}（${authExpiryTiming(daysLeft)}）`,
          "資格情報を更新し、設定の期限を書き換えてください。",
          authConfigCommand(project),
        ),
      ];
    }),
  ];
}

/** Re-read only private layers so edits take effect in a running Workplace. */
export function watchAuthRenewalNotices(
  project: string,
  directory: string,
  env: NodeJS.ProcessEnv,
) {
  let nextRead = -Infinity;
  let notices: InboxItem[] = [];
  return (now: number) => {
    if (now < nextRead) return notices;
    nextRead = now + 5_000;
    try {
      const local = readLayer("local", directory, env);
      const settings = local.authNotices;
      notices = settings
        ? authRenewalNotices(
            {
              authNotices: settings,
              secretEnv: {
                ...(settings.secretEnv &&
                  readLayer("user", undefined, env).secretEnv),
                ...local.secretEnv,
              },
            },
            project,
            settings.codexAfterDays === undefined
              ? undefined
              : siwcGrantSavedAt(env),
            now,
          )
        : [];
    } catch {
      // A private settings read failure must not interrupt Workplace.
      notices = [];
    }
    return notices;
  };
}
