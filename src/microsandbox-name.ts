import { randomUUID } from "node:crypto";
import { link, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SandboxRuntimeError } from "./sandbox-runtime.ts";

export function microsandboxNameReservation(home: string, id: string): string {
  return join(home, `.agent-bootstrap-create-${id}`);
}

/** Publish the owner and label atomically. An existing claim or crash record
 * makes the name unavailable even before the backend can list the VM. */
export async function reserveMicrosandboxName(
  home: string,
  id: string,
  kind: "sandbox" | "researcher" | "recovery" = "sandbox",
) {
  const path = microsandboxNameReservation(home, id);
  const label = `agent-bootstrap-create=${randomUUID()}`;
  const publish = async (created: boolean) => {
    const staging = await mkdtemp(join(home, ".agent-bootstrap-reserve-"));
    try {
      const owner = join(staging, "owner");
      await writeFile(
        owner,
        JSON.stringify({ kind, pid: process.pid, label, created }),
        {
          mode: 0o600,
          flag: "wx",
        },
      );
      if (created) await rename(owner, path);
      else {
        try {
          await link(owner, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST")
            throw new SandboxRuntimeError("name-collision");
          throw error;
        }
      }
    } finally {
      // The published record is authoritative even if staging cleanup fails.
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  };
  await publish(false);
  return { path, label, markCreated: () => publish(true) };
}
