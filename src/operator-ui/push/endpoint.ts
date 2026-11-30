const pushHosts = new Set([
  "web.push.apple.com",
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
]);

export function checkPushEndpoint(value: string): URL {
  const invalid = () => new Error("Invalid push endpoint");
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    /[\s\\#]/u.test(value) ||
    !/^https:\/\/[^/@?#]+(?:[/?]|$)/i.test(value)
  )
    throw invalid();

  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    throw invalid();
  }
  const { hostname } = endpoint;
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.port ||
    (!pushHosts.has(hostname) &&
      (!hostname.endsWith(".notify.windows.com") ||
        hostname.length > 253 ||
        hostname
          .split(".")
          .some(
            (label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
          )))
  )
    throw invalid();
  return endpoint;
}
