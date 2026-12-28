import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchMySubmissions } from "../worker/src/my-submissions.js";

const repo = "CardputerZero/packages";
const now = Date.parse("2026-11-27T00:00:00Z");
const pr = (number, title, login = "dev", state = "open", merged = null) => ({
  number, title, state, user: { login }, html_url: "https://github.com/" + repo + "/pull/" + number,
  created_at: "2026-11-25T00:00:00Z", pull_request: { merged_at: merged }
});
const failure = (number, login, file, state = "open") => ({
  number, title: "portal submission failed: " + file, state, user: { login: "github-actions[bot]" },
  body: "@" + login + " your portal submission of `" + file + "` failed validation:",
  created_at: "2026-11-25T00:00:00Z", html_url: "https://github.com/" + repo + "/issues/" + number
});
const json = (items, count = items.length) => Response.json({ total_count: count, incomplete_results: false, items });

test("developer-scoped pages recover old pending PRs and match both submission channels", async () => {
  const seen = [];
  const older = pr(836, "publish: calendar 0.1.5-m5stack1");
  const portal = pr(819, "publish: 2048 0.1.0-m5stack1 (portal submission by @dev)", "github-actions[bot]");
  const merged = pr(837, "publish: cardputeradv 0.1.5-m5stack2", "dev", "closed", "2026-11-26T12:00:00Z");
  const closed = pr(838, "publish: rejected 1", "dev", "closed");
  const gh = async path => {
    const p = new URL(path, "https://api.github.com").searchParams;
    const q = p.get("q");
    seen.push([q, p.get("page")]);
    assert.ok(q.includes("repo:" + repo));
    if (q.includes("is:issue")) {
      assert.ok(q.includes("mentions:dev"));
      return json([failure(818, "dev", "2048_0.1.0-m5stack1_arm64.deb"),
        failure(820, "other", "other_1_arm64.deb"), failure(821, "dev", "closed_1_arm64.deb", "closed")]);
    }
    if (q.includes("is:closed")) return json(q.includes("author:dev") ? [merged, closed] : []);
    if (q.includes("author:dev")) {
      if (p.get("page") === "1") return json(Array.from({length: 100}, (_, i) => pr(1000+i, "publish: test" + i + " 1")), 101);
      return json([older], 101);
    }
    return json([portal, pr(999, "publish: wrong 1 (portal submission by @dev)", "other")]);
  };
  const result = await fetchMySubmissions(gh, repo, "Dev", false, now);
  assert.ok(seen.some(([q, page]) => q.includes("author:dev") && page === "2"));
  for (const [pkg, state] of [["calendar","open"], ["2048","open"], ["2048","failed"], ["cardputeradv","merged"], ["rejected","closed"]]) {
    assert.ok(result.some(x => x.package === pkg && x.state === state), pkg + ":" + state);
  }
  assert.ok(result.every(x => x.submitter === "dev"));
  assert.ok(!result.some(x => x.package === "closed" || x.package === "wrong"));
});

test("admin sees all submitters, including listing failures", async () => {
  const result = await fetchMySubmissions(async path => {
    const q = new URL(path, "https://api.github.com").searchParams.get("q");
    assert.ok(!q.includes("author:") && !q.includes("mentions:"));
    return json(q.includes("is:issue") ? [failure(2, "other", "sample store listing")] :
      q.includes("is:open") ? [pr(1, "publish: app 1", "other")] : []);
  }, repo, "admin", true, now);
  assert.deepEqual(result.map(x => [x.package, x.version, x.state]), [["app","1","open"], ["sample",null,"failed"]]);
});

test("upstream errors and incomplete search results are not empty successes", async () => {
  await assert.rejects(fetchMySubmissions(async () => new Response("", { status: 503 }), repo, "dev", false, now), /503/);
  await assert.rejects(fetchMySubmissions(async () => Response.json({total_count: 20, incomplete_results: true, items: []}), repo, "dev", false, now), /incomplete/);
  await assert.rejects(fetchMySubmissions(async () => json([], 20), repo, "dev", false, now), /incomplete/);
});

test("overflowing GitHub search results are split instead of truncated", async () => {
  let partitions = 0;
  const result = await fetchMySubmissions(async path => {
    const q = new URL(path, "https://api.github.com").searchParams.get("q");
    if (!q.includes("author:dev") || !q.includes("is:open")) return json([]);
    if (!q.includes("created:")) return json([], 1001);
    return json([pr(++partitions, "publish: app" + partitions + " 1")]);
  }, repo, "dev", false, now);
  assert.equal(partitions, 2);
  assert.equal(result.length, 2);
});

test("a merged portal withdrawal removes earlier publications, including retired versions", async () => {
  const published = "2026-11-27T15:32:16Z";
  const removed = "2026-12-08T06:02:03Z";
  const rows = [
    pr(836, "publish: calendar 0.1.5-m5stack1", "zhuzhe1983", "closed", published),
    pr(135, "publish: calendar 0.1.4", "zhuzhe1983", "closed", published),
    pr(1393, "publish: cardputerzero-calendar 0.1.6-m5stack1", "zhuzhe1983", "closed", removed),
    pr(1904, "publish: cp0-tempo 0.1.0-m5stack1", "zhuzhe1983", "closed", removed),
  ];
  const gh = async path => {
    const q = new URL(path, "https://api.github.com").searchParams.get("q");
    if (q.includes("is:merged")) {
      assert.match(q, /base:main .*unpublish OR takedown.*merged:>=2026-11-27/);
      assert.ok(!q.includes("author:"));
      return json([pr(1415, "unpublish: calendar 0.1.5-m5stack1 (portal request by @zhuzhe1983)",
        "github-actions[bot]", "closed", removed)]);
    }
    return json(q.includes("is:closed") ? rows : []);
  };
  for (const admin of [true, false]) {
    const result = await fetchMySubmissions(gh, repo, "zhuzhe1983", admin, Date.parse("2026-12-27T00:00:00Z"));
    assert.deepEqual(result.map(x => x.package), ["cardputerzero-calendar", "cp0-tempo"]);
  }
});

test("only completed withdrawals affect history, preserving retries and later re-publications", async () => {
  const before = "2026-11-24T00:00:00Z", removed = "2026-11-25T00:00:00Z", after = "2026-11-26T00:00:00Z";
  const rows = [
    pr(1, "publish: app 1", "dev", "closed", before),
    pr(2, "publish: app 1", "dev", "closed", after),
    pr(3, "publish: app 2", "dev", "closed", before),
    pr(4, "publish: app 1"), pr(5, "publish: app 1", "dev", "closed"),
    pr(6, "publish: removed 2", "dev", "closed", before),
    pr(7, "publish: retained 1", "dev", "closed", before),
    failure(8, "dev", "app_1_arm64.deb"),
  ];
  const gh = async path => json(path.includes("is%3Amerged") ? [
    pr(10, "unpublish: app 1", "dev", "closed", removed),
    pr(11, "takedown: removed", "github-actions[bot]", "closed", removed),
    pr(12, "unpublish: retained 1", "dev", "closed"),
  ] : rows);
  const result = await fetchMySubmissions(gh, repo, "dev", false, now);
  assert.deepEqual(result.map(x => Number(x.url.split("/").at(-1))), [2, 3, 4, 5, 7, 8]);
});
