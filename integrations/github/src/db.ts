/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { decrypt, encrypt } from "./crypto.ts";

// The integration keeps its state in its own SQLite file. It never reads or
// writes Plane's database: Plane's migrations own that schema.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS github_app (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  app_id        INTEGER NOT NULL,
  slug          TEXT NOT NULL,
  name          TEXT NOT NULL,
  client_id     TEXT NOT NULL,
  owner_login   TEXT NOT NULL,
  html_url      TEXT NOT NULL,
  secrets_enc   TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS installations (
  installation_id      INTEGER PRIMARY KEY,
  account_login        TEXT NOT NULL,
  account_type         TEXT NOT NULL,
  repository_selection TEXT NOT NULL,
  status               TEXT NOT NULL,
  verified_by_login    TEXT NOT NULL,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS repositories (
  repo_id         INTEGER PRIMARY KEY,
  installation_id INTEGER NOT NULL,
  full_name       TEXT NOT NULL,
  private         INTEGER NOT NULL,
  status          TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mappings (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id                  INTEGER NOT NULL UNIQUE,
  plane_project_id         TEXT NOT NULL,
  plane_project_name       TEXT NOT NULL,
  plane_project_identifier TEXT NOT NULL,
  pr_linking               INTEGER NOT NULL,
  state_automation         INTEGER NOT NULL,
  issue_sync               INTEGER NOT NULL,
  status                   TEXT NOT NULL,
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_states (
  state      TEXT PRIMARY KEY,
  purpose    TEXT NOT NULL,
  data       TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS webhook_events (
  delivery_id TEXT PRIMARY KEY,
  source      TEXT NOT NULL,
  event       TEXT NOT NULL,
  action      TEXT NOT NULL,
  outcome     TEXT NOT NULL,
  received_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS failures (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      TEXT NOT NULL,
  source  TEXT NOT NULL,
  summary TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS issue_links (
  repo_id           INTEGER NOT NULL,
  number            INTEGER NOT NULL,
  github_issue_id   INTEGER NOT NULL,
  html_url          TEXT NOT NULL,
  plane_project_id  TEXT NOT NULL,
  plane_issue_id    TEXT NOT NULL UNIQUE,
  plane_sequence_id INTEGER NOT NULL,
  synced_title      TEXT NOT NULL,
  synced_state      TEXT NOT NULL,
  synced_body_hash  TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (repo_id, number)
);
CREATE TABLE IF NOT EXISTS comment_links (
  github_comment_id INTEGER PRIMARY KEY,
  plane_comment_id  TEXT NOT NULL UNIQUE,
  repo_id           INTEGER NOT NULL,
  number            INTEGER NOT NULL,
  created_at        TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS state_rules (
  repo_id          INTEGER NOT NULL,
  pr_state         TEXT NOT NULL,
  plane_state_id   TEXT NOT NULL,
  plane_state_name TEXT NOT NULL,
  PRIMARY KEY (repo_id, pr_state)
);
CREATE TABLE IF NOT EXISTS pull_requests (
  repo_id           INTEGER NOT NULL,
  number            INTEGER NOT NULL,
  title             TEXT NOT NULL,
  state             TEXT NOT NULL,
  html_url          TEXT NOT NULL,
  remote_updated_at TEXT NOT NULL,
  synced_at         TEXT NOT NULL,
  PRIMARY KEY (repo_id, number)
);
CREATE TABLE IF NOT EXISTS pr_links (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id          INTEGER NOT NULL,
  number           INTEGER NOT NULL,
  sequence_id      INTEGER NOT NULL,
  plane_project_id TEXT NOT NULL,
  plane_issue_id   TEXT NOT NULL,
  plane_link_id    TEXT NOT NULL,
  link_title       TEXT NOT NULL,
  dismissed        INTEGER NOT NULL DEFAULT 0,
  named            INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL,
  UNIQUE (repo_id, number, sequence_id)
);
`;

export type InstallationStatus = "active" | "suspended" | "removed";
export type RepoStatus = "granted" | "revoked";
export type MappingStatus = "active" | "installation_inactive" | "repo_revoked" | "project_missing";

export interface GithubAppRecord {
  appId: number;
  slug: string;
  name: string;
  clientId: string;
  ownerLogin: string;
  htmlUrl: string;
  createdAt: string;
}

export interface GithubAppSecrets {
  pem: string;
  clientSecret: string;
  webhookSecret: string;
}

export interface Installation {
  installationId: number;
  accountLogin: string;
  accountType: string;
  repositorySelection: string;
  status: InstallationStatus;
  verifiedByLogin: string;
  updatedAt: string;
}

export interface Repository {
  repoId: number;
  installationId: number;
  fullName: string;
  private: boolean;
  status: RepoStatus;
}

export interface Mapping {
  id: number;
  repoId: number;
  repoFullName: string;
  planeProjectId: string;
  planeProjectName: string;
  planeProjectIdentifier: string;
  prLinking: boolean;
  stateAutomation: boolean;
  issueSync: boolean;
  status: MappingStatus;
}

/** Which Plane state a work item moves to when its pull request reaches a state. */
export type StateRules = Partial<Record<string, { stateId: string; stateName: string }>>;

/**
 * A GitHub issue and the Plane work item that mirrors it. The synced_* values
 * are what both sides were last known to agree on; an incoming change that
 * matches them is an echo of our own write and is ignored.
 */
export interface IssueLink {
  repoId: number;
  number: number;
  githubIssueId: number;
  htmlUrl: string;
  planeProjectId: string;
  planeIssueId: string;
  planeSequenceId: number;
  syncedTitle: string;
  syncedState: "open" | "closed";
  syncedBodyHash: string;
}

export interface IssueLinkRow extends IssueLink {
  repoFullName: string;
  identifier: string;
  updatedAt: string;
}

export interface StoredPullRequest {
  repoId: number;
  number: number;
  title: string;
  state: string;
  htmlUrl: string;
  remoteUpdatedAt: string;
}

/** A link this service created on a Plane work item for a pull request. */
export interface PrLink {
  id: number;
  repoId: number;
  number: number;
  sequenceId: number;
  planeProjectId: string;
  planeIssueId: string;
  planeLinkId: string;
  linkTitle: string;
  /** The link was deleted in Plane by a person; it is not created again. */
  dismissed: boolean;
  /**
   * The pull request names the work item in its branch or title, not only in
   * its description. Only such work items are moved by state rules.
   */
  named: boolean;
}

export interface LinkedPullRequestRow extends StoredPullRequest {
  repoFullName: string;
  workItems: string[];
}

export interface WebhookEventRow {
  deliveryId: string;
  source: string;
  event: string;
  action: string;
  outcome: string;
  receivedAt: string;
}

export interface FailureRow {
  at: string;
  source: string;
  summary: string;
}

type Row = Record<string, unknown>;

export class Store {
  private readonly db: DatabaseSync;
  private readonly key: Buffer;
  private readonly now: () => Date;

  constructor(path: string, key: Buffer, now: () => Date = () => new Date()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    this.migrate();
    this.key = key;
    this.now = now;
  }

  close(): void {
    this.db.close();
  }

  /** Brings a database created by an earlier version up to the current schema. */
  private migrate(): void {
    const columns = this.db.prepare("PRAGMA table_info(pr_links)").all() as Row[];
    if (!columns.some((c) => c.name === "named")) {
      this.db.exec("ALTER TABLE pr_links ADD COLUMN named INTEGER NOT NULL DEFAULT 0");
      // Links made before the column existed: the branch name was not stored,
      // so the stored pull request title is the best evidence of what it names.
      const rows = this.db
        .prepare(
          `SELECT l.id, l.sequence_id, p.title, m.plane_project_identifier AS identifier
             FROM pr_links l
             JOIN pull_requests p ON p.repo_id = l.repo_id AND p.number = l.number
             JOIN mappings m ON m.repo_id = l.repo_id`
        )
        .all() as Row[];
      const update = this.db.prepare("UPDATE pr_links SET named = 1 WHERE id = ?");
      for (const r of rows) {
        const escaped = String(r.identifier).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const pattern = new RegExp(`(?<![A-Za-z0-9])${escaped}-0*${Number(r.sequence_id)}(?![A-Za-z0-9])`, "i");
        if (pattern.test(String(r.title))) update.run(Number(r.id));
      }
    }
  }

  private ts(): string {
    return this.now().toISOString();
  }

  // ---- GitHub App -------------------------------------------------------

  getApp(): GithubAppRecord | null {
    const r = this.db.prepare("SELECT * FROM github_app WHERE id = 1").get() as Row | undefined;
    if (!r) return null;
    return {
      appId: Number(r.app_id),
      slug: String(r.slug),
      name: String(r.name),
      clientId: String(r.client_id),
      ownerLogin: String(r.owner_login),
      htmlUrl: String(r.html_url),
      createdAt: String(r.created_at),
    };
  }

  /** Secrets are decrypted only at the point of use and are never rendered. */
  getAppSecrets(): GithubAppSecrets | null {
    const r = this.db.prepare("SELECT secrets_enc FROM github_app WHERE id = 1").get() as Row | undefined;
    if (!r) return null;
    return JSON.parse(decrypt(this.key, String(r.secrets_enc))) as GithubAppSecrets;
  }

  /**
   * Forgets the GitHub App and everything learned through it, so a new app can
   * be created. Mappings are kept: they refer to GitHub's own repository ids,
   * which are the same under a new app, so they resume once it is connected.
   */
  forgetApp(): void {
    this.db.exec("BEGIN");
    try {
      this.db.exec("DELETE FROM repositories; DELETE FROM installations; DELETE FROM github_app;");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.recomputeMappingStatuses(null);
  }

  saveApp(app: Omit<GithubAppRecord, "createdAt">, secrets: GithubAppSecrets): void {
    this.db
      .prepare(
        `INSERT INTO github_app (id, app_id, slug, name, client_id, owner_login, html_url, secrets_enc, created_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        app.appId,
        app.slug,
        app.name,
        app.clientId,
        app.ownerLogin,
        app.htmlUrl,
        encrypt(this.key, JSON.stringify(secrets)),
        this.ts()
      );
  }

  // ---- One-time state values for redirects -------------------------------

  createState(state: string, purpose: string, data: Record<string, unknown>, ttlSeconds: number): void {
    this.db.prepare("DELETE FROM oauth_states WHERE expires_at < ?").run(this.now().getTime());
    this.db
      .prepare("INSERT INTO oauth_states (state, purpose, data, expires_at) VALUES (?, ?, ?, ?)")
      .run(state, purpose, JSON.stringify(data), this.now().getTime() + ttlSeconds * 1000);
  }

  /** Returns the stored data and deletes the state, so each value works once. */
  consumeState(state: string, purpose: string): Record<string, unknown> | null {
    const r = this.db
      .prepare("DELETE FROM oauth_states WHERE state = ? AND purpose = ? AND expires_at >= ? RETURNING data")
      .get(state, purpose, this.now().getTime()) as Row | undefined;
    return r ? (JSON.parse(String(r.data)) as Record<string, unknown>) : null;
  }

  // ---- Installations -----------------------------------------------------

  private toInstallation(r: Row): Installation {
    return {
      installationId: Number(r.installation_id),
      accountLogin: String(r.account_login),
      accountType: String(r.account_type),
      repositorySelection: String(r.repository_selection),
      status: String(r.status) as InstallationStatus,
      verifiedByLogin: String(r.verified_by_login),
      updatedAt: String(r.updated_at),
    };
  }

  listInstallations(): Installation[] {
    const rows = this.db.prepare("SELECT * FROM installations ORDER BY account_login").all() as Row[];
    return rows.map((r) => this.toInstallation(r));
  }

  getInstallation(id: number): Installation | null {
    const r = this.db.prepare("SELECT * FROM installations WHERE installation_id = ?").get(id) as Row | undefined;
    return r ? this.toInstallation(r) : null;
  }

  upsertInstallation(i: Omit<Installation, "updatedAt">): void {
    const ts = this.ts();
    this.db
      .prepare(
        `INSERT INTO installations
           (installation_id, account_login, account_type, repository_selection, status, verified_by_login, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (installation_id) DO UPDATE SET
           account_login = excluded.account_login,
           account_type = excluded.account_type,
           repository_selection = excluded.repository_selection,
           status = excluded.status,
           verified_by_login = excluded.verified_by_login,
           updated_at = excluded.updated_at`
      )
      .run(i.installationId, i.accountLogin, i.accountType, i.repositorySelection, i.status, i.verifiedByLogin, ts, ts);
  }

  /** Updates fields GitHub reports about an installation we already trust. Returns false if unknown. */
  updateInstallationState(id: number, status: InstallationStatus, repositorySelection?: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE installations SET status = ?, repository_selection = COALESCE(?, repository_selection), updated_at = ?
         WHERE installation_id = ?`
      )
      .run(status, repositorySelection ?? null, this.ts(), id);
    return Number(result.changes) > 0;
  }

  // ---- Repositories ------------------------------------------------------

  private toRepository(r: Row): Repository {
    return {
      repoId: Number(r.repo_id),
      installationId: Number(r.installation_id),
      fullName: String(r.full_name),
      private: Number(r.private) === 1,
      status: String(r.status) as RepoStatus,
    };
  }

  listRepositories(status?: RepoStatus): Repository[] {
    const rows = (
      status
        ? this.db.prepare("SELECT * FROM repositories WHERE status = ? ORDER BY full_name").all(status)
        : this.db.prepare("SELECT * FROM repositories ORDER BY full_name").all()
    ) as Row[];
    return rows.map((r) => this.toRepository(r));
  }

  getRepository(repoId: number): Repository | null {
    const r = this.db.prepare("SELECT * FROM repositories WHERE repo_id = ?").get(repoId) as Row | undefined;
    return r ? this.toRepository(r) : null;
  }

  grantRepository(repo: { repoId: number; installationId: number; fullName: string; private: boolean }): void {
    this.db
      .prepare(
        `INSERT INTO repositories (repo_id, installation_id, full_name, private, status, updated_at)
         VALUES (?, ?, ?, ?, 'granted', ?)
         ON CONFLICT (repo_id) DO UPDATE SET
           installation_id = excluded.installation_id,
           full_name = excluded.full_name,
           private = excluded.private,
           status = 'granted',
           updated_at = excluded.updated_at`
      )
      .run(repo.repoId, repo.installationId, repo.fullName, repo.private ? 1 : 0, this.ts());
  }

  revokeRepository(repoId: number): void {
    this.db
      .prepare("UPDATE repositories SET status = 'revoked', updated_at = ? WHERE repo_id = ?")
      .run(this.ts(), repoId);
  }

  /** Replaces the granted set for one installation with exactly the given repositories. */
  replaceInstallationRepositories(
    installationId: number,
    repos: Array<{ repoId: number; fullName: string; private: boolean }>
  ): void {
    const keep = new Set(repos.map((r) => r.repoId));
    for (const repo of repos) this.grantRepository({ ...repo, installationId });
    const existing = this.db
      .prepare("SELECT repo_id FROM repositories WHERE installation_id = ? AND status = 'granted'")
      .all(installationId) as Row[];
    for (const row of existing) {
      if (!keep.has(Number(row.repo_id))) this.revokeRepository(Number(row.repo_id));
    }
  }

  // ---- Mappings ----------------------------------------------------------

  private toMapping(r: Row): Mapping {
    return {
      id: Number(r.id),
      repoId: Number(r.repo_id),
      repoFullName: String(r.full_name ?? ""),
      planeProjectId: String(r.plane_project_id),
      planeProjectName: String(r.plane_project_name),
      planeProjectIdentifier: String(r.plane_project_identifier),
      prLinking: Number(r.pr_linking) === 1,
      stateAutomation: Number(r.state_automation) === 1,
      issueSync: Number(r.issue_sync) === 1,
      status: String(r.status) as MappingStatus,
    };
  }

  listMappings(): Mapping[] {
    const rows = this.db
      .prepare(
        `SELECT m.*, r.full_name FROM mappings m LEFT JOIN repositories r ON r.repo_id = m.repo_id ORDER BY r.full_name`
      )
      .all() as Row[];
    return rows.map((r) => this.toMapping(r));
  }

  saveMapping(m: {
    repoId: number;
    planeProjectId: string;
    planeProjectName: string;
    planeProjectIdentifier: string;
    prLinking: boolean;
    stateAutomation: boolean;
    issueSync: boolean;
  }): void {
    const ts = this.ts();
    // Rules name states of one project; they mean nothing for another.
    this.db
      .prepare(
        `DELETE FROM state_rules WHERE repo_id = ?
           AND EXISTS (SELECT 1 FROM mappings WHERE repo_id = ? AND plane_project_id <> ?)`
      )
      .run(m.repoId, m.repoId, m.planeProjectId);
    this.db
      .prepare(
        `INSERT INTO mappings
           (repo_id, plane_project_id, plane_project_name, plane_project_identifier,
            pr_linking, state_automation, issue_sync, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
         ON CONFLICT (repo_id) DO UPDATE SET
           plane_project_id = excluded.plane_project_id,
           plane_project_name = excluded.plane_project_name,
           plane_project_identifier = excluded.plane_project_identifier,
           pr_linking = excluded.pr_linking,
           state_automation = excluded.state_automation,
           issue_sync = excluded.issue_sync,
           status = 'active',
           updated_at = excluded.updated_at`
      )
      .run(
        m.repoId,
        m.planeProjectId,
        m.planeProjectName,
        m.planeProjectIdentifier,
        m.prLinking ? 1 : 0,
        m.stateAutomation ? 1 : 0,
        m.issueSync ? 1 : 0,
        ts,
        ts
      );
  }

  deleteMapping(id: number): void {
    this.db.prepare("DELETE FROM state_rules WHERE repo_id IN (SELECT repo_id FROM mappings WHERE id = ?)").run(id);
    this.db.prepare("DELETE FROM mappings WHERE id = ?").run(id);
  }

  // ---- Issue sync ---------------------------------------------------------

  private toIssueLink(r: Row): IssueLink {
    return {
      repoId: Number(r.repo_id),
      number: Number(r.number),
      githubIssueId: Number(r.github_issue_id),
      htmlUrl: String(r.html_url),
      planeProjectId: String(r.plane_project_id),
      planeIssueId: String(r.plane_issue_id),
      planeSequenceId: Number(r.plane_sequence_id),
      syncedTitle: String(r.synced_title),
      syncedState: r.synced_state === "closed" ? "closed" : "open",
      syncedBodyHash: String(r.synced_body_hash),
    };
  }

  getIssueLink(repoId: number, number: number): IssueLink | null {
    const r = this.db.prepare("SELECT * FROM issue_links WHERE repo_id = ? AND number = ?").get(repoId, number) as
      | Row
      | undefined;
    return r ? this.toIssueLink(r) : null;
  }

  getIssueLinkByPlaneIssue(planeIssueId: string): IssueLink | null {
    const r = this.db.prepare("SELECT * FROM issue_links WHERE plane_issue_id = ?").get(planeIssueId) as
      | Row
      | undefined;
    return r ? this.toIssueLink(r) : null;
  }

  saveIssueLink(link: IssueLink): void {
    const ts = this.ts();
    this.db
      .prepare(
        `INSERT INTO issue_links (repo_id, number, github_issue_id, html_url, plane_project_id, plane_issue_id,
           plane_sequence_id, synced_title, synced_state, synced_body_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo_id, number) DO UPDATE SET synced_title = excluded.synced_title,
           synced_state = excluded.synced_state, synced_body_hash = excluded.synced_body_hash,
           updated_at = excluded.updated_at`
      )
      .run(
        link.repoId,
        link.number,
        link.githubIssueId,
        link.htmlUrl,
        link.planeProjectId,
        link.planeIssueId,
        link.planeSequenceId,
        link.syncedTitle,
        link.syncedState,
        link.syncedBodyHash,
        ts,
        ts
      );
  }

  deleteIssueLink(repoId: number, number: number): void {
    this.db.prepare("DELETE FROM comment_links WHERE repo_id = ? AND number = ?").run(repoId, number);
    this.db.prepare("DELETE FROM issue_links WHERE repo_id = ? AND number = ?").run(repoId, number);
  }

  /** Forgets every pairing of a repository, for example when it moves to another project. */
  deleteIssueLinksForRepo(repoId: number): void {
    this.db.prepare("DELETE FROM comment_links WHERE repo_id = ?").run(repoId);
    this.db.prepare("DELETE FROM issue_links WHERE repo_id = ?").run(repoId);
  }

  recentIssueLinks(limit = 15): IssueLinkRow[] {
    const rows = this.db
      .prepare(
        `SELECT l.*, r.full_name, m.plane_project_identifier AS identifier
         FROM issue_links l
         LEFT JOIN repositories r ON r.repo_id = l.repo_id
         LEFT JOIN mappings m ON m.repo_id = l.repo_id
         ORDER BY l.updated_at DESC LIMIT ?`
      )
      .all(limit) as Row[];
    return rows.map((r) =>
      Object.assign(this.toIssueLink(r), {
        repoFullName: String(r.full_name ?? `repository ${String(r.repo_id)}`),
        identifier: String(r.identifier ?? "?"),
        updatedAt: String(r.updated_at),
      })
    );
  }

  hasCommentLinkForGithub(githubCommentId: number): boolean {
    return (
      this.db.prepare("SELECT 1 FROM comment_links WHERE github_comment_id = ?").get(githubCommentId) !== undefined
    );
  }

  hasCommentLinkForPlane(planeCommentId: string): boolean {
    return this.db.prepare("SELECT 1 FROM comment_links WHERE plane_comment_id = ?").get(planeCommentId) !== undefined;
  }

  saveCommentLink(link: { githubCommentId: number; planeCommentId: string; repoId: number; number: number }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO comment_links (github_comment_id, plane_comment_id, repo_id, number, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(link.githubCommentId, link.planeCommentId, link.repoId, link.number, this.ts());
  }

  // ---- State rules --------------------------------------------------------

  getStateRules(repoId: number): StateRules {
    const rows = this.db.prepare("SELECT * FROM state_rules WHERE repo_id = ?").all(repoId) as Row[];
    const rules: StateRules = {};
    for (const r of rows) {
      rules[String(r.pr_state)] = { stateId: String(r.plane_state_id), stateName: String(r.plane_state_name) };
    }
    return rules;
  }

  /** Replaces a repository's rules. A pull request state left out means "do not move". */
  setStateRules(repoId: number, rules: StateRules): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM state_rules WHERE repo_id = ?").run(repoId);
      const insert = this.db.prepare(
        "INSERT INTO state_rules (repo_id, pr_state, plane_state_id, plane_state_name) VALUES (?, ?, ?, ?)"
      );
      for (const [prState, rule] of Object.entries(rules)) {
        if (rule) insert.run(repoId, prState, rule.stateId, rule.stateName);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * How many other pull requests that are still in progress (draft or open)
   * name the same work item in their branch or title. A pull request that only
   * mentions it in the description does not hold it back. Used so that merging one of two pull requests
   * does not mark the work item as done.
   */
  countOtherActivePullRequests(planeIssueId: string, repoId: number, number: number): number {
    const r = this.db
      .prepare(
        `SELECT count(*) AS n FROM pr_links l
         JOIN pull_requests p ON p.repo_id = l.repo_id AND p.number = l.number
         WHERE l.plane_issue_id = ? AND l.dismissed = 0 AND l.named = 1 AND p.state IN ('draft', 'open')
           AND NOT (l.repo_id = ? AND l.number = ?)`
      )
      .get(planeIssueId, repoId, number) as Row;
    return Number(r.n);
  }

  /**
   * Recomputes every mapping's status from the current installations and
   * repositories, and from the set of Plane project ids that still exist.
   * Pass null when Plane could not be reached, so that an outage is never
   * mistaken for "every project was deleted".
   */
  recomputeMappingStatuses(existingPlaneProjectIds: Set<string> | null): void {
    const rows = this.db
      .prepare(
        `SELECT m.id, m.plane_project_id, m.status, r.status AS repo_status, i.status AS inst_status
         FROM mappings m
         LEFT JOIN repositories r ON r.repo_id = m.repo_id
         LEFT JOIN installations i ON i.installation_id = r.installation_id`
      )
      .all() as Row[];
    const update = this.db.prepare("UPDATE mappings SET status = ?, updated_at = ? WHERE id = ?");
    for (const r of rows) {
      let status: MappingStatus;
      if (r.inst_status !== "active") status = "installation_inactive";
      else if (r.repo_status !== "granted") status = "repo_revoked";
      else if (existingPlaneProjectIds === null) status = r.status === "project_missing" ? "project_missing" : "active";
      else if (!existingPlaneProjectIds.has(String(r.plane_project_id))) status = "project_missing";
      else status = "active";
      if (status !== r.status) update.run(status, this.ts(), Number(r.id));
    }
  }

  // ---- Webhook deliveries, failures, meta --------------------------------

  /**
   * Records a delivery. Returns false when this delivery id was already
   * handled. A delivery that previously ended in "error" may be processed
   * again, so that redelivering it from GitHub can repair the failure.
   */
  recordDelivery(deliveryId: string, source: string, event: string, action: string): boolean {
    const retried = this.db
      .prepare(
        "UPDATE webhook_events SET outcome = 'received', received_at = ? WHERE delivery_id = ? AND outcome = 'error'"
      )
      .run(this.ts(), deliveryId);
    if (Number(retried.changes) > 0) return true;
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO webhook_events (delivery_id, source, event, action, outcome, received_at)
         VALUES (?, ?, ?, ?, 'received', ?)`
      )
      .run(deliveryId, source, event, action, this.ts());
    return Number(result.changes) > 0;
  }

  setDeliveryOutcome(deliveryId: string, outcome: string): void {
    this.db.prepare("UPDATE webhook_events SET outcome = ? WHERE delivery_id = ?").run(outcome, deliveryId);
  }

  recentDeliveries(limit = 10): WebhookEventRow[] {
    const rows = this.db.prepare("SELECT * FROM webhook_events ORDER BY received_at DESC LIMIT ?").all(limit) as Row[];
    return rows.map((r) => ({
      deliveryId: String(r.delivery_id),
      source: String(r.source),
      event: String(r.event),
      action: String(r.action),
      outcome: String(r.outcome),
      receivedAt: String(r.received_at),
    }));
  }

  lastDeliveryAt(source: string): string | null {
    const r = this.db.prepare("SELECT MAX(received_at) AS at FROM webhook_events WHERE source = ?").get(source) as
      | Row
      | undefined;
    return r?.at ? String(r.at) : null;
  }

  recordFailure(source: string, summary: string): void {
    this.db
      .prepare("INSERT INTO failures (at, source, summary) VALUES (?, ?, ?)")
      .run(this.ts(), source, summary.slice(0, 500));
    this.db.prepare("DELETE FROM failures WHERE id NOT IN (SELECT id FROM failures ORDER BY id DESC LIMIT 200)").run();
  }

  recentFailures(limit = 10): FailureRow[] {
    const rows = this.db
      .prepare("SELECT at, source, summary FROM failures ORDER BY id DESC LIMIT ?")
      .all(limit) as Row[];
    return rows.map((r) => ({ at: String(r.at), source: String(r.source), summary: String(r.summary) }));
  }

  // ---- Pull requests and the links made for them -------------------------

  getMappingByRepo(repoId: number): Mapping | null {
    const r = this.db
      .prepare(
        "SELECT m.*, r.full_name FROM mappings m LEFT JOIN repositories r ON r.repo_id = m.repo_id WHERE m.repo_id = ?"
      )
      .get(repoId) as Row | undefined;
    return r ? this.toMapping(r) : null;
  }

  getPullRequest(repoId: number, number: number): StoredPullRequest | null {
    const r = this.db.prepare("SELECT * FROM pull_requests WHERE repo_id = ? AND number = ?").get(repoId, number) as
      | Row
      | undefined;
    return r ? this.toPullRequest(r) : null;
  }

  upsertPullRequest(pr: StoredPullRequest): void {
    this.db
      .prepare(
        `INSERT INTO pull_requests (repo_id, number, title, state, html_url, remote_updated_at, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo_id, number) DO UPDATE SET title = excluded.title, state = excluded.state,
           html_url = excluded.html_url, remote_updated_at = excluded.remote_updated_at, synced_at = excluded.synced_at`
      )
      .run(pr.repoId, pr.number, pr.title, pr.state, pr.htmlUrl, pr.remoteUpdatedAt, this.ts());
  }

  private toPullRequest(r: Row): StoredPullRequest {
    return {
      repoId: Number(r.repo_id),
      number: Number(r.number),
      title: String(r.title),
      state: String(r.state),
      htmlUrl: String(r.html_url),
      remoteUpdatedAt: String(r.remote_updated_at),
    };
  }

  listPrLinks(repoId: number, number: number): PrLink[] {
    const rows = this.db
      .prepare("SELECT * FROM pr_links WHERE repo_id = ? AND number = ? ORDER BY sequence_id")
      .all(repoId, number) as Row[];
    return rows.map((r) => ({
      id: Number(r.id),
      repoId: Number(r.repo_id),
      number: Number(r.number),
      sequenceId: Number(r.sequence_id),
      planeProjectId: String(r.plane_project_id),
      planeIssueId: String(r.plane_issue_id),
      planeLinkId: String(r.plane_link_id),
      linkTitle: String(r.link_title),
      dismissed: Number(r.dismissed) === 1,
      named: Number(r.named) === 1,
    }));
  }

  savePrLink(link: Omit<PrLink, "id" | "dismissed">): void {
    this.db
      .prepare(
        `INSERT INTO pr_links (repo_id, number, sequence_id, plane_project_id, plane_issue_id, plane_link_id, link_title, named, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo_id, number, sequence_id) DO UPDATE SET plane_project_id = excluded.plane_project_id,
           plane_issue_id = excluded.plane_issue_id, plane_link_id = excluded.plane_link_id,
           link_title = excluded.link_title, named = excluded.named, dismissed = 0`
      )
      .run(
        link.repoId,
        link.number,
        link.sequenceId,
        link.planeProjectId,
        link.planeIssueId,
        link.planeLinkId,
        link.linkTitle,
        link.named ? 1 : 0,
        this.ts()
      );
  }

  setPrLinkNamed(id: number, named: boolean): void {
    this.db.prepare("UPDATE pr_links SET named = ? WHERE id = ?").run(named ? 1 : 0, id);
  }

  setPrLinkTitle(id: number, title: string): void {
    this.db.prepare("UPDATE pr_links SET link_title = ? WHERE id = ?").run(title, id);
  }

  dismissPrLink(id: number): void {
    this.db.prepare("UPDATE pr_links SET dismissed = 1 WHERE id = ?").run(id);
  }

  deletePrLink(id: number): void {
    this.db.prepare("DELETE FROM pr_links WHERE id = ?").run(id);
  }

  /** Pull requests that have at least one live link, most recently synced first. */
  recentLinkedPullRequests(limit = 15): LinkedPullRequestRow[] {
    const rows = this.db
      .prepare(
        `SELECT p.*, r.full_name, m.plane_project_identifier AS identifier,
                group_concat(l.sequence_id) AS sequences
         FROM pull_requests p
         JOIN pr_links l ON l.repo_id = p.repo_id AND l.number = p.number AND l.dismissed = 0
         LEFT JOIN repositories r ON r.repo_id = p.repo_id
         LEFT JOIN mappings m ON m.repo_id = p.repo_id
         GROUP BY p.repo_id, p.number
         ORDER BY p.synced_at DESC
         LIMIT ?`
      )
      .all(limit) as Row[];
    return rows.map((r) =>
      Object.assign(this.toPullRequest(r), {
        repoFullName: String(r.full_name ?? `repository ${String(r.repo_id)}`),
        workItems: String(r.sequences ?? "")
          .split(",")
          .filter(Boolean)
          .map(Number)
          .toSorted((a, b) => a - b)
          .map((n) => `${String(r.identifier ?? "?")}-${n}`),
      })
    );
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  getMeta(key: string): string | null {
    const r = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as Row | undefined;
    return r ? String(r.value) : null;
  }
}
