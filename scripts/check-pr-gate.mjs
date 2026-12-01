import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  const opts = {
    prNumber: null,
    repo: null,
    fixture: null,
    allowOpenAnalysis: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo" && argv[i + 1]) {
      opts.repo = argv[i + 1];
      i += 1;
    } else if (arg === "--fixture" && argv[i + 1]) {
      opts.fixture = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--allow-open-analysis") {
      opts.allowOpenAnalysis = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (/^\d+$/.test(arg) && opts.prNumber === null) {
      opts.prNumber = Number.parseInt(arg, 10);
    }
  }
  return opts;
}

function inferOwnerRepo() {
  const remote = execFileSync("git", ["remote", "get-url", "origin"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const m = /github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/i.exec(remote);
  if (!m) {
    throw new Error(`Could not infer GitHub owner/repo from origin remote "${remote}". Pass --repo owner/repo.`);
  }
  return { owner: m[1], name: m[2] };
}

function fetchPrGateSnapshot(owner, name, prNumber) {
  const query = `
    query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          number
          url
          state
          mergeable
          mergeStateStatus
          headRefOid
          commits(last: 1) {
            nodes {
              commit {
                oid
                statusCheckRollup {
                  contexts(first: 50) {
                    nodes {
                      __typename
                      ... on CheckRun {
                        name
                        status
                        conclusion
                      }
                      ... on StatusContext {
                        context
                        state
                      }
                    }
                  }
                }
              }
            }
          }
          reviews(last: 25) {
            nodes {
              state
              submittedAt
              commit { oid }
              author { login }
              body
            }
          }
          reviewThreads(first: 100) {
            nodes {
              isResolved
              isOutdated
              path
              line
              comments(first: 10) {
                nodes {
                  createdAt
                  author { login }
                  body
                }
              }
            }
          }
        }
      }
    }
  `;

  const raw = execFileSync(
    "gh",
    [
      "api",
      "graphql",
      "-F",
      `owner=${owner}`,
      "-F",
      `name=${name}`,
      "-F",
      `number=${prNumber}`,
      "-f",
      `query=${query}`,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );

  const parsed = JSON.parse(raw);
  const pr = parsed?.data?.repository?.pullRequest;
  if (!pr) {
    throw new Error(`Pull request #${prNumber} not found in ${owner}/${name}.`);
  }

  const contexts = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
  const checks = contexts.map((ctx) => {
    if (ctx.__typename === "CheckRun") {
      return {
        name: String(ctx.name ?? ""),
        status: String(ctx.status ?? "").toUpperCase(),
        conclusion: String(ctx.conclusion ?? "").toUpperCase(),
      };
    }
    const st = String(ctx.state ?? "").toUpperCase();
    return {
      name: String(ctx.context ?? ""),
      status: st === "PENDING" ? "IN_PROGRESS" : "COMPLETED",
      conclusion: st === "SUCCESS" ? "SUCCESS" : st,
    };
  });

  const reviews = (pr.reviews?.nodes ?? []).map((r) => ({
    author: String(r.author?.login ?? ""),
    commitOid: String(r.commit?.oid ?? ""),
    state: String(r.state ?? ""),
    submittedAt: String(r.submittedAt ?? ""),
    body: String(r.body ?? ""),
  }));

  const unresolvedThreads = (pr.reviewThreads?.nodes ?? [])
    .filter((t) => !t.isResolved)
    .map((t) => {
      const firstComment = t.comments?.nodes?.[0] ?? {};
      const lastComment = t.comments?.nodes?.[t.comments.nodes.length - 1] ?? firstComment;
      return {
        path: String(t.path ?? ""),
        line: t.line ?? null,
        isOutdated: Boolean(t.isOutdated),
        author: String(firstComment.author?.login ?? ""),
        body: String(firstComment.body ?? ""),
        lastBody: String(lastComment.body ?? ""),
      };
    });

  return {
    number: pr.number,
    url: pr.url,
    state: pr.state,
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    headRefOid: pr.headRefOid,
    checks,
    reviews,
    unresolvedThreads,
  };
}

function classifyThread(thread) {
  const body = thread.body;
  const metaMatch = /devin-review-comment\s+(\{[\s\S]*?\})\s*-->/.exec(body);
  if (metaMatch) {
    try {
      const meta = JSON.parse(metaMatch[1]);
      if (meta.kind === "bug") return "bug";
      if (meta.kind === "analysis") return "analysis";
    } catch {
      // fall through to marker heuristics
    }
  }
  if (/🔴|🟡/.test(body)) return "bug";
  if (/🔍/.test(body)) return "analysis";
  return "other";
}

function evaluatePrGate(snapshot, { allowOpenAnalysis = false } = {}) {
  const errors = [];
  const notices = [];

  const findCheck = (name) =>
    snapshot.checks.find((c) => c.name.toLowerCase() === name.toLowerCase());

  // GATE-01: Windows harness CI on exact HEAD
  const winCheck = findCheck("Windows harness");
  if (!winCheck) {
    errors.push(
      `[GATE-01] Missing required "Windows harness" check on PR #${snapshot.number} HEAD ${snapshot.headRefOid.slice(0, 7)}. Fix: wait for Verify workflow to start/complete on latest commit.`,
    );
  } else if (winCheck.status !== "COMPLETED" || winCheck.conclusion !== "SUCCESS") {
    errors.push(
      `[GATE-01] "Windows harness" check is ${winCheck.status}/${winCheck.conclusion || "PENDING"} on HEAD ${snapshot.headRefOid.slice(0, 7)}. Fix: resolve Windows CI failure before claiming stage DONE.`,
    );
  }

  // GATE-02: Devin Review check on exact HEAD
  const devinCheck = findCheck("Devin Review");
  if (!devinCheck) {
    errors.push(
      `[GATE-02] Missing required "Devin Review" check on PR #${snapshot.number} HEAD ${snapshot.headRefOid.slice(0, 7)}. Fix: wait for Devin Review to analyze the latest PR commit.`,
    );
  } else if (devinCheck.status !== "COMPLETED" || devinCheck.conclusion !== "SUCCESS") {
    errors.push(
      `[GATE-02] "Devin Review" check is ${devinCheck.status}/${devinCheck.conclusion || "PENDING"} on HEAD ${snapshot.headRefOid.slice(0, 7)}. Fix: wait for or resolve Devin Review before marking stage DONE.`,
    );
  }

  // GATE-03: Inspect unresolved threads
  const openBugs = [];
  const openAnalysis = [];
  const openOther = [];

  for (const thread of snapshot.unresolvedThreads) {
    const kind = classifyThread(thread);
    const loc = `${thread.path}${thread.line ? `:${thread.line}` : ""}`;
    if (kind === "bug") {
      openBugs.push(loc);
    } else if (kind === "analysis") {
      openAnalysis.push(loc);
    } else {
      openOther.push(loc);
    }
  }

  if (openBugs.length > 0) {
    errors.push(
      `[GATE-03] ${openBugs.length} unresolved bug/warning review thread(s): ${openBugs.join(", ")}. Fix: patch each bug with a regression test and re-run Devin Review.`,
    );
  }
  if (openAnalysis.length > 0) {
    const msg = `[GATE-04] ${openAnalysis.length} unresolved analysis thread(s): ${openAnalysis.join(", ")}.`;
    if (allowOpenAnalysis) {
      notices.push(`${msg} (Explicitly acknowledged via --allow-open-analysis.)`);
    } else {
      errors.push(
        `${msg} Fix: audit each analysis thread against HEAD, patch valid gaps, or re-run with --allow-open-analysis only after verifying every item is already resolved in code.`,
      );
    }
  }
  if (openOther.length > 0) {
    errors.push(
      `[GATE-04] ${openOther.length} unresolved reviewer thread(s): ${openOther.join(", ")}. Fix: address and resolve all human reviewer threads before merge.`,
    );
  }

  // GATE-05: Surface Devin Autoapprover escalation on latest HEAD
  const latestHeadReviews = snapshot.reviews.filter(
    (r) => r.author === "devin-ai-integration" && r.commitOid === snapshot.headRefOid && r.body.trim() !== "",
  );
  for (const rev of latestHeadReviews) {
    if (/devin-autoapprover-escalation|Autoapprover left this pull request for human review/i.test(rev.body)) {
      notices.push(
        `[GATE-05] Devin Autoapprover escalated HEAD ${snapshot.headRefOid.slice(0, 7)} for explicit owner sign-off (audit escalated invariant before merging).`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    prNumber: snapshot.number,
    headRefOid: snapshot.headRefOid,
    mergeable: snapshot.mergeable,
    mergeStateStatus: snapshot.mergeStateStatus,
    windowsHarness: winCheck ?? null,
    devinReview: devinCheck ?? null,
    openBugs,
    openAnalysis,
    openOther,
    errors,
    notices,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  let snapshot;

  if (opts.fixture) {
    snapshot = JSON.parse(fs.readFileSync(opts.fixture, "utf8"));
  } else {
    if (opts.prNumber === null) {
      console.error(
        "Usage: node scripts/check-pr-gate.mjs <pr-number> [--repo owner/repo] [--allow-open-analysis] [--json]",
      );
      process.exit(2);
    }
    const { owner, name } = opts.repo
      ? (() => {
          const [o, n] = opts.repo.split("/");
          if (!o || !n) throw new Error(`Invalid --repo "${opts.repo}", expected owner/repo.`);
          return { owner: o, name: n };
        })()
      : inferOwnerRepo();
    snapshot = fetchPrGateSnapshot(owner, name, opts.prNumber);
  }

  const report = evaluatePrGate(snapshot, { allowOpenAnalysis: opts.allowOpenAnalysis });

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    console.log(
      `PR #${report.prNumber} gate PASSED on HEAD ${report.headRefOid.slice(0, 7)} (Windows harness: PASS, Devin Review: PASS, open bugs: 0).`,
    );
    for (const notice of report.notices) {
      console.log(`  - ${notice}`);
    }
  } else {
    console.error(
      `PR #${report.prNumber} gate BLOCKED on HEAD ${report.headRefOid.slice(0, 7)} (${report.errors.length} issue${report.errors.length === 1 ? "" : "s"}):`,
    );
    for (const err of report.errors) {
      console.error(`  - ${err}`);
    }
    for (const notice of report.notices) {
      console.error(`  - ${notice}`);
    }
  }

  process.exit(report.ok ? 0 : 1);
}

main();
