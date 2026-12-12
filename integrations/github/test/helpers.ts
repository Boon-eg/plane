/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { generateKeyPairSync } from "node:crypto";

import { createApp } from "../src/app.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { hmacSha256Hex } from "../src/crypto.ts";
import { Store } from "../src/db.ts";
import { GithubClient, type FetchLike } from "../src/github.ts";
import { PlaneClient } from "../src/plane.ts";

export const SETUP_SECRET = "test-setup-secret-0123456789";
export const PLANE_TOKEN = "plane_api_test_token_value";
export const CLIENT_SECRET = "gh-client-secret-value";
export const WEBHOOK_SECRET = "gh-webhook-secret-value";
export const PLANE_WEBHOOK_SECRET = "plane-webhook-secret-value";

export const { privateKey: TEST_PEM } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

export function makeConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    PUBLIC_ORIGIN: "http://localhost:3100",
    BASE_PATH: "/integrations/github",
    DATABASE_PATH: ":memory:",
    ENCRYPTION_KEY: "ab".repeat(32),
    SESSION_SECRET: "s".repeat(40),
    SETUP_SECRET,
    PLANE_BASE_URL: "http://plane.test",
    PLANE_WORKSPACE_SLUG: "boon",
    PLANE_API_TOKEN: PLANE_TOKEN,
    PLANE_WEBHOOK_SECRET,
    // Most tests sign in with the setup secret after an app exists; the sign-in tests switch this off.
    ALLOW_SETUP_SECRET_LOGIN: "1",
    GITHUB_ORG: "acme",
    ...overrides,
  });
}

/** Mutable stand-in for GitHub and Plane. Tests change it to simulate events. */
export interface World {
  manifestCodes: Set<string>;
  oauthCodes: Map<string, string>; // code -> user token
  userInstallations: Map<string, number[]>; // user token -> installation ids
  installations: Map<
    number,
    { login: string; selection: string; suspended: boolean; noIssues?: boolean; noMembers?: boolean }
  >;
  /** GitHub issues as the REST API returns them, by repository full name. */
  ghIssues: Map<string, Array<Record<string, any>>>;
  /** GitHub issue comments, by repository full name. */
  ghComments: Map<string, Array<Record<string, any>>>;
  /** Comments on Plane work items, by work item id. */
  planeComments: Map<string, Array<{ id: string; comment_html: string; external_id: string }>>;
  nextId: number;
  /** Organization role by "<user token>@<org>": admin, member, or pending (an unaccepted owner invitation). */
  orgRoles: Map<string, "admin" | "member" | "pending">;
  repos: Map<number, Array<{ id: number; full_name: string; private: boolean }>>;
  projects: Array<{ id: string; name: string; identifier: string }>;
  /** Plane work items by readable id, e.g. "BOON-12". */
  workItems: Map<
    string,
    { id: string; project: string; state: string; name?: string; description_html?: string; external_id?: string }
  >;
  /** States of each Plane project, by project id. */
  states: Map<string, Array<{ id: string; name: string; group: string }>>;
  /** Links on each Plane work item, by work item id. */
  links: Map<string, Array<{ id: string; url: string; title: string }>>;
  /** Raw pull requests as GitHub's REST API returns them, by repository full name. */
  pulls: Map<string, Array<Record<string, unknown>>>;
  nextLinkId: number;
  planeDown: boolean;
  githubDown: boolean;
  calls: string[];
}

export function makeWorld(): World {
  return {
    manifestCodes: new Set(["good-code"]),
    oauthCodes: new Map([
      ["owner-code", "owner-token"],
      ["outsider-code", "outsider-token"],
    ]),
    userInstallations: new Map([
      ["owner-token", [501]],
      ["outsider-token", []],
    ]),
    installations: new Map([[501, { login: "acme", selection: "selected", suspended: false }]]),
    repos: new Map([
      [
        501,
        [
          { id: 11, full_name: "acme/api", private: true },
          { id: 12, full_name: "acme/web", private: false },
        ],
      ],
    ]),
    projects: [
      { id: "p-1", name: "Boon", identifier: "BOON" },
      { id: "p-2", name: "Ops", identifier: "OPS" },
    ],
    workItems: new Map([
      ["BOON-12", { id: "wi-12", project: "p-1", state: "s-todo" }],
      ["BOON-13", { id: "wi-13", project: "p-1", state: "s-todo" }],
    ]),
    states: new Map([
      [
        "p-1",
        [
          { id: "s-backlog", name: "Backlog", group: "backlog" },
          { id: "s-todo", name: "Todo", group: "unstarted" },
          { id: "s-progress", name: "In Progress", group: "started" },
          { id: "s-done", name: "Done", group: "completed" },
          { id: "s-cancelled", name: "Cancelled", group: "cancelled" },
        ],
      ],
      ["p-2", [{ id: "o-open", name: "Open", group: "started" }]],
    ]),
    links: new Map(),
    pulls: new Map(),
    ghIssues: new Map(),
    ghComments: new Map(),
    planeComments: new Map(),
    nextId: 100,
    orgRoles: new Map([["owner-token@acme", "admin"]]),
    nextLinkId: 1,
    planeDown: false,
    githubDown: false,
    calls: [],
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export function makeFetch(world: World): FetchLike {
  return async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const auth = headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    world.calls.push(`${method} ${url.host}${url.pathname}`);

    if (url.host === "plane.test") {
      if (world.planeDown) return json({}, 502);
      if (headers.get("x-api-key") !== PLANE_TOKEN) return json({ detail: "bad token" }, 403);
      if (url.pathname === "/api/v1/workspaces/boon/projects/") {
        return json({ results: world.projects, next_cursor: "100:1:0", next_page_results: false });
      }
      let p: RegExpMatchArray | null;
      if ((p = url.pathname.match(/^\/api\/v1\/workspaces\/boon\/work-items\/([A-Za-z]+)-(\d+)\/$/))) {
        const item = world.workItems.get(`${p[1]!.toUpperCase()}-${p[2]}`);
        return item
          ? json({ id: item.id, project: item.project, name: "A work item", state: item.state })
          : json({}, 404);
      }
      if ((p = url.pathname.match(/^\/api\/v1\/workspaces\/boon\/projects\/([^/]+)\/states\/$/))) {
        const states = world.states.get(p[1]!);
        return states ? json({ results: states, next_page_results: false }) : json({}, 404);
      }
      if (
        (p = url.pathname.match(/^\/api\/v1\/workspaces\/boon\/projects\/([^/]+)\/work-items\/([^/]+)\/$/)) &&
        method === "PATCH"
      ) {
        const item = [...world.workItems.values()].find((w) => w.id === p![2] && w.project === p![1]);
        if (!item) return json({}, 404);
        const body = JSON.parse(String(init.body)) as { state?: string; name?: string; description_html?: string };
        if (body.state !== undefined) {
          if (!(world.states.get(item.project) ?? []).some((s) => s.id === body.state)) {
            return json({ state: ["State is not valid please pass a valid state_id"] }, 400);
          }
          item.state = body.state;
        }
        if (body.name !== undefined) item.name = body.name;
        if (body.description_html !== undefined) item.description_html = body.description_html;
        return json({ id: item.id, state: item.state });
      }
      if ((p = url.pathname.match(/^\/api\/v1\/workspaces\/boon\/projects\/([^/]+)\/work-items\/([^/]+)\/$/))) {
        const item = [...world.workItems.values()].find((w) => w.id === p![2] && w.project === p![1]);
        return item
          ? json({ id: item.id, project: item.project, name: item.name ?? "", state: item.state })
          : json({}, 404);
      }
      if ((p = url.pathname.match(/^\/api\/v1\/workspaces\/boon\/projects\/([^/]+)\/work-items\/$/))) {
        const projectId = p[1]!;
        const identifier = world.projects.find((pr) => pr.id === projectId)?.identifier;
        if (!identifier) return json({}, 404);
        const entries = [...world.workItems.entries()].filter(([, w]) => w.project === projectId);
        if (method === "GET") {
          const found = entries.find(([, w]) => w.external_id === url.searchParams.get("external_id"));
          return found ? json({ id: found[1].id, sequence_id: Number(found[0].split("-")[1]) }) : json({}, 404);
        }
        if (method === "POST") {
          const body = JSON.parse(String(init.body)) as { name: string; description_html: string; external_id: string };
          const dup = entries.find(([, w]) => w.external_id === body.external_id);
          if (dup) return json({ error: "exists", id: dup[1].id }, 409);
          const sequence = world.nextId++;
          const defaultState = (world.states.get(projectId) ?? []).find((s) => s.group === "backlog")?.id ?? "";
          const item = {
            id: `wi-${sequence}`,
            project: projectId,
            state: defaultState,
            name: body.name,
            description_html: body.description_html,
            external_id: body.external_id,
          };
          world.workItems.set(`${identifier}-${sequence}`, item);
          return json({ id: item.id, sequence_id: sequence }, 201);
        }
      }
      if (
        (p = url.pathname.match(/^\/api\/v1\/workspaces\/boon\/projects\/([^/]+)\/work-items\/([^/]+)\/comments\/$/)) &&
        method === "POST"
      ) {
        if (![...world.workItems.values()].some((w) => w.id === p![2])) return json({}, 404);
        const body = JSON.parse(String(init.body)) as { comment_html: string; external_id: string };
        const list = world.planeComments.get(p[2]!) ?? [];
        world.planeComments.set(p[2]!, list);
        if (list.some((c) => c.external_id === body.external_id)) return json({ error: "exists" }, 409);
        const comment = { id: `pc-${world.nextId++}`, comment_html: body.comment_html, external_id: body.external_id };
        list.push(comment);
        return json(comment, 201);
      }
      if (
        (p = url.pathname.match(
          /^\/api\/v1\/workspaces\/boon\/projects\/([^/]+)\/work-items\/([^/]+)\/links\/(?:([^/]+)\/)?$/
        ))
      ) {
        const [, projectId, itemId, linkId] = p;
        const item = [...world.workItems.values()].find((w) => w.id === itemId && w.project === projectId);
        if (!item) return json({}, 404);
        const links = world.links.get(itemId!) ?? [];
        world.links.set(itemId!, links);
        if (!linkId && method === "GET") return json({ results: links, next_page_results: false });
        if (!linkId && method === "POST") {
          const body = JSON.parse(String(init.body)) as { title: string; url: string };
          if (links.some((l) => l.url === body.url)) return json({ error: "URL already exists for this Issue" }, 400);
          const link = { id: `link-${world.nextLinkId++}`, url: body.url, title: body.title };
          links.push(link);
          return json(link, 201);
        }
        const index = links.findIndex((l) => l.id === linkId);
        if (index < 0) return json({}, 404);
        if (method === "PATCH") {
          links[index]!.title = (JSON.parse(String(init.body)) as { title: string }).title;
          return json(links[index]);
        }
        if (method === "DELETE") {
          links.splice(index, 1);
          return new Response(null, { status: 204 });
        }
      }
      return json({}, 404);
    }

    if (url.host === "github.com" && url.pathname === "/login/oauth/access_token") {
      const body = JSON.parse(String(init.body)) as { code: string; client_secret: string };
      const token = body.client_secret === CLIENT_SECRET ? world.oauthCodes.get(body.code) : undefined;
      return token ? json({ access_token: token }) : json({ error: "bad_verification_code" });
    }

    if (url.host === "api.github.com") {
      if (world.githubDown) return json({ message: "Server Error" }, 500);
      let m: RegExpMatchArray | null;
      if ((m = url.pathname.match(/^\/app-manifests\/([^/]+)\/conversions$/)) && method === "POST") {
        if (!world.manifestCodes.delete(m[1]!)) return json({ message: "Not Found" }, 404);
        return json({
          id: 4242,
          slug: "plane-github-sync-acme",
          name: "Plane GitHub Sync (acme)",
          client_id: "Iv1.testclient",
          client_secret: CLIENT_SECRET,
          pem: TEST_PEM,
          webhook_secret: WEBHOOK_SECRET,
          owner: { login: "acme" },
          html_url: "https://github.com/apps/plane-github-sync-acme",
        });
      }
      if (url.pathname === "/user") {
        return auth === "owner-token" ? json({ login: "octo-owner" }) : json({ login: "outsider" });
      }
      if ((m = url.pathname.match(/^\/user\/memberships\/orgs\/([^/]+)$/))) {
        const role = world.orgRoles.get(`${auth}@${m[1]}`);
        return role
          ? json({ state: role === "pending" ? "pending" : "active", role: role === "pending" ? "admin" : role })
          : json({ message: "Not Found" }, 404);
      }
      if (url.pathname === "/user/installations") {
        const ids = world.userInstallations.get(auth);
        if (!ids) return json({ message: "Bad credentials" }, 401);
        return json({ installations: ids.map((id) => ({ id })) });
      }
      if ((m = url.pathname.match(/^\/app\/installations\/(\d+)$/))) {
        const inst = world.installations.get(Number(m[1]));
        if (!inst) return json({ message: "Not Found" }, 404);
        return json({
          id: Number(m[1]),
          account: { login: inst.login, type: "Organization" },
          repository_selection: inst.selection,
          suspended_at: inst.suspended ? "2026-01-01T00:00:00Z" : null,
          permissions: {
            metadata: "read",
            pull_requests: "read",
            ...(inst.noIssues ? {} : { issues: "write" }),
            ...(inst.noMembers ? {} : { members: "read" }),
          },
          events: inst.noIssues ? ["pull_request"] : ["pull_request", "issues", "issue_comment"],
        });
      }
      if ((m = url.pathname.match(/^\/app\/installations\/(\d+)\/access_tokens$/)) && method === "POST") {
        if (!world.installations.has(Number(m[1]))) return json({ message: "Not Found" }, 404);
        return json({ token: `inst-token-${m[1]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if ((m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/)) && method === "PATCH") {
        const issue = (world.ghIssues.get(m[1]!) ?? []).find((i) => i.number === Number(m![2]));
        if (!issue) return json({ message: "Not Found" }, 404);
        Object.assign(issue, JSON.parse(String(init.body)));
        return json(issue);
      }
      if ((m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/)) && method === "POST") {
        const list = world.ghComments.get(m[1]!) ?? [];
        world.ghComments.set(m[1]!, list);
        const comment = {
          id: world.nextId++,
          body: (JSON.parse(String(init.body)) as { body: string }).body,
          user: { login: "plane-github-sync-acme[bot]" },
          performed_via_github_app: { id: 4242 },
          issue_url: `https://api.github.com/repos/${m[1]}/issues/${m[2]}`,
          updated_at: "2026-12-12T13:00:00Z",
        };
        list.push(comment);
        return json(comment, 201);
      }
      if ((m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/issues\/comments$/))) {
        const since = url.searchParams.get("since") ?? "";
        const list = (world.ghComments.get(m[1]!) ?? []).filter((c) => String(c.updated_at) >= since);
        return json(url.searchParams.get("page") === "1" ? list : []);
      }
      if ((m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/issues$/))) {
        const since = url.searchParams.get("since") ?? "";
        const list = (world.ghIssues.get(m[1]!) ?? []).filter((i) => String(i.updated_at) >= since);
        return json(url.searchParams.get("page") === "1" ? list : []);
      }
      if ((m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/pulls$/))) {
        const all = [...(world.pulls.get(m[1]!) ?? [])];
        const wanted = url.searchParams.get("state") === "open" ? all.filter((pr) => pr.state === "open") : all;
        wanted.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
        return json(url.searchParams.get("page") === "1" ? wanted : []);
      }
      if (url.pathname === "/installation/repositories") {
        const id = Number(auth.replace("inst-token-", ""));
        return json({ repositories: world.repos.get(id) ?? [] });
      }
    }
    return json({ message: `unexpected request ${method} ${input}` }, 599);
  };
}

export interface Harness {
  config: Config;
  world: World;
  store: Store;
  github: GithubClient;
  plane: PlaneClient;
  app: ReturnType<typeof createApp>;
  /** Performs a request against the app. `path` is relative to the base path. */
  request: (path: string, init?: RequestInit & { cookie?: string }) => Promise<Response>;
  /** Signs in and returns the session cookie and CSRF token. */
  login: () => Promise<{ cookie: string; csrf: string }>;
  post: (path: string, session: { cookie: string; csrf: string }, fields?: Record<string, string>) => Promise<Response>;
  /** Runs the whole create-app and install flow as the organization owner. */
  connect: (session: { cookie: string; csrf: string }) => Promise<void>;
  signedWebhook: (event: string, delivery: string, payload: unknown, secret?: string) => Promise<Response>;
  /** Sends a webhook as Plane would, signed with the Plane webhook secret. */
  planeWebhook: (event: string, delivery: string, payload: unknown, secret?: string) => Promise<Response>;
}

export function makeHarness(overrides: Record<string, string> = {}): Harness {
  const config = makeConfig(overrides);
  const world = makeWorld();
  const fetchImpl = makeFetch(world);
  const store = new Store(":memory:", config.encryptionKey);
  const github = new GithubClient(config, fetchImpl);
  const plane = new PlaneClient(config, fetchImpl);
  const app = createApp({ config, store, github, plane });
  const base = `${config.publicOrigin}${config.basePath}`;

  const request: Harness["request"] = async (path, init = {}) => {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("cookie", init.cookie);
    return app.request(`${base}${path}`, { ...init, headers, redirect: "manual" });
  };

  const post: Harness["post"] = (path, session, fields = {}) =>
    request(path, {
      method: "POST",
      cookie: session.cookie,
      headers: { "content-type": "application/x-www-form-urlencoded", origin: config.publicOrigin },
      body: new URLSearchParams({ csrf: session.csrf, ...fields }).toString(),
    });

  const login: Harness["login"] = async () => {
    const res = await request("/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: config.publicOrigin },
      body: new URLSearchParams({ secret: SETUP_SECRET }).toString(),
    });
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
    const page = await (await request("/", { cookie })).text();
    const csrf = page.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
    return { cookie, csrf };
  };

  const connect: Harness["connect"] = async (session) => {
    const start = await post("/github/app/start", session, { org: "acme" });
    const state = (await start.text()).match(/state=([A-Za-z0-9_-]+)/)![1]!;
    await request(`/github/app/callback?code=good-code&state=${state}`, { cookie: session.cookie });
    const toGithub = await request("/github/install/callback?installation_id=501&setup_action=install", {
      cookie: session.cookie,
    });
    const oauthState = new URL(toGithub.headers.get("location")!).searchParams.get("state")!;
    await request(`/github/oauth/callback?code=owner-code&state=${oauthState}`, { cookie: session.cookie });
  };

  const signedWebhook: Harness["signedWebhook"] = (event, delivery, payload, secret = WEBHOOK_SECRET) => {
    const body = JSON.stringify(payload);
    return request("/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": delivery,
        "x-hub-signature-256": `sha256=${hmacSha256Hex(secret, body)}`,
      },
      body,
    });
  };

  const planeWebhook: Harness["planeWebhook"] = (event, delivery, payload, secret = PLANE_WEBHOOK_SECRET) => {
    const body = JSON.stringify(payload);
    return request("/webhooks/plane", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-plane-event": event,
        "x-plane-delivery": delivery,
        "x-plane-signature": hmacSha256Hex(secret, body),
      },
      body,
    });
  };

  return { config, world, store, github, plane, app, request, login, post, connect, signedWebhook, planeWebhook };
}

export const location = (res: Response): string => res.headers.get("location") ?? "";
