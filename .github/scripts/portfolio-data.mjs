// Builds the portfolio site into an output folder and refreshes its live data.
//
//   node portfolio-data.mjs <outDir>
//   env GITHUB_TOKEN  built-in Actions token (GitHub GraphQL)
//   env GH_USER       GitHub login (default Sage9643)
//   env LC_USER       LeetCode username (default Sage9643)
//
// Copies portfolio/ to <outDir>, then writes <outDir>/data/stats.json with:
//   leetcode: solved counts, contest rating/badge/best contest, calendar, badges (images downloaded)
//   github:   public repos with last push, stars, homepage
// Every source is optional: if one fails, the site falls back to data/manual.json and bundled defaults.

import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join, extname } from "node:path";

const OUT = process.argv[2] || "_site";
const GH_USER = process.env.GH_USER || "Sage9643";
const LC_USER = process.env.LC_USER || "Sage9643";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";

cpSync("portfolio", OUT, { recursive: true });
mkdirSync(join(OUT, "data"), { recursive: true });
mkdirSync(join(OUT, "badges"), { recursive: true });

const stats = { updated: new Date().toISOString(), leetcode: {}, github: { repos: {} } };
const monthYear = (sec) => new Date(sec * 1000).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

async function leetcode(query, variables) {
  const res = await fetch("https://leetcode.com/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json", Referer: `https://leetcode.com/u/${LC_USER}/`, "User-Agent": UA },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`LeetCode HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors) throw new Error(`LeetCode: ${JSON.stringify(json.errors)}`);
  return json.data;
}

async function download(urls, base) {
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA, Referer: "https://leetcode.com/" } });
      if (!res.ok) continue;
      const ext = (extname(new URL(url).pathname) || ".png").toLowerCase();
      const file = `badges/${base}${ext}`;
      writeFileSync(join(OUT, file), Buffer.from(await res.arrayBuffer()));
      return file;
    } catch {}
  }
  return null;
}

// ---------------------------------------------------------------- LeetCode
try {
  const d = await leetcode(
    `query($u: String!) {
      matchedUser(username: $u) {
        submitStatsGlobal { acSubmissionNum { difficulty count } }
        badges { id displayName icon creationDate }
        userCalendar { streak totalActiveDays }
      }
      userContestRanking(username: $u) { rating attendedContestsCount badge { name } }
      userContestRankingHistory(username: $u) { attended ranking contest { title startTime } }
    }`,
    { u: LC_USER }
  );
  const u = d.matchedUser;
  const ac = Object.fromEntries((u?.submitStatsGlobal?.acSubmissionNum || []).map((x) => [x.difficulty.toLowerCase(), x.count]));
  stats.leetcode.solved = { all: ac.all, easy: ac.easy, medium: ac.medium, hard: ac.hard };
  stats.leetcode.activeDays = u?.userCalendar?.totalActiveDays;
  stats.leetcode.streak = u?.userCalendar?.streak;
  const cr = d.userContestRanking;
  if (cr) {
    stats.leetcode.rating = cr.rating;
    stats.leetcode.contests = cr.attendedContestsCount;
    stats.leetcode.contestBadge = cr.badge?.name || null;
  }
  const best = (d.userContestRankingHistory || []).filter((h) => h.attended && h.ranking > 0).sort((a, b) => a.ranking - b.ranking)[0];
  if (best) stats.leetcode.bestContest = `${best.contest.title}, rank ${best.ranking} (${monthYear(best.contest.startTime)})`;

  const badges = [];
  for (const b of u?.badges || []) {
    const icon = b.icon || "";
    const urls = icon.startsWith("http")
      ? [icon]
      : [`https://leetcode.com${icon}`, `https://assets.leetcode.com/static_assets/public${icon.replace(/^\/static/, "")}`];
    const file = await download(urls, `lc-${b.id}`);
    if (file) badges.push({ name: b.displayName, date: b.creationDate, file });
  }
  if (badges.length) stats.leetcode.badges = badges;
  console.log(`LeetCode: ${ac.all ?? "?"} solved, rating ${Math.round(cr?.rating || 0)}, ${badges.length} badges`);
} catch (e) {
  console.warn("LeetCode refresh skipped:", e.message);
}

// ---------------------------------------------------------------- GitHub
try {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${process.env.GITHUB_TOKEN}`, "Content-Type": "application/json", "User-Agent": "portfolio" },
    body: JSON.stringify({
      query: `query($l: String!) { user(login: $l) { repositories(first: 100, ownerAffiliations: OWNER, privacy: PUBLIC, orderBy: {field: PUSHED_AT, direction: DESC}) {
        nodes { name pushedAt stargazerCount homepageUrl description } } } }`,
      variables: { l: GH_USER },
    }),
  });
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  for (const r of json.data.user.repositories.nodes) {
    stats.github.repos[r.name] = { pushedAt: r.pushedAt, stars: r.stargazerCount, homepage: r.homepageUrl, description: r.description };
  }
  console.log(`GitHub: ${Object.keys(stats.github.repos).length} public repos`);
} catch (e) {
  console.warn("GitHub refresh skipped:", e.message);
}

writeFileSync(join(OUT, "data", "stats.json"), JSON.stringify(stats, null, 2));
console.log(`Site written to ${OUT}/`);
