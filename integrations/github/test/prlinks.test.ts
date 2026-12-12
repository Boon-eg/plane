/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { toPullRequest } from "../src/github.ts";
import { extractReferences, linkTitle } from "../src/prlinks.ts";
import { reconcile } from "../src/reconcile.ts";
import { makeHarness, type Harness } from "./helpers.ts";

const PR_URL = "https://github.com/acme/api/pull/7";

function rawPr(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 7,
    title: "Fix login",
    body: "",
    state: "open",
    draft: false,
    merged: false,
    html_url: PR_URL,
    head: { ref: "boon-12-fix-login" },
    updated_at: "2026-12-12T10:00:00Z",
    ...overrides,
  };
}

/** Signed in, GitHub connected, acme/api linked to the BOON project with PR linking on. */
async function linked(features: Record<string, string> = { pr_linking: "on" }): Promise<Harness> {
  const h = makeHarness();
  const session = await h.login();
  await h.connect(session);
  await h.post("/mappings", session, { repo_id: "11", project_id: "p-1", ...features });
  assert.equal(h.store.listMappings()[0]!.status, "active");
  return h;
}

let delivery = 0;
function prEvent(h: Harness, action: string, pr: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return h.signedWebhook("pull_request", `pr-${++delivery}`, {
    action,
    installation: { id: 501 },
    repository: { id: 11, full_name: "acme/api" },
    pull_request: pr,
    ...extra,
  });
}

const linksOn = (h: Harness, item: string) => h.world.links.get(item) ?? [];

test("references: project id with boundaries, any case, in branch, title or body", () => {
  assert.deepEqual(
    extractReferences(["boon-12-fix-login", "Fix BOON-13", "see Boon-12 and BOON-7."], "BOON"),
    [7, 12, 13]
  );
  assert.deepEqual(extractReferences(["RIBBON-12", "BOON-12abc", "xBOON-3", "BOON-", "BOON-0"], "BOON"), []);
  assert.deepEqual(extractReferences(["feature/BOON-5", "(BOON-6)", "BOON-8/BOON-9"], "BOON"), [5, 6, 8, 9]);
  assert.deepEqual(
    extractReferences(["OPS-4 BOON-2"], "OPS"),
    [4],
    "other projects' ids are not this mapping's business"
  );
  assert.deepEqual(extractReferences(["A.B-3"], "A.B"), [3], "identifier is matched literally, not as a pattern");
  const many = Array.from({ length: 30 }, (_, i) => `BOON-${i + 1}`).join(" ");
  assert.equal(extractReferences([many], "BOON").length, 10);
});

test("link title: shows state, repository and number, and fits Plane's 255 characters", () => {
  const pr = toPullRequest(rawPr())!;
  assert.equal(linkTitle("acme/api", pr), "[Open] acme/api#7: Fix login");
  assert.equal(linkTitle("acme/api", toPullRequest(rawPr({ draft: true }))!), "[Draft] acme/api#7: Fix login");
  assert.equal(linkTitle("acme/api", toPullRequest(rawPr({ state: "closed" }))!), "[Closed] acme/api#7: Fix login");
  assert.equal(
    linkTitle("acme/api", toPullRequest(rawPr({ state: "closed", merged_at: "2026-12-12T11:00:00Z" }))!),
    "[Merged] acme/api#7: Fix login"
  );
  assert.equal(linkTitle("acme/api", toPullRequest(rawPr({ title: "x".repeat(400) }))!).length, 255);
  assert.equal(toPullRequest(rawPr({ html_url: "javascript:alert(1)" })), null, "only https pull request addresses");
});

test("webhook: an opened pull request is linked to the work item its branch names", async () => {
  const h = await linked();
  const res = await prEvent(h, "opened", rawPr());
  assert.deepEqual(await res.json(), { outcome: "1 linked" });
  assert.deepEqual(linksOn(h, "wi-12"), [{ id: "link-1", url: PR_URL, title: "[Open] acme/api#7: Fix login" }]);
  assert.deepEqual(linksOn(h, "wi-13"), []);

  const page = await (await h.request("/", { cookie: (await h.login()).cookie })).text();
  assert.match(page, /acme\/api#7/);
  assert.match(page, /BOON-12/);
});

test("webhook: redelivery and repeated events never create a second link", async () => {
  const h = await linked();
  const pr = rawPr();
  await prEvent(h, "opened", pr);
  const body = { action: "opened", installation: { id: 501 }, repository: { id: 11 }, pull_request: pr };
  const first = await h.signedWebhook("pull_request", "same-delivery", body);
  const again = await h.signedWebhook("pull_request", "same-delivery", body);
  assert.equal(first.status, 200);
  assert.deepEqual(await again.json(), { outcome: "duplicate" });
  assert.equal(linksOn(h, "wi-12").length, 1);
});

test("webhook: two events for the same pull request at once create one link", async () => {
  const h = await linked();
  const results = await Promise.all([prEvent(h, "opened", rawPr()), prEvent(h, "edited", rawPr())]);
  assert.deepEqual(
    results.map((r) => r.status),
    [200, 200]
  );
  assert.equal(linksOn(h, "wi-12").length, 1);
});

test("webhook: the link title follows the pull request from draft to merged", async () => {
  const h = await linked();
  await prEvent(h, "opened", rawPr({ draft: true }));
  assert.equal(linksOn(h, "wi-12")[0]!.title, "[Draft] acme/api#7: Fix login");
  await prEvent(h, "ready_for_review", rawPr());
  assert.equal(linksOn(h, "wi-12")[0]!.title, "[Open] acme/api#7: Fix login");
  const merged = await prEvent(h, "closed", rawPr({ state: "closed", merged: true }));
  assert.deepEqual(await merged.json(), { outcome: "1 updated" });
  assert.deepEqual(linksOn(h, "wi-12"), [{ id: "link-1", url: PR_URL, title: "[Merged] acme/api#7: Fix login" }]);
});

test("webhook: editing the pull request adds and removes links to match", async () => {
  const h = await linked();
  await prEvent(h, "opened", rawPr({ head: { ref: "fix-login" }, title: "Fix login BOON-12" }));
  assert.equal(linksOn(h, "wi-12").length, 1);

  const edited = await prEvent(
    h,
    "edited",
    rawPr({ head: { ref: "fix-login" }, title: "Fix login", body: "Closes BOON-13" })
  );
  assert.deepEqual(await edited.json(), { outcome: "1 linked, 1 removed" });
  assert.equal(linksOn(h, "wi-12").length, 0);
  assert.equal(linksOn(h, "wi-13").length, 1);
});

test("webhook: a reference to a work item that does not exist creates nothing", async () => {
  const h = await linked();
  const res = await prEvent(h, "opened", rawPr({ head: { ref: "boon-999-nope" } }));
  assert.deepEqual(await res.json(), { outcome: "1 unknown work item" });
  assert.equal([...h.world.links.values()].flat().length, 0);

  const none = await prEvent(h, "opened", rawPr({ number: 8, head: { ref: "tidy-up" }, html_url: `${PR_URL}8` }));
  assert.deepEqual(await none.json(), { outcome: "no work item named" });
});

test("webhook: a link someone already added by hand is adopted, not duplicated", async () => {
  const h = await linked();
  h.world.links.set("wi-12", [{ id: "manual-1", url: PR_URL, title: "my PR" }]);
  const res = await prEvent(h, "opened", rawPr());
  assert.equal(res.status, 200);
  assert.deepEqual(linksOn(h, "wi-12"), [{ id: "manual-1", url: PR_URL, title: "[Open] acme/api#7: Fix login" }]);
});

test("webhook: a link deleted in Plane is not created again", async () => {
  const h = await linked();
  await prEvent(h, "opened", rawPr());
  h.world.links.set("wi-12", []);
  const res = await prEvent(h, "closed", rawPr({ state: "closed" }));
  assert.equal(res.status, 200);
  await prEvent(h, "reopened", rawPr());
  assert.equal(linksOn(h, "wi-12").length, 0);
});

test("webhook: nothing is linked when the feature is off, the link is paused or the repository is not linked", async () => {
  const off = await linked({});
  assert.deepEqual(await (await prEvent(off, "opened", rawPr())).json(), { outcome: "ignored_pr_linking_off" });

  const paused = await linked();
  paused.world.installations.get(501)!.suspended = true;
  await reconcile(paused.store, paused.github, paused.plane);
  assert.deepEqual(await (await prEvent(paused, "opened", rawPr())).json(), {
    outcome: "ignored_installation_inactive",
  });

  const h = await linked();
  const other = await prEvent(h, "opened", rawPr(), { repository: { id: 12, full_name: "acme/web" } });
  assert.deepEqual(await other.json(), { outcome: "ignored_not_linked" });
  const foreign = await prEvent(h, "opened", rawPr(), { repository: { id: 777, full_name: "evil/repo" } });
  assert.deepEqual(await foreign.json(), { outcome: "ignored_unknown_repository" });
  const stranger = await prEvent(h, "opened", rawPr(), { installation: { id: 999 } });
  assert.deepEqual(await stranger.json(), { outcome: "ignored_unknown_installation" });
  assert.equal([...h.world.links.values()].flat().length, 0);
});

test("webhook: when Plane is down the delivery fails, and a redelivery repairs it", async () => {
  const h = await linked();
  h.world.planeDown = true;
  const body = { action: "opened", installation: { id: 501 }, repository: { id: 11 }, pull_request: rawPr() };
  const failed = await h.signedWebhook("pull_request", "retry-me", body);
  assert.equal(failed.status, 500);
  assert.equal(linksOn(h, "wi-12").length, 0);

  h.world.planeDown = false;
  const retried = await h.signedWebhook("pull_request", "retry-me", body);
  assert.deepEqual(await retried.json(), { outcome: "1 linked" });
  assert.equal(linksOn(h, "wi-12").length, 1);
});

test("refresh: links pull requests whose webhook never arrived, once", async () => {
  const h = await linked();
  h.world.pulls.set("acme/api", [
    rawPr(),
    rawPr({ number: 8, html_url: `${PR_URL}8`, head: { ref: "boon-13-other" }, updated_at: "2026-12-12T10:05:00Z" }),
    rawPr({ number: 5, html_url: `${PR_URL}5`, state: "closed", updated_at: "2026-12-01T00:00:00Z" }),
  ]);

  await reconcile(h.store, h.github, h.plane);
  assert.equal(linksOn(h, "wi-12").length, 1, "open pull request linked on the first pass");
  assert.equal(linksOn(h, "wi-13").length, 1);
  assert.equal(h.store.getPullRequest(11, 5), null, "the first pass only looks at open pull requests");

  const planeCalls = () => h.world.calls.filter((c) => c.includes("/links/")).length;
  const before = planeCalls();
  await reconcile(h.store, h.github, h.plane);
  assert.equal(planeCalls(), before, "nothing changed, so Plane is not called again");

  // Merged while the service was unreachable: the next pass picks it up.
  h.world.pulls.set("acme/api", [
    rawPr({ state: "closed", merged_at: "2026-12-12T12:00:00Z", updated_at: "2026-12-12T12:00:00Z" }),
  ]);
  await reconcile(h.store, h.github, h.plane);
  assert.equal(linksOn(h, "wi-12")[0]!.title, "[Merged] acme/api#7: Fix login");
});

test("refresh: an outage links nothing and the pull request is picked up afterwards", async () => {
  const h = await linked();
  h.world.pulls.set("acme/api", [rawPr()]);
  h.world.planeDown = true;
  await reconcile(h.store, h.github, h.plane);
  assert.equal(linksOn(h, "wi-12").length, 0);

  h.world.planeDown = false;
  await reconcile(h.store, h.github, h.plane);
  assert.equal(linksOn(h, "wi-12").length, 1);
});
