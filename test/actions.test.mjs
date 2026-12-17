// Replay recorded gate verdicts offline. Mock Forge calls to check their order.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const FEED = "https://example.hello.atlassian-dev.net/x1/feed";
const fixture = (name) => JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), "utf8"));
const LIVE = { 2: fixture("feed-pr2-live"), 3: fixture("feed-pr3-live"), 4: fixture("feed-pr4-live") };
const KAN3 = fixture("feed-kan3");

let env;
function reset() {
  env = {
    calls: [],
    graphRequests: [],
    store: new Map([["gate:feedUrl", FEED]]),
    admin: true,
    issue: { status: 200, body: { id: "10003", fields: { summary: "Generated fixture rows", status: { name: "In Progress" } } } },
    graph: () => ({ data: { objects: [] } }),
    tenant: { status: 200, body: { cloudId: "app-cloud" } },
    feed: (q) => {
      if (q.jira) return [200, KAN3];
      if (q.live === "1") return [200, LIVE[q.pr]];
      return [404, { error: "no stored verdict; call with live=1 to evaluate now" }];
    },
  };
}

// The real graph answers only the fields a query selects, so the fake trims its canned answer the same way;
// otherwise a field dropped from the query would still reach the result.
function selection(query) {
  const tokens = query.replace(/\([^)]*\)/g, "").match(/\.\.\.\s*on\s+\w+|\w+|[{}]/g);
  let i = tokens.indexOf("{") + 1;
  const set = () => {
    const fields = [];
    while (tokens[i] !== "}") {
      const t = tokens[i++];
      const sub = tokens[i] === "{" ? (i++, set()) : null;
      fields.push(t.startsWith("...") ? { on: t.split(/\s+/).pop(), sub } : { name: t, sub });
    }
    i++;
    return fields;
  };
  return set();
}
const pick = (v, sel) => {
  if (v == null || !sel) return v;
  if (Array.isArray(v)) return v.map((x) => pick(x, sel));
  const out = {};
  for (const f of sel) {
    if (f.on) v.__typename === f.on && Object.assign(out, pick(v, f.sub));
    else if (f.name in v) out[f.name] = pick(v[f.name], f.sub);
  }
  return out;
};

globalThis.__explainerFakes = {
  api: {
    asUser: () => ({
      requestJira: async (path) => {
        env.calls.push(`jira ${path}`);
        if (path.includes("mypermissions")) return Response.json({ permissions: { ADMINISTER: { havePermission: env.admin } } });
        if (env.issue instanceof Error) throw env.issue;
        return Response.json(env.issue.body, { status: env.issue.status });
      },
      requestTeamworkGraph: async (query, vars, op) => {
        env.calls.push(`graph ${op} ${vars.id}`);
        env.graphRequests.push({ query, vars, op });
        const named = /^\s*query\s+(\w+)/.exec(query)?.[1];
        if (op && named !== op) return Response.json({ errors: [{ message: `operation name ${op} does not match query ${named}` }] }, { status: 400 });
        const body = env.graph(vars);
        return Response.json(body.data ? { ...body, data: pick(body.data, selection(query)) } : body);
      },
    }),
    asApp: () => ({
      requestJira: async (path) => {
        env.calls.push(`app ${path}`);
        if (env.tenant instanceof Error) throw env.tenant;
        if (path !== "/_edge/tenant_info") return Response.json({ error: "not found" }, { status: 404 });
        const { status, body } = env.tenant;
        return typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status });
      },
    }),
  },
  fetch: async (url) => {
    const u = new URL(url);
    const q = Object.fromEntries(u.searchParams);
    env.calls.push(`feed ${u.search}`);
    const [status, body] = env.feed(q);
    return typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status });
  },
  kvs: {
    get: async (k) => env.store.get(k),
    set: async (k, v) => void env.store.set(k, v),
  },
};

const fake = (code) => "data:text/javascript," + encodeURIComponent(code);
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === "@forge/api") {
      return {
        url: fake("const f = globalThis.__explainerFakes; export default f.api; export const fetch = f.fetch; export const route = String.raw;"),
        shortCircuit: true,
      };
    }
    if (id === "@forge/kvs") return { url: fake("export const kvs = globalThis.__explainerFakes.kvs;"), shortCircuit: true };
    return next(id, context);
  },
});
const app = await import("../src/index.js");
const { RULES, unblockHint, DEFAULT_POLICY } = await import("../src/rules.js");
hooks.deregister();

test.beforeEach(reset);

test("every handler named in manifest.yml is exported by src/index.js", () => {
  const manifest = readFileSync(new URL("../manifest.yml", import.meta.url), "utf8");
  const handlers = [...manifest.matchAll(/handler:\s*index\.(\w+)/g)].map((m) => m[1]);
  assert.equal(handlers.length, 6);
  for (const h of handlers) assert.equal(typeof app[h], "function", h);
});

test("connect-gate rejects a URL that is not a Forge web trigger before asking Jira anything", async () => {
  const out = await app.connectGate({ feedUrl: "https://evil.example.com/x1/feed" });
  assert.match(out, /does not look like a Forge web trigger URL/);
  assert.deepEqual(env.calls, []);
});

test("connect-gate refuses a user who is not a Jira administrator and keeps the old feed", async () => {
  env.admin = false;
  const out = await app.connectGate({ feedUrl: "https://other.hello.atlassian-dev.net/x1/new" });
  assert.match(out, /Only a Jira administrator/);
  assert.equal(env.store.get("gate:feedUrl"), FEED);
});

test("connect-gate stores the feed for an administrator", async () => {
  env.store.clear();
  const out = await app.connectGate({ feedUrl: " https://other.hello.atlassian-dev.net/x1/new " });
  assert.match(out, /^Connected\. I will read verdicts from the gate at other\.hello\.atlassian-dev\.net/);
  assert.equal(env.store.get("gate:feedUrl"), "https://other.hello.atlassian-dev.net/x1/new");
});

test("an unconnected site is told to connect, and the feed is never called", async () => {
  env.store.clear();
  const out = await app.explainPullRequest({ workspace: "hanvigo-dev", repository: "gate-demo", pullRequestId: 2 });
  assert.match(out, /not connected to a Merge Policy Gate yet/);
  assert.deepEqual(env.calls, []);
});

test("PR 2 (recorded): held under §2.1 and §2.2, each with its unblock step", async () => {
  const out = await app.explainPullRequest({ workspace: "hanvigo-dev", repository: "gate-demo", pullRequestId: 2 });
  assert.deepEqual(env.calls, ["feed ?workspace=hanvigo-dev&repository=gate-demo&pr=2&live=1"]);
  assert.equal(out.verdict, "held");
  assert.equal(out.pullRequest, "hanvigo-dev/gate-demo#2");
  assert.deepEqual(out.reasons, [
    "§2.1 protected paths changed without a human approval: Dockerfile",
    "§2.2 dependency changes need a human approval: httpx (major)",
  ]);
  assert.equal(out.howToUnblock.length, 2);
  assert.match(out.howToUnblock[0], /^§2\.1: Ask a reviewer who is not the author to approve/);
  assert.match(out.howToUnblock[1], /^§2\.2: Get a reviewer's approval for the major bump/);
});

test("PR 3 (recorded): held under §3.4 only, the fix is splitting or raising the limit", async () => {
  const out = await app.explainPullRequest({ workspace: "hanvigo-dev", repository: "gate-demo", pullRequestId: 3 });
  assert.equal(out.verdict, "held");
  assert.deepEqual(out.reasons, ["§3.4 size limit exceeded: 520 lines / 1 files (max 400 / 20)"]);
  assert.equal(out.howToUnblock.length, 1);
  assert.match(out.howToUnblock[0], /^§3\.4: Split the pull request .*, or raise the limits in MERGE-POLICY\.md/);
});

test("PR 4 (recorded): the same httpx bump passes after a non-author approves it", async () => {
  const out = await app.explainPullRequest({ workspace: "hanvigo-dev", repository: "gate-demo", pullRequestId: 4 });
  assert.equal(out.verdict, "pass");
  assert.equal(out.facts.approvalsByOthers, 1);
  assert.ok(out.rulesCited.includes("§3.6"));
  assert.deepEqual(out.howToUnblock, []);
});

// A throwing feed handler rejects the fake fetch, which is what a DNS or TLS failure looks like.
const unreachable = () => {
  throw new Error("getaddrinfo ENOTFOUND");
};

test("explain-pull-request reports an unreachable gate instead of throwing", async () => {
  env.feed = unreachable;
  const out = await app.explainPullRequest({ workspace: "hanvigo-dev", repository: "gate-demo", pullRequestId: 2 });
  assert.equal(out, "I could not evaluate hanvigo-dev/gate-demo#2: the gate could not be reached (getaddrinfo ENOTFOUND).");
});

// No HTTP answer came back, so the message must not quote a status code or claim nothing was stored.
test("stored-verdict with the gate unreachable says it could not be reached", async () => {
  env.feed = unreachable;
  const out = await app.storedVerdict({ workspace: "hanvigo-dev", repository: "gate-demo", pullRequestId: 3 });
  assert.equal(out, "I could not read the stored verdict for hanvigo-dev/gate-demo#3: the gate could not be reached (getaddrinfo ENOTFOUND).");
});

test("stored-verdict quotes the HTTP status when the gate did answer", async () => {
  env.feed = () => [500, { error: "boom" }];
  const out = await app.storedVerdict({ workspace: "hanvigo-dev", repository: "gate-demo", pullRequestId: 3 });
  assert.equal(out, "I could not read the stored verdict for hanvigo-dev/gate-demo#3: the gate answered 500: boom.");
});

test("stored-verdict returns what the merge check stored, without asking for a live run", async () => {
  env.feed = (q) => (q.live ? [500, { error: "unexpected live call" }] : [200, KAN3.pullRequests[0]]);
  const out = await app.storedVerdict({ workspace: "hanvigo-dev", repository: "gate-demo", pullRequestId: 3 });
  assert.deepEqual(env.calls, ["feed ?workspace=hanvigo-dev&repository=gate-demo&pr=3"]);
  assert.equal(out.verdict, "held");
  assert.equal(out.evaluatedAt, KAN3.pullRequests[0].evaluatedAt);
});

test("stored-verdict: a pull request the merge check has not seen yet gets the 404 explanation", async () => {
  const out = await app.storedVerdict({ workspace: "hanvigo-dev", repository: "gate-demo", pullRequestId: 99 });
  assert.deepEqual(env.calls, ["feed ?workspace=hanvigo-dev&repository=gate-demo&pr=99"]);
  assert.match(out, /has not stored a verdict for hanvigo-dev\/gate-demo#99 yet/);
});

test("missing pull request fields are asked for, not sent to the gate", async () => {
  for (const fn of [app.explainPullRequest, app.storedVerdict]) {
    assert.match(await fn({ workspace: "hanvigo-dev", repository: "gate-demo" }), /I need the workspace, the repository and the pull request number/);
  }
  assert.deepEqual(env.calls, []);
});

test("explain-rule accepts '2.2', '§2.2' and 'rule 2.2'; an unknown rule lists the known ones", async () => {
  for (const ruleId of ["2.2", "§2.2", "rule 2.2"]) {
    const out = await app.explainRule({ ruleId });
    assert.equal(out.rule, "§2.2");
    assert.equal(out.text, RULES["§2.2"]);
  }
  const unknown = await app.explainRule({ ruleId: "9.9" });
  assert.deepEqual(unknown.known, Object.keys(RULES));
});

// §3.6 only defines what counts as an approval; it never holds a pull request on its own.
test("each blocking rule has a specific unblock hint", () => {
  const fallback = unblockHint("§0.0");
  for (const id of Object.keys(RULES).filter((r) => r !== "§3.6")) assert.notEqual(unblockHint(id), fallback, id);
});

const toYaml = (o, pad = "") =>
  Object.entries(o)
    .map(([k, v]) =>
      v && typeof v === "object" && !Array.isArray(v) ? `${pad}${k}:\n${toYaml(v, pad + "  ")}` : `${pad}${k}: ${JSON.stringify(v).replaceAll('","', '", "')}`,
    )
    .join("\n");

test("policy-template: the markdown block and the JSON defaults are the same policy", async () => {
  const md = await app.policyTemplate({});
  assert.equal(md.path, "MERGE-POLICY.md");
  // rules.js may be checked out with CRLF; the policy is the same either way.
  const text = md.content.replace(/\r\n/g, "\n");
  assert.match(text, /^  max_changed_lines: 400$/m);
  assert.match(text, /^  max_changed_files: 20$/m);
  const json = await app.policyTemplate({ format: "JSON" });
  assert.deepEqual(json.defaults, DEFAULT_POLICY);
  assert.deepEqual(json.defaults.limits, { max_changed_lines: 400, max_changed_files: 20 });
  const { version, ...policy } = json.defaults;
  assert.equal(version, 1);
  assert.ok(text.includes("```yaml\n# merge-policy\n" + toYaml(policy) + "\n```"), "YAML block differs from the JSON defaults");
  // The gate reads the first block it finds, in either opening its parser accepts, so a second block would make the
  // check above pass on the wrong one.
  const openings = text.match(/```yaml(?:[ \t]+merge-policy[ \t]*\n|[ \t]*\n[ \t]*#[ \t]*merge-policy[ \t]*\n)/g);
  assert.equal(openings.length, 1, "more than one policy block");
  for (const id of ["§2.1", "§2.2", "§3.4", "§3.5", "§3.6", "§4.1"]) assert.ok(text.includes(id), id);
});

test("work-item-pull-requests rejects a malformed key without calling anything", async () => {
  assert.match(await app.workItemPullRequests({ issueKey: "not a key" }, {}), /I need a Jira work item key/);
  assert.deepEqual(env.calls, []);
});

for (const status of [401, 403, 404]) {
  test(`work-item-pull-requests stops at Jira ${status}: no graph call, no feed call`, async () => {
    env.issue = { status, body: {} };
    const out = await app.workItemPullRequests({ issueKey: "kan-3" }, { cloudId: "c1" });
    assert.match(out, /no work item KAN-3 on this site, or you do not have access/);
    assert.equal(env.calls.length, 1);
    assert.match(env.calls[0], /^jira \/rest\/api\/3\/issue\/KAN-3\?/);
  });
}

test("work-item-pull-requests refuses when the user's Jira read cannot be made", async () => {
  env.issue = new Error("socket hang up");
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.match(out, /could not check that you can see KAN-3 \(socket hang up\), so I will not show it/);
  assert.equal(env.calls.length, 1);
});

test("KAN-3 (recorded): graph status drives the live re-check, PR 3 held under §3.4", async () => {
  env.graph = () => ({
    data: {
      objects: [{ id: "x", data: { __typename: "JiraWorkItem", key: "KAN-3", summary: "Generated fixture rows", status: { name: "In Review" }, assignee: { name: "Demo Reviewer" }, webUrl: "https://site/browse/KAN-3" } }],
      jiraWorkItemLinkedExternalPullRequests: {
        edges: [{ node: { __typename: "ExternalPullRequest", displayId: "3", title: "KAN-3: add generated fixture rows", url: "https://bitbucket.org/hanvigo-dev/gate-demo/pull-requests/3", status: "OPEN", provider: { name: "Bitbucket" }, reviewers: [{ approvalStatus: "UNAPPROVED" }] } }],
      },
    },
  });
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.deepEqual(env.calls, [
    "jira /rest/api/3/issue/KAN-3?fields=status,summary,assignee",
    "graph mpg_workItem ari:cloud:jira:c1:issue/10003",
    "feed ?jira=KAN-3",
    "feed ?workspace=hanvigo-dev&repository=gate-demo&pr=3&live=1&jiraStatus=In+Review",
  ]);
  // The status comes from objects(ids:); the real graph rejects the query without ids.
  const ari = "ari:cloud:jira:c1:issue/10003";
  assert.deepEqual(env.graphRequests.map((r) => r.vars), [{ id: ari, ids: [ari] }]);
  assert.match(env.graphRequests[0].query, /\$ids: \[ID!\]!/);
  assert.match(env.graphRequests[0].query, /objects\(ids: \$ids\)/);
  assert.match(env.graphRequests[0].query, /jiraWorkItemLinkedExternalPullRequests\(id: \$id,/);
  assert.equal(env.graphRequests[0].op, "mpg_workItem");
  assert.match(env.graphRequests[0].query, /^\s*query\s+mpg_workItem\s*\(\$id: ID!, \$ids: \[ID!\]!\)/);
  assert.match(env.graphRequests[0].query, /jiraWorkItemLinkedExternalPullRequests\(id: \$id, first: 25\)/);
  assert.equal(out.workItem.status, "In Review");
  assert.equal(out.workItem.statusSource, "teamwork-graph (asUser)");
  assert.equal(out.workItem.summary, "Generated fixture rows");
  assert.equal(out.workItem.assignee, "Demo Reviewer");
  assert.equal(out.workItem.url, "https://site/browse/KAN-3");
  assert.deepEqual(out.linkedPullRequestsInGraph.map((p) => [p.number, p.provider, p.approvals]), [["3", "Bitbucket", 0]]);
  assert.equal(out.gateVerdicts.length, 1);
  assert.equal(out.gateVerdicts[0].verdict, "held");
  assert.deepEqual(out.gateVerdicts[0].rulesCited, ["§2.1", "§2.2", "§3.4", "§3.5"]);
  assert.equal(out.gateVerdicts[0].evaluatedAt, LIVE[3].evaluatedAt);
  assert.equal(out.gateVerdicts[0].howToUnblock.length, 1);
  assert.match(out.gateVerdicts[0].howToUnblock[0], /^§3\.4: Split the pull request/);
  assert.equal(out.summary, "KAN-3 is In Review; 1 of 1 evaluated pull request(s) held.");
  assert.equal(out.graphNotes, undefined);
});

test("KAN-3 with an empty graph: status, summary and assignee come from the Jira REST read, the graph error is shown", async () => {
  env.issue.body.fields.assignee = { displayName: "REST Assignee" };
  env.graph = () => ({ errors: [{ message: "missing scope" }] });
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.equal(out.workItem.status, "In Progress");
  assert.equal(out.workItem.statusSource, "jira-rest");
  assert.equal(out.workItem.summary, "Generated fixture rows");
  assert.equal(out.workItem.assignee, "REST Assignee");
  assert.match(out.graphNotes[0], /missing scope/);
  assert.ok(env.calls.includes("feed ?workspace=hanvigo-dev&repository=gate-demo&pr=3&live=1&jiraStatus=In+Progress"));
});

test("a graph work item without a status: the REST status is used and labelled as REST", async () => {
  env.graph = () => ({ data: { objects: [{ id: "x", data: { __typename: "JiraWorkItem", key: "KAN-3", summary: "Generated fixture rows", status: null } }] } });
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.equal(out.workItem.status, "In Progress");
  assert.equal(out.workItem.statusSource, "jira-rest");
});

test("a graph item with no status still supplies its summary, assignee and every linked pull request", async () => {
  env.issue.body.fields = { summary: "Summary from REST", status: { name: "In Progress" }, assignee: { displayName: "REST Assignee" } };
  const pr = (n, extra) => ({
    __typename: "ExternalPullRequest",
    displayId: String(n),
    title: `KAN-3: part ${n}`,
    url: `https://bitbucket.org/hanvigo-dev/gate-demo/pull-requests/${n}`,
    provider: { name: "Bitbucket" },
    ...extra,
  });
  env.graph = () => ({
    data: {
      objects: [{ id: "x", data: { __typename: "JiraWorkItem", key: "KAN-3", summary: "Summary from the graph", status: null, assignee: { name: "Graph Assignee" }, webUrl: "https://site/browse/KAN-3" } }],
      jiraWorkItemLinkedExternalPullRequests: {
        edges: [
          { node: pr(3, { status: "OPEN", lastUpdatedAt: "2026-12-05T04:29:50Z", reviewers: [{ approvalStatus: "APPROVED" }, { approvalStatus: "UNAPPROVED" }, { approvalStatus: "APPROVED" }] }) },
          { node: pr(5, { status: "MERGED", lastUpdatedAt: "2026-12-11T07:09:57Z" }) },
        ],
      },
    },
  });
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.deepEqual(out.workItem, {
    key: "KAN-3",
    summary: "Summary from the graph",
    status: "In Progress",
    assignee: "Graph Assignee",
    url: "https://site/browse/KAN-3",
    statusSource: "jira-rest",
  });
  const link = (n) => ({ number: String(n), title: `KAN-3: part ${n}`, url: `https://bitbucket.org/hanvigo-dev/gate-demo/pull-requests/${n}`, provider: "Bitbucket" });
  assert.deepEqual(out.linkedPullRequestsInGraph, [
    { ...link(3), state: "OPEN", approvals: 2, lastUpdatedAt: "2026-12-05T04:29:50Z" },
    { ...link(5), state: "MERGED", approvals: 0, lastUpdatedAt: "2026-12-11T07:09:57Z" },
  ]);
});

// Without any status the §4.1 re-check has nothing to apply, so the stored verdict is the answer.
test("no status from the graph or REST: statusSource is null and the stored verdict stays", async () => {
  env.issue.body.fields.status = null;
  env.graph = () => ({ errors: [{ message: "missing scope" }] });
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.equal(out.workItem.status, null);
  assert.equal(out.workItem.statusSource, null);
  assert.ok(!env.calls.some((c) => c.includes("live=1")));
  assert.equal(out.gateVerdicts[0].evaluatedAt, KAN3.pullRequests[0].evaluatedAt);
  assert.equal(out.summary, "KAN-3 is in an unknown status; 1 of 1 evaluated pull request(s) held.");
});

test("the cloud id comes from installContext when the context has none", async () => {
  await app.workItemPullRequests({ issueKey: "KAN-3" }, { installContext: "ari:cloud:jira::site/0a1b2c3d-0000-4000-8000-000000000000" });
  assert.ok(env.calls.includes("graph mpg_workItem ari:cloud:jira:0a1b2c3d-0000-4000-8000-000000000000:issue/10003"));
  assert.ok(!env.calls.some((c) => c.startsWith("app ")));
});

test("with no cloud id in the context, the app's tenant_info supplies it", async () => {
  await app.workItemPullRequests({ issueKey: "KAN-3" }, {});
  assert.ok(env.calls.includes("app /_edge/tenant_info"));
  assert.ok(env.calls.includes("graph mpg_workItem ari:cloud:jira:app-cloud:issue/10003"));
});

// The user's REST read already succeeded, so losing the cloud id only costs the graph half of the answer.
const badTenant = {
  "throws": new Error("socket hang up"),
  "returns HTML": { status: 200, body: "<html>login</html>" },
  "returns HTTP 500": { status: 500, body: { cloudId: "from-an-error-page" } },
};
for (const [label, tenant] of Object.entries(badTenant)) {
  test(`tenant_info ${label}: no graph call, the answer still has the REST status and the gate verdicts`, async () => {
    env.tenant = tenant;
    const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, {});
    assert.ok(!env.calls.some((c) => c.startsWith("graph ")));
    assert.equal(out.workItem.status, "In Progress");
    assert.equal(out.workItem.statusSource, "jira-rest");
    assert.deepEqual(out.graphNotes, ["no cloudId in context"]);
    assert.equal(out.gateVerdicts.length, 1);
  });
}

test("Graph errors are omitted when the work item is available", async () => {
  env.graph = () => ({
    data: { objects: [{ id: "x", data: { __typename: "JiraWorkItem", key: "KAN-3", status: { name: "In Review" } } }] },
    errors: [{ message: "linked pull requests unavailable" }],
  });
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.equal(out.workItem.statusSource, "teamwork-graph (asUser)");
  assert.equal(out.graphNotes, undefined);
});

// Each case is PR 3's real answer turned into a pass (300 lines, under the limit) with one field changed, so only
// that field's check can keep the stored hold.
const passingPr3 = ({ facts, ...change } = {}) => ({
  ...LIVE[3],
  allowed: true,
  violated: [],
  satisfied: ["§2.1", "§2.2", "§3.4", "§3.5"],
  reasons: ["all policy rules satisfied"],
  ...change,
  facts: { ...LIVE[3].facts, changedLines: 300, ...facts },
});
const notThisPr = {
  "for another pull request number": passingPr3({ prId: 4 }),
  "for another repository": passingPr3({ repo: "gate-demo-fork" }),
  "for another workspace": passingPr3({ workspace: "someone-else" }),
  "for the same pull request now linked to KAN-9": passingPr3({ facts: { jira: { key: "KAN-9", found: true, status: null } } }),
  "with no Jira key": passingPr3({ facts: { jira: { found: false, status: null } } }),
  'with allowed set to the string "true"': passingPr3({ allowed: "true" }),
};
for (const [label, live] of Object.entries(notThisPr)) {
  test(`a live answer ${label} keeps the stored verdict`, async () => {
    env.feed = (q) => (q.jira ? [200, KAN3] : [200, live]);
    const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
    assert.equal(out.gateVerdicts[0].pullRequest, "hanvigo-dev/gate-demo#3");
    assert.equal(out.gateVerdicts[0].verdict, "held");
    assert.deepEqual(out.gateVerdicts[0].reasons, KAN3.pullRequests[0].reasons);
    assert.equal(out.gateVerdicts[0].evaluatedAt, KAN3.pullRequests[0].evaluatedAt);
  });
}

test("a live pass for the same pull request and key replaces the stored hold", async () => {
  const live = passingPr3();
  env.feed = (q) => (q.jira ? [200, KAN3] : [200, live]);
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.equal(out.gateVerdicts[0].verdict, "pass");
  assert.deepEqual(out.gateVerdicts[0].reasons, ["all policy rules satisfied"]);
  assert.equal(out.gateVerdicts[0].evaluatedAt, live.evaluatedAt);
  assert.deepEqual(out.gateVerdicts[0].howToUnblock, []);
  assert.equal(out.summary, "KAN-3 is In Progress; 0 of 1 evaluated pull request(s) held.");
});

test("a failed live re-check keeps the stored verdict", async () => {
  env.feed = (q) => (q.jira ? [200, KAN3] : [502, "<html>Bad gateway</html>"]);
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.equal(out.gateVerdicts[0].verdict, "held");
  assert.equal(out.gateVerdicts[0].evaluatedAt, KAN3.pullRequests[0].evaluatedAt);
});

test("a live re-check that cannot reach the gate keeps the stored reasons, hints and time", async () => {
  env.feed = (q) => (q.jira ? [200, KAN3] : unreachable());
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  const stored = KAN3.pullRequests[0];
  assert.deepEqual(out.gateVerdicts[0].reasons, stored.reasons);
  assert.deepEqual(out.gateVerdicts[0].howToUnblock, [`§3.4: ${unblockHint("§3.4")}`]);
  assert.equal(out.gateVerdicts[0].evaluatedAt, stored.evaluatedAt);
});

// Recorded from merge-policy-gate's evaluate(): PR 3 cut to 300 lines under a policy that only allows Done. The
// re-check passes the work item's real status, so the reason the gate holds it changes from size to status.
const heldUnder41 = {
  ...LIVE[3],
  title: "KAN-3: add generated fixture rows (first part)",
  allowed: false,
  violated: ["§4.1"],
  satisfied: ["§2.1", "§2.2", "§3.4", "§3.5"],
  reasons: ['§4.1 KAN-3 is "In Progress"; allowed: Done'],
  rules: ["§2.1", "§2.2", "§3.4", "§3.5", "§4.1"],
  facts: { ...LIVE[3].facts, changedLines: 300, jira: { key: "KAN-3", found: true, status: "In Progress" } },
};

test("a live re-check held under §4.1 replaces the stored §3.4 title, reasons, rules, hint and time", async () => {
  env.feed = (q) => (q.jira ? [200, KAN3] : [200, heldUnder41]);
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.ok(env.calls.includes("feed ?workspace=hanvigo-dev&repository=gate-demo&pr=3&live=1&jiraStatus=In+Progress"));
  assert.deepEqual(out.gateVerdicts, [
    {
      pullRequest: "hanvigo-dev/gate-demo#3",
      title: heldUnder41.title,
      verdict: "held",
      reasons: heldUnder41.reasons,
      rulesCited: heldUnder41.rules,
      evaluatedAt: heldUnder41.evaluatedAt,
      howToUnblock: [`§4.1: ${unblockHint("§4.1")}`],
    },
  ]);
});

// A proxy can put a well-formed body behind an error status; the status decides, not the shape.
test("a live re-check that is not a 200 keeps the stored verdict even when its body is a valid pass", async () => {
  env.feed = (q) => (q.jira ? [200, KAN3] : [502, passingPr3()]);
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.equal(out.gateVerdicts[0].verdict, "held");
  assert.equal(out.gateVerdicts[0].evaluatedAt, KAN3.pullRequests[0].evaluatedAt);
});

test("a feed answer that is not a list is unknown, not 'nothing evaluated'", async () => {
  env.feed = () => [200, "<html>login</html>"];
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.deepEqual(out.gateVerdicts, []);
  assert.equal(out.gateNote, "The gate answered, but not with a list of pull requests.");
  assert.match(out.summary, /could not be read, so which pull requests it evaluated is unknown/);
});

test("an unreachable gate makes the list unknown, not empty", async () => {
  env.feed = unreachable;
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.deepEqual(out.gateVerdicts, []);
  assert.equal(out.gateNote, "I could not read the gate's list for KAN-3: the gate could not be reached (getaddrinfo ENOTFOUND).");
  assert.match(out.summary, /could not be read, so which pull requests it evaluated is unknown/);
});

test("an empty list from the gate means nothing evaluated yet", async () => {
  env.feed = () => [200, { key: "KAN-3", pullRequests: [] }];
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.equal(out.summary, "KAN-3 is In Progress; the gate has not evaluated any pull request for it yet.");
});

test("at most five pull requests are re-checked per work item", async () => {
  const many = Array.from({ length: 7 }, (_, i) => ({ ...KAN3.pullRequests[0], prId: i + 1 }));
  env.feed = (q) => (q.jira ? [200, { key: "KAN-3", pullRequests: many }] : [200, { ...LIVE[3], prId: Number(q.pr) }]);
  const out = await app.workItemPullRequests({ issueKey: "KAN-3" }, { cloudId: "c1" });
  assert.equal(out.gateVerdicts.length, 5);
  const rechecked = env.calls.filter((c) => c.includes("live=1")).map((c) => new URLSearchParams(c.slice("feed ".length)).get("pr"));
  assert.deepEqual(rechecked, ["1", "2", "3", "4", "5"]);
});
