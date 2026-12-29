import { checksThatRan } from "@shared/checkSnapshot";
import type { Forge, ForgeCheck } from "./forge";

/**
 * The repo-relative workflow file path for a GitHub Actions workflow under
 * `.github/workflows/`, stripped of any `@ref` suffix; `undefined` for
 * external apps, commit statuses, dynamic workflows, and reusable/org
 * workflows outside the repository's own workflow folder.
 */
export function repoWorkflowPath(workflowPath: string | undefined): string | undefined {
  if (!workflowPath) return undefined;
  const bare = workflowPath.split("@")[0]?.trim();
  if (!bare?.startsWith(".github/workflows/") || bare.includes("..")) return undefined;
  return bare;
}

/**
 * The first check in `checks` that ran and proves the project itself runs
 * checks rather than coming solely from a workflow file absent from the
 * repository's default (or working) branch — e.g. a path-filtered workflow
 * introduced by an unmerged pull request (#3330).
 */
export async function checkEndingNoChecks(
  forge: Pick<Forge, "workflowOnBranch">,
  checks: readonly ForgeCheck[],
  branch?: string,
): Promise<ForgeCheck | undefined> {
  const ran = checksThatRan(checks);
  if (ran.length === 0) return undefined;
  const nonLocal = ran.find((check) => repoWorkflowPath(check.workflowPath) === undefined);
  if (nonLocal || !forge.workflowOnBranch) return nonLocal ?? ran[0];
  const seen = new Map<string, boolean | undefined>();
  for (const check of ran) {
    const path = repoWorkflowPath(check.workflowPath);
    if (!path) return check;
    let onBranch = seen.get(path);
    if (!seen.has(path)) {
      onBranch = await forge.workflowOnBranch(path, branch);
      seen.set(path, onBranch);
    }
    if (onBranch === true) return check;
  }
  return undefined;
}
