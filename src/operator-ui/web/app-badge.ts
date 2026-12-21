export type AppBadge = {
  setAppBadge?(count: number): Promise<void>;
  clearAppBadge?(): Promise<void>;
};

export async function updateAppBadge(
  agent: AppBadge | undefined,
  count: number,
) {
  if (!agent?.setAppBadge || !Number.isSafeInteger(count) || count < 0) return;
  try {
    if (count === 0 && agent.clearAppBadge) await agent.clearAppBadge();
    else await agent.setAppBadge(count);
  } catch {
    // The platform can deny badging even when it has the API.
  }
}
