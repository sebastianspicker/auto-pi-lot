import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXCLUDED_DIRS = new Set(["node_modules", "dist", ".git", "coverage", ".agents", ".claude", ".auto-pi-lot"]);

/** The path of a link target: unwraps `<angle brackets>` and drops an optional `"title"` or `'title'`. */
function pathOfTarget(target: string): string {
  const trimmed = target.trim();
  const angle = /^<([^>]*)>/.exec(trimmed);
  if (angle?.[1] !== undefined) return angle[1];
  return /^(\S+)\s+(?:"[^"]*"|'[^']*')$/.exec(trimmed)?.[1] ?? trimmed;
}

/** `markdown` with fenced code blocks and inline code spans blanked out, so link syntax inside code is ignored. */
function withoutCode(markdown: string): string {
  let fence: string | undefined;
  return markdown
    .split("\n")
    .map((line) => {
      const [, marker, rest = ""] = /^\s*(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
      if (fence !== undefined) {
        // Only the same character, at least as often and alone on its line, closes a block.
        if (marker?.startsWith(fence) && rest.trim() === "") fence = undefined;
        return "";
      }
      // "```npm test``` runs it" is inline code: the text after an opening fence holds no backtick.
      if (marker !== undefined && !(marker.startsWith("`") && rest.includes("`"))) {
        fence = marker;
        return "";
      }
      return line.replace(/(`+)(?!`).*?(?<!`)\1(?!`)/g, "");
    })
    .join("\n");
}

/** Link targets (without any title) in `](...)` links and `[name]: target` definitions outside code. */
export function findLinkTargets(markdown: string): string[] {
  const targets: string[] = [];
  const linkPattern = /]\(((?:[^()]|\([^()]*\))+)\)/g;
  const text = withoutCode(markdown);
  let match: RegExpExecArray | null = linkPattern.exec(text);
  while (match !== null) {
    const target = match[1];
    if (target !== undefined) targets.push(pathOfTarget(target));
    match = linkPattern.exec(text);
  }
  // `[^1]: text` is a footnote and `[Note]: some prose` is text: a definition is one target and a title.
  const definition =
    /^ {0,3}\[(?!\^)[^\]]+\]:[ \t]*(?:\r?\n[ \t]*)?(<[^>\n]*>|\S+)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*\r?$/gm;
  for (const [, target = ""] of text.matchAll(definition)) targets.push(pathOfTarget(target));
  return targets;
}

/** Whether a link target is a local path this checker should resolve, not a URL or pure anchor. */
export function isCheckableLink(link: string): boolean {
  if (link.startsWith("#")) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(link)) return false;
  return true;
}

/** Whether a repository-relative path escapes the repository root. */
function isOutsideRepository(resolved: string): boolean {
  return resolved === ".." || resolved.startsWith(`..${sep}`);
}

/** Strips a trailing `#anchor` from a link target. */
export function stripAnchor(link: string): string {
  const hashIndex = link.indexOf("#");
  return hashIndex === -1 ? link : link.slice(0, hashIndex);
}

/** Decodes percent-escapes in a link path; a malformed escape leaves the raw path. */
function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Check every relative or root-absolute markdown link in `markdown` (sourced from `sourceFile`) resolves to
 * an existing file or directory. Links that resolve outside the repository (for example the
 * predecessor review's references into a sibling `pi-graph` checkout) point at another
 * repository, so they are skipped: checking them would make the result depend on what else
 * happens to be checked out next to this one. Pure aside from the injected `fileExists`, so it is testable
 * without touching the real filesystem.
 *
 * @returns human-readable error messages; empty means every checkable link resolved.
 */
export function checkMarkdownLinks(
  sourceFile: string,
  markdown: string,
  fileExists: (path: string) => boolean,
): string[] {
  const errors: string[] = [];
  const dir = dirname(sourceFile);
  for (const rawLink of findLinkTargets(markdown)) {
    if (!isCheckableLink(rawLink)) continue;
    const targetPath = decodePath(stripAnchor(rawLink).split("?")[0] ?? "");
    if (targetPath.length === 0) continue;
    const resolved = targetPath.startsWith("/") ? normalize(targetPath.slice(1)) : join(dir, targetPath);
    if (isOutsideRepository(resolved)) continue;
    if (!fileExists(resolved)) {
      errors.push(`${sourceFile}: broken link "${rawLink}" (resolved to ${resolved})`);
    }
  }
  return errors;
}

/**
 * The Markdown files git tracks or would add, so that private, ignored notes are neither read nor
 * able to fail the check. Outside a git checkout every file under `root` is taken.
 */
export function markdownFiles(root: string): string[] {
  const listed = spawnSync("git", ["ls-files", "-co", "--exclude-standard", "-z", "--", "*.md"], {
    cwd: root,
    encoding: "utf8",
  });
  if (listed.status !== 0) return findMarkdownFiles(root).sort();
  const names = [...new Set(listed.stdout.split("\0"))].filter((name) => name !== "");
  const files = names.map((name) => join(root, name));
  return files.filter((file) => lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? false).sort();
}

export function findMarkdownFiles(root: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(root)) {
    if (EXCLUDED_DIRS.has(entry)) continue;
    const fullPath = join(root, entry);
    const stats = lstatSync(fullPath);
    if (stats.isSymbolicLink()) continue;
    if (stats.isDirectory()) {
      results.push(...findMarkdownFiles(fullPath));
    } else if (entry.endsWith(".md")) {
      results.push(fullPath);
    }
  }
  return results;
}

function main(): void {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = markdownFiles(root);
  const errors: string[] = [];
  for (const file of files) {
    const markdown = readFileSync(file, "utf8");
    errors.push(...checkMarkdownLinks(relative(root, file), markdown, (path) => existsSync(join(root, path))));
  }
  if (errors.length > 0) {
    console.error(`Link check failed with ${errors.length} error(s):`);
    for (const error of errors) console.error(`  - ${error}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Link check passed (${files.length} markdown file(s)).`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
