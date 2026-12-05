const tokenKey = "workplace-token";
type TokenStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function validToken(token: string | null): token is string {
  return token?.length === 64 && /^[0-9a-f]{64}$/.test(token);
}

export function readSessionToken(hash: string, storage?: TokenStorage) {
  if (hash) {
    const token = hash.startsWith("#") ? hash.slice(1) : null;
    if (!validToken(token)) {
      clearSessionToken(storage);
      return;
    }
    try {
      (storage ?? sessionStorage).setItem(tokenKey, token);
    } catch {
      // The fragment still works when storage is unavailable.
    }
    return token;
  }
  try {
    const token = (storage ?? sessionStorage).getItem(tokenKey);
    if (validToken(token)) return token;
  } catch {
    // Storage can be disabled for this tab.
  }
}

export function clearSessionToken(storage?: TokenStorage) {
  try {
    (storage ?? sessionStorage).removeItem(tokenKey);
  } catch {
    // Storage can be disabled for this tab.
  }
}
