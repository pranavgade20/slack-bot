// Images in a final answer: Markdown image links to files in the shared workspace, e.g. `![Cover](media/x.png)` or
// `![Cover](/workspace/media/x.png)`, are uploaded to the thread. Only image files inside the workspace qualify
// (symlinks are resolved first), so an answer can't attach anything outside it. Other links are left as they are.
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";

export const IMAGE_LIMITS = { count: 10, bytes: 20_000_000 };
const EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const IMAGE_LINK = /!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?\s*\)/g;

export interface AnswerImage { filename: string; title: string; bytes: Uint8Array }

// A workspace-relative path for a link target, or undefined for URLs and paths outside /workspace.
export function workspacePath(target: string): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return undefined;
  let path = target;
  try { path = decodeURIComponent(target); } catch { /* keep as written */ }
  if (path === "/workspace" || path.startsWith("/workspace/")) path = path.slice("/workspace".length);
  else if (isAbsolute(path)) return undefined;
  path = path.replace(/^\/+/, "");
  return EXTENSIONS.has(extname(path).toLowerCase()) ? path : undefined;
}

async function load(work: string, path: string): Promise<Uint8Array | undefined> {
  try {
    const root = await realpath(work);
    const file = await realpath(join(root, path));
    const inside = relative(root, file);
    if (!inside || inside.startsWith(".." + sep) || inside === ".." || isAbsolute(inside)) return undefined;
    const info = await stat(file);
    if (!info.isFile() || info.size === 0 || info.size > IMAGE_LIMITS.bytes) return undefined;
    return new Uint8Array(await readFile(file));
  } catch { return undefined; }
}

// Removes the image links it can attach from the answer and returns the files to upload, in order.
export async function extractImages(text: string, work: string): Promise<{ text: string; images: AnswerImage[] }> {
  const images: AnswerImage[] = [];
  const seen = new Map<string, boolean>();
  for (const [link, alt, target] of text.matchAll(IMAGE_LINK)) {
    const path = workspacePath(target);
    if (!path || seen.has(link)) continue;
    const bytes = images.length < IMAGE_LIMITS.count ? await load(work, path) : undefined;
    seen.set(link, !!bytes);
    if (bytes) images.push({ filename: basename(path), title: alt.trim() || basename(path), bytes });
  }
  const stripped = text.replace(IMAGE_LINK, link => seen.get(link) ? "" : link).replace(/\n{3,}/g, "\n\n").trim();
  return { text: stripped, images };
}
