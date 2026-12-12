/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { htmlFromText, textFromHtml } from "../src/issuesync.ts";
import { reconcile } from "../src/reconcile.ts";
import { makeHarness, type Harness } from "./helpers.ts";

const ISSUE_URL = "https://github.com/acme/api/issues/5";

function rawIssue(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    id: 9005,
    number: 5,
    title: "Login fails on Safari",
    body: "Steps:\n1. Open the app\n\nIt <b>breaks</b>.",
    state: "open",
    state_reason: null,
    html_url: ISSUE_URL,
    user: { login: "octo-dev" },
    created_at: "2099-01-01T10:00:00Z",
    updated_at: "2099-01-01T10:00:00Z",
    ...overrides,
  };
}

/** acme/api linked to BOON with issue sync saved switched on. */
async function syncing(features: Record<string, string> = { issue_sync: "on" }): Promise<Harness> {
  const h = makeHarness();
  const session = await h.login();
  await h.connect(session);
  await h.post("/mappings", session, { repo_id: "11", project_id: "p-1", ...features });
  return h;
}

let n = 0;
function ghEvent(h: Harness, event: string, action: string, body: Record<string, unknown>) {
  return h.signedWebhook(event, `is-${++n}`, {
    action,
    installation: { id: 501 },
    repository: { id: 11, full_name: "acme/api" },
    ...body,
  });
}
const outcome = async (res: Response) => ((await res.json()) as { outcome: string }).outcome;

/** Opens issue #5 on GitHub and returns the mirrored Plane work item. */
async function mirrored(h: Harness, issue = rawIssue()) {
  h.world.ghIssues.set("acme/api", [issue]);
  const res = await ghEvent(h, "issues", "opened", { issue });
  assert.equal(await outcome(res), "created BOON-100");
  return h.world.workItems.get("BOON-100")!;
}

/** What Plane would send after a work item changed. */
function planeIssueUpdate(h: Harness, item: { id: string; name?: string; state: string }, delivery: string) {
  const state = h.world.states.get("p-1")!.find((s) => s.id === item.state)!;
  return h.planeWebhook("issue", delivery, {
    event: "issue",
    action: "update",
    workspace_slug: "boon",
    data: { id: item.id, name: item.name, project: "p-1", state },
    activity: { actor: { id: "u-1", display_name: "Mona" } },
  });
}

const githubWrites = (h: Harness) =>
  h.world.calls.filter((c) => /^(PATCH|POST) api\.github\.com\/repos\//.test(c)).length;

test("text conversion: GitHub text is escaped for Plane, and Plane HTML becomes plain text", () => {
  assert.equal(
    htmlFromText('Line one\nLine two\n\n<script>alert(1)</script> & "more"'),
    "<p>Line one<br>Line two</p><p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;more&quot;</p>"
  );
  assert.equal(htmlFromText(""), "");
  assert.equal(
    textFromHtml("<p>Hello <strong>there</strong></p><p>a &lt; b &amp; c<br>next</p>"),
    "Hello there\n\na < b & c\nnext"
  );
  assert.equal(textFromHtml("<ul><li>one</li><li>two</li></ul>"), "- one\n\n- two");
});

test("issue sync: a newly opened GitHub issue becomes a Plane work item with a link back", async () => {
  const h = await syncing();
  const item = await mirrored(h);
  assert.equal(item.name, "Login fails on Safari");
  assert.equal(item.external_id, "9005");
  assert.match(
    item.description_html!,
    /&lt;b&gt;breaks&lt;\/b&gt;/,
    "markup from GitHub is escaped, not passed through"
  );
  assert.deepEqual(
    (h.world.links.get(item.id) ?? []).map((l) => [l.title, l.url]),
    [["GitHub issue acme/api#5", ISSUE_URL]]
  );

  const again = await ghEvent(h, "issues", "opened", { issue: rawIssue() });
  assert.equal(await outcome(again), "in sync");
  assert.equal([...h.world.workItems.keys()].filter((k) => k !== "BOON-12" && k !== "BOON-13").length, 1);
});

test("issue sync: nothing is mirrored until it is saved on, and older issues are never imported", async () => {
  const off = await syncing({ pr_linking: "on" });
  assert.equal(await outcome(await ghEvent(off, "issues", "opened", { issue: rawIssue() })), "ignored_issue_sync_off");

  const h = await syncing();
  const old = rawIssue({ id: 9001, number: 1, created_at: "2020-01-01T00:00:00Z" });
  assert.equal(await outcome(await ghEvent(h, "issues", "edited", { issue: old })), "ignored_not_mirrored");
  assert.equal(
    await outcome(await ghEvent(h, "issues", "closed", { issue: { ...old, state: "closed" } })),
    "ignored_not_mirrored"
  );
  assert.equal(h.world.workItems.size, 2);

  const pr = rawIssue({ pull_request: { url: "x" } });
  assert.equal(await outcome(await ghEvent(h, "issues", "opened", { issue: pr })), "ignored_pull_request");
});

test("issue sync: GitHub title, description and state changes reach Plane", async () => {
  const h = await syncing();
  const item = await mirrored(h);

  const edited = await ghEvent(h, "issues", "edited", { issue: rawIssue({ title: "Login fails", body: "New text" }) });
  assert.equal(await outcome(edited), "title, description");
  assert.equal(item.name, "Login fails");
  assert.equal(item.description_html, "<p>New text</p>");

  const closed = await ghEvent(h, "issues", "closed", {
    issue: rawIssue({ title: "Login fails", body: "New text", state: "closed", state_reason: "completed" }),
  });
  assert.equal(await outcome(closed), "closed");
  assert.equal(item.state, "s-done");

  const reopened = await ghEvent(h, "issues", "reopened", {
    issue: rawIssue({ title: "Login fails", body: "New text" }),
  });
  assert.equal(await outcome(reopened), "reopened");
  assert.equal(item.state, "s-todo");

  await ghEvent(h, "issues", "closed", {
    issue: rawIssue({ title: "Login fails", body: "New text", state: "closed", state_reason: "not_planned" }),
  });
  assert.equal(item.state, "s-cancelled");
});

test("issue sync: Plane title and state changes reach GitHub", async () => {
  const h = await syncing();
  const item = await mirrored(h);
  const issue = h.world.ghIssues.get("acme/api")![0]!;

  item.name = "Login fails on Safari 18";
  assert.equal(await outcome(await planeIssueUpdate(h, item, "p-1")), "github: title");
  assert.equal(issue.title, "Login fails on Safari 18");

  item.state = "s-done";
  assert.equal(await outcome(await planeIssueUpdate(h, item, "p-2")), "github: closed");
  assert.deepEqual([issue.state, issue.state_reason], ["closed", "completed"]);

  item.state = "s-progress";
  assert.equal(await outcome(await planeIssueUpdate(h, item, "p-3")), "github: reopened");
  assert.equal(issue.state, "open");

  item.state = "s-cancelled";
  await planeIssueUpdate(h, item, "p-4");
  assert.deepEqual([issue.state, issue.state_reason], ["closed", "not_planned"]);

  item.state = "s-done"; // cancelled -> done: still closed on GitHub, nothing to send
  assert.equal(await outcome(await planeIssueUpdate(h, item, "p-5")), "in sync");
});

test("issue sync: a change does not bounce back and forth", async () => {
  const h = await syncing();
  const item = await mirrored(h);
  const issue = h.world.ghIssues.get("acme/api")![0]!;

  // GitHub -> Plane, then Plane announces the change we just made.
  await ghEvent(h, "issues", "edited", { issue: rawIssue({ title: "Renamed on GitHub" }) });
  await ghEvent(h, "issues", "closed", { issue: rawIssue({ title: "Renamed on GitHub", state: "closed" }) });
  const before = githubWrites(h);
  assert.equal(await outcome(await planeIssueUpdate(h, item, "e-1")), "in sync");
  assert.equal(githubWrites(h), before, "the echo from Plane caused no write to GitHub");

  // Plane -> GitHub, then GitHub announces the change we just made.
  item.name = "Renamed in Plane";
  item.state = "s-progress";
  await planeIssueUpdate(h, item, "e-2");
  assert.deepEqual([issue.title, issue.state], ["Renamed in Plane", "open"]);
  const planeWrites = () => h.world.calls.filter((c) => c.startsWith("PATCH plane.test")).length;
  const planeBefore = planeWrites();
  const echo = await ghEvent(h, "issues", "edited", { issue: { ...issue, sender: undefined } });
  assert.equal(await outcome(echo), "in sync");
  await ghEvent(h, "issues", "reopened", { issue });
  assert.equal(planeWrites(), planeBefore, "the echo from GitHub caused no write to Plane");
});

test("issue sync: a failed write is not remembered as done", async () => {
  const h = await syncing();
  const item = await mirrored(h);
  h.world.githubDown = true;
  item.name = "Renamed while GitHub is down";
  const failed = await planeIssueUpdate(h, item, "f-1");
  assert.equal(failed.status, 500, "Plane retries a failed delivery");
  h.world.githubDown = false;
  assert.equal(await outcome(await planeIssueUpdate(h, item, "f-2")), "github: title");
  assert.equal(h.world.ghIssues.get("acme/api")![0]!.title, "Renamed while GitHub is down");

  h.world.planeDown = true;
  const down = await ghEvent(h, "issues", "edited", { issue: rawIssue({ title: "Renamed while Plane is down" }) });
  assert.equal(down.status, 500);
  h.world.planeDown = false;
  await ghEvent(h, "issues", "edited", { issue: rawIssue({ title: "Renamed while Plane is down" }) });
  assert.equal(item.name, "Renamed while Plane is down");
});

test("issue sync: comments are copied each way once, with their author named", async () => {
  const h = await syncing();
  const item = await mirrored(h);

  const fromGithub = {
    id: 7001,
    body: "I can reproduce this.\n<img src=x onerror=alert(1)>",
    user: { login: "octo-dev" },
  };
  assert.equal(
    await outcome(await ghEvent(h, "issue_comment", "created", { issue: rawIssue(), comment: fromGithub })),
    "comment added"
  );
  const inPlane = h.world.planeComments.get(item.id)!;
  assert.equal(inPlane.length, 1);
  assert.match(inPlane[0]!.comment_html, /<strong>octo-dev<\/strong> commented on GitHub/);
  assert.match(inPlane[0]!.comment_html, /&lt;img src=x/, "comment markup is escaped");
  assert.equal(
    await outcome(await ghEvent(h, "issue_comment", "created", { issue: rawIssue(), comment: fromGithub })),
    "in sync"
  );
  assert.equal(inPlane.length, 1);

  // Plane announces the comment we just wrote: it must not go back to GitHub.
  const echo = await h.planeWebhook("issue_comment", "c-1", {
    event: "issue_comment",
    action: "create",
    data: { id: inPlane[0]!.id, issue: item.id, comment_html: inPlane[0]!.comment_html, external_source: "github" },
  });
  assert.equal(await outcome(echo), "ignored_own");
  assert.equal((h.world.ghComments.get("acme/api") ?? []).length, 0);

  // A person comments in Plane.
  const fromPlane = {
    event: "issue_comment",
    action: "create",
    data: {
      id: "pc-human",
      issue: item.id,
      comment_html: "<p>Fixed in <strong>main</strong>.</p>",
      external_source: null,
    },
    activity: { actor: { display_name: "Mona" } },
  };
  assert.equal(await outcome(await h.planeWebhook("issue_comment", "c-2", fromPlane)), "github: comment added");
  const onGithub = h.world.ghComments.get("acme/api")!;
  assert.equal(onGithub[0]!.body, "**Mona** commented in Plane:\n\nFixed in main.");
  assert.equal(
    await outcome(await h.planeWebhook("issue_comment", "c-3", fromPlane)),
    "in sync",
    "a retry from Plane posts nothing"
  );
  assert.equal(onGithub.length, 1);

  // GitHub announces the comment we just posted: it must not go back to Plane.
  const bounce = await ghEvent(h, "issue_comment", "created", { issue: rawIssue(), comment: onGithub[0] });
  assert.equal(await outcome(bounce), "ignored_own");
  assert.equal(inPlane.length, 1);

  // Comments on issues that are not mirrored, and on pull requests, are ignored.
  const other = await ghEvent(h, "issue_comment", "created", {
    issue: rawIssue({ id: 9, number: 9 }),
    comment: { id: 7002, body: "hi", user: { login: "x" } },
  });
  assert.equal(await outcome(other), "ignored_not_mirrored");
  const onPr = await ghEvent(h, "issue_comment", "created", {
    issue: rawIssue({ pull_request: {} }),
    comment: { id: 7003, body: "hi", user: { login: "x" } },
  });
  assert.equal(await outcome(onPr), "ignored_pull_request");
});

test("issue sync: deleting either side stops mirroring and leaves the other alone", async () => {
  const h = await syncing();
  const item = await mirrored(h);
  const gone = await h.planeWebhook("issue", "d-1", { event: "issue", action: "delete", data: { id: item.id } });
  assert.equal(await outcome(gone), "unlinked");
  assert.equal(
    await outcome(await ghEvent(h, "issues", "edited", { issue: rawIssue({ title: "Later edit" }) })),
    "ignored_not_mirrored"
  );
  assert.equal(githubWrites(h), 0);

  const h2 = await syncing();
  const item2 = await mirrored(h2);
  assert.equal(await outcome(await ghEvent(h2, "issues", "deleted", { issue: rawIssue() })), "unlinked");
  item2.name = "Edited after the GitHub issue was deleted";
  assert.equal(await outcome(await planeIssueUpdate(h2, item2, "d-2")), "ignored_not_mirrored");
});

test("issue sync: Plane webhooks must be signed with the Plane secret", async () => {
  const h = await syncing();
  const item = await mirrored(h);
  item.name = "Forged rename";
  const forged = await planeIssueUpdateWith(h, item, "wrong-secret");
  assert.equal(forged.status, 401);
  const unsigned = await h.request("/webhooks/plane", {
    method: "POST",
    headers: { "content-type": "application/json", "x-plane-event": "issue", "x-plane-delivery": "u-1" },
    body: JSON.stringify({ event: "issue", action: "update", data: { id: item.id, name: "x" } }),
  });
  assert.equal(unsigned.status, 401);
  assert.equal(githubWrites(h), 0);

  const noSecret = makeHarness({ PLANE_WEBHOOK_SECRET: "" });
  const res = await noSecret.planeWebhook("issue", "u-2", { event: "issue", action: "update", data: { id: "x" } }, "");
  assert.equal(res.status, 503);

  const otherWorkspace = await h.planeWebhook("issue", "u-3", {
    event: "issue",
    action: "update",
    workspace_slug: "someone-else",
    data: { id: item.id, name: "From another workspace", state: { id: "s-done", group: "completed" } },
  });
  assert.equal(await outcome(otherWorkspace), "ignored_other_workspace");
});

function planeIssueUpdateWith(h: Harness, item: { id: string; name?: string }, secret: string) {
  return h.planeWebhook(
    "issue",
    `w-${++n}`,
    {
      event: "issue",
      action: "update",
      data: { id: item.id, name: item.name, state: { id: "s-todo", group: "unstarted" } },
    },
    secret
  );
}

test("issue sync: the refresh mirrors issues and comments whose webhook was missed", async () => {
  const h = await syncing();
  h.world.ghIssues.set("acme/api", [
    rawIssue(),
    rawIssue({ id: 9001, number: 1, title: "Old issue", created_at: "2020-01-01T00:00:00Z" }),
  ]);
  h.world.ghComments.set("acme/api", [
    {
      id: 7001,
      body: "Missed comment",
      user: { login: "octo-dev" },
      issue_url: "https://api.github.com/repos/acme/api/issues/5",
      updated_at: "2099-01-01T10:05:00Z",
    },
    {
      id: 7002,
      body: "On the old issue",
      user: { login: "octo-dev" },
      issue_url: "https://api.github.com/repos/acme/api/issues/1",
      updated_at: "2099-01-01T10:05:00Z",
    },
  ]);

  await reconcile(h.store, h.github, h.plane);
  const item = h.world.workItems.get("BOON-100")!;
  assert.equal(item.name, "Login fails on Safari");
  assert.equal(h.world.workItems.size, 3, "the issue that predates sync is not imported");
  assert.equal(h.world.planeComments.get(item.id)!.length, 1);

  await reconcile(h.store, h.github, h.plane);
  assert.equal(h.world.workItems.size, 3);
  assert.equal(h.world.planeComments.get(item.id)!.length, 1, "a second pass duplicates nothing");

  h.world.ghIssues.get("acme/api")![0]!.state = "closed";
  h.world.ghIssues.get("acme/api")![0]!.updated_at = "2099-01-02T00:00:00Z";
  await reconcile(h.store, h.github, h.plane);
  assert.equal(item.state, "s-done");
});

test("issue sync: the page shows what is running and what is missing", async () => {
  const h = makeHarness({ PLANE_WEBHOOK_SECRET: "" });
  const session = await h.login();
  await h.connect(session);
  h.world.installations.get(501)!.noIssues = true;
  await h.post("/mappings", session, { repo_id: "11", project_id: "p-1", issue_sync: "on" });
  await reconcile(h.store, h.github, h.plane);
  const page = await (await h.request("/", { cookie: session.cookie })).text();
  assert.match(page, /needs attention/);
  assert.match(page, /lacks the Issues permission/);
  assert.match(page, /PLANE_WEBHOOK_SECRET/);

  const ok = await syncing();
  await mirrored(ok);
  await reconcile(ok.store, ok.github, ok.plane);
  const okPage = await (await ok.request("/", { cookie: (await ok.login()).cookie })).text();
  assert.match(okPage, /tag ok">running/);
  assert.match(okPage, /acme\/api#5/);
  assert.match(okPage, /BOON-100/);
});

test("issue sync: switching it off, or moving the repository to another project, stops and forgets pairings", async () => {
  const h = await syncing();
  const item = await mirrored(h);
  const session = await h.login();
  await h.post("/mappings", session, { repo_id: "11", project_id: "p-1" });
  item.name = "Edited while sync is off";
  assert.equal(await outcome(await planeIssueUpdate(h, item, "o-1")), "ignored_sync_off");

  await h.post("/mappings", session, { repo_id: "11", project_id: "p-2", issue_sync: "on" });
  assert.equal(h.store.getIssueLink(11, 5), null);
});
