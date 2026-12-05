import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clearSessionToken,
  readSessionToken,
} from "../src/operator-ui/web/session-token.ts";

const token = "0123456789abcdef".repeat(4);

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

test("a fragment token is stored for reload and can be cleared", () => {
  const session = storage();
  assert.equal(readSessionToken(`#${token}`, session), token);
  assert.equal(readSessionToken("", session), token);
  clearSessionToken(session);
  assert.equal(readSessionToken("", session), undefined);
});

test("malformed tokens are rejected from the fragment and from storage", () => {
  const session = storage();
  for (const invalid of [
    "",
    "z".repeat(64),
    token.toUpperCase(),
    token + "\n",
    token.slice(1),
  ]) {
    assert.equal(readSessionToken(`#${token}`, session), token);
    assert.equal(readSessionToken(`#${invalid}`, session), undefined);
    assert.equal(readSessionToken("", session), undefined);
    assert.equal(
      readSessionToken("", { ...session, getItem: () => invalid }),
      undefined,
    );
  }
});

test("a token still works when sessionStorage access throws", () => {
  const fail = () => {
    throw new Error("storage is blocked");
  };
  const session = { getItem: fail, setItem: fail, removeItem: fail };
  assert.equal(readSessionToken(`#${token}`, session), token);
  assert.equal(readSessionToken("", session), undefined);
  assert.doesNotThrow(() => clearSessionToken(session));
});
