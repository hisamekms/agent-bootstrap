import { updateAppBadge, type AppBadge } from "./app-badge.ts";
import { notificationFor, notificationView } from "./notification-text.ts";

type LifetimeEvent = { waitUntil(work: Promise<unknown>): void };
type WindowClient = {
  url: string;
  focus(): Promise<WindowClient>;
  postMessage(message: unknown): void;
};

const worker = globalThis as unknown as {
  location: Location;
  navigator?: AppBadge;
  skipWaiting(): Promise<void>;
  clients: {
    claim(): Promise<void>;
    matchAll(options: {
      type: "window";
      includeUncontrolled: boolean;
    }): Promise<WindowClient[]>;
    openWindow(url: string): Promise<WindowClient | null>;
  };
  registration: {
    showNotification(
      title: string,
      options: NotificationOptions & { renotify: boolean },
    ): Promise<void>;
  };
  addEventListener(
    type: "install" | "activate",
    listener: (event: LifetimeEvent) => void,
  ): void;
  addEventListener(
    type: "push",
    listener: (event: LifetimeEvent & { data?: { json(): unknown } }) => void,
  ): void;
  addEventListener(
    type: "notificationclick",
    listener: (event: LifetimeEvent & { notification: Notification }) => void,
  ): void;
};

worker.addEventListener("install", (event) =>
  event.waitUntil(worker.skipWaiting()),
);
worker.addEventListener("activate", (event) =>
  event.waitUntil(worker.clients.claim()),
);
worker.addEventListener("push", (event) => {
  let payload: unknown;
  try {
    payload = event.data?.json();
  } catch {
    // Malformed pushes still show a visible notification.
  }
  const { title, options, badgeCount } = notificationFor(payload);
  event.waitUntil(
    Promise.all([
      worker.registration.showNotification(title, {
        ...options,
        renotify: true,
      }),
      badgeCount === undefined
        ? undefined
        : updateAppBadge(worker.navigator, badgeCount),
    ]),
  );
});
worker.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const view = notificationView(event.notification.data?.view) ?? "goals";
  event.waitUntil(
    (async () => {
      const windows = await worker.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      for (const client of windows) {
        if (new URL(client.url).origin !== worker.location.origin) continue;
        try {
          const focused = await client.focus();
          focused.postMessage({ type: "workplace-open", view });
          return;
        } catch {
          // The window may have closed after matchAll.
        }
      }
      await worker.clients.openWindow("/?view=" + view);
    })(),
  );
});
