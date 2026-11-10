import { NextRequest, NextResponse } from "next/server";
import { getSiteConfig } from "@/lib/config";
import { getRepoCommitData, revalidateRepoCommitData } from "@/lib/github";
import { isSameRepo } from "@/lib/repo";

export const dynamic = "force-dynamic";

/**
 * The UI never requests commits for a project marked `"private": true`, but
 * this endpoint is public, and TOKEN may be able to read private repos. Check
 * the config here too so private commit messages can't be pulled by URL.
 */
async function isPrivateRepo(repoLink: string): Promise<boolean> {
  const { projects } = await getSiteConfig();
  return projects.some(
    (p) => p.private === true && !!p.link && isSameRepo(p.link, repoLink)
  );
}

export async function GET(req: NextRequest) {
  const repo = req.nextUrl.searchParams.get("repo");
  if (!repo) {
    return NextResponse.json(
      { error: "Missing required 'repo' query param (a GitHub repo URL)." },
      { status: 400 }
    );
  }

  const revalidate = req.nextUrl.searchParams.get("revalidate") === "1";

  try {
    if (await isPrivateRepo(repo)) {
      return NextResponse.json(
        { error: "Commit history isn't available for private repos." },
        { status: 404 }
      );
    }

    if (revalidate) {
      // Background check: always hits GitHub live and only reports a change
      // if the fresh data actually differs from what's cached.
      const { data, changed } = await revalidateRepoCommitData(repo);
      return NextResponse.json({ ...data, changed });
    }

    // Fast path: serve the cached copy immediately if one exists.
    const data = await getRepoCommitData(repo);
    return NextResponse.json({ ...data, changed: false });
  } catch (err) {
    console.error("[api/commits] error:", err);
    return NextResponse.json(
      { error: "Failed to load commit data for this repo." },
      { status: 502 }
    );
  }
}
