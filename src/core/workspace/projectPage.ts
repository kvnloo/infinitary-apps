import { lstatSync, realpathSync, type Stats } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { HERE } from "@shared/deviceNames";
import { isProjectPath, projectPagePathRefusal } from "@shared/projectPage";

const DEFAULT_PLACE = "the project folder";

export type ProjectFileResult =
  | { file: string }
  | { refusal: string; missing?: true; missingFolder?: true };

export type ResolvedProjectPage =
  | { file: string; folder: string; fallbackFolder?: string }
  | { refusal: string };

/**
 * The real file a path names inside a folder (docs/task-browser.md, "A page
 * from the project"), or why there is none, in words the captain or the
 * crewmate can read. Every part of the path is read without following it, so a
 * link anywhere on the way refuses the file; the folder itself is resolved
 * once, because macOS keeps folders under links like `/var` -> `/private/var`.
 */
export function projectFile(
  folder: string,
  path: string,
  place = DEFAULT_PLACE,
): ProjectFileResult {
  if (!isProjectPath(path)) return { refusal: `Only a file inside ${place} opens.` };
  let root: string;
  try {
    root = realpathSync(folder);
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException)?.code === "ENOENT";
    return {
      refusal: `${capitalized(place)} is not on ${HERE.this}.`,
      ...(missing ? { missing: true as const, missingFolder: true as const } : {}),
    };
  }
  const parts = path.split("/");
  let at = root;
  for (const [index, part] of parts.entries()) {
    at = join(at, part);
    const last = index === parts.length - 1;
    let stat: Stats | undefined;
    try {
      stat = lstatSync(at, { throwIfNoEntry: false });
    } catch {
      return { refusal: `There is no ${path} in ${place} yet.` };
    }
    if (!stat) return { refusal: `There is no ${path} in ${place} yet.`, missing: true };
    if (stat.isSymbolicLink()) {
      return {
        refusal: `${path} goes through a link in ${place}, and a page never opens through one.`,
      };
    }
    if (last ? !stat.isFile() : !stat.isDirectory()) {
      return { refusal: `${path} in ${place} is not a file.` };
    }
  }
  const inside = relative(root, at);
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return { refusal: `Only a file inside ${place} opens.` };
  }
  return { file: at };
}

/**
 * Reads a file from `folder` while that folder exists, falling back to
 * `fallbackFolder` only once `folder` itself is gone from disk (#3371).
 */
export function projectFileOrFallback(
  folder: string,
  path: string,
  fallbackFolder?: string,
): ProjectFileResult {
  const primary = projectFile(folder, path);
  if ("file" in primary || !primary.missingFolder || !fallbackFolder) return primary;
  return projectFile(fallbackFolder, path);
}

/** `projectFile`, for an HTML page a card's button opens. */
export function projectPageFile(
  folder: string,
  path: string,
  place = DEFAULT_PLACE,
): ProjectFileResult {
  if (projectPagePathRefusal(path)) {
    return { refusal: `Only an HTML file inside ${place} opens.` };
  }
  return projectFile(folder, path, place);
}

/**
 * Resolves a project page for a task (#3371): checks the task's working copy
 * first while it exists so a pre-merge preview opens the proposed update, and
 * falls back to the main project folder when the working copy is gone (such as
 * after merge) or does not hold the file. A symlink or non-file refusal in the
 * working copy stops immediately rather than silently falling back.
 */
export function resolveProjectPage(
  copyFolder: string | undefined,
  projectFolder: string,
  path: string,
  place = DEFAULT_PLACE,
): ResolvedProjectPage {
  if (copyFolder && resolve(copyFolder) !== resolve(projectFolder)) {
    const here = projectPageFile(copyFolder, path, place);
    if ("file" in here) {
      return { file: here.file, folder: copyFolder, fallbackFolder: projectFolder };
    }
    if (!here.missing) return { refusal: here.refusal };
  }
  const there = projectPageFile(projectFolder, path, place);
  if ("file" in there) return { file: there.file, folder: projectFolder };
  return { refusal: there.refusal };
}

function capitalized(words: string): string {
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}
