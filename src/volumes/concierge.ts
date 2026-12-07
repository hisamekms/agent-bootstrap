import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { lstat, open, readdir, readlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { missing, mountSegment } from "../config/layers.ts";
import {
  createLoginStateCheck,
  type CredentialScanner,
} from "../local-orchestrator/credential-scan.ts";
import {
  createOutboundScreen,
  OUTBOUND_SCREEN_MAX_INPUT_BYTES,
  outboundScreenOverlap,
} from "../outbound-screen.ts";
import {
  conciergeQuarantineNext,
  Volume,
  VolumeError,
  type ConciergeScanFailure,
  type ConciergeScanUsage,
} from "./volume.ts";

interface ScanLimits {
  readonly entries: number;
  readonly bytes: number;
  readonly durationMs?: number;
}

const scanLimits: ScanLimits = { entries: 200_000, bytes: 2 * 1024 ** 3 };
const scanDurationMs = 30 * 60 * 1000;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const maxUtf8ContinuationBytes = 3;

// The pinned CLI can persist its credentials in this file on Linux.
const loginFile = /^\.credentials\.json(?:$|[.~])/i;

// Only the pinned CLI's ordinary data directories and files may appear or
// change at the config root. A link never qualifies as an ordinary CLI write.
const cliDirectories = new Set([
  "projects",
  "todos",
  "shell-snapshots",
  "statsig",
  "file-history",
  "session-env",
  "plans",
  "debug",
  "paste-cache",
  "image-cache",
  "backups",
  "telemetry",
  "tasks",
  "ide",
  ".claude.json.lock",
]);
// Data directories that the pinned CLI 2.1.332 creates at the config root.
// They are allowed, but names that the CLI loads as configuration and links
// stay watched at any depth inside them, as under projects.
const cliDataDirectories = new Set([
  ".cc-writes",
  "cache",
  "daemon",
  "seed-admin",
  "sessions",
]);
// Startup-loaded directories that the pinned CLI creates on a clean start.
// Only this exact shape is allowed: dev-mods empty, and plugins holding at
// most an empty marketplaces directory. Anything else is planted.
const cliShapeDirectories: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["dev-mods", new Set<string>()],
  ["plugins", new Set(["marketplaces"])],
]);
const cliFile =
  /^(?:history\.jsonl|\.claude\.json(?:\.backup.*|\.\d+\.[0-9a-z]+\.tmp)?)$/;
// Server-fetched caches that the pinned CLI 2.1.332 writes at the config
// root: organization policy limits, the remote managed settings signature and
// their freshness stamps. The CLI requests both documents at each start, so a
// stale or planted copy is replaced once the fetch lands. Its stamps only age
// the copy it already holds; a future time reads as an unknown age. The CLI
// can gate a stored copy on its x5c-signed JWS when that gate is on; this scan
// does not authenticate the signature. remote-settings.json itself is managed
// settings and stays watched unless it holds no settings. Re-check this list
// with each CLI bump (docs/secrets/adr-0001-secret-files.md).
const cliSignedCacheFile =
  /^(?:policy-limits\.json(?:\.signature\.json|\.signature-iat\.json|\.stamp\.json)?|remote-settings\.json(?:\.signature\.json|\.signature-iat\.json|\.synced-at))$/;
const cliSignedCacheSignature =
  /^(?:policy-limits|remote-settings)\.json\.signature\.json$/;
const remoteSettingsFile = "remote-settings.json";
const projectConfig =
  /^(?:claude\.md|settings[^/]*\.json|commands|agents|skills|plugins|hooks)(?:$|[.~])/i;
const userConfig =
  /^(?:output-styles|keybindings\.json|\.?mcp[^/]*\.json)(?:$|[.~])/i;

// ctime is left out: the guest launcher may correct owner and mode on
// operator-kept entries, which is not a planted change. A write through the
// CLI changes the inode, size or mtime.
function configFingerprint(info: Stats): string {
  return [
    info.dev,
    info.ino,
    info.size,
    info.mtimeMs,
    info.mode & constants.S_IFMT,
  ].join(":");
}

type ConfigEntry = {
  fingerprint: string;
  directory: boolean;
  target?: string;
};

/** Resolve operator-kept config links against the scanned tree. A lookup
 * using the host filesystem only stats one child of a known real directory,
 * to resolve case aliases on APFS. It never opens a symbolic link. */
async function configLinkTargets(
  root: string,
  configRoot: string,
  entries: ReadonlyMap<string, ConfigEntry>,
  links: readonly string[],
  deadline: number,
) {
  const result = new Map<string, string>();
  if (!links.length) return result;
  const children = new Map<string, string[]>();
  for (const path of entries.keys()) {
    if (path === configRoot) continue;
    const parent = dirname(path);
    const list = children.get(parent);
    if (list) list.push(path);
    else children.set(parent, [path]);
  }

  async function resolve(target: string) {
    // Linux limits pathname resolution to 40 symlinks.
    for (let hops = 0; hops < 40; hops++) {
      if (target === configRoot) return target;
      if (!target.startsWith(configRoot + "/")) throw new Error("Unsafe link");
      let path = configRoot;
      let redirected = false;
      const parts = target.slice(configRoot.length + 1).split("/");
      for (const [i, part] of parts.entries()) {
        if (performance.now() >= deadline) throw new Error("Scan expired");
        const requested = join(path, part);
        if (entries.has(requested)) path = requested;
        else {
          const info = await lstat(join(root, requested)).catch((error) => {
            if (!missing(error)) throw error;
          });
          if (!info) return;
          const fingerprint = configFingerprint(info);
          const actual = children
            .get(path)
            ?.find((child) => entries.get(child)!.fingerprint === fingerprint);
          if (!actual) throw new Error("Unverified link target");
          path = actual;
        }
        const entry = entries.get(path)!;
        if (entry.target !== undefined) {
          result.set(path, entry.fingerprint);
          target = join(dirname(path), entry.target, ...parts.slice(i + 1));
          redirected = true;
          break;
        }
        if (!entry.directory && i < parts.length - 1) return;
      }
      if (!redirected) return path;
    }
  }

  const pending = [...links];
  const seen = new Set<string>();
  while (pending.length) {
    if (performance.now() >= deadline) throw new Error("Scan expired");
    const path = pending.pop()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const entry = entries.get(path)!;
    result.set(path, entry.fingerprint);
    if (entry.target !== undefined) {
      const resolved = await resolve(join(dirname(path), entry.target));
      if (resolved !== undefined) pending.push(resolved);
    } else {
      for (const child of children.get(path) ?? []) pending.push(child);
    }
  }
  return result;
}

function base64urlJson(segment: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(
      utf8.decode(Buffer.from(segment, "base64url")),
    );
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return;
  }
}

/** Screen view of a CLI signed-cache signature file, or undefined when the
 * file is not exactly the compact form the pinned CLI writes. The JWS is an
 * attestation of a cache document, not a bearer token, but its compact form
 * matches the JWT rule. The header and payload checks are a shape filter, not
 * authentication. The view is the raw text with only the JWS's two dot
 * separators changed to line breaks, so every byte is still screened by the
 * other rules, the decoded header and payload, and the delivered-value match. */
function signedCacheScreenView(bytes: Uint8Array): Buffer | undefined {
  let text: string;
  let document: unknown;
  try {
    text = utf8.decode(bytes);
    document = JSON.parse(text);
  } catch {
    return;
  }
  if (!document || typeof document !== "object" || Array.isArray(document))
    return;
  const { jws, receivedAt } = document as Record<string, unknown>;
  if (
    typeof jws !== "string" ||
    typeof receivedAt !== "number" ||
    !Number.isSafeInteger(receivedAt) ||
    receivedAt < 0
  )
    return;
  // Duplicate or escaped keys, other fields and whitespace all change the
  // text, so a hidden value cannot sit beside the parsed one.
  const prefix = '{"jws":"';
  if (text !== `${prefix}${jws}","receivedAt":${receivedAt}}`) return;
  const segments = jws.split(".");
  if (
    segments.length !== 3 ||
    !segments.every((segment) => /^[A-Za-z0-9_-]+$/.test(segment))
  )
    return;
  const header = base64urlJson(segments[0]!);
  const payload = base64urlJson(segments[1]!);
  if (
    header?.typ !== "cc-signed-cache+jws" ||
    typeof header.alg !== "string" ||
    !Array.isArray(header.x5c) ||
    !header.x5c.length ||
    !header.x5c.every((certificate) => typeof certificate === "string") ||
    typeof payload?.sha !== "string" ||
    typeof payload.iat !== "number"
  )
    return;
  const view = Buffer.from(bytes);
  for (let index = 0; index < jws.length; index++)
    if (jws[index] === ".") view[prefix.length + index] = 0x0a;
  return view;
}

/** Whether a regular file holds exactly an empty JSON object. */
async function emptyJsonObject(path: string, info: Stats): Promise<boolean> {
  if (!info.isFile() || info.size > 64) return false;
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = await handle.stat();
    if (opened.dev !== info.dev || opened.ino !== info.ino) return false;
    const value: unknown = JSON.parse(utf8.decode(await handle.readFile()));
    return (
      !!value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      !Object.keys(value).length
    );
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

// macOS creates these at the root of an attached image, owned by root and
// unreadable to the user (for example .fseventsd on a fresh volume). Their
// contents are not scanned. .Trashes is root-owned, but .Trashes/<uid> belongs
// to the user, so a host-side move to the trash lands there. Guests cannot
// reach any of them.
const osVolumeMetadata = new Set([".fseventsd", ".Spotlight-V100", ".Trashes"]);

/** Whether a volume-root entry is file-system metadata that macOS owns.
 * Guests mount only a directory below the root, and a mount directory name
 * cannot start with a dot. Guest writes land as the host user, so only the
 * OS can leave a root-owned directory here. Anything else is still scanned. */
export function osOwnedVolumeMetadata(
  relative: string,
  name: string,
  info: Pick<Stats, "uid" | "isDirectory" | "isSymbolicLink">,
): boolean {
  return (
    relative === "" &&
    osVolumeMetadata.has(name) &&
    info.uid === 0 &&
    info.isDirectory() &&
    !info.isSymbolicLink()
  );
}

// Move a cut inside a UTF-8 code point back to its lead byte so the screen
// can still apply Unicode normalization to text chunks. Leave binary runs
// with no possible lead byte alone.
function utf8Boundary(bytes: Buffer, cut: number): number {
  let start = cut;
  while (
    start > 0 &&
    cut - start < maxUtf8ContinuationBytes &&
    (bytes[start]! & 0xc0) === 0x80
  )
    start--;
  const lead = bytes[start]!;
  return lead >= 0xc2 && lead <= 0xf4 ? start : cut;
}

function safeLinkTarget(depth: number, target: string): boolean {
  if (isAbsolute(target)) return false;
  let descended = false;
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      // A preceding component could itself be a link to a shallower path.
      // Check parent traversal only while still in the link's real ancestors.
      if (descended || depth === 0) return false;
      depth--;
    } else {
      descended = true;
    }
  }
  return true;
}

async function scanVolume(
  root: string,
  mountedDir: string,
  knownSecrets: readonly Uint8Array[],
  limits: ScanLimits,
  usage: Pick<ConciergeScanUsage, "entriesScanned" | "bytesScanned">,
  deadline: number,
  baseline: { entries: Map<string, string>; linkTargets: Map<string, string> },
  post: boolean,
  scanner?: CredentialScanner,
): Promise<ConciergeScanFailure | "clean"> {
  const chunkSize = OUTBOUND_SCREEN_MAX_INPUT_BYTES;
  const overlap = outboundScreenOverlap(knownSecrets);
  const screen = createOutboundScreen({
    knownSecrets,
    includeShortSecrets: true,
    mode: "volume",
    ...(scanner && { scanner }),
  });
  async function inspect(
    bytes: Buffer,
  ): Promise<ConciergeScanFailure | undefined> {
    if (performance.now() >= deadline) return "screen-incomplete";
    const verdict = await screen(bytes, deadline);
    if (performance.now() >= deadline) return "screen-incomplete";
    if (verdict.kind !== "secret") return;
    switch (verdict.rule) {
      case "known-secret":
        return "delivered-secret";
      case "too-large":
        return "size-budget";
      case "screen-incomplete":
      case "decode-budget":
        return "screen-incomplete";
      default:
        return "credential-pattern";
    }
  }

  try {
    const rootInfo = await lstat(root);
    if (!rootInfo.isDirectory()) return "unsafe-entry";
    if (!mountSegment.test(mountedDir)) return "unsafe-entry";
    // APFS can resolve a configured name with different casing than readdir.
    const mountedInfo = await lstat(join(root, mountedDir)).catch((error) => {
      if (!missing(error)) throw error;
    });
    let configRoot: string | undefined;
    const configEntries = new Map<string, ConfigEntry>();
    const configLinks: string[] = [];
    const pending: {
      relative: string;
      depth: number;
      scope: "volume" | "config" | "projects" | "shape" | "other";
      /** For scope "shape": the child names allowed here, all empty dirs. */
      allowed?: ReadonlySet<string>;
      tracked: boolean;
    }[] = [{ relative: "", depth: 0, scope: "volume", tracked: false }];
    let planted = false;
    let seenBaselineEntries = 0;
    // Initialize the screen even when the volume is empty.
    const initial = await inspect(Buffer.alloc(0));
    if (initial) return initial;
    while (pending.length) {
      if (performance.now() >= deadline) return "screen-incomplete";
      const { relative, depth, scope, tracked, allowed } = pending.pop()!;
      const path = join(root, relative);
      const names = await readdir(path, { encoding: "buffer" });
      if (usage.entriesScanned + names.length > limits.entries)
        return "size-budget";
      for (const bytes of names) {
        if (performance.now() >= deadline) return "screen-incomplete";
        usage.entriesScanned++;
        const name = utf8.decode(bytes);
        const child = join(relative, name);
        if (loginFile.test(name)) return "login-state";
        const pathBytes = Buffer.from(child);
        if (usage.bytesScanned + pathBytes.length > limits.bytes)
          return "size-budget";
        usage.bytesScanned += pathBytes.length;
        const hit = await inspect(pathBytes);
        if (hit) return hit;

        const entry = join(root, child);
        const info = await lstat(entry);
        if (info.dev !== rootInfo.dev) return "unsafe-entry";
        if (osOwnedVolumeMetadata(relative, name, info)) continue;
        const mountRoot =
          !relative &&
          info.isDirectory() &&
          info.dev === mountedInfo?.dev &&
          info.ino === mountedInfo.ino;
        if (mountRoot) configRoot = child;
        const configEntry: ConfigEntry | undefined =
          configRoot !== undefined &&
          (mountRoot || child.startsWith(configRoot + "/"))
            ? {
                fingerprint: configFingerprint(info),
                directory: info.isDirectory(),
              }
            : undefined;
        if (configEntry) configEntries.set(child, configEntry);
        const shape =
          configEntry !== undefined &&
          scope === "config" &&
          info.isDirectory() &&
          !info.isSymbolicLink()
            ? cliShapeDirectories.get(name)
            : undefined;
        // Inside a shape directory only the listed empty directories may exist.
        if (
          configEntry !== undefined &&
          scope === "shape" &&
          (!allowed?.has(name) || !info.isDirectory())
        )
          planted = true;
        const cliCache =
          configEntry !== undefined &&
          scope === "config" &&
          info.isFile() &&
          (cliSignedCacheFile.test(name) ||
            (name === remoteSettingsFile &&
              (await emptyJsonObject(entry, info))));
        const watched =
          configEntry !== undefined &&
          (tracked ||
            (post && baseline.entries.has(child)) ||
            (scope === "projects" &&
              (projectConfig.test(name) || info.isSymbolicLink())) ||
            (scope === "config" &&
              shape === undefined &&
              (projectConfig.test(name) ||
                userConfig.test(name) ||
                (!(
                  info.isDirectory() &&
                  (cliDirectories.has(name) || cliDataDirectories.has(name))
                ) &&
                  !(info.isFile() && cliFile.test(name)) &&
                  !cliCache))));
        let changed = false;
        if (watched) {
          const fingerprint = configEntry.fingerprint;
          if (post) {
            const previous = baseline.entries.get(child);
            if (previous !== undefined) seenBaselineEntries++;
            changed = previous !== fingerprint;
            planted ||= changed;
          } else baseline.entries.set(child, fingerprint);
        }
        if (info.isSymbolicLink()) {
          const target = await readlink(entry, { encoding: "buffer" });
          if (usage.bytesScanned + target.length > limits.bytes)
            return "size-budget";
          usage.bytesScanned += target.length;
          const hit = await inspect(target);
          const name = utf8.decode(target);
          if (!safeLinkTarget(depth, name))
            return changed ? "planted-config" : "unsafe-entry";
          if (hit) return hit;
          if (configEntry) configEntry.target = name;
          if (watched) configLinks.push(child);
          continue;
        }
        if (info.isDirectory()) {
          pending.push({
            relative: child,
            depth: mountRoot ? 0 : depth + 1,
            scope: mountRoot
              ? "config"
              : shape !== undefined || scope === "shape"
                ? "shape"
                : scope === "projects" ||
                    (scope === "config" &&
                      (name.toLowerCase() === "projects" ||
                        cliDataDirectories.has(name)))
                  ? "projects"
                  : "other",
            // Allowed children of a shape directory must themselves be empty.
            ...(shape !== undefined
              ? { allowed: shape }
              : scope === "shape"
                ? { allowed: new Set<string>() }
                : {}),
            tracked: watched,
          });
          continue;
        }
        if (!info.isFile()) return "unsafe-entry";
        if ((info.mode & 0o444) === 0) return "unreadable-entry";
        if (usage.bytesScanned + info.size > limits.bytes) return "size-budget";
        // Leave space for UTF-8 alignment as well as the required overlap.
        if (
          info.size > chunkSize &&
          overlap + 2 * maxUtf8ContinuationBytes >= chunkSize
        )
          return "screen-incomplete";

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
          // One extra byte tells us whether the cut splits a code point.
          const contents = Buffer.alloc(Math.min(info.size, chunkSize + 1));
          const loginState =
            info.size > chunkSize ? createLoginStateCheck() : undefined;
          try {
            let offset = 0;
            let scannedThrough = 0;
            let hit: ConciergeScanFailure | undefined;
            do {
              const length = Math.min(contents.length, info.size - offset);
              let filled = 0;
              while (filled < length) {
                if (performance.now() >= deadline) return "screen-incomplete";
                const { bytesRead } = await handle.read(
                  contents,
                  filled,
                  length - filled,
                  offset + filled,
                );
                if (!bytesRead) return "unreadable-entry";
                filled += bytesRead;
              }
              const end =
                length > chunkSize ? utf8Boundary(contents, chunkSize) : length;
              const through = offset + end;
              usage.bytesScanned += through - scannedThrough;
              scannedThrough = through;
              const chunk = contents.subarray(0, end);
              // Only a whole signature file at the config root gets the view.
              const view =
                cliCache &&
                cliSignedCacheSignature.test(name) &&
                through === info.size &&
                offset === 0
                  ? signedCacheScreenView(chunk)
                  : undefined;
              try {
                hit = await inspect(view ?? chunk);
              } finally {
                view?.fill(0);
              }
              if (!hit && loginState?.inspect(chunk.toString("utf8")))
                hit = "credential-pattern";
              if (hit || through === info.size) break;
              offset += utf8Boundary(contents, end - overlap);
            } while (offset < info.size);
            const after = await handle.stat();
            if (
              after.size !== info.size ||
              after.mtimeMs !== info.mtimeMs ||
              after.ctimeMs !== info.ctimeMs
            )
              return "unreadable-entry";
            if (hit) return hit;
            if (loginState?.incomplete()) return "screen-incomplete";
          } finally {
            contents.fill(0);
          }
        } finally {
          await handle.close();
        }
      }
    }
    if (post && seenBaselineEntries !== baseline.entries.size) planted = true;
    if (configRoot && !planted) {
      const targets = await configLinkTargets(
        root,
        configRoot,
        configEntries,
        configLinks,
        deadline,
      );
      if (post) {
        planted =
          targets.size !== baseline.linkTargets.size ||
          [...targets].some(
            ([path, fingerprint]) =>
              baseline.linkTargets.get(path) !== fingerprint,
          );
      } else baseline.linkTargets = targets;
    }
    if (performance.now() >= deadline) return "screen-incomplete";
    return planted ? "planted-config" : "clean";
  } catch {
    return performance.now() >= deadline
      ? "screen-incomplete"
      : "unreadable-entry";
  }
}

const onboardingMaxBytes = 1024 * 1024;

/** Mark the pinned CLI's first-run onboarding as done in a dedicated
 * Concierge configuration directory. Onboarding checks platform.claude.com,
 * which secret-file egress does not allow, so a fresh volume would exit there.
 * The self-test seeds its throwaway directory the same way. Only an absent
 * file or a regular JSON object without the flag changes; links, other
 * entries and unparsable files are left for the scans and the CLI. Call it
 * only while no guest holds the directory. */
export function seedConciergeOnboarding(directory: string): void {
  const path = join(directory, ".claude.json");
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) {
    writeFileSync(path, JSON.stringify({ hasCompletedOnboarding: true }), {
      mode: 0o600,
      flag: "wx",
    });
    return;
  }
  if (!info.isFile() || info.size > onboardingMaxBytes) return;
  let state: unknown;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== info.dev || opened.ino !== info.ino) return;
    state = JSON.parse(utf8.decode(readFileSync(fd)));
  } catch {
    return;
  } finally {
    closeSync(fd);
  }
  if (!state || typeof state !== "object" || Array.isArray(state)) return;
  if (
    (state as { hasCompletedOnboarding?: unknown }).hasCompletedOnboarding ===
    true
  )
    return;
  // The same name shape as the CLI's own atomic writes.
  const temporary = join(
    directory,
    `.claude.json.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(
      temporary,
      JSON.stringify({ ...state, hasCompletedOnboarding: true }),
      { mode: 0o600, flag: "wx" },
    );
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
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
  const baseline = {
    entries: new Map<string, string>(),
    linkTargets: new Map<string, string>(),
  };
  async function scan(post: boolean, values?: readonly Uint8Array[]) {
    const started = performance.now();
    const usage: ConciergeScanUsage = {
      entriesScanned: 0,
      bytesScanned: 0,
      durationMs: 0,
    };
    let reason: ConciergeScanFailure | "clean" = "post-scan-unconfirmed";
    try {
      if (values !== undefined) {
        lease.verifyRoot();
        const scanDeadline = started + (limits.durationMs ?? scanDurationMs);
        reason = await scanVolume(
          volume.mount,
          dir,
          values,
          limits,
          usage,
          scanDeadline,
          baseline,
          post,
          scanner,
        );
        lease.verifyRoot();
        if (reason === "clean" && performance.now() >= scanDeadline)
          reason = "screen-incomplete";
      }
    } catch {
      reason = "attachment-unverified";
    }
    usage.durationMs = performance.now() - started;
    return { reason, usage };
  }

  let directory: string | undefined;
  try {
    lease.recordConciergeScan({ phase: "pre", event: "start" });
    const result = await scan(false, []);
    if (result.reason === "clean") {
      ensureAudit();
      ensureOwnership?.();
      try {
        directory = volume.directory(dir, true);
        seedConciergeOnboarding(directory);
      } catch {
        result.reason = "unreadable-entry";
      }
    }
    lease.recordConciergeScan({ phase: "pre", event: "result", ...result });
    if (result.reason !== "clean" || directory === undefined)
      throw new VolumeError(
        "config-invalid",
        "Concierge volume",
        `The pre-start scan refused the volume (${result.reason}).`,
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
    /** After confirmed shutdown, supply every delivered value or confirm that
     * startup stopped before any delivery channel was armed. */
    async finish(delivered: readonly Uint8Array[] | "unarmed") {
      end();
      try {
        lease.recordConciergeScan({ phase: "post", event: "start" });
        const result = await scan(
          true,
          delivered === "unarmed"
            ? []
            : !delivered.length || delivered.some((value) => !value.byteLength)
              ? undefined
              : delivered,
        );
        lease.recordConciergeScan({
          phase: "post",
          event: "result",
          finishMode: delivered === "unarmed" ? "unarmed" : "delivered",
          ...result,
        });
        const { reason } = result;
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

/** Pre- and post-scans for a throwaway Concierge configuration directory.
 * The Concierge self-test uses them in place of a dedicated volume, so that
 * the probe never needs a Keychain-backed image. */
export function throwawayConciergeScans(
  root: string,
  dir: string,
  scanner?: CredentialScanner,
) {
  const baseline = {
    entries: new Map<string, string>(),
    linkTargets: new Map<string, string>(),
  };
  const scan = (post: boolean, values: readonly Uint8Array[]) =>
    scanVolume(
      root,
      dir,
      values,
      scanLimits,
      { entriesScanned: 0, bytesScanned: 0 },
      performance.now() + scanDurationMs,
      baseline,
      post,
      scanner,
    ).catch((): ConciergeScanFailure => "unreadable-entry");
  return {
    pre: () => scan(false, []),
    post: (values: readonly Uint8Array[]) => scan(true, values),
  };
}

const throwawayLeases = new WeakSet<object>();

/** A Concierge lease on a throwaway configuration directory that the
 * self-test created. The trusted host accepts a running self-test only with
 * a lease made here, so a dedicated volume never skips the pass check. */
export function createThrowawayConciergeLease(
  scans: ReturnType<typeof throwawayConciergeScans>,
  directory: string,
  results: string[],
) {
  return (async () => {
    const pre = await scans.pre();
    if (pre !== "clean") {
      results.push(`pre:${pre}`);
      throw new Error(`Self-test pre-scan refused (${pre})`);
    }
    let ended = false;
    const lease = {
      directory: () => directory,
      async finish(delivered: readonly Uint8Array[] | "unarmed") {
        if (ended) return;
        ended = true;
        const result =
          delivered === "unarmed"
            ? await scans.post([])
            : delivered.length && delivered.every((value) => value.byteLength)
              ? await scans.post(delivered)
              : "post-scan-unconfirmed";
        results.push(`post:${result}`);
        if (result !== "clean")
          throw new Error(`Self-test post-scan quarantined (${result})`);
      },
      abandon() {
        ended = true;
        results.push("post:abandoned");
      },
    };
    throwawayLeases.add(lease);
    return lease;
  })();
}

export function isThrowawayConciergeLease(lease: object): boolean {
  return throwawayLeases.has(lease);
}

const throwawayMounts = new WeakSet<object>();

/** A beginConciergeMount for the self-test. The trusted host checks this
 * brand before it acquires any lease for a running self-test. */
export function throwawayConciergeMount(
  scans: ReturnType<typeof throwawayConciergeScans>,
  directory: string,
  results: string[],
) {
  const begin = async (
    _mount: unknown,
    _variable: string,
    ensureAudit: () => void,
  ) => {
    ensureAudit();
    return createThrowawayConciergeLease(scans, directory, results);
  };
  throwawayMounts.add(begin);
  return begin;
}

export function isThrowawayConciergeMount(begin: unknown): boolean {
  return typeof begin === "function" && throwawayMounts.has(begin);
}
