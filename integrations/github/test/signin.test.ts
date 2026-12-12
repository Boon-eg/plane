/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

// Sign-in attempts are made one after another on purpose: each is its own browser flow.
/* oxlint-disable no-await-in-loop */

import assert from "node:assert/strict";
import { test } from "node:test";

import { reconcile } from "../src/reconcile.ts";
import { SETUP_SECRET, makeHarness, type Harness } from "./helpers.ts";

/** A service with a connected GitHub App and the recovery switch off, as in production. */
async function production(): Promise<Harness> {
  const h = makeHarness({ ALLOW_SETUP_SECRET_LOGIN: "" });
  // Before an app exists the setup secret is the only way in.
  const session = await h.login();
  await h.connect(session);
  return h;
}

const cookieOf = (res: Response, name: string) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .find((c) => c.startsWith(`${name}=`)) ?? "";

async function startGithubLogin(h: Harness) {
  const res = await h.request("/login/github");
  assert.equal(res.status, 303);
  const location = new URL(res.headers.get("location")!);
  assert.equal(location.origin + location.pathname, "https://github.com/login/oauth/authorize");
  return { state: location.searchParams.get("state")!, stateCookie: cookieOf(res, "pgi_login_state") };
}

function callback(h: Harness, state: string, code: string, cookie: string) {
  return h.request(`/github/oauth/callback?code=${code}&state=${state}`, { cookie });
}

const secretLogin = (h: Harness) =>
  h.request("/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: h.config.publicOrigin },
    body: new URLSearchParams({ secret: SETUP_SECRET }).toString(),
  });

test("sign-in: before an app exists only the setup secret is offered", async () => {
  const h = makeHarness({ ALLOW_SETUP_SECRET_LOGIN: "" });
  const page = await (await h.request("/login")).text();
  assert.match(page, /Setup secret/);
  assert.doesNotMatch(page, /Sign in with GitHub/);
  assert.equal((await h.request("/login/github")).headers.get("location"), "/integrations/github/login");
  assert.equal((await secretLogin(h)).status, 303);
});

test("sign-in: once an app exists the setup secret is refused and GitHub is offered", async () => {
  const h = await production();
  const page = await (await h.request("/login")).text();
  assert.match(page, /Sign in with GitHub/);
  assert.doesNotMatch(page, /Setup secret/);
  const res = await secretLogin(h);
  assert.equal(res.status, 403);
  assert.equal(cookieOf(res, "pgi_session"), "");
});

test("sign-in: an organization owner gets a session", async () => {
  const h = await production();
  const { state, stateCookie } = await startGithubLogin(h);
  h.world.oauthCodes.set("code-owner", "owner-token");
  const res = await callback(h, state, "code-owner", stateCookie);
  assert.equal(res.headers.get("location"), "/integrations/github/");
  const session = cookieOf(res, "pgi_session");
  assert.notEqual(session, "");
  const page = await h.request("/", { cookie: session });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Repositories and projects/);
});

test("sign-in: members, outsiders and pending owners are turned away", async () => {
  const h = await production();
  h.world.orgRoles.set("member-token@acme", "member");
  h.world.orgRoles.set("invited-token@acme", "pending");
  h.world.orgRoles.set("other-owner-token@other-org", "admin");
  for (const token of ["member-token", "invited-token", "other-owner-token", "stranger-token"]) {
    const { state, stateCookie } = await startGithubLogin(h);
    h.world.oauthCodes.set(`code-${token}`, token);
    const res = await callback(h, state, `code-${token}`, stateCookie);
    assert.equal(res.headers.get("location"), "/integrations/github/login?msg=not_owner", token);
    assert.equal(cookieOf(res, "pgi_session"), "", token);
  }
  assert.match(h.store.recentFailures()[0]!.summary, /not an owner of acme/);
});

test("sign-in: the callback only works once, in the browser that started it, with a real code", async () => {
  const h = await production();
  h.world.oauthCodes.set("code-owner", "owner-token");

  // Another browser (no state cookie), for example a link sent to a victim.
  const first = await startGithubLogin(h);
  const noCookie = await callback(h, first.state, "code-owner", "");
  assert.equal(noCookie.headers.get("location"), "/integrations/github/login?msg=login_failed");
  // The state was used up by that attempt, even for the right browser.
  h.world.oauthCodes.set("code-owner", "owner-token");
  const replay = await callback(h, first.state, "code-owner", first.stateCookie);
  assert.equal(cookieOf(replay, "pgi_session"), "");

  // A state cookie from a different attempt.
  const a = await startGithubLogin(h);
  const b = await startGithubLogin(h);
  const mixed = await callback(h, a.state, "code-owner", b.stateCookie);
  assert.equal(cookieOf(mixed, "pgi_session"), "");

  // A made-up state, and a code GitHub does not know.
  const invented = await callback(h, "made-up-state", "code-owner", b.stateCookie);
  assert.equal(invented.headers.get("location"), "/integrations/github/login");
  const c = await startGithubLogin(h);
  const badCode = await callback(h, c.state, "no-such-code", c.stateCookie);
  assert.equal(badCode.headers.get("location"), "/integrations/github/login?msg=login_failed");
  assert.equal(cookieOf(badCode, "pgi_session"), "");
});

test("sign-in: GitHub being down fails closed", async () => {
  const h = await production();
  const { state, stateCookie } = await startGithubLogin(h);
  h.world.oauthCodes.set("code-owner", "owner-token");
  h.world.githubDown = true;
  const res = await callback(h, state, "code-owner", stateCookie);
  assert.equal(res.headers.get("location"), "/integrations/github/login?msg=login_failed");
  assert.equal(cookieOf(res, "pgi_session"), "");
});

test("sign-in: the recovery switch brings the setup secret back", async () => {
  const h = makeHarness();
  const session = await h.login();
  await h.connect(session);
  const page = await (await h.request("/login")).text();
  assert.match(page, /Sign in with GitHub/);
  assert.match(page, /Recovery sign-in is switched on/);
  assert.equal((await secretLogin(h)).status, 303);
});

test("sign-in: without the Members permission the setup secret keeps working and the page says so", async () => {
  const h = makeHarness({ ALLOW_SETUP_SECRET_LOGIN: "" });
  h.world.installations.get(501)!.noMembers = true;
  const session = await h.login();
  await h.connect(session);

  const login = await (await h.request("/login")).text();
  assert.match(login, /Setup secret/);
  assert.doesNotMatch(login, /Sign in with GitHub/);
  assert.equal((await secretLogin(h)).status, 303, "nobody is locked out");
  assert.match(await (await h.request("/", { cookie: session.cookie })).text(), /sign-in not secured/);

  // The permission is granted on GitHub; the next refresh switches sign-in over.
  h.world.installations.get(501)!.noMembers = false;
  await reconcile(h.store, h.github, h.plane);
  assert.equal((await secretLogin(h)).status, 403);
  assert.match(await (await h.request("/login")).text(), /Sign in with GitHub/);
});

test("sign-in: forgetting the app returns to first-time setup", async () => {
  const h = await production();
  assert.equal((await secretLogin(h)).status, 403);
  h.store.forgetApp();
  assert.equal((await secretLogin(h)).status, 303);
});
