import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { CredentialScanner } from "../local-orchestrator/credential-scan.ts";
import {
  createOutboundScreen,
  OUTBOUND_SCREEN_MAX_INPUT_BYTES,
} from "../outbound-screen.ts";
import {
  conciergeQuarantineNext,
  Volume,
  VolumeError,
  type ConciergeScanFailure,
} from "./volume.ts";

interface ScanLimits {
  readonly entries: number;
  readonly bytes: number;
}

const scanLimits: ScanLimits = { entries: 20_000, bytes: 128 * 1024 * 1024 };
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// The pinned CLI can persist its credentials in this file on Linux.
const loginFile = /^\.credentials\.json(?:$|[.~])/i;

async function scanVolume(
  root: string,
  knownSecrets: readonly Uint8Array[],
  limits: ScanLimits,
  scanner?: CredentialScanner,
): Promise<ConciergeScanFailure | "clean"> {
  let entriesLeft = limits.entries;
  let bytesLeft = limits.bytes;
  const screen = createOutboundScreen({
    knownSecrets,
    includeShortSecrets: true,
    ...(scanner && { scanner }),
  });
  async function inspect(
    bytes: Buffer,
  ): Promise<ConciergeScanFailure | undefined> {
    const verdict = await screen(bytes);
    if (verdict.kind !== "secret") return;
    switch (verdict.rule) {
      case "known-secret":
        return "delivered-secret";
      case "too-large":
        return "size-budget";
      case "screen-error":
      case "decode-budget":
        return "screen-incomplete";
      default:
        return "credential-pattern";
    }
  }

  try {
    const rootInfo = await lstat(root);
    if (!rootInfo.isDirectory()) return "unsafe-entry";
    const pending = [""];
    // Initialize the screen even when the volume is empty.
    const initial = await inspect(Buffer.alloc(0));
    if (initial) return initial;
    while (pending.length) {
      const relative = pending.pop()!;
      const path = join(root, relative);
      const names = await readdir(path, { encoding: "buffer" });
      entriesLeft -= names.length;
      if (entriesLeft < 0) return "size-budget";
      for (const bytes of names) {
        const name = utf8.decode(bytes);
        const child = join(relative, name);
        if (loginFile.test(name)) return "login-state";
        bytesLeft -= Buffer.byteLength(child);
        if (bytesLeft < 0) return "size-budget";
        const hit = await inspect(Buffer.from(child));
        if (hit) return hit;

        const entry = join(root, child);
        const info = await lstat(entry);
        if (info.dev !== rootInfo.dev) return "unsafe-entry";
        if (info.isDirectory()) {
          pending.push(child);
          continue;
        }
        if (!info.isFile()) return "unsafe-entry";
        if ((info.mode & 0o444) === 0) return "unreadable-entry";
        bytesLeft -= info.size;
        if (bytesLeft < 0 || info.size > OUTBOUND_SCREEN_MAX_INPUT_BYTES)
          return "size-budget";

        // No writers may hold the volume during a scan. Check identity again
        // after opening and refuse a changed or partially read entry.
        const handle = await open(
          entry,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const opened = await handle.stat();
          if (
            !opened.isFile() ||
            opened.dev !== info.dev ||
            opened.ino !== info.ino
          )
            return "unsafe-entry";
          const contents = Buffer.alloc(info.size);
          try {
            let offset = 0;
            while (offset < contents.length) {
              const { bytesRead } = await handle.read(
                contents,
                offset,
                contents.length - offset,
                offset,
              );
              if (!bytesRead) return "unreadable-entry";
              offset += bytesRead;
            }
            const after = await handle.stat();
            if (
              after.size !== info.size ||
              after.mtimeMs !== info.mtimeMs ||
              after.ctimeMs !== info.ctimeMs
            )
              return "unreadable-entry";
            const hit = await inspect(contents);
            if (hit) return hit;
          } finally {
            contents.fill(0);
          }
        } finally {
          await handle.close();
        }
      }
    }
    return "clean";
  } catch {
    return "unreadable-entry";
  }
}

/** Hold this lease from pre-scan until the VM has stopped and a post-scan
 * completes. Keep the lease quarantined when VM shutdown is unconfirmed. */
export async function leaseConciergeVolume(
  volume: Volume,
  dir: string,
  options: {
    ensureAudit: () => void;
    ensureOwnership?: () => void;
    deadline?: number;
    scanner?: CredentialScanner;
    limits?: ScanLimits;
  },
) {
  const {
    ensureAudit,
    ensureOwnership,
    deadline,
    scanner,
    limits = scanLimits,
  } = options;
  const lease = await volume.acquireConcierge(
    ensureAudit,
    deadline,
    ensureOwnership,
  );
  async function scan(values: readonly Uint8Array[]) {
    try {
      lease.verifyRoot();
      const reason = await scanVolume(volume.mount, values, limits, scanner);
      lease.verifyRoot();
      return reason;
    } catch {
      return "attachment-unverified";
    }
  }

  let directory: string | undefined;
  try {
    lease.recordConciergeScan({ phase: "pre", event: "start" });
    let reason = await scan([]);
    if (reason === "clean") {
      ensureAudit();
      ensureOwnership?.();
      try {
        directory = volume.directory(dir, true);
      } catch {
        reason = "unreadable-entry";
      }
    }
    lease.recordConciergeScan({ phase: "pre", event: "result", reason });
    if (reason !== "clean" || directory === undefined)
      throw new VolumeError(
        "config-invalid",
        "Concierge volume",
        `The pre-start scan refused the volume (${reason}).`,
        "With the Concierge stopped, remove old login state and resolve unreadable or oversized entries, or use a new empty dedicated volume.",
      );
  } catch (error) {
    lease.release();
    throw error;
  }

  let ended = false;
  function end() {
    if (ended) throw new Error("The Concierge volume lease has already ended.");
    ended = true;
  }
  return {
    directory,
    /** Call after confirmed VM shutdown with every value delivered to that VM. */
    async finish(delivered: readonly Uint8Array[]) {
      end();
      try {
        lease.recordConciergeScan({ phase: "post", event: "start" });
        const reason =
          !delivered.length || delivered.some((value) => !value.byteLength)
            ? "post-scan-unconfirmed"
            : await scan(delivered);
        lease.recordConciergeScan({ phase: "post", event: "result", reason });
        if (reason !== "clean")
          throw new VolumeError(
            "volume-quarantined",
            "Concierge volume",
            reason === "post-scan-unconfirmed"
              ? "The post-run scan requires the delivered credential values."
              : `The post-run scan quarantined the volume (${reason}).`,
            conciergeQuarantineNext,
          );
      } finally {
        lease.release();
      }
    },
    /** Call when the VM may still be running or post-scan cannot be attempted. */
    abandon() {
      end();
      try {
        lease.recordConciergeScan({
          phase: "post",
          event: "quarantine",
          reason: "post-scan-unconfirmed",
        });
      } finally {
        lease.quarantine();
      }
    },
  };
}
