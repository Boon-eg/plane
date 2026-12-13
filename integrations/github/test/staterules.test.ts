/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { reconcile } from "../src/reconcile.ts";
import { makeHarness, location, type Harness } from "./helpers.ts";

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

const DEFAULT_RULES = { rule_draft: "s-progress", rule_open: "s-progress", rule_merged: "s-done", rule_closed: "" };

/** acme/api linked to BOON with PR linking and state rules on, and rules saved. */
async function withRules(
  rules: Record<string, string> | null = DEFAULT_RULES,
  features: Record<string, string> = { pr_linking: "on", state_automation: "on" }
): Promise<{ h: Harness; session: { cookie: string; csrf: string }; mappingId: number }> {
  const h = makeHarness();
  const session = await h.login();
  await h.connect(session);
  await h.post("/mappings", session, { repo_id: "11", project_id: "p-1", ...features });
  const mappingId = h.store.listMappings()[0]!.id;
  if (rules) {
    const saved = await h.post(`/mappings/${mappingId}/rules`, session, rules);
    assert.match(location(saved), /msg=rules_saved/);
  }
  return { h, session, mappingId };
}

let delivery = 0;
function prEvent(h: Harness, action: string, pr: Record<string, unknown>) {
  return h.signedWebhook("pull_request", `sr-${++delivery}`, {
    action,
    installation: { id: 501 },
    repository: { id: 11, full_name: "acme/api" },
    pull_request: pr,
  });
}

const stateOf = (h: Harness, id: string) => h.world.workItems.get(id)!.state;

test("state rules: a work item follows its pull request from opened to merged", async () => {
  const { h } = await withRules();
  const opened = await prEvent(h, "opened", rawPr({ draft: true }));
  assert.deepEqual(await opened.json(), { outcome: "1 linked, 1 moved" });
  assert.equal(stateOf(h, "BOON-12"), "s-progress");
  assert.equal(stateOf(h, "BOON-13"), "s-todo", "a work item the pull request does not name is untouched");

  const ready = await prEvent(h, "ready_for_review", rawPr());
  assert.deepEqual(await ready.json(), { outcome: "1 updated" }, "already in the target state, so nothing to move");

  const merged = await prEvent(h, "closed", rawPr({ state: "closed", merged: true }));
  assert.deepEqual(await merged.json(), { outcome: "1 updated, 1 moved" });
  assert.equal(stateOf(h, "BOON-12"), "s-done");
});

test("state rules: nothing moves until rules are saved, or when the feature is off", async () => {
  const unsaved = await withRules(null);
  await prEvent(unsaved.h, "opened", rawPr());
  assert.equal(stateOf(unsaved.h, "BOON-12"), "s-todo");
  assert.equal((unsaved.h.world.links.get("wi-12") ?? []).length, 1, "linking still works");

  const off = await withRules(DEFAULT_RULES, { pr_linking: "on" });
  await prEvent(off.h, "opened", rawPr());
  assert.equal(stateOf(off.h, "BOON-12"), "s-todo");
});

test("state rules: 'Do not move' is respected", async () => {
  const { h } = await withRules();
  await prEvent(h, "opened", rawPr());
  assert.equal(stateOf(h, "BOON-12"), "s-progress");
  const closed = await prEvent(h, "closed", rawPr({ state: "closed" }));
  assert.deepEqual(await closed.json(), { outcome: "1 updated" });
  assert.equal(stateOf(h, "BOON-12"), "s-progress", "closed without merging has no rule");
});

test("state rules: editing a pull request does not overrule a person who moved the work item", async () => {
  const { h } = await withRules();
  await prEvent(h, "opened", rawPr());
  h.world.workItems.get("BOON-12")!.state = "s-backlog"; // moved by hand in Plane
  await prEvent(h, "edited", rawPr({ title: "Fix login properly" }));
  assert.equal(stateOf(h, "BOON-12"), "s-backlog");
});

test("state rules: a work item named later gets the rule for the pull request's current state", async () => {
  const { h } = await withRules();
  await prEvent(h, "opened", rawPr());
  const edited = await prEvent(h, "edited", rawPr({ title: "Fix login (BOON-13)" }));
  assert.deepEqual(await edited.json(), { outcome: "1 linked, 1 updated, 1 moved" });
  assert.equal(stateOf(h, "BOON-13"), "s-progress");
});

test("state rules: a work item only mentioned in the description is linked but never moved", async () => {
  const { h } = await withRules();
  const mentions = { body: "BOON-13 must add the token before release." };
  const opened = await prEvent(h, "opened", rawPr(mentions));
  assert.deepEqual(await opened.json(), { outcome: "2 linked, 1 moved" });
  assert.equal(stateOf(h, "BOON-12"), "s-progress", "named in the branch");
  assert.equal(stateOf(h, "BOON-13"), "s-todo", "only mentioned");
  assert.equal((h.world.links.get("wi-13") ?? []).length, 1, "the mention is still linked");

  await prEvent(h, "closed", rawPr({ ...mentions, state: "closed", merged: true }));
  assert.equal(stateOf(h, "BOON-12"), "s-done");
  assert.equal(stateOf(h, "BOON-13"), "s-todo", "merging does not finish a work item it only mentions");
});

test("state rules: a work item mentioned in the description and later put in the title is moved then", async () => {
  const { h } = await withRules();
  await prEvent(h, "opened", rawPr({ body: "Also BOON-13" }));
  assert.equal(stateOf(h, "BOON-13"), "s-todo");
  const edited = await prEvent(h, "edited", rawPr({ title: "Fix login (BOON-13)", body: "Also BOON-13" }));
  assert.deepEqual(await edited.json(), { outcome: "2 updated, 1 moved" });
  assert.equal(stateOf(h, "BOON-13"), "s-progress");
});

test("state rules: an open pull request that only mentions a work item does not hold back its merge", async () => {
  const { h } = await withRules();
  const other = { number: 8, html_url: `${PR_URL}8`, head: { ref: "boon-13-other" }, body: "Follows BOON-12." };
  await prEvent(h, "opened", rawPr());
  await prEvent(h, "opened", rawPr(other));
  await prEvent(h, "closed", rawPr({ state: "closed", merged: true }));
  assert.equal(stateOf(h, "BOON-12"), "s-done");
});

test("state rules: a finished work item is never reopened or re-closed", async () => {
  const { h } = await withRules();
  h.world.workItems.get("BOON-12")!.state = "s-done";
  await prEvent(h, "opened", rawPr());
  assert.equal(stateOf(h, "BOON-12"), "s-done");

  h.world.workItems.get("BOON-13")!.state = "s-cancelled";
  await prEvent(h, "opened", rawPr({ number: 8, html_url: `${PR_URL}8`, head: { ref: "boon-13-x" } }));
  await prEvent(
    h,
    "closed",
    rawPr({ number: 8, html_url: `${PR_URL}8`, head: { ref: "boon-13-x" }, state: "closed", merged: true })
  );
  assert.equal(stateOf(h, "BOON-13"), "s-cancelled");
});

test("state rules: merging one of two pull requests waits for the other", async () => {
  const { h } = await withRules();
  const second = { number: 8, html_url: `${PR_URL}8`, head: { ref: "boon-12-part-two" } };
  await prEvent(h, "opened", rawPr());
  await prEvent(h, "opened", rawPr(second));

  await prEvent(h, "closed", rawPr({ state: "closed", merged: true }));
  assert.equal(stateOf(h, "BOON-12"), "s-progress", "the second pull request is still open");

  await prEvent(h, "closed", rawPr({ ...second, state: "closed", merged: true }));
  assert.equal(stateOf(h, "BOON-12"), "s-done");
});

test("state rules: a rule naming a deleted state moves nothing and is reported", async () => {
  const { h } = await withRules();
  h.world.states.set(
    "p-1",
    h.world.states.get("p-1")!.filter((s) => s.id !== "s-progress")
  );
  // The client caches states for a minute; clear it so the deletion is seen now.
  (h.plane as unknown as { stateCache: Map<string, unknown> }).stateCache.clear();
  h.world.pulls.set("acme/api", [rawPr()]);
  await reconcile(h.store, h.github, h.plane);
  assert.equal(stateOf(h, "BOON-12"), "s-todo");
  assert.equal((h.world.links.get("wi-12") ?? []).length, 1, "the link is still made");
  assert.match(h.store.recentFailures()[0]!.summary, /In Progress.*no longer exists/);
});

test("state rules: the refresh applies rules for pull requests whose webhook was missed", async () => {
  const { h } = await withRules();
  h.world.pulls.set("acme/api", [rawPr()]);
  await reconcile(h.store, h.github, h.plane);
  assert.equal(stateOf(h, "BOON-12"), "s-progress");

  h.world.pulls.set("acme/api", [
    rawPr({ state: "closed", merged_at: "2026-12-12T12:00:00Z", updated_at: "2026-12-12T12:00:00Z" }),
  ]);
  await reconcile(h.store, h.github, h.plane);
  assert.equal(stateOf(h, "BOON-12"), "s-done");
});

test("state rules: when Plane fails mid-way, a retry finishes the move", async () => {
  const { h } = await withRules();
  const body = { action: "opened", installation: { id: 501 }, repository: { id: 11 }, pull_request: rawPr() };
  h.world.planeDown = true;
  assert.equal((await h.signedWebhook("pull_request", "sr-retry", body)).status, 500);
  h.world.planeDown = false;
  const retried = await h.signedWebhook("pull_request", "sr-retry", body);
  assert.deepEqual(await retried.json(), { outcome: "1 linked, 1 moved" });
  assert.equal(stateOf(h, "BOON-12"), "s-progress");
});

test("state rules: saving validates states against Plane and needs a session and CSRF token", async () => {
  const { h, session, mappingId } = await withRules(null);
  const foreign = await h.post(`/mappings/${mappingId}/rules`, session, { rule_open: "o-open" });
  assert.match(location(foreign), /msg=bad_input/, "a state of another project is refused");
  const invented = await h.post(`/mappings/${mappingId}/rules`, session, { rule_open: "nope" });
  assert.match(location(invented), /msg=bad_input/);
  const missing = await h.post("/mappings/9999/rules", session, { rule_open: "s-done" });
  assert.match(location(missing), /msg=bad_input/);
  assert.deepEqual(h.store.getStateRules(11), {});

  const noCsrf = await h.request(`/mappings/${mappingId}/rules`, {
    method: "POST",
    cookie: session.cookie,
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://localhost:3100" },
    body: "rule_open=s-done",
  });
  assert.equal(noCsrf.status, 403);

  await h.post(`/mappings/${mappingId}/rules`, session, { rule_merged: "s-done" });
  assert.deepEqual(h.store.getStateRules(11), { merged: { stateId: "s-done", stateName: "Done" } });
});

test("state rules: the page suggests defaults before saving and shows saved choices after", async () => {
  const { h, session, mappingId } = await withRules(null);
  const before = await (await h.request("/", { cookie: session.cookie })).text();
  assert.match(before, /not saved/);
  assert.match(before, /<option value="s-progress" selected>/);

  await h.post(`/mappings/${mappingId}/rules`, session, { rule_merged: "s-done" });
  const after = await (await h.request("/", { cookie: session.cookie })).text();
  assert.doesNotMatch(after, /not saved/);
  assert.doesNotMatch(after, /<option value="s-progress" selected>/);
  assert.match(after, /<option value="s-done" selected>/);
});

test("state rules: moving a repository to another project discards its rules", async () => {
  const { h, session } = await withRules();
  await h.post("/mappings", session, { repo_id: "11", project_id: "p-2", pr_linking: "on", state_automation: "on" });
  assert.deepEqual(h.store.getStateRules(11), {});
  const page = await (await h.request("/", { cookie: session.cookie })).text();
  assert.match(page, /not saved/);
});
