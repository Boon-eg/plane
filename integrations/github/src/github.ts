/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

// Pagination is sequential by nature: each page is requested after the previous one.
/* oxlint-disable no-await-in-loop */

import { createSign } from "node:crypto";

import { publicUrl, webhookUrl, type Config } from "./config.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class GithubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "GithubError";
    this.status = status;
  }
}

export interface ManifestConversion {
  appId: number;
  slug: string;
  name: string;
  clientId: string;
  clientSecret: string;
  pem: string;
  webhookSecret: string;
  ownerLogin: string;
  htmlUrl: string;
}

export interface GithubInstallation {
  id: number;
  accountLogin: string;
  accountType: string;
  repositorySelection: string;
  suspended: boolean;
  /** Whether the installation may read and write issues and is sent issue events. Needed for issue sync. */
  canSyncIssues: boolean;
  /** Whether the installation may read organization membership. Needed for GitHub sign-in. */
  canReadMembers: boolean;
}

export interface GithubIssue {
  id: number;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  /** "not_planned" when closed as not planned; otherwise empty or "completed". */
  stateReason: string;
  htmlUrl: string;
  createdAt: string;
  updatedAt: string;
  authorLogin: string;
  isPullRequest: boolean;
}

/** Reads an issue from either a webhook payload or the REST API. Null if it is not usable. */
export function toIssue(raw: unknown): GithubIssue | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, any>;
  const id = Number(r.id);
  const number = Number(r.number);
  const htmlUrl = typeof r.html_url === "string" ? r.html_url : "";
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(number) || number <= 0 || !htmlUrl.startsWith("https://")) {
    return null;
  }
  return {
    id,
    number,
    title: String(r.title ?? ""),
    body: String(r.body ?? ""),
    state: r.state === "closed" ? "closed" : "open",
    stateReason: String(r.state_reason ?? ""),
    htmlUrl,
    createdAt: String(r.created_at ?? ""),
    updatedAt: String(r.updated_at ?? ""),
    authorLogin: String(r.user?.login ?? ""),
    isPullRequest: r.pull_request !== undefined && r.pull_request !== null,
  };
}

export interface GithubComment {
  id: number;
  body: string;
  authorLogin: string;
  /** Id of the GitHub App that wrote the comment, if one did. */
  viaAppId: number | null;
  /** Number of the issue the comment belongs to. 0 when GitHub did not say. */
  issueNumber: number;
  updatedAt: string;
}

export function toComment(raw: unknown): GithubComment | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, any>;
  const id = Number(r.id);
  if (!Number.isSafeInteger(id)) return null;
  const viaApp = Number(r.performed_via_github_app?.id);
  const issueNumber = Number(
    String(r.issue_url ?? "")
      .split("/")
      .pop()
  );
  return {
    id,
    body: String(r.body ?? ""),
    authorLogin: String(r.user?.login ?? ""),
    viaAppId: Number.isSafeInteger(viaApp) ? viaApp : null,
    issueNumber: Number.isSafeInteger(issueNumber) ? issueNumber : 0,
    updatedAt: String(r.updated_at ?? ""),
  };
}

export type PullRequestState = "draft" | "open" | "merged" | "closed";

export interface GithubPullRequest {
  number: number;
  title: string;
  body: string;
  headRef: string;
  htmlUrl: string;
  state: PullRequestState;
  updatedAt: string;
}

/** Reads a pull request from either a webhook payload or the REST API. Null if it is not usable. */
export function toPullRequest(raw: unknown): GithubPullRequest | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, any>;
  const number = Number(r.number);
  const htmlUrl = typeof r.html_url === "string" ? r.html_url : "";
  if (!Number.isSafeInteger(number) || number <= 0 || !htmlUrl.startsWith("https://")) return null;
  const merged = Boolean(r.merged) || Boolean(r.merged_at);
  const state: PullRequestState = merged ? "merged" : r.state === "closed" ? "closed" : r.draft ? "draft" : "open";
  return {
    number,
    title: String(r.title ?? ""),
    body: String(r.body ?? ""),
    headRef: String(r.head?.ref ?? ""),
    htmlUrl,
    state,
    updatedAt: String(r.updated_at ?? ""),
  };
}

export interface GithubRepo {
  repoId: number;
  fullName: string;
  private: boolean;
}

/**
 * The manifest GitHub turns into an app. Permissions are the minimum for pull
 * request linking; issue sync asks for more only when it is switched on.
 */
export function buildManifest(config: Config, org: string): Record<string, unknown> {
  const manifest: Record<string, unknown> = {
    name: `Plane GitHub Sync (${org})`.slice(0, 34),
    url: publicUrl(config, "/"),
    description: "Links pull requests and issues to work items in a self-hosted Plane instance.",
    redirect_url: publicUrl(config, "/github/app/callback"),
    callback_urls: [publicUrl(config, "/github/oauth/callback")],
    setup_url: publicUrl(config, "/github/install/callback"),
    setup_on_update: true,
    public: false,
    // Issues is read and write because issue sync changes titles and states and
    // posts comments on GitHub. Pull requests stay read-only.
    // Members (read) lets sign-in to the settings page confirm that a user owns the organization.
    default_permissions: { metadata: "read", pull_requests: "read", issues: "write", members: "read" },
  };
  // GitHub rejects a manifest whose webhook address is not reachable from the
  // internet (localhost), even an inactive one. Without webhooks the app is
  // created with no hook at all and the periodic refresh keeps it in step.
  if (config.webhooksEnabled) {
    manifest.hook_attributes = { url: webhookUrl(config), active: true };
    manifest.default_events = ["pull_request", "issues", "issue_comment"];
  }
  return manifest;
}

const b64url = (input: string | Buffer): string => Buffer.from(input).toString("base64url");

/** Short-lived JWT that authenticates as the app itself. */
export function createAppJwt(appId: number, pem: string, now: Date): string {
  const iat = Math.floor(now.getTime() / 1000) - 60;
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat, exp: iat + 600, iss: String(appId) }));
  const signature = createSign("RSA-SHA256").update(`${head}.${body}`).sign(pem);
  return `${head}.${body}.${b64url(signature)}`;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

export class GithubClient {
  private readonly config: Config;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => Date;
  private readonly tokens = new Map<number, CachedToken>();

  constructor(config: Config, fetchImpl: FetchLike = fetch, now: () => Date = () => new Date()) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.now = now;
  }

  private async api<T>(path: string, auth: string | null, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchImpl(`${this.config.githubApiUrl}${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "plane-github-integration",
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      // GitHub error bodies can echo request details; keep only the status and message.
      let message = response.statusText;
      try {
        const body = (await response.json()) as { message?: string };
        if (body.message) message = body.message;
      } catch {
        // not JSON
      }
      throw new GithubError(
        response.status,
        `GitHub ${init.method ?? "GET"} ${path} failed: ${response.status} ${message}`
      );
    }
    return (await response.json()) as T;
  }

  /** Step 3 of the manifest flow: trade the temporary code for the app's credentials. */
  async convertManifest(code: string): Promise<ManifestConversion> {
    const r = await this.api<Record<string, any>>(`/app-manifests/${encodeURIComponent(code)}/conversions`, null, {
      method: "POST",
    });
    return {
      appId: Number(r.id),
      slug: String(r.slug),
      name: String(r.name),
      clientId: String(r.client_id),
      clientSecret: String(r.client_secret),
      pem: String(r.pem),
      webhookSecret: String(r.webhook_secret ?? ""),
      ownerLogin: String(r.owner?.login ?? ""),
      htmlUrl: String(r.html_url ?? ""),
    };
  }

  installUrl(slug: string, state: string): string {
    return `${this.config.githubWebUrl}/apps/${encodeURIComponent(slug)}/installations/new?state=${encodeURIComponent(state)}`;
  }

  authorizeUrl(clientId: string, state: string): string {
    const q = new URLSearchParams({
      client_id: clientId,
      state,
      redirect_uri: publicUrl(this.config, "/github/oauth/callback"),
    });
    return `${this.config.githubWebUrl}/login/oauth/authorize?${q.toString()}`;
  }

  manifestPostUrl(org: string, state: string): string {
    return `${this.config.githubWebUrl}/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${encodeURIComponent(state)}`;
  }

  /** Exchanges an OAuth code for a user access token (kept in memory only). */
  async exchangeOAuthCode(clientId: string, clientSecret: string, code: string): Promise<string> {
    const response = await this.fetchImpl(`${this.config.githubWebUrl}/login/oauth/access_token`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "plane-github-integration",
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: publicUrl(this.config, "/github/oauth/callback"),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await response.json().catch(() => ({}))) as { access_token?: string; error?: string };
    if (!response.ok || !body.access_token) {
      throw new GithubError(response.status, `GitHub sign-in failed: ${body.error ?? response.status}`);
    }
    return body.access_token;
  }

  /**
   * The signed-in user's role in an organization: "admin" for an owner,
   * "member" otherwise, null when they are not an active member (or GitHub
   * will not say). Anything but "admin" must be treated as no access.
   */
  async getOrgRole(userToken: string, org: string): Promise<"admin" | "member" | null> {
    return (await this.getOrgMembership(userToken, org)).role;
  }

  /** As getOrgRole, plus why GitHub gave no answer, for the failure log. */
  async getOrgMembership(userToken: string, org: string): Promise<{ role: "admin" | "member" | null; reason: string }> {
    try {
      const r = await this.api<{ state?: string; role?: string }>(
        `/user/memberships/orgs/${encodeURIComponent(org)}`,
        userToken
      );
      if (r.state !== "active") return { role: null, reason: `membership is ${r.state ?? "unknown"}` };
      return { role: r.role === "admin" ? "admin" : "member", reason: `role is ${r.role ?? "unknown"}` };
    } catch (error) {
      if (error instanceof GithubError && (error.status === 403 || error.status === 404)) {
        return { role: null, reason: error.message };
      }
      throw error;
    }
  }

  async getUserLogin(userToken: string): Promise<string> {
    const r = await this.api<{ login: string }>("/user", userToken);
    return r.login;
  }

  /**
   * Whether the signed-in GitHub user can access the given installation.
   * GitHub warns that the installation_id on the setup redirect can be forged,
   * so an installation is only stored after this check passes.
   */
  async userCanAccessInstallation(userToken: string, installationId: number): Promise<boolean> {
    for (let page = 1; page <= 20; page++) {
      const r = await this.api<{ installations: Array<{ id: number }> }>(
        `/user/installations?per_page=100&page=${page}`,
        userToken
      );
      if (r.installations.some((i) => i.id === installationId)) return true;
      if (r.installations.length < 100) return false;
    }
    return false;
  }

  async getInstallation(appId: number, pem: string, installationId: number): Promise<GithubInstallation> {
    const r = await this.api<Record<string, any>>(
      `/app/installations/${installationId}`,
      createAppJwt(appId, pem, this.now())
    );
    return {
      id: Number(r.id),
      accountLogin: String(r.account?.login ?? ""),
      accountType: String(r.account?.type ?? ""),
      repositorySelection: String(r.repository_selection ?? ""),
      suspended: Boolean(r.suspended_at),
      canReadMembers: r.permissions?.members === "read" || r.permissions?.members === "write",
      canSyncIssues:
        r.permissions?.issues === "write" &&
        Array.isArray(r.events) &&
        r.events.includes("issues") &&
        r.events.includes("issue_comment"),
    };
  }

  private async installationToken(appId: number, pem: string, installationId: number): Promise<string> {
    const cached = this.tokens.get(installationId);
    if (cached && cached.expiresAt - 60_000 > this.now().getTime()) return cached.token;
    const r = await this.api<{ token: string; expires_at: string }>(
      `/app/installations/${installationId}/access_tokens`,
      createAppJwt(appId, pem, this.now()),
      { method: "POST" }
    );
    this.tokens.set(installationId, { token: r.token, expiresAt: Date.parse(r.expires_at) });
    return r.token;
  }

  async listInstallationRepos(appId: number, pem: string, installationId: number): Promise<GithubRepo[]> {
    const token = await this.installationToken(appId, pem, installationId);
    const repos: GithubRepo[] = [];
    for (let page = 1; page <= 50; page++) {
      const r = await this.api<{ repositories: Array<{ id: number; full_name: string; private: boolean }> }>(
        `/installation/repositories?per_page=100&page=${page}`,
        token
      );
      for (const repo of r.repositories) {
        repos.push({ repoId: repo.id, fullName: repo.full_name, private: repo.private });
      }
      if (r.repositories.length < 100) break;
    }
    return repos;
  }

  /**
   * One page of a repository's pull requests, most recently updated first.
   * `state` is "open" for a first backfill and "all" when catching up.
   */
  async listPullRequests(
    appId: number,
    pem: string,
    installationId: number,
    fullName: string,
    state: "open" | "all",
    page: number
  ): Promise<GithubPullRequest[]> {
    const token = await this.installationToken(appId, pem, installationId);
    const path = fullName.split("/").map(encodeURIComponent).join("/");
    const raw = await this.api<unknown[]>(
      `/repos/${path}/pulls?state=${state}&sort=updated&direction=desc&per_page=100&page=${page}`,
      token
    );
    return raw.map(toPullRequest).filter((pr): pr is GithubPullRequest => pr !== null);
  }

  // ---- Issues (issue sync) ------------------------------------------------

  private repoPath(fullName: string): string {
    return fullName.split("/").map(encodeURIComponent).join("/");
  }

  async updateIssue(
    appId: number,
    pem: string,
    installationId: number,
    fullName: string,
    number: number,
    change: { title?: string; state?: "open" | "closed"; stateReason?: "completed" | "not_planned" | "reopened" }
  ): Promise<void> {
    const token = await this.installationToken(appId, pem, installationId);
    const body: Record<string, string> = {};
    if (change.title !== undefined) body.title = change.title;
    if (change.state !== undefined) body.state = change.state;
    if (change.stateReason !== undefined) body.state_reason = change.stateReason;
    await this.api(`/repos/${this.repoPath(fullName)}/issues/${number}`, token, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  }

  /** Posts a comment and returns its id. */
  async createIssueComment(
    appId: number,
    pem: string,
    installationId: number,
    fullName: string,
    number: number,
    body: string
  ): Promise<number> {
    const token = await this.installationToken(appId, pem, installationId);
    const r = await this.api<{ id: number }>(`/repos/${this.repoPath(fullName)}/issues/${number}/comments`, token, {
      method: "POST",
      body: JSON.stringify({ body }),
    });
    return Number(r.id);
  }

  /** One page of issues (not pull requests) updated at or after `since`, oldest update first. */
  async listIssuesSince(
    appId: number,
    pem: string,
    installationId: number,
    fullName: string,
    since: string,
    page: number
  ): Promise<{ issues: GithubIssue[]; more: boolean }> {
    const token = await this.installationToken(appId, pem, installationId);
    const raw = await this.api<unknown[]>(
      `/repos/${this.repoPath(fullName)}/issues?state=all&sort=updated&direction=asc&per_page=100&page=${page}&since=${encodeURIComponent(since)}`,
      token
    );
    const issues = raw.map(toIssue).filter((i): i is GithubIssue => i !== null && !i.isPullRequest);
    return { issues, more: raw.length === 100 };
  }

  /** One page of issue comments in a repository updated at or after `since`, oldest first. */
  async listIssueCommentsSince(
    appId: number,
    pem: string,
    installationId: number,
    fullName: string,
    since: string,
    page: number
  ): Promise<{ comments: GithubComment[]; more: boolean }> {
    const token = await this.installationToken(appId, pem, installationId);
    const raw = await this.api<unknown[]>(
      `/repos/${this.repoPath(fullName)}/issues/comments?sort=updated&direction=asc&per_page=100&page=${page}&since=${encodeURIComponent(since)}`,
      token
    );
    return { comments: raw.map(toComment).filter((c): c is GithubComment => c !== null), more: raw.length === 100 };
  }
}
