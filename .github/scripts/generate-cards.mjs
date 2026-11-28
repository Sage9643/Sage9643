// Generates the profile's stat cards as SVG files.
// Runs in GitHub Actions with the built-in GITHUB_TOKEN, so it never depends on
// third-party stat services (which are often rate-limited and show broken images).
//
// Usage: node generate-cards.mjs <outDir>
//   env GITHUB_TOKEN  token for the GraphQL API
//   env GH_USER       GitHub login (defaults to Sage9643)
//   env MOCK=1        render with sample data instead of calling the API (local preview)

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OUT = process.argv[2] || "dist";
const USER = process.env.GH_USER || "Sage9643";
const TOKEN = process.env.GITHUB_TOKEN;

// Languages left out of the language card: notebook outputs inflate byte counts.
const EXCLUDED_LANGUAGES = new Set(["Jupyter Notebook"]);

// Tokyo Night palette (the theme the original profile used).
const C = {
  bg: "#1a1b26",
  panel: "#1f2335",
  border: "#2f334d",
  text: "#c0caf5",
  muted: "#737aa2",
  faint: "#3b4261",
  blue: "#7aa2f7",
  cyan: "#7dcfff",
  purple: "#bb9af7",
  green: "#9ece6a",
  orange: "#ff9e64",
  red: "#f7768e",
  yellow: "#e0af68",
};
const FONT = "'Segoe UI', Ubuntu, 'Helvetica Neue', Helvetica, Arial, sans-serif";
const MONO = "'JetBrains Mono', 'Fira Code', Consolas, 'Courier New', monospace";

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmt = (n) => Number(n).toLocaleString("en-US");

// ---------------------------------------------------------------- data

async function gql(query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "profile-cards" },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(`GraphQL error: ${JSON.stringify(json.errors || json)}`);
  return json.data;
}

async function fetchData() {
  const base = await gql(
    `query($login: String!) {
      user(login: $login) {
        name
        followers { totalCount }
        repositories(ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC, first: 100) {
          totalCount
          nodes {
            stargazerCount
            languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
              edges { size node { name color } }
            }
          }
        }
        contributionsCollection {
          contributionYears
          totalCommitContributions
          totalPullRequestContributions
          totalIssueContributions
          restrictedContributionsCount
          contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
        }
      }
    }`,
    { login: USER }
  );
  const u = base.user;
  const cc = u.contributionsCollection;

  // Every year's calendar, for all-time XP and the longest streak.
  const days = new Map();
  let allTime = 0;
  for (const year of cc.contributionYears) {
    const d = await gql(
      `query($login: String!, $from: DateTime!, $to: DateTime!) {
        user(login: $login) { contributionsCollection(from: $from, to: $to) {
          contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
        } }
      }`,
      { login: USER, from: `${year}-01-01T00:00:00Z`, to: `${year}-12-31T23:59:59Z` }
    );
    const cal = d.user.contributionsCollection.contributionCalendar;
    allTime += cal.totalContributions;
    for (const w of cal.weeks) for (const day of w.contributionDays) days.set(day.date, day.contributionCount);
  }
  for (const w of cc.contributionCalendar.weeks) for (const day of w.contributionDays) days.set(day.date, day.contributionCount);
  // A full-year query also returns the rest of the current year as zero-count days.
  // The default calendar ends today, so drop anything after its last day.
  const lastWeek = cc.contributionCalendar.weeks.at(-1).contributionDays;
  const today = lastWeek.at(-1).date;
  for (const date of [...days.keys()]) if (date > today) days.delete(date);

  const langs = new Map();
  let stars = 0;
  for (const r of u.repositories.nodes) {
    stars += r.stargazerCount;
    for (const e of r.languages.edges) {
      if (EXCLUDED_LANGUAGES.has(e.node.name)) continue;
      const cur = langs.get(e.node.name) || { size: 0, color: e.node.color };
      cur.size += e.size;
      langs.set(e.node.name, cur);
    }
  }

  return {
    yearContributions: cc.contributionCalendar.totalContributions,
    commits: cc.totalCommitContributions + cc.restrictedContributionsCount,
    prs: cc.totalPullRequestContributions,
    issues: cc.totalIssueContributions,
    repos: u.repositories.totalCount,
    stars,
    followers: u.followers.totalCount,
    allTime,
    days,
    langs,
  };
}

function mockData() {
  const days = new Map();
  const today = new Date();
  for (let i = 400; i >= 0; i--) {
    const d = new Date(today);
    d.setUTCDate(d.getUTCDate() - i);
    const n = Math.max(0, Math.round(Math.sin(i / 5) * 4 + Math.random() * 6 - 1));
    days.set(d.toISOString().slice(0, 10), i < 9 ? 2 + (i % 4) : n);
  }
  const langs = new Map(
    Object.entries({
      JavaScript: [520000, "#f1e05a"],
      Python: [310000, "#3572A5"],
      TypeScript: [190000, "#3178c6"],
      Java: [120000, "#b07219"],
      MATLAB: [40000, "#e16737"],
      CSS: [30000, "#563d7c"],
      HTML: [12000, "#e34c26"],
    }).map(([k, [size, color]]) => [k, { size, color }])
  );
  return { yearContributions: 812, commits: 640, prs: 23, issues: 9, repos: 11, stars: 3, followers: 1, allTime: 1130, days, langs };
}

// ---------------------------------------------------------------- derived stats

function streaks(days) {
  const dates = [...days.keys()].sort();
  let longest = 0;
  let run = 0;
  let prev = null;
  for (const d of dates) {
    const consecutive = prev && (Date.parse(d) - Date.parse(prev)) / 86400000 === 1;
    if (days.get(d) > 0) run = consecutive || run === 0 ? run + 1 : 1;
    else run = 0;
    longest = Math.max(longest, run);
    prev = d;
  }
  // Current streak: count back from the latest day; a quiet "today" doesn't break it yet.
  let current = 0;
  let i = dates.length - 1;
  if (i >= 0 && days.get(dates[i]) === 0) i--;
  for (; i >= 0 && days.get(dates[i]) > 0; i--) current++;
  return { current, longest };
}

// XP = all-time contributions. Reaching level n costs 25·n·(n−1) XP in total.
function level(xp) {
  const lv = Math.max(1, Math.floor((1 + Math.sqrt(1 + xp / 6.25)) / 2));
  const floor = 25 * lv * (lv - 1);
  const next = 25 * (lv + 1) * lv;
  return { lv, into: xp - floor, need: next - floor, next };
}

// ---------------------------------------------------------------- svg helpers

const frame = (w, h, body, title) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(title)}">
<title>${esc(title)}</title>
<style>
  .t{font-family:${FONT};fill:${C.text}}
  .m{font-family:${MONO}}
  .muted{fill:${C.muted}}
  .fade{opacity:0;animation:fade .6s ease-out forwards}
  @keyframes fade{to{opacity:1}}
  @keyframes grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
  @keyframes draw{to{stroke-dashoffset:0}}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.35}}
  @media (prefers-reduced-motion: reduce){*{animation:none!important;opacity:1!important}}
</style>
<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="14" fill="${C.bg}" stroke="${C.border}"/>
${body}
</svg>
`;

const header = (x, y, label, color) =>
  `<text x="${x}" y="${y}" class="t m" font-size="11" letter-spacing="2" fill="${color}" font-weight="700">${esc(label)}</text>`;

// ---------------------------------------------------------------- player card

function playerCard(d) {
  const W = 850;
  const H = 270;
  const s = streaks(d.days);
  const L = level(d.allTime);
  const pct = Math.min(1, L.into / L.need);

  const stats = [
    ["CONTRIBUTIONS", fmt(d.yearContributions), "past year", C.blue],
    ["COMMITS", fmt(d.commits), "past year", C.cyan],
    ["PULL REQUESTS", fmt(d.prs), "past year", C.purple],
    ["CURRENT STREAK", `${s.current}d`, "days in a row", C.orange],
    ["LONGEST STREAK", `${s.longest}d`, "personal best", C.yellow],
    ["PUBLIC REPOS", fmt(d.repos), `${fmt(d.stars)} ★ earned`, C.green],
  ];

  const achievements = [
    ["🔥", "On Fire", "7-day streak", s.longest >= 7],
    ["🗓️", "Steady", "30-day streak", s.longest >= 30],
    ["⚡", "Century", "100 contributions / yr", d.yearContributions >= 100],
    ["🚀", "Shipper", "10 public repos", d.repos >= 10],
    ["🤝", "Team Up", "10 pull requests / yr", d.prs >= 10],
    ["🌟", "Stellar", "10 stars earned", d.stars >= 10],
  ];
  const unlocked = achievements.filter((a) => a[3]).length;

  // Left column: identity + level
  let body = `
<g class="fade">
  ${header(28, 36, "PLAYER CARD", C.purple)}
  <text x="28" y="74" class="t" font-size="30" font-weight="700">Lishika</text>
  <text x="28" y="98" class="t muted" font-size="13">Full-Stack · ML · Systems</text>
  <text x="28" y="118" class="t muted" font-size="13">Guild: IGDTUW</text>
</g>
<g class="fade" style="animation-delay:.15s">
  <polygon points="254,30 286,48 286,84 254,102 222,84 222,48" fill="${C.panel}" stroke="${C.purple}" stroke-width="2"/>
  <text x="254" y="58" text-anchor="middle" class="t m" font-size="10" fill="${C.purple}" font-weight="700">LEVEL</text>
  <text x="254" y="84" text-anchor="middle" class="t" font-size="24" font-weight="800">${L.lv}</text>
</g>
<g class="fade" style="animation-delay:.3s">
  <text x="28" y="152" class="t m" font-size="11" fill="${C.muted}">XP</text>
  <text x="290" y="152" text-anchor="end" class="t m" font-size="11" fill="${C.muted}">${fmt(L.into)} / ${fmt(L.need)} → LV ${L.lv + 1}</text>
  <rect x="28" y="160" width="262" height="10" rx="5" fill="${C.panel}" stroke="${C.border}"/>
  <rect x="28" y="160" width="${Math.max(10, 262 * pct).toFixed(1)}" height="10" rx="5" fill="url(#xp)" style="transform-origin:28px 0;animation:grow 1.2s .4s cubic-bezier(.2,.8,.2,1) both"/>
  <text x="28" y="190" class="t" font-size="11" fill="${C.faint}">1 XP per contribution · ${fmt(d.allTime)} XP all-time</text>
</g>
<g class="fade" style="animation-delay:.45s">
  ${header(28, 222, "CURRENT QUEST", C.orange)}
  <text x="28" y="244" class="t" font-size="12.5">🎯 Advanced DSA · MERN stack · AI-ML</text>
</g>
<defs>
  <linearGradient id="xp" x1="0" x2="1"><stop offset="0" stop-color="${C.purple}"/><stop offset="1" stop-color="${C.cyan}"/></linearGradient>
</defs>
<line x1="318" y1="28" x2="318" y2="242" stroke="${C.border}"/>`;

  // Right: stats grid (3 x 2)
  body += header(342, 36, "STATS", C.blue);
  stats.forEach(([label, value, sub, color], i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    const x = 342 + col * 166;
    const y = 50 + row * 70;
    body += `
<g class="fade" style="animation-delay:${0.2 + i * 0.08}s">
  <rect x="${x}" y="${y}" width="154" height="60" rx="10" fill="${C.panel}" stroke="${C.border}"/>
  <rect x="${x}" y="${y + 14}" width="3" height="32" rx="1.5" fill="${color}"/>
  <text x="${x + 14}" y="${y + 19}" class="t m" font-size="9" fill="${C.muted}" letter-spacing="1">${label}</text>
  <text x="${x + 14}" y="${y + 43}" class="t" font-size="20" font-weight="700" fill="${color}">${esc(value)}</text>
  <text x="${x + 146}" y="${y + 43}" text-anchor="end" class="t" font-size="10" fill="${C.faint}">${esc(sub)}</text>
</g>`;
  });

  // Bottom right: achievement chips
  body += `<text x="342" y="210" class="t m" font-size="11" letter-spacing="2" fill="${C.green}" font-weight="700">ACHIEVEMENTS</text>
<text x="830" y="210" text-anchor="end" class="t m" font-size="11" fill="${C.muted}">${unlocked}/${achievements.length} unlocked</text>`;
  achievements.forEach(([icon, name, desc, ok], i) => {
    const x = 342 + i * 82;  // 6 chips × 78px + 4px gaps = 488px
    const y = 220;
    body += `
<g class="fade" style="animation-delay:${0.6 + i * 0.07}s" opacity="${ok ? 1 : 0.38}">
  <title>${esc(name)}: ${esc(desc)}${ok ? " (unlocked)" : " (locked)"}</title>
  <rect x="${x}" y="${y}" width="78" height="30" rx="15" fill="${ok ? C.panel : C.bg}" stroke="${ok ? C.green : C.faint}" ${ok ? "" : 'stroke-dasharray="3 3"'}/>
  <text x="${x + 16}" y="${y + 20}" text-anchor="middle" font-size="13">${ok ? icon : "🔒"}</text>
  <text x="${x + 29}" y="${y + 19}" class="t" font-size="9.5" font-weight="600" fill="${ok ? C.text : C.muted}">${esc(name)}</text>
</g>`;
  });

  return frame(W, H, body, `Lishika's GitHub player card: level ${L.lv}, ${d.yearContributions} contributions in the past year`);
}

// ---------------------------------------------------------------- languages card

function languagesCard(d) {
  const W = 420;
  const H = 210;
  const total = [...d.langs.values()].reduce((a, b) => a + b.size, 0) || 1;
  const sorted = [...d.langs.entries()].sort((a, b) => b[1].size - a[1].size);
  const top = sorted.slice(0, 6);
  const rest = sorted.slice(6).reduce((a, [, v]) => a + v.size, 0);
  if (rest > 0) top.push(["Other", { size: rest, color: C.faint }]);

  let body = header(24, 34, "LANGUAGE XP", C.cyan);
  body += `<text x="396" y="34" text-anchor="end" class="t" font-size="11" fill="${C.muted}">by code in public repos</text>`;
  body += `<clipPath id="bar"><rect x="24" y="50" width="372" height="12" rx="6"/></clipPath><g clip-path="url(#bar)" style="transform-origin:24px 0;animation:grow 1s .1s cubic-bezier(.2,.8,.2,1) both">`;
  let x = 24;
  for (const [, v] of top) {
    const w = (v.size / total) * 372;
    body += `<rect x="${x.toFixed(2)}" y="50" width="${(w + 0.5).toFixed(2)}" height="12" fill="${v.color || C.muted}"/>`;
    x += w;
  }
  body += `</g>`;
  top.forEach(([name, v], i) => {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const lx = 24 + col * 190;
    const ly = 92 + row * 28;
    const p = ((v.size / total) * 100).toFixed(1);
    body += `
<g class="fade" style="animation-delay:${0.3 + i * 0.07}s">
  <circle cx="${lx + 6}" cy="${ly - 4}" r="5" fill="${v.color || C.muted}"/>
  <text x="${lx + 18}" y="${ly}" class="t" font-size="13">${esc(name)}</text>
  <text x="${lx + 176}" y="${ly}" text-anchor="end" class="t m" font-size="12" fill="${C.muted}">${p}%</text>
</g>`;
  });
  return frame(W, H, body, "Most used languages across public repositories");
}

// ---------------------------------------------------------------- activity card

function activityCard(d) {
  const W = 420;
  const H = 210;
  const dates = [...d.days.keys()].sort().slice(-30);
  const vals = dates.map((k) => d.days.get(k));
  const max = Math.max(4, ...vals);
  const x0 = 34;
  const x1 = 400;
  const y0 = 170;
  const y1 = 56;
  const px = (i) => x0 + (i / (vals.length - 1)) * (x1 - x0);
  const py = (v) => y0 - (v / max) * (y0 - y1);

  // Smooth path (Catmull-Rom → Bézier)
  const pts = vals.map((v, i) => [px(i), py(v)]);
  let path = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] || p2;
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, Math.min(y0, p1[1] + (p2[1] - p0[1]) / 6)];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, Math.min(y0, p2[1] - (p3[1] - p1[1]) / 6)];
    path += ` C${c1[0].toFixed(1)},${c1[1].toFixed(1)} ${c2[0].toFixed(1)},${c2[1].toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  const area = `${path} L${x1},${y0} L${x0},${y0} Z`;
  const total = vals.reduce((a, b) => a + b, 0);
  const active = vals.filter((v) => v > 0).length;
  const label = (k) => new Date(`${k}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

  let body = header(24, 34, "LAST 30 DAYS", C.green);
  body += `<text x="396" y="34" text-anchor="end" class="t" font-size="11" fill="${C.muted}">${fmt(total)} contributions · ${active}/30 active days</text>
<defs><linearGradient id="area" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${C.green}" stop-opacity=".35"/><stop offset="1" stop-color="${C.green}" stop-opacity="0"/></linearGradient></defs>`;
  for (let g = 0; g <= 2; g++) {
    const gy = y0 - (g / 2) * (y0 - y1);
    body += `<line x1="${x0}" y1="${gy}" x2="${x1}" y2="${gy}" stroke="${C.border}" stroke-dasharray="2 4"/>
<text x="${x0 - 8}" y="${gy + 4}" text-anchor="end" class="t m" font-size="9" fill="${C.faint}">${Math.round((g / 2) * max)}</text>`;
  }
  body += `<path d="${area}" fill="url(#area)" class="fade" style="animation-delay:.6s"/>
<path d="${path}" fill="none" stroke="${C.green}" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="1200" stroke-dashoffset="1200" style="animation:draw 1.6s .1s ease-out forwards"/>`;
  pts.forEach(([x, y], i) => {
    if (vals[i] > 0) body += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.4" fill="${C.bg}" stroke="${C.green}" stroke-width="1.5" class="fade" style="animation-delay:${(0.5 + i * 0.03).toFixed(2)}s"><title>${label(dates[i])}: ${vals[i]}</title></circle>`;
  });
  const last = pts[pts.length - 1];
  body += `<circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="4" fill="${C.green}" style="animation:pulse 2s infinite"/>`;
  [0, 10, 20, 29].forEach((i) => {
    body += `<text x="${px(i).toFixed(1)}" y="190" text-anchor="${i === 0 ? "start" : i === 29 ? "end" : "middle"}" class="t m" font-size="9" fill="${C.muted}">${label(dates[i])}</text>`;
  });
  return frame(W, H, body, "Contribution activity over the last 30 days");
}

// ---------------------------------------------------------------- main

const data = process.env.MOCK ? mockData() : await fetchData();
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "player-card.svg"), playerCard(data));
writeFileSync(join(OUT, "languages.svg"), languagesCard(data));
writeFileSync(join(OUT, "activity.svg"), activityCard(data));
console.log(`Cards written to ${OUT}/ (level ${level(data.allTime).lv}, ${data.yearContributions} contributions past year)`);
