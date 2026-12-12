/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

// Requests in these tests must run in order.
/* oxlint-disable no-await-in-loop */

import assert from "node:assert/strict";
import { test } from "node:test";

import { reconcile } from "../src/reconcile.ts";
import { CLIENT_SECRET, location, makeHarness, PLANE_TOKEN, SETUP_SECRET, WEBHOOK_SECRET } from "./helpers.ts";

const form = (fields: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://localhost:3100" },
  body: new URLSearchParams(fields).toString(),
});

// ---- Access to the settings page ------------------------------------------

test("settings page requires sign-in", async () => {
  const h = makeHarness();
  for (const path of ["/", "/github/install/start", "/github/app/callback?code=x&state=y"]) {
    const res = await h.request(path);
    assert.equal(res.status, 303);
    assert.match(location(res), /\/integrations\/github\/login$/);
  }
  assert.equal((await h.request("/healthz")).status, 200);
});

test("sign-in rejects a wrong secret and locks after repeated failures", async () => {
  const h = makeHarness();
  const wrong = await h.request("/login", form({ secret: "nope" }));
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get("set-cookie"), null);
  for (let i = 0; i < 9; i++) await h.request("/login", form({ secret: "nope" }));
  const locked = await h.request("/login", form({ secret: SETUP_SECRET }));
  assert.equal(locked.status, 429, "even the right secret is refused while locked");
});

test("a forged or cross-origin form post is refused", async () => {
  const h = makeHarness();
  const session = await h.login();
  assert.ok(session.cookie && session.csrf);

  // Regression: "no-referrer" makes browsers send "Origin: null" on same-site
  // form posts, which locked every form on the page.
  const page = await h.request("/", { cookie: session.cookie });
  assert.equal(page.headers.get("referrer-policy"), "same-origin");
  const nullOrigin = await h.request("/refresh", {
    method: "POST",
    cookie: session.cookie,
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "null" },
    body: new URLSearchParams({ csrf: session.csrf }).toString(),
  });
  assert.equal(nullOrigin.status, 403, "an opaque origin is still refused");

  const noToken = await h.request("/refresh", { ...form({}), cookie: session.cookie });
  assert.equal(noToken.status, 403);
  const wrongToken = await h.post("/refresh", { ...session, csrf: "wrong" });
  assert.equal(wrongToken.status, 403);
  const crossOrigin = await h.request("/refresh", {
    method: "POST",
    cookie: session.cookie,
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
    body: new URLSearchParams({ csrf: session.csrf }).toString(),
  });
  assert.equal(crossOrigin.status, 403);

  const tampered = await h.request("/", { cookie: session.cookie.replace(/.$/, "x") });
  assert.equal(tampered.status, 303, "a cookie with a broken signature is not a session");
});

// ---- Stage 1a: creating the app ---------------------------------------------

test("app creation: hands off to GitHub, then stores credentials only for a valid state", async () => {
  const h = makeHarness();
  const session = await h.login();

  const start = await h.post("/github/app/start", session, { org: "acme" });
  const page = await start.text();
  assert.match(page, /action="https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=/);
  assert.match(page, /name="manifest"/);
  const state = page.match(/state=([A-Za-z0-9_-]+)/)![1]!;

  const forged = await h.request("/github/app/callback?code=good-code&state=not-ours", { cookie: session.cookie });
  assert.match(location(forged), /msg=bad_state/);
  const missing = await h.request("/github/app/callback?code=good-code", { cookie: session.cookie });
  assert.match(location(missing), /msg=bad_state/);
  assert.equal(h.store.getApp(), null);
  assert.ok(!h.world.calls.some((c) => c.includes("app-manifests")), "GitHub is not called for a bad state");

  const ok = await h.request(`/github/app/callback?code=good-code&state=${state}`, { cookie: session.cookie });
  assert.match(location(ok), /msg=app_created/);
  assert.equal(h.store.getApp()!.slug, "plane-github-sync-acme");
  assert.equal(h.store.getAppSecrets()!.webhookSecret, WEBHOOK_SECRET);

  const replay = await h.request(`/github/app/callback?code=good-code&state=${state}`, { cookie: session.cookie });
  assert.match(location(replay), /msg=bad_state/, "a state value cannot be reused");
  const again = await h.post("/github/app/start", session, { org: "acme" });
  assert.match(location(again), /msg=app_exists/);
});

test("app creation: rejects a malformed organization name", async () => {
  const h = makeHarness();
  const session = await h.login();
  for (const org of ["", "a/b", "../x", "acme?x=1"]) {
    const res = await h.post("/github/app/start", session, { org });
    assert.match(location(res), /msg=bad_input/);
  }
});

// ---- Stage 1b: installing ---------------------------------------------------

async function createApp(h: ReturnType<typeof makeHarness>, session: { cookie: string; csrf: string }) {
  const start = await h.post("/github/app/start", session, { org: "acme" });
  const state = (await start.text()).match(/state=([A-Za-z0-9_-]+)/)![1]!;
  await h.request(`/github/app/callback?code=good-code&state=${state}`, { cookie: session.cookie });
}

test("install: stores the installation only after GitHub confirms the user's access", async () => {
  const h = makeHarness();
  const session = await h.login();
  await createApp(h, session);

  const startInstall = await h.request("/github/install/start", { cookie: session.cookie });
  assert.match(location(startInstall), /^https:\/\/github\.com\/apps\/plane-github-sync-acme\/installations\/new/);

  const back = await h.request("/github/install/callback?installation_id=501&setup_action=install", {
    cookie: session.cookie,
  });
  const authorize = new URL(location(back));
  assert.equal(authorize.origin + authorize.pathname, "https://github.com/login/oauth/authorize");
  assert.equal(h.store.listInstallations().length, 0, "nothing is stored on the strength of the redirect alone");

  const done = await h.request(`/github/oauth/callback?code=owner-code&state=${authorize.searchParams.get("state")}`, {
    cookie: session.cookie,
  });
  assert.match(location(done), /msg=connected/);
  const [inst] = h.store.listInstallations();
  assert.equal(inst!.accountLogin, "acme");
  assert.equal(inst!.verifiedByLogin, "octo-owner");
  assert.deepEqual(
    h.store.listRepositories("granted").map((r) => r.fullName),
    ["acme/api", "acme/web"]
  );
});

test("install: a forged installation id is rejected", async () => {
  const h = makeHarness();
  const session = await h.login();
  await createApp(h, session);

  // Someone without access to installation 501 pastes its id into the setup URL.
  const back = await h.request("/github/install/callback?installation_id=501", { cookie: session.cookie });
  const state = new URL(location(back)).searchParams.get("state")!;
  const res = await h.request(`/github/oauth/callback?code=outsider-code&state=${state}`, { cookie: session.cookie });
  assert.match(location(res), /msg=install_denied/);
  assert.equal(h.store.listInstallations().length, 0);
  assert.equal(h.store.listRepositories().length, 0);
});

test("install: bad state, bad id and pending approval are handled without storing anything", async () => {
  const h = makeHarness();
  const session = await h.login();
  await createApp(h, session);

  const noState = await h.request("/github/oauth/callback?code=owner-code", { cookie: session.cookie });
  assert.match(location(noState), /msg=bad_state/);
  const wrongState = await h.request("/github/oauth/callback?code=owner-code&state=guess", { cookie: session.cookie });
  assert.match(location(wrongState), /msg=bad_state/);
  const badId = await h.request("/github/install/callback?installation_id=abc", { cookie: session.cookie });
  assert.match(location(badId), /msg=bad_input/);
  const requested = await h.request("/github/install/callback?setup_action=request", { cookie: session.cookie });
  assert.match(location(requested), /msg=install_requested/);
  assert.equal(h.store.listInstallations().length, 0);
});

// ---- Stage 1c: mapping ------------------------------------------------------

test("mapping: links a granted repository to a real Plane project", async () => {
  const h = makeHarness();
  const session = await h.login();
  await h.connect(session);

  const saved = await h.post("/mappings", session, {
    repo_id: "11",
    project_id: "p-1",
    pr_linking: "on",
    // The form's idea of the project name is ignored; Plane's is used.
    plane_project_name: "<script>alert(1)</script>",
  });
  assert.match(location(saved), /msg=mapping_saved/);
  const [m] = h.store.listMappings();
  assert.equal(m!.planeProjectName, "Boon");
  assert.equal(m!.planeProjectIdentifier, "BOON");
  assert.deepEqual([m!.prLinking, m!.stateAutomation, m!.issueSync], [true, false, false]);

  const unknownProject = await h.post("/mappings", session, { repo_id: "12", project_id: "p-nope" });
  assert.match(location(unknownProject), /msg=bad_input/);
  const unknownRepo = await h.post("/mappings", session, { repo_id: "999", project_id: "p-1" });
  assert.match(location(unknownRepo), /msg=bad_input/);
  assert.equal(h.store.listMappings().length, 1);

  h.world.planeDown = true;
  const planeDown = await h.post("/mappings", session, { repo_id: "12", project_id: "p-2" });
  assert.match(location(planeDown), /msg=plane_error/);
  h.world.planeDown = false;

  const removed = await h.post(`/mappings/${m!.id}/delete`, session);
  assert.match(location(removed), /msg=mapping_removed/);
  assert.equal(h.store.listMappings().length, 0);
});

test("dashboard shows state but never a secret", async () => {
  const h = makeHarness();
  const session = await h.login();
  await h.connect(session);
  await h.post("/mappings", session, { repo_id: "11", project_id: "p-1", pr_linking: "on" });
  h.store.recordFailure("github", "<img src=x onerror=alert(1)>");

  const page = await (await h.request("/", { cookie: session.cookie })).text();
  assert.match(page, /acme\/api/);
  assert.match(page, /Boon \(BOON\)/);
  assert.match(page, /octo-owner/);
  for (const secret of [CLIENT_SECRET, WEBHOOK_SECRET, PLANE_TOKEN, SETUP_SECRET, "PRIVATE KEY", "inst-token-501"]) {
    assert.ok(!page.includes(secret), `page must not contain ${secret.slice(0, 12)}…`);
  }
  assert.ok(!page.includes("<img src=x"), "stored text is escaped when rendered");
});

// ---- Stage 1e: change after setup, via webhooks -----------------------------

async function connected() {
  const h = makeHarness();
  const session = await h.login();
  await h.connect(session);
  await h.post("/mappings", session, { repo_id: "11", project_id: "p-1", pr_linking: "on" });
  return { h, session };
}

test("webhook: unsigned and wrongly signed deliveries are rejected", async () => {
  const { h } = await connected();
  const payload = { action: "deleted", installation: { id: 501 } };

  const unsigned = await h.request("/webhooks/github", {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": "installation", "x-github-delivery": "u1" },
    body: JSON.stringify(payload),
  });
  assert.equal(unsigned.status, 401);
  const wrong = await h.signedWebhook("installation", "u2", payload, "not-the-secret");
  assert.equal(wrong.status, 401);
  assert.equal(h.store.getInstallation(501)!.status, "active", "a rejected delivery changes nothing");
  assert.equal(h.store.recentDeliveries().length, 0);
});

test("webhook: before the app exists there is nothing to verify against", async () => {
  const h = makeHarness();
  const res = await h.signedWebhook("ping", "p1", {});
  assert.equal(res.status, 503);
});

test("webhook: removing a repository pauses its mapping, and a redelivery changes nothing", async () => {
  const { h } = await connected();
  const payload = {
    action: "removed",
    installation: { id: 501 },
    repository_selection: "selected",
    repositories_removed: [{ id: 11, full_name: "acme/api", private: true }],
  };
  const first = await h.signedWebhook("installation_repositories", "d-1", payload);
  assert.deepEqual(await first.json(), { outcome: "applied" });
  assert.equal(h.store.listMappings()[0]!.status, "repo_revoked");
  assert.deepEqual(
    h.store.listRepositories("granted").map((r) => r.fullName),
    ["acme/web"]
  );

  // The repository is granted again, then GitHub redelivers the old "removed" event.
  await h.signedWebhook("installation_repositories", "d-2", {
    action: "added",
    installation: { id: 501 },
    repositories_added: [{ id: 11, full_name: "acme/api", private: true }],
  });
  assert.equal(h.store.listMappings()[0]!.status, "active");
  const replay = await h.signedWebhook("installation_repositories", "d-1", payload);
  assert.deepEqual(await replay.json(), { outcome: "duplicate" });
  assert.equal(h.store.listMappings()[0]!.status, "active", "the redelivery was not applied twice");
});

test("webhook: suspend, unsuspend and uninstall update the connection", async () => {
  const { h } = await connected();
  await h.signedWebhook("installation", "s-1", { action: "suspend", installation: { id: 501 } });
  assert.equal(h.store.getInstallation(501)!.status, "suspended");
  assert.equal(h.store.listMappings()[0]!.status, "installation_inactive");

  await h.signedWebhook("installation", "s-2", { action: "unsuspend", installation: { id: 501 } });
  assert.equal(h.store.listMappings()[0]!.status, "active");

  await h.signedWebhook("installation", "s-3", { action: "deleted", installation: { id: 501 } });
  assert.equal(h.store.getInstallation(501)!.status, "removed");
  assert.equal(h.store.listRepositories("granted").length, 0);
  assert.equal(h.store.listMappings()[0]!.status, "installation_inactive");
});

test("webhook: an unknown installation and unrelated events are ignored", async () => {
  const { h } = await connected();
  const unknown = await h.signedWebhook("installation_repositories", "x-1", {
    action: "added",
    installation: { id: 999 },
    repositories_added: [{ id: 77, full_name: "other/repo", private: false }],
  });
  assert.deepEqual(await unknown.json(), { outcome: "ignored_unknown_installation" });
  assert.equal(h.store.getRepository(77), null, "a webhook cannot introduce an unverified installation");

  const pr = await h.signedWebhook("pull_request", "x-2", { action: "labeled", installation: { id: 501 } });
  assert.deepEqual(await pr.json(), { outcome: "ignored" });
  const ping = await h.signedWebhook("ping", "x-3", { zen: "ok" });
  assert.deepEqual(await ping.json(), { outcome: "ok" });
});

// ---- Stage 1e: change after setup, via the periodic refresh -----------------

test("refresh: notices a removed repository, a deleted project and an uninstall", async () => {
  const { h } = await connected();

  h.world.repos.set(501, [{ id: 12, full_name: "acme/web", private: false }]);
  await reconcile(h.store, h.github, h.plane);
  assert.equal(h.store.listMappings()[0]!.status, "repo_revoked");

  h.world.repos.set(501, [
    { id: 11, full_name: "acme/api-renamed", private: true },
    { id: 12, full_name: "acme/web", private: false },
  ]);
  await reconcile(h.store, h.github, h.plane);
  assert.equal(h.store.listMappings()[0]!.status, "active");
  assert.equal(h.store.listMappings()[0]!.repoFullName, "acme/api-renamed", "a rename is followed by repository id");

  h.world.projects = h.world.projects.filter((p) => p.id !== "p-1");
  await reconcile(h.store, h.github, h.plane);
  assert.equal(h.store.listMappings()[0]!.status, "project_missing");

  h.world.installations.get(501)!.suspended = true;
  await reconcile(h.store, h.github, h.plane);
  assert.equal(h.store.getInstallation(501)!.status, "suspended");

  h.world.installations.delete(501);
  await reconcile(h.store, h.github, h.plane);
  assert.equal(h.store.getInstallation(501)!.status, "removed");
  assert.equal(h.store.listMappings()[0]!.status, "installation_inactive");
});

test("refresh: an outage on either side records a failure and changes no status", async () => {
  const { h } = await connected();

  h.world.planeDown = true;
  const planeOut = await reconcile(h.store, h.github, h.plane);
  assert.equal(planeOut.planeOk, false);
  assert.equal(h.store.listMappings()[0]!.status, "active", "Plane being down is not 'project deleted'");

  h.world.planeDown = false;
  h.world.githubDown = true;
  const githubOut = await reconcile(h.store, h.github, h.plane);
  assert.equal(githubOut.githubOk, false);
  assert.equal(h.store.getInstallation(501)!.status, "active", "GitHub being down is not 'uninstalled'");
  assert.equal(h.store.listMappings()[0]!.status, "active");
  assert.ok(h.store.recentFailures().length >= 2);

  const session = await h.login();
  const res = await h.post("/refresh", session);
  assert.match(location(res), /msg=refresh_failed/);
});

test("forgetting the app keeps repository links and pauses them until reconnected", async () => {
  const h = makeHarness();
  const session = await h.login();
  await h.connect(session);
  const repo = h.store.listRepositories()[0]!;
  const project = h.world.projects[0]!;
  await h.post("/mappings", session, { repo_id: String(repo.repoId), project_id: project.id, pr_linking: "on" });
  assert.equal(h.store.listMappings()[0]!.status, "active");

  const res = await h.post("/github/app/forget", session, {});
  assert.match(res.headers.get("location") ?? "", /msg=app_forgotten/);
  assert.equal(h.store.getApp(), null);
  assert.equal(h.store.listInstallations().length, 0);
  assert.equal(h.store.listMappings().length, 1);
  assert.equal(h.store.listMappings()[0]!.status, "installation_inactive");

  h.world.manifestCodes.add("good-code"); // GitHub issues a new single-use code for the new app
  await h.connect(session);
  await h.post("/refresh", session, {});
  assert.equal(h.store.listMappings()[0]!.status, "active");
});
