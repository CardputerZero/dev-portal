import { compareDebVersions } from "../../site/debparse.js";

// GitHub Search lets us filter by the submitter BEFORE paging. Open reviews
// and validation issues never expire; closed PRs are retained for 30 days.
export const HISTORY_DAYS = 30;

async function searchAll(gh, query, now, range = null) {
  const items = [];
  const datedQuery = range ? query + " created:" + range.map(sec =>
    new Date(sec * 1000).toISOString().replace(".000Z", "Z")).join("..") : query;
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ q: datedQuery, sort: "created", order: "desc", per_page: "100", page: String(page) });
    const resp = await gh("/search/issues?" + params);
    if (!resp.ok) throw new Error("GitHub submissions search failed: HTTP " + resp.status);
    const result = await resp.json();
    // Partition oversized result sets by creation time rather than silently
    // stopping at GitHub Search's 1,000-result cap.
    if (result.total_count > 1000) {
      const [start, end] = range || [0, Math.floor(now / 1000)];
      if (start >= end) throw new Error("GitHub submissions search incomplete");
      const mid = Math.floor((start + end) / 2);
      const chunks = await Promise.all([
        searchAll(gh, query, now, [mid + 1, end]), searchAll(gh, query, now, [start, mid])
      ]);
      return chunks.flat();
    }
    if (result.incomplete_results || !Array.isArray(result.items) || !Number.isInteger(result.total_count)) {
      throw new Error("GitHub submissions search incomplete");
    }
    items.push(...result.items);
    if (items.length >= result.total_count) return items;
    if (result.items.length < 100) throw new Error("GitHub submissions search incomplete");
  }
}

function parsePR(pr) {
  const name = /^publish: ([a-z0-9][a-z0-9+.-]*) (\S+)/.exec(pr.title || "");
  if (!name || !pr.pull_request) return null;
  const portal = /\(portal submission by @([\w-]+)\)$/i.exec(pr.title);
  const actor = pr.user?.login || "";
  const submitter = (portal && actor === "github-actions[bot]" ? portal[1] : actor).toLowerCase();
  if (!submitter) return null;
  return { package: name[1], version: name[2], submitter,
    state: pr.pull_request.merged_at ? "merged" : pr.state,
    url: pr.html_url, created_at: pr.created_at, merged_at: pr.pull_request.merged_at };
}

function parseIssue(issue) {
  if (issue.pull_request || issue.state !== "open" || issue.user?.login !== "github-actions[bot]") return null;
  const title = /^portal submission failed: (.+)$/.exec(issue.title || "");
  const body = /^@([\w-]+) your portal submission of `([^`]+)` failed validation:/.exec(issue.body || "");
  if (!title || !body || title[1] !== body[2]) return null;
  const deb = /^([a-z0-9][a-z0-9+.-]*)_([^_]+)_([^_]+)\.deb$/.exec(title[1]);
  const listing = /^([a-z0-9][a-z0-9+.-]*) store listing$/.exec(title[1]);
  if (!deb && !listing) return null;
  return { package: (deb || listing)[1], version: deb ? deb[2] : null,
    submitter: body[1].toLowerCase(), state: "failed", url: issue.html_url, created_at: issue.created_at };
}

// Withdrawals can be authored by the portal bot or a maintainer, so a
// submitter-scoped search alone misses them. Never expose those rows to users.
function parseWithdrawal(pr) {
  const merged = pr.pull_request?.merged_at;
  if (!merged) return null;
  const remove = /^unpublish: ([a-z0-9][a-z0-9+.-]*) (\S+)(?: \(portal request by @[\w-]+\))?$/.exec(pr.title || "");
  if (remove) return { package: remove[1], version: remove[2], merged };
  const takedown = /^takedown: ([a-z0-9][a-z0-9+.-]*)$/.exec(pr.title || "");
  return takedown ? { package: takedown[1], version: null, merged } : null;
}

function withdrawn(sub, removals) {
  // The store retires older versions when publishing an update. Withdrawing
  // that update must not resurrect retired versions as pending. A subsequent
  // publication (including a re-release of the same version) is independent.
  return sub.state === "merged" && removals.some(r =>
    r.package === sub.package && r.merged > sub.merged_at &&
    (r.version === null || compareDebVersions(sub.version, r.version) <= 0));
}

export async function fetchMySubmissions(gh, repo, login, admin, now = Date.now()) {
  const me = login.toLowerCase();
  const base = "repo:" + repo;
  const cutoff = new Date(now - HISTORY_DAYS * 86400000).toISOString().slice(0, 10);
  const prScopes = admin
    ? [base + " is:pr in:title publish"]
    : [base + " is:pr in:title publish author:" + me,
       base + ' is:pr in:title "portal submission by @' + me + '"'];
  const queries = prScopes.flatMap(scope => [scope + " is:open", scope + " is:closed closed:>=" + cutoff]);
  queries.push(base + ' is:issue is:open in:title "portal submission failed"' + (admin ? "" : " mentions:" + me));
  queries.push(base + " is:pr is:merged base:main in:title (unpublish OR takedown) merged:>=" + cutoff);
  const groups = await Promise.all(queries.map(q => searchAll(gh, q, now)));
  const removals = groups.pop().map(parseWithdrawal).filter(Boolean);
  const unique = new Map();
  for (const item of groups.flat()) {
    const sub = item.pull_request ? parsePR(item) : parseIssue(item);
    if (sub && (admin || sub.submitter === me)) unique.set(item.number, sub);
  }
  return [...unique.values()].filter(sub => !withdrawn(sub, removals))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}
