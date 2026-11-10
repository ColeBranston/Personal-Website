import type { Project } from "./types";

/** Client-safe helper for parsing a GitHub repo URL into owner/name. No env/fetch here. */
export function parseRepoLink(link: string): { owner: string; name: string } | null {
  try {
    const url = new URL(link);
    const parts = url.pathname
      .replace(/^\/|\/$/g, "")
      .replace(/\.git$/, "")
      .split("/");
    if (parts.length < 2) return null;
    return { owner: parts[0], name: parts[1] };
  } catch {
    return null;
  }
}

/**
 * A "github.com/.../blob/..." link is the HTML page GitHub renders around a
 * file — great for browsing, useless as an <img src> since it serves an
 * HTML document, not image bytes. This rewrites it to the equivalent
 * raw.githubusercontent.com URL, which serves the actual file. Non-GitHub
 * URLs (e.g. already-raw links, or images hosted elsewhere entirely) pass
 * through unchanged.
 */
export function normalizeImageUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "github.com") {
      const parts = parsed.pathname.split("/").filter(Boolean); // [owner, repo, "blob", branch, ...path]
      const blobIndex = parts.indexOf("blob");
      if (blobIndex > 0 && parts.length > blobIndex + 1) {
        const owner = parts[0];
        const repo = parts[1];
        const rest = parts.slice(blobIndex + 1).join("/"); // branch/path/to/file
        return `https://raw.githubusercontent.com/${owner}/${repo}/${rest}`;
      }
    }
  } catch {
    // Not a valid absolute URL — just return it as given.
  }
  return url;
}

/** True when two GitHub repo URLs point at the same owner/name (GitHub treats these case-insensitively). */
export function isSameRepo(a: string, b: string): boolean {
  const pa = parseRepoLink(a);
  const pb = parseRepoLink(b);
  if (!pa || !pb) return false;
  return (
    pa.owner.toLowerCase() === pb.owner.toLowerCase() &&
    pa.name.toLowerCase() === pb.name.toLowerCase()
  );
}

/**
 * Works out which links and images a project card/modal should show.
 * Projects are public unless config.json sets `"private": true`. A private
 * repo's GitHub page, preview image and commit data aren't reachable by
 * visitors, so it's treated as having no repo link at all and the live site
 * (if any) becomes the project's link.
 */
export function resolveProjectLinks(project: Project) {
  const isPrivate = project.private === true;
  const repo = !isPrivate && project.link ? parseRepoLink(project.link) : null;
  const repoUrl = repo ? project.link! : null;
  const liveUrl = project.live_site || null;
  const ogImage = repo
    ? `https://opengraph.githubassets.com/1/${repo.owner}/${repo.name}`
    : null;
  // An explicit cover_image from config always wins over the generic GitHub
  // repo-preview image; a github.com/.../blob/... link gets rewritten to the
  // raw file URL automatically since blob pages serve HTML, not image bytes.
  const coverImage = project.cover_image ? normalizeImageUrl(project.cover_image) : ogImage;
  return { isPrivate, repoUrl, liveUrl, coverImage };
}
