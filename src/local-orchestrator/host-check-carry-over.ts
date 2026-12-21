import type { LocalGitIntegration } from "../git-integration.ts";
import {
  carryOverPathsLimit,
  hostCheckDigest,
  matchesHostCheckPath,
  matchTriggers,
  readHostCheckPin,
  type HostCheckCarryOver,
  type HostCheckCarryOverDiff,
  type HostCheckContent,
  type hostCheckRequirement,
} from "./host-checks.ts";
import {
  canonicalJson,
  contentDigest,
  scopePath,
  type IntegrationContent,
} from "./model.ts";

type RequiredCheck = ReturnType<
  typeof hostCheckRequirement
>["required"][number];

type CommitTree = Awaited<ReturnType<LocalGitIntegration["commitTreeEntries"]>>;

type CarryOverSource = {
  proposalId: string;
  candidate: string;
  checks: HostCheckContent["hostCheck"]["checks"];
};

type CarryOverContext = {
  git: Pick<LocalGitIntegration, "commitTreeEntries" | "commitTreeChanges">;
  source: () => CarryOverSource | undefined;
  compareAllChecks?: true;
};

export function hostCheckPathsDigest(
  triggers: readonly string[] | undefined,
  tree: CommitTree,
): string {
  return contentDigest(
    tree
      .filter(
        ({ path, mode }) =>
          mode !== "100644" || matchesHostCheckPath(triggers, path),
      )
      .sort((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
      ),
  );
}

function summarizeChangedPaths(paths: Iterable<string>) {
  const changedPaths = [];
  let unrepresentable = false;
  for (const path of [...new Set(paths)].sort()) {
    try {
      const scoped = scopePath(path);
      changedPaths.push(scoped);
    } catch {
      // The path is still part of any applicable tree digest.
      unrepresentable = true;
    }
  }
  const diff: HostCheckCarryOverDiff = {
    changedPaths: changedPaths.slice(0, carryOverPathsLimit),
    ...((unrepresentable || changedPaths.length > carryOverPathsLimit) && {
      truncated: true,
    }),
  };
  return { diff, unrepresentable };
}

async function carryOverEvidence(
  candidate: string,
  required: readonly RequiredCheck[],
  executables: readonly { path: string; sha256: string }[],
  environmentArchiveDigest: string | null,
  protectedPaths: readonly string[],
  context?: CarryOverContext,
): Promise<{
  evidence: Map<string, HostCheckCarryOver>;
  carryOverDiff?: HostCheckCarryOverDiff | undefined;
}> {
  const evidence = new Map<string, HostCheckCarryOver>();
  if (
    !context ||
    (!context.compareAllChecks &&
      !required.some(({ declaration }) => declaration.approvalCarryOver))
  )
    return { evidence };
  const { git } = context;
  let tree: CommitTree;
  let source: CarryOverSource | undefined;
  let changes: Awaited<ReturnType<LocalGitIntegration["commitTreeChanges"]>> =
    [];
  try {
    tree = await git.commitTreeEntries(candidate);
    source = context.source();
  } catch {
    return { evidence };
  }
  if (source) {
    try {
      changes = await git.commitTreeChanges(source.candidate, candidate);
    } catch {
      if (!context.compareAllChecks) return { evidence };
      // The tree fingerprint is available even when a display diff is missing.
      source = undefined;
    }
  }

  try {
    return summarizeEvidence(
      required,
      executables,
      environmentArchiveDigest,
      protectedPaths,
      tree,
      source,
      changes,
      context.compareAllChecks,
    );
  } catch {
    // Missing evidence leaves every check subject to a new human approval.
    return { evidence: new Map<string, HostCheckCarryOver>() };
  }
}

function summarizeEvidence(
  required: readonly RequiredCheck[],
  executables: readonly { path: string; sha256: string }[],
  environmentArchiveDigest: string | null,
  protectedPaths: readonly string[],
  tree: CommitTree,
  source: CarryOverSource | undefined,
  changes: Awaited<ReturnType<LocalGitIntegration["commitTreeChanges"]>>,
  compareAllChecks?: true,
) {
  const evidence = new Map<string, HostCheckCarryOver>();
  const fullDiff =
    source && summarizeChangedPaths(changes.map(({ path }) => path));
  const protectedPathsDigest = contentDigest(
    [...new Set(protectedPaths)].sort(),
  );
  for (const [index, { declaration }] of required.entries()) {
    if (!declaration.approvalCarryOver && !compareAllChecks) continue;
    const { triggers, name } = declaration;
    const { path: executablePath, sha256: executableSha256 } =
      executables[index]!;
    const inputs = {
      pathsDigest: hostCheckPathsDigest(triggers, tree),
      executablePath,
      executableSha256,
      environmentArchiveDigest,
      protectedPathsDigest,
      ...(!declaration.approvalCarryOver && { comparisonOnly: true as const }),
    };
    if (!source) {
      evidence.set(name, inputs);
      continue;
    }
    // An unconditional check covers the entire diff. Special-mode entries
    // are included even if they do not make the gate required on their own.
    const matched = new Set(matchTriggers(triggers, changes).matched);
    for (const { path, oldMode, newMode } of changes) {
      if (
        triggers === undefined ||
        [oldMode, newMode].some(
          (mode) => mode !== "000000" && mode !== "100644",
        )
      )
        matched.add(path);
    }
    const earlier = source.checks.find((check) => check.name === name);
    evidence.set(name, {
      ...inputs,
      since: {
        proposalId: source.proposalId,
        ...summarizeChangedPaths(matched).diff,
        ...(fullDiff?.unrepresentable && { truncated: true }),
        declarationChanged:
          earlier?.declarationDigest !== hostCheckDigest(declaration),
        executableChanged:
          earlier?.carryOver?.executableSha256 !== executableSha256 ||
          earlier.carryOver.executablePath !== executablePath,
        environmentChanged:
          earlier?.carryOver?.environmentArchiveDigest !==
          environmentArchiveDigest,
        protectedPathsChanged:
          earlier?.carryOver?.protectedPathsDigest !== protectedPathsDigest,
        keychainChanged:
          !earlier ||
          canonicalJson(earlier.keychainServices) !==
            canonicalJson(
              declaration.keychain?.map(({ service }) => service) ?? [],
            ),
      },
    });
  }
  return {
    evidence,
    carryOverDiff: fullDiff?.diff,
  };
}

export async function hostCheckApproval(
  pin: Pick<IntegrationContent, "base" | "candidate">,
  required: readonly RequiredCheck[],
  protectedPaths: readonly string[],
  environmentArchiveDigest: string | null,
  context?: CarryOverContext,
): Promise<HostCheckContent["hostCheck"]> {
  const { digest, executables } = await readHostCheckPin(
    pin,
    required.map(({ declaration }) => declaration),
    environmentArchiveDigest,
    protectedPaths,
  );
  const { evidence, carryOverDiff } = await carryOverEvidence(
    pin.candidate,
    required,
    executables,
    environmentArchiveDigest,
    protectedPaths,
    context,
  );
  return {
    digest,
    protectedPaths,
    ...(carryOverDiff && { carryOverDiff }),
    checks: required.map(({ declaration, matched }) => {
      const carryOver = evidence.get(declaration.name);
      return {
        name: declaration.name,
        declarationDigest: hostCheckDigest(declaration),
        matchedPaths: matched,
        argv: declaration.argv,
        envNames: [
          ...Object.keys(declaration.env ?? {}),
          ...(declaration.keychain?.map(({ env }) => env) ?? []),
        ].sort(),
        keychainServices:
          declaration.keychain?.map(({ service }) => service) ?? [],
        vmCount: declaration.vmCount,
        ...(carryOver && { carryOver }),
      };
    }),
  };
}

export function matchesHostCheckCarryOver(
  { checks }: HostCheckContent["hostCheck"],
  source: {
    proposalId: string;
    checks: HostCheckContent["hostCheck"]["checks"];
  },
) {
  if (checks.length !== source.checks.length) return false;
  return checks.every((check, index) => {
    const carryOver = check.carryOver;
    const since = carryOver?.since;
    const previous = source.checks[index];
    return (
      carryOver !== undefined &&
      !carryOver.comparisonOnly &&
      since !== undefined &&
      since.proposalId === source.proposalId &&
      since.changedPaths.length === 0 &&
      !since.truncated &&
      !since.declarationChanged &&
      !since.executableChanged &&
      !since.keychainChanged &&
      since.environmentChanged === false &&
      since.protectedPathsChanged === false &&
      previous?.carryOver !== undefined &&
      !previous.carryOver.comparisonOnly &&
      previous.name === check.name &&
      previous.declarationDigest === check.declarationDigest &&
      carryOver.environmentArchiveDigest !== undefined &&
      previous.carryOver.environmentArchiveDigest ===
        carryOver.environmentArchiveDigest &&
      carryOver.protectedPathsDigest !== undefined &&
      previous.carryOver.protectedPathsDigest ===
        carryOver.protectedPathsDigest &&
      carryOver.executablePath !== undefined &&
      previous.carryOver.executablePath === carryOver.executablePath &&
      previous.carryOver.pathsDigest === carryOver.pathsDigest &&
      previous.carryOver.executableSha256 === carryOver.executableSha256 &&
      previous.keychainServices.length === check.keychainServices.length &&
      previous.keychainServices.every(
        (service, index) => service === check.keychainServices[index],
      )
    );
  });
}
