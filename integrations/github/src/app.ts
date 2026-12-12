/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { Hono, type Context, type MiddlewareHandler } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";

import type { Config } from "./config.ts";
import { randomToken, safeEqual } from "./crypto.ts";
import type { StateRules, Store } from "./db.ts";
import { buildManifest, type GithubClient } from "./github.ts";
import { sinceKey } from "./issuesync.ts";
import type { PlaneClient, PlaneProject, PlaneState } from "./plane.ts";
import { SIGN_IN_READY, noteSignInReadiness, reconcile } from "./reconcile.ts";
import { RULE_STATES, dashboardPage, loginPage, manifestHandoffPage } from "./views.ts";
import { handleGithubWebhook, handlePlaneWebhook } from "./webhooks.ts";

export interface Deps {
  config: Config;
  store: Store;
  github: GithubClient;
  plane: PlaneClient;
  now?: () => Date;
}

interface Session {
  csrf: string;
  exp: number;
  /** GitHub login of the signed-in owner. Absent for a setup-secret session. */
  login?: string;
}

type Env = { Variables: { session: Session } };

const COOKIE = "pgi_session";
/** Ties a GitHub sign-in to the browser that started it. */
const LOGIN_STATE_COOKIE = "pgi_login_state";
const LOGIN_STATE_SECONDS = 10 * 60;
const SESSION_SECONDS = 8 * 60 * 60;
const STATE_SECONDS = 60 * 60; // GitHub allows one hour to finish the manifest flow.
const ORG_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export function createApp(deps: Deps): Hono<Env> {
  const { config, store, github, plane } = deps;
  const now = deps.now ?? (() => new Date());
  const base = config.basePath;
  const secure = config.publicOrigin.startsWith("https://");
  // strict: false so "/integrations/github" and "/integrations/github/" are the same page.
  const app = new Hono<Env>({ strict: false }).basePath(base);

  // Failed sign-in attempts across all clients. The service sits behind a
  // proxy, so a per-IP limit would be easy to dodge; a global one is enough
  // for a small team and keeps the setup secret from being guessed quickly.
  const failedLogins: number[] = [];

  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    // Not "no-referrer": under that policy browsers send "Origin: null" on this
    // site's own form posts, which the same-origin check below would refuse.
    c.header("Referrer-Policy", "same-origin");
    c.header("Cache-Control", "no-store");
    c.header(
      "Content-Security-Policy",
      `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${config.githubWebUrl}; base-uri 'none'; frame-ancestors 'none'`
    );
  });

  const redirectTo = (c: Context, path: string, msg?: string) =>
    c.redirect(`${base}${path}${msg ? `?msg=${encodeURIComponent(msg)}` : ""}`, 303);

  async function readSession(c: Context): Promise<Session | null> {
    const raw = await getSignedCookie(c, config.sessionSecret, COOKIE);
    if (!raw) return null;
    try {
      const session = JSON.parse(raw) as Session;
      if (typeof session.csrf !== "string" || typeof session.exp !== "number") return null;
      return session.exp > now().getTime() ? session : null;
    } catch {
      return null;
    }
  }

  /** Browsers send Origin on form posts; a mismatch means the form was not ours. */
  const sameOrigin: MiddlewareHandler = async (c, next) => {
    const origin = c.req.header("origin");
    if (origin && origin !== config.publicOrigin) return c.text("Cross-origin request refused", 403);
    await next();
  };

  const requireSession: MiddlewareHandler<Env> = async (c, next) => {
    const session = await readSession(c);
    if (!session) return redirectTo(c, "/login");
    c.set("session", session);
    await next();
  };

  /** For state-changing form posts: signed-in, same origin, and carrying the session's CSRF token. */
  const requireCsrf: MiddlewareHandler<Env> = async (c, next) => {
    const form = await c.req.parseBody();
    const token = typeof form.csrf === "string" ? form.csrf : "";
    if (!token || !safeEqual(token, c.get("session").csrf)) return c.text("Invalid or missing CSRF token", 403);
    await next();
  };

  // ---- Unauthenticated endpoints ----------------------------------------
  // Both webhook endpoints verify a signature over the raw body before
  // looking at anything else.

  app.get("/healthz", (c) => c.json({ ok: true }));

  app.post("/webhooks/github", async (c) => {
    const rawBody = Buffer.from(await c.req.arrayBuffer());
    const result = await handleGithubWebhook(
      store,
      plane,
      github,
      {
        signature: c.req.header("x-hub-signature-256"),
        delivery: c.req.header("x-github-delivery"),
        event: c.req.header("x-github-event"),
      },
      rawBody
    );
    return c.json({ outcome: result.outcome }, result.status);
  });

  app.post("/webhooks/plane", async (c) => {
    const rawBody = Buffer.from(await c.req.arrayBuffer());
    const result = await handlePlaneWebhook(
      { store, plane, github },
      config.planeWebhookSecret,
      config.planeWorkspaceSlug,
      {
        signature: c.req.header("x-plane-signature"),
        delivery: c.req.header("x-plane-delivery"),
        event: c.req.header("x-plane-event"),
      },
      rawBody
    );
    return c.json({ outcome: result.outcome }, result.status);
  });

  // The setup secret is for first-time setup only: creating the GitHub App.
  // Once an app exists, sign-in goes through GitHub and is limited to owners
  // of the app's organization, so a leaked secret no longer opens this page.
  // "Exists" means usable for sign-in: installed on its organization with the
  // Members permission (see noteSignInReadiness). Until then the secret still works.
  const githubSignInReady = () => store.getApp() !== null && store.getMeta(SIGN_IN_READY) === "1";
  const setupSecretAllowed = () => config.allowSetupSecretLogin || !githubSignInReady();
  const loginOptions = () => ({ github: githubSignInReady(), setupSecret: setupSecretAllowed() });

  async function startSession(c: Context, login?: string) {
    const session: Session = { csrf: randomToken(), exp: now().getTime() + SESSION_SECONDS * 1000, login };
    await setSignedCookie(c, COOKIE, JSON.stringify(session), config.sessionSecret, {
      path: base || "/",
      httpOnly: true,
      secure,
      // Lax, not Strict: the browser must send this cookie when GitHub redirects back here.
      sameSite: "Lax",
      maxAge: SESSION_SECONDS,
    });
  }

  app.get("/login", async (c) => {
    if (await readSession(c)) return redirectTo(c, "/");
    return c.html(loginPage(base, { msg: c.req.query("msg"), ...loginOptions() }));
  });

  app.get("/login/github", async (c) => {
    const ghApp = store.getApp();
    if (!ghApp || !githubSignInReady()) return redirectTo(c, "/login");
    const state = randomToken();
    store.createState(state, "login", {}, LOGIN_STATE_SECONDS);
    await setSignedCookie(c, LOGIN_STATE_COOKIE, state, config.sessionSecret, {
      path: base || "/",
      httpOnly: true,
      secure,
      sameSite: "Lax",
      maxAge: LOGIN_STATE_SECONDS,
    });
    return c.redirect(github.authorizeUrl(ghApp.clientId, state), 303);
  });

  /** Second half of GitHub sign-in. The state was already consumed, so it works once. */
  async function finishGithubLogin(c: Context, state: string, code: string) {
    const ghApp = store.getApp();
    const secrets = store.getAppSecrets();
    const cookieState = await getSignedCookie(c, config.sessionSecret, LOGIN_STATE_COOKIE);
    deleteCookie(c, LOGIN_STATE_COOKIE, { path: base || "/" });
    // A callback in a browser that did not start this sign-in is refused.
    if (!ghApp || !secrets || !code || !cookieState || !safeEqual(cookieState, state)) {
      return redirectTo(c, "/login", "login_failed");
    }
    try {
      const userToken = await github.exchangeOAuthCode(ghApp.clientId, secrets.clientSecret, code);
      const login = await github.getUserLogin(userToken);
      const { role, reason } = await github.getOrgMembership(userToken, ghApp.ownerLogin);
      // An app owned by a personal account has no organization: only that account may sign in.
      const isOwner = role === "admin" || (role === null && login.toLowerCase() === ghApp.ownerLogin.toLowerCase());
      if (!isOwner) {
        store.recordFailure(
          "sign-in",
          `${login} tried to sign in but is not an owner of ${ghApp.ownerLogin} (${reason})`
        );
        return redirectTo(c, "/login", "not_owner");
      }
      await startSession(c, login);
      return redirectTo(c, "/");
    } catch (error) {
      store.recordFailure("sign-in", error instanceof Error ? error.message : String(error));
      return redirectTo(c, "/login", "login_failed");
    }
  }

  app.post("/login", sameOrigin, async (c) => {
    if (!setupSecretAllowed()) {
      return c.html(
        loginPage(base, {
          error: "Sign in with GitHub. The setup secret is only for first-time setup.",
          ...loginOptions(),
        }),
        403
      );
    }
    const cutoff = now().getTime() - 5 * 60 * 1000;
    while (failedLogins.length > 0 && failedLogins[0]! < cutoff) failedLogins.shift();
    if (failedLogins.length >= 10) {
      return c.html(
        loginPage(base, { error: "Too many failed attempts. Wait a few minutes and try again.", ...loginOptions() }),
        429
      );
    }
    const form = await c.req.parseBody();
    const secret = typeof form.secret === "string" ? form.secret : "";
    if (!safeEqual(secret, config.setupSecret)) {
      failedLogins.push(now().getTime());
      return c.html(loginPage(base, { error: "That setup secret is not correct.", ...loginOptions() }), 401);
    }
    await startSession(c);
    return redirectTo(c, "/");
  });

  // ---- Signed-in pages --------------------------------------------------

  app.post("/logout", sameOrigin, requireSession, requireCsrf, (c) => {
    deleteCookie(c, COOKIE, { path: base || "/" });
    return redirectTo(c, "/login", "logged_out");
  });

  app.get("/", requireSession, async (c) => {
    let projects: PlaneProject[] = [];
    let planeError: string | null = null;
    if (plane.configured) {
      try {
        projects = await plane.listProjects();
        store.setMeta("plane_last_ok_at", now().toISOString());
      } catch (error) {
        planeError = error instanceof Error ? error.message : String(error);
      }
    }
    // States are only needed for repositories that have state rules switched on.
    const mappings = store.listMappings();
    const statesByProject: Record<string, PlaneState[]> = {};
    const rulesByRepo: Record<number, StateRules> = {};
    for (const m of mappings) {
      if (!m.stateAutomation) continue;
      // Present only once rules were saved, even if every choice was "Do not move".
      if (store.getMeta(`state_rules_saved:${m.repoId}`) === "1") rulesByRepo[m.repoId] = store.getStateRules(m.repoId);
      if (planeError || !plane.configured || statesByProject[m.planeProjectId]) continue;
      try {
        // One project at a time, to stay inside Plane's request limit.
        // oxlint-disable-next-line no-await-in-loop
        statesByProject[m.planeProjectId] = await plane.listStates(m.planeProjectId);
      } catch {
        // Shown on the page as "could not be loaded".
      }
    }
    const issueSyncByRepo: Record<number, { since: string | null; githubAllows: boolean }> = {};
    for (const m of mappings) {
      if (!m.issueSync) continue;
      const repo = store.getRepository(m.repoId);
      issueSyncByRepo[m.repoId] = {
        since: store.getMeta(sinceKey(m.repoId)) || null,
        // Unknown (not refreshed yet) is not reported as a problem.
        githubAllows: !repo || store.getMeta(`can_sync_issues:${repo.installationId}`) !== "0",
      };
    }
    return c.html(
      dashboardPage({
        base,
        csrf: c.get("session").csrf,
        msg: c.req.query("msg"),
        workspaceSlug: config.planeWorkspaceSlug,
        planeConfigured: plane.configured,
        planeError,
        planeLastOkAt: store.getMeta("plane_last_ok_at"),
        projects,
        app: store.getApp(),
        defaultOrg: config.defaultGithubOrg,
        installations: store.listInstallations(),
        repositories: store.listRepositories(),
        mappings,
        webhooksEnabled: config.webhooksEnabled,
        lastGithubWebhookAt: store.lastDeliveryAt("github"),
        lastReconcileAt: store.getMeta("last_reconcile_at"),
        failures: store.recentFailures(),
        deliveries: store.recentDeliveries(),
        linkedPullRequests: store.recentLinkedPullRequests(),
        statesByProject,
        rulesByRepo,
        issueSyncByRepo,
        planeWebhookConfigured: config.planeWebhookSecret !== "",
        lastPlaneWebhookAt: store.lastDeliveryAt("plane"),
        mirroredIssues: store.recentIssueLinks(),
        githubSignInReady: githubSignInReady(),
        signedInAs: c.get("session").login ?? null,
      })
    );
  });

  // Stage 1a: create the GitHub App from a manifest.
  app.post("/github/app/start", sameOrigin, requireSession, requireCsrf, async (c) => {
    if (store.getApp()) return redirectTo(c, "/", "app_exists");
    const form = await c.req.parseBody();
    const org = typeof form.org === "string" ? form.org.trim() : "";
    if (!ORG_PATTERN.test(org)) return redirectTo(c, "/", "bad_input");
    const state = randomToken();
    store.createState(state, "manifest", { org }, STATE_SECONDS);
    return c.html(
      manifestHandoffPage(github.manifestPostUrl(org, state), JSON.stringify(buildManifest(config, org)), org)
    );
  });

  app.get("/github/app/callback", requireSession, async (c) => {
    const code = c.req.query("code") ?? "";
    const state = c.req.query("state") ?? "";
    // The state value proves this redirect answers a request this page started.
    if (!code || !state || !store.consumeState(state, "manifest")) return redirectTo(c, "/", "bad_state");
    if (store.getApp()) return redirectTo(c, "/", "app_exists");
    try {
      const created = await github.convertManifest(code);
      store.saveApp(
        {
          appId: created.appId,
          slug: created.slug,
          name: created.name,
          clientId: created.clientId,
          ownerLogin: created.ownerLogin,
          htmlUrl: created.htmlUrl,
        },
        { pem: created.pem, clientSecret: created.clientSecret, webhookSecret: created.webhookSecret }
      );
      return redirectTo(c, "/", "app_created");
    } catch (error) {
      store.recordFailure("github", error instanceof Error ? error.message : String(error));
      return redirectTo(c, "/", "github_error");
    }
  });

  // Stage 1b: install the app on an organization and chosen repositories.
  // Forgets the app locally. It does not delete the app on GitHub; only an
  // organization owner can do that, in GitHub's own settings.
  app.post("/github/app/forget", sameOrigin, requireSession, requireCsrf, (c) => {
    store.forgetApp();
    store.setMeta(SIGN_IN_READY, "");
    return redirectTo(c, "/", "app_forgotten");
  });

  app.get("/github/install/start", requireSession, (c) => {
    const ghApp = store.getApp();
    if (!ghApp) return redirectTo(c, "/", "no_app");
    return c.redirect(github.installUrl(ghApp.slug, randomToken(16)), 303);
  });

  // GitHub sends the browser here after an install or a change to it. The
  // installation_id in this URL can be forged, so nothing is stored yet: the
  // user is sent through GitHub sign-in and the id is checked against the
  // installations that user can really access.
  app.get("/github/install/callback", requireSession, (c) => {
    const ghApp = store.getApp();
    if (!ghApp) return redirectTo(c, "/", "no_app");
    if (c.req.query("setup_action") === "request") return redirectTo(c, "/", "install_requested");
    const installationId = Number(c.req.query("installation_id"));
    if (!Number.isSafeInteger(installationId) || installationId <= 0) return redirectTo(c, "/", "bad_input");
    const state = randomToken();
    store.createState(state, "oauth", { installationId }, 10 * 60);
    return c.redirect(github.authorizeUrl(ghApp.clientId, state), 303);
  });

  // GitHub has one callback address per app, so sign-in and installation
  // checks both land here. The one-time state says which of the two this is.
  app.get("/github/oauth/callback", async (c) => {
    const code = c.req.query("code") ?? "";
    const state = c.req.query("state") ?? "";
    if (store.consumeState(state, "login")) return finishGithubLogin(c, state, code);

    const session = await readSession(c);
    if (!session) return redirectTo(c, "/login");
    const ghApp = store.getApp();
    const secrets = store.getAppSecrets();
    if (!ghApp || !secrets) return redirectTo(c, "/", "no_app");
    const pending = store.consumeState(state, "oauth");
    if (!code || !pending) return redirectTo(c, "/", "bad_state");
    const installationId = Number(pending.installationId);
    try {
      const userToken = await github.exchangeOAuthCode(ghApp.clientId, secrets.clientSecret, code);
      if (!(await github.userCanAccessInstallation(userToken, installationId))) {
        store.recordFailure("github", `Sign-in could not confirm access to installation ${installationId}`);
        return redirectTo(c, "/", "install_denied");
      }
      const login = await github.getUserLogin(userToken);
      // Fetched with the app's own credentials, so it also proves the installation belongs to this app.
      const remote = await github.getInstallation(ghApp.appId, secrets.pem, installationId);
      store.upsertInstallation({
        installationId,
        accountLogin: remote.accountLogin,
        accountType: remote.accountType,
        repositorySelection: remote.repositorySelection,
        status: remote.suspended ? "suspended" : "active",
        verifiedByLogin: login,
      });
      noteSignInReadiness(store, ghApp.ownerLogin, remote);
      if (!remote.suspended) {
        store.replaceInstallationRepositories(
          installationId,
          await github.listInstallationRepos(ghApp.appId, secrets.pem, installationId)
        );
      }
      store.recomputeMappingStatuses(null);
      return redirectTo(c, "/", "connected");
    } catch (error) {
      store.recordFailure("github", error instanceof Error ? error.message : String(error));
      return redirectTo(c, "/", "github_error");
    }
  });

  app.post("/refresh", sameOrigin, requireSession, requireCsrf, async (c) => {
    const result = await reconcile(store, github, plane);
    return redirectTo(c, "/", result.errors.length === 0 ? "refreshed" : "refresh_failed");
  });

  // Stage 1c: link a granted repository to a Plane project.
  app.post("/mappings", sameOrigin, requireSession, requireCsrf, async (c) => {
    const form = await c.req.parseBody();
    const repoId = Number(form.repo_id);
    const projectId = typeof form.project_id === "string" ? form.project_id : "";
    const repo = Number.isSafeInteger(repoId) ? store.getRepository(repoId) : null;
    if (!repo || repo.status !== "granted" || !projectId) return redirectTo(c, "/", "bad_input");
    let project: PlaneProject | undefined;
    try {
      // Name and identifier come from Plane itself, never from the submitted form.
      project = (await plane.listProjects()).find((p) => p.id === projectId);
    } catch (error) {
      store.recordFailure("plane", error instanceof Error ? error.message : String(error));
      return redirectTo(c, "/", "plane_error");
    }
    if (!project) return redirectTo(c, "/", "bad_input");
    // Moving a repository to another project discards its state rules, which named the old project's states.
    const previous = store.getMappingByRepo(repoId);
    if (previous?.planeProjectId !== project.id) {
      store.setMeta(`state_rules_saved:${repoId}`, "");
      // Pairings point at work items of the old project; mirroring starts afresh in the new one.
      store.deleteIssueLinksForRepo(repoId);
      store.setMeta(sinceKey(repoId), "");
      store.setMeta(`issue_cursor:${repoId}`, "");
    }
    // Issue sync starts when it is saved switched on, and mirrors issues opened from then on.
    if (form.issue_sync !== "on") {
      store.setMeta(sinceKey(repoId), "");
      store.setMeta(`issue_cursor:${repoId}`, "");
    } else if (!store.getMeta(sinceKey(repoId))) {
      store.setMeta(
        sinceKey(repoId),
        now()
          .toISOString()
          .replace(/\.\d{3}Z$/, "Z")
      );
    }
    store.saveMapping({
      repoId,
      planeProjectId: project.id,
      planeProjectName: project.name,
      planeProjectIdentifier: project.identifier,
      prLinking: form.pr_linking === "on",
      stateAutomation: form.state_automation === "on",
      issueSync: form.issue_sync === "on",
    });
    store.recomputeMappingStatuses(null);
    return redirectTo(c, "/", "mapping_saved");
  });

  app.post("/mappings/:id/rules", sameOrigin, requireSession, requireCsrf, async (c) => {
    const mapping = store.listMappings().find((m) => m.id === Number(c.req.param("id")));
    if (!mapping) return redirectTo(c, "/", "bad_input");
    const form = await c.req.parseBody();
    let states: PlaneState[];
    try {
      // Asked fresh, and state names come from Plane itself, never from the form.
      states = await plane.listStates(mapping.planeProjectId, 0);
    } catch (error) {
      store.recordFailure("plane", error instanceof Error ? error.message : String(error));
      return redirectTo(c, "/", "plane_error");
    }
    const rules: StateRules = {};
    for (const { key } of RULE_STATES) {
      const chosen = form[`rule_${key}`];
      if (chosen === undefined || chosen === "") continue;
      const state = states.find((s) => s.id === chosen);
      if (!state) return redirectTo(c, "/", "bad_input");
      rules[key] = { stateId: state.id, stateName: state.name };
    }
    store.setStateRules(mapping.repoId, rules);
    store.setMeta(`state_rules_saved:${mapping.repoId}`, "1");
    return redirectTo(c, "/", "rules_saved");
  });

  app.post("/mappings/:id/delete", sameOrigin, requireSession, requireCsrf, (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id)) return redirectTo(c, "/", "bad_input");
    const removed = store.listMappings().find((m) => m.id === id);
    if (removed) {
      store.setMeta(`state_rules_saved:${removed.repoId}`, "");
      store.deleteIssueLinksForRepo(removed.repoId);
      store.setMeta(sinceKey(removed.repoId), "");
      store.setMeta(`issue_cursor:${removed.repoId}`, "");
    }
    store.deleteMapping(id);
    return redirectTo(c, "/", "mapping_removed");
  });

  // Opening the bare address directly (without the proxy) lands on the settings page.
  app.notFound((c) =>
    base && new URL(c.req.url).pathname === "/" ? c.redirect(`${base}/`, 302) : c.text("Not found", 404)
  );

  app.onError((error, c) => {
    store.recordFailure("server", error instanceof Error ? error.message : String(error));
    return c.text("Something went wrong. The error was recorded on the health page.", 500);
  });

  return app;
}
