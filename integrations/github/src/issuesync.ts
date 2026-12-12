/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

// Issues and comments are handled one at a time on purpose: Plane allows 60
// API requests a minute per token, and order matters within one issue.
/* oxlint-disable no-await-in-loop */

import { createHash } from "node:crypto";

import type { IssueLink, Mapping, Store } from "./db.ts";
import type { GithubClient, GithubComment, GithubIssue } from "./github.ts";
import type { PlaneClient, PlaneState } from "./plane.ts";

// How the two sides are kept from echoing each other forever:
//
// 1. Every pairing stores what both sides last agreed on (title, open/closed,
//    a hash of the GitHub description). A change that matches the stored value
//    is our own write coming back, and nothing is done.
// 2. The stored value is updated BEFORE the write to the other side, and put
//    back if that write fails. The other side's webhook about our write can
//    arrive before the write call returns; it must already find the new value.
// 3. Work on one issue is serialised, so the comment we just posted is recorded
//    before the webhook announcing it is looked at.
// 4. Comments carry a marker: ours on GitHub are written by the app, ours in
//    Plane have external_source "github". Both are skipped on the way back.
//
// None of this relies on who the Plane API token belongs to.

export const EXTERNAL_SOURCE = "github";

/** Plane stores a work item name in 255 characters. */
const MAX_NAME = 255;

const FINISHED_GROUPS = new Set(["completed", "cancelled"]);

export interface SyncContext {
  store: Store;
  plane: PlaneClient;
  github: GithubClient;
}

// ---- Text conversion ------------------------------------------------------

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * GitHub text as HTML for Plane. Deliberately plain: everything is escaped,
 * blank lines separate paragraphs and line breaks are kept. Markdown formatting
 * is carried over as typed, not rendered, so nothing from GitHub can inject
 * markup into Plane.
 */
export function htmlFromText(text: string): string {
  const paragraphs = text
    .replaceAll("\r\n", "\n")
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  return paragraphs.map((p) => `<p>${escapeHtml(p).replaceAll("\n", "<br>")}</p>`).join("");
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };

/** Plane comment HTML as plain text for GitHub. */
export function textFromHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|blockquote|pre)>/gi, "\n\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name: string) => ENTITIES[name] ?? "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function planeName(title: string): string {
  return clip(title.replace(/\s+/g, " ").trim() || "(untitled)", MAX_NAME);
}

// ---- One issue at a time ----------------------------------------------------

const inFlight = new Map<string, Promise<unknown>>();

function serialised<T>(repoId: number, number: number, work: () => Promise<T>): Promise<T> {
  const key = `${repoId}#${number}`;
  const previous = inFlight.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(work);
  inFlight.set(key, run);
  void run
    .catch(() => undefined)
    .finally(() => {
      if (inFlight.get(key) === run) inFlight.delete(key);
    });
  return run;
}

// ---- Gating -----------------------------------------------------------------

export const sinceKey = (repoId: number): string => `issue_sync_since:${repoId}`;

/**
 * When issue sync was started for a repository, or null if it is not running.
 * Only issues opened on GitHub after this moment are mirrored, so switching
 * sync on never imports a repository's whole history.
 */
export function issueSyncSince(store: Store, mapping: Mapping): string | null {
  if (mapping.status !== "active" || !mapping.issueSync) return null;
  return store.getMeta(sinceKey(mapping.repoId)) || null;
}

function githubAccess(ctx: SyncContext, repoId: number) {
  const app = ctx.store.getApp();
  const secrets = ctx.store.getAppSecrets();
  const repo = ctx.store.getRepository(repoId);
  if (!app || !secrets || !repo) return null;
  return { app, pem: secrets.pem, repo };
}

// ---- GitHub -> Plane --------------------------------------------------------

function planeStateFor(
  githubState: "open" | "closed",
  stateReason: string,
  current: PlaneState | undefined,
  states: PlaneState[]
): PlaneState | undefined {
  const finished = current ? FINISHED_GROUPS.has(current.group) : false;
  if (githubState === "closed") {
    if (finished) return undefined; // already done or cancelled in Plane; leave which one alone
    const group = stateReason === "not_planned" ? "cancelled" : "completed";
    return states.find((s) => s.group === group) ?? states.find((s) => FINISHED_GROUPS.has(s.group));
  }
  if (!finished) return undefined; // open on GitHub and not finished in Plane: nothing to change
  return (
    states.find((s) => s.group === "unstarted") ??
    states.find((s) => s.group === "backlog") ??
    states.find((s) => s.group === "started")
  );
}

async function createPlaneItem(ctx: SyncContext, mapping: Mapping, issue: GithubIssue): Promise<IssueLink> {
  const created = await ctx.plane.createExternalWorkItem(mapping.planeProjectId, {
    name: planeName(issue.title),
    descriptionHtml: htmlFromText(issue.body),
    externalSource: EXTERNAL_SOURCE,
    externalId: String(issue.id),
  });
  const link: IssueLink = {
    repoId: mapping.repoId,
    number: issue.number,
    githubIssueId: issue.id,
    htmlUrl: issue.htmlUrl,
    planeProjectId: mapping.planeProjectId,
    planeIssueId: created.id,
    planeSequenceId: created.sequenceId,
    syncedTitle: planeName(issue.title),
    syncedState: "open",
    syncedBodyHash: hashOf(issue.body),
  };
  ctx.store.saveIssueLink(link);
  if (created.created) {
    try {
      await ctx.plane.createLink(mapping.planeProjectId, created.id, {
        title: clip(`GitHub issue ${mapping.repoFullName}#${issue.number}`, MAX_NAME),
        url: issue.htmlUrl,
      });
    } catch (error) {
      // The pairing works without the convenience link; report and carry on.
      ctx.store.recordFailure(
        "issue-sync",
        `could not add the GitHub link to ${mapping.planeProjectIdentifier}-${created.sequenceId}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  return link;
}

/** Brings the Plane work item in line with the GitHub issue. Returns what changed. */
async function pushToPlane(ctx: SyncContext, mapping: Mapping, link: IssueLink, issue: GithubIssue): Promise<string[]> {
  const change: { name?: string; descriptionHtml?: string; stateId?: string } = {};
  const next: IssueLink = { ...link };
  const did: string[] = [];

  const name = planeName(issue.title);
  if (name !== link.syncedTitle) {
    change.name = name;
    next.syncedTitle = name;
    did.push("title");
  }
  const bodyHash = hashOf(issue.body);
  if (bodyHash !== link.syncedBodyHash) {
    change.descriptionHtml = htmlFromText(issue.body);
    next.syncedBodyHash = bodyHash;
    did.push("description");
  }
  if (issue.state !== link.syncedState) {
    const states = await ctx.plane.listStates(mapping.planeProjectId);
    const item = await ctx.plane.getWorkItemById(mapping.planeProjectId, link.planeIssueId);
    if (!item) {
      // The work item was deleted in Plane. Stop mirroring; leave the GitHub issue alone.
      ctx.store.deleteIssueLink(link.repoId, link.number);
      return ["unlinked"];
    }
    const target = planeStateFor(
      issue.state,
      issue.stateReason,
      states.find((s) => s.id === item.stateId),
      states
    );
    if (target) change.stateId = target.id;
    next.syncedState = issue.state;
    did.push(issue.state === "closed" ? "closed" : "reopened");
  }
  if (did.length === 0) return did;

  ctx.store.saveIssueLink(next); // before the write: see note 2 at the top
  try {
    if (Object.keys(change).length > 0) {
      await ctx.plane.updateWorkItem(mapping.planeProjectId, link.planeIssueId, change);
    }
  } catch (error) {
    ctx.store.saveIssueLink(link);
    throw error;
  }
  return did;
}

/**
 * A GitHub issue was opened, edited, closed or reopened (or was found by the
 * catch-up). `mayCreate` is true only for an issue opened after sync started.
 */
export function syncGithubIssue(
  ctx: SyncContext,
  mapping: Mapping,
  issue: GithubIssue,
  mayCreate: boolean
): Promise<string> {
  return serialised(mapping.repoId, issue.number, async () => {
    if (issue.isPullRequest) return "ignored_pull_request";
    let link = ctx.store.getIssueLink(mapping.repoId, issue.number);
    let outcome = "";
    if (!link) {
      if (!mayCreate) return "ignored_not_mirrored";
      link = await createPlaneItem(ctx, mapping, issue);
      outcome = `created ${mapping.planeProjectIdentifier}-${link.planeSequenceId}`;
    }
    const did = await pushToPlane(ctx, mapping, link, issue);
    return [outcome, ...did].filter(Boolean).join(", ") || "in sync";
  });
}

/** The GitHub issue was deleted or moved to another repository. The Plane work item is kept. */
export function unlinkGithubIssue(ctx: SyncContext, repoId: number, number: number): Promise<string> {
  return serialised(repoId, number, async () => {
    if (!ctx.store.getIssueLink(repoId, number)) return "ignored_not_mirrored";
    ctx.store.deleteIssueLink(repoId, number);
    return "unlinked";
  });
}

export function syncGithubComment(
  ctx: SyncContext,
  mapping: Mapping,
  issueNumber: number,
  comment: GithubComment
): Promise<string> {
  return serialised(mapping.repoId, issueNumber, async () => {
    const app = ctx.store.getApp();
    // Our own comment coming back (note 4), or one we already mirrored.
    if (app && (comment.viaAppId === app.appId || comment.authorLogin === `${app.slug}[bot]`)) return "ignored_own";
    if (ctx.store.hasCommentLinkForGithub(comment.id)) return "in sync";
    const link = ctx.store.getIssueLink(mapping.repoId, issueNumber);
    if (!link) return "ignored_not_mirrored";
    if (comment.body.trim() === "") return "ignored_empty";

    const html = `<p><strong>${escapeHtml(comment.authorLogin || "Someone")}</strong> commented on GitHub:</p>${htmlFromText(comment.body)}`;
    const planeCommentId = await ctx.plane.createExternalComment(link.planeProjectId, link.planeIssueId, {
      html,
      externalSource: EXTERNAL_SOURCE,
      externalId: String(comment.id),
    });
    // Null means Plane already has it (an earlier attempt got that far). Record
    // it under a placeholder so it is not tried again.
    ctx.store.saveCommentLink({
      githubCommentId: comment.id,
      planeCommentId: planeCommentId ?? `external:${comment.id}`,
      repoId: mapping.repoId,
      number: issueNumber,
    });
    return "comment added";
  });
}

// ---- Plane -> GitHub --------------------------------------------------------

export interface PlaneIssueData {
  id: string;
  name: string;
  /** Group of the work item's state, if the payload carried it. */
  stateGroup: string;
  stateId: string;
}

/** A Plane work item changed. Only work items that mirror a GitHub issue matter. */
export function syncPlaneIssue(ctx: SyncContext, data: PlaneIssueData): Promise<string> {
  const found = ctx.store.getIssueLinkByPlaneIssue(data.id);
  if (!found) return Promise.resolve("ignored_not_mirrored");
  return serialised(found.repoId, found.number, async () => {
    const link = ctx.store.getIssueLink(found.repoId, found.number);
    const mapping = ctx.store.getMappingByRepo(found.repoId);
    if (!link || !mapping || !issueSyncSince(ctx.store, mapping)) return "ignored_sync_off";
    const access = githubAccess(ctx, link.repoId);
    if (!access) return "ignored_no_github_access";

    const change: {
      title?: string;
      state?: "open" | "closed";
      stateReason?: "completed" | "not_planned" | "reopened";
    } = {};
    const next: IssueLink = { ...link };
    const did: string[] = [];

    const name = planeName(data.name);
    if (data.name !== "" && name !== link.syncedTitle) {
      change.title = name;
      next.syncedTitle = name;
      did.push("title");
    }

    let group = data.stateGroup;
    if (!group && data.stateId) {
      group = (await ctx.plane.listStates(link.planeProjectId)).find((s) => s.id === data.stateId)?.group ?? "";
    }
    if (group) {
      const state = FINISHED_GROUPS.has(group) ? "closed" : "open";
      if (state !== link.syncedState) {
        change.state = state;
        change.stateReason = state === "open" ? "reopened" : group === "cancelled" ? "not_planned" : "completed";
        next.syncedState = state;
        did.push(state === "closed" ? "closed" : "reopened");
      }
    }
    if (did.length === 0) return "in sync";

    ctx.store.saveIssueLink(next); // before the write: see note 2 at the top
    try {
      await ctx.github.updateIssue(
        access.app.appId,
        access.pem,
        access.repo.installationId,
        access.repo.fullName,
        link.number,
        change
      );
    } catch (error) {
      ctx.store.saveIssueLink(link);
      throw error;
    }
    return `github: ${did.join(", ")}`;
  });
}

/** The Plane work item was deleted. The GitHub issue is kept; mirroring stops. */
export function unlinkPlaneIssue(ctx: SyncContext, planeIssueId: string): Promise<string> {
  const found = ctx.store.getIssueLinkByPlaneIssue(planeIssueId);
  if (!found) return Promise.resolve("ignored_not_mirrored");
  return serialised(found.repoId, found.number, async () => {
    ctx.store.deleteIssueLink(found.repoId, found.number);
    return "unlinked";
  });
}

export interface PlaneCommentData {
  id: string;
  issueId: string;
  html: string;
  externalSource: string;
  authorName: string;
}

export function syncPlaneComment(ctx: SyncContext, data: PlaneCommentData): Promise<string> {
  // A comment we wrote into Plane from GitHub (note 4).
  if (data.externalSource === EXTERNAL_SOURCE) return Promise.resolve("ignored_own");
  const found = ctx.store.getIssueLinkByPlaneIssue(data.issueId);
  if (!found) return Promise.resolve("ignored_not_mirrored");
  return serialised(found.repoId, found.number, async () => {
    if (ctx.store.hasCommentLinkForPlane(data.id)) return "in sync";
    const link = ctx.store.getIssueLink(found.repoId, found.number);
    const mapping = ctx.store.getMappingByRepo(found.repoId);
    if (!link || !mapping || !issueSyncSince(ctx.store, mapping)) return "ignored_sync_off";
    const access = githubAccess(ctx, link.repoId);
    if (!access) return "ignored_no_github_access";
    const text = textFromHtml(data.html);
    if (text === "") return "ignored_empty";

    const body = `**${data.authorName || "Someone"}** commented in Plane:\n\n${text}`;
    const githubCommentId = await ctx.github.createIssueComment(
      access.app.appId,
      access.pem,
      access.repo.installationId,
      access.repo.fullName,
      link.number,
      body
    );
    ctx.store.saveCommentLink({ githubCommentId, planeCommentId: data.id, repoId: link.repoId, number: link.number });
    return "github: comment added";
  });
}

// ---- Catch-up for missed GitHub webhooks ------------------------------------

const MAX_PAGES = 3;

/**
 * Mirrors GitHub issues and comments whose webhook never arrived. GitHub does
 * not retry failed deliveries. (Plane does retry its own, so there is no
 * matching catch-up in the other direction.)
 */
export async function catchUpIssues(ctx: SyncContext): Promise<string[]> {
  const errors: string[] = [];
  if (!ctx.plane.configured) return errors;

  for (const mapping of ctx.store.listMappings()) {
    const since = issueSyncSince(ctx.store, mapping);
    if (!since) continue;
    const access = githubAccess(ctx, mapping.repoId);
    if (!access) continue;
    const cursorKey = `issue_cursor:${mapping.repoId}`;
    const cursor = ctx.store.getMeta(cursorKey) || since;

    try {
      let reached = cursor;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const { issues, more } = await ctx.github.listIssuesSince(
          access.app.appId,
          access.pem,
          access.repo.installationId,
          access.repo.fullName,
          cursor,
          page
        );
        for (const issue of issues) {
          await syncGithubIssue(ctx, mapping, issue, issue.createdAt >= since);
          if (issue.updatedAt > reached) reached = issue.updatedAt;
        }
        if (!more) break;
      }
      for (let page = 1; page <= MAX_PAGES; page++) {
        const { comments, more } = await ctx.github.listIssueCommentsSince(
          access.app.appId,
          access.pem,
          access.repo.installationId,
          access.repo.fullName,
          cursor,
          page
        );
        for (const comment of comments) {
          if (comment.issueNumber > 0) await syncGithubComment(ctx, mapping, comment.issueNumber, comment);
        }
        if (!more) break;
      }
      // Moved only after both passes succeeded, so a failure is retried whole.
      ctx.store.setMeta(cursorKey, reached);
    } catch (error) {
      const message = `issue catch-up for ${access.repo.fullName}: ${error instanceof Error ? error.message : String(error)}`;
      errors.push(message);
      ctx.store.recordFailure("issue-sync", message);
    }
  }
  return errors;
}
