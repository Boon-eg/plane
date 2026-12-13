/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

// Work items and pull requests are handled one at a time on purpose: Plane
// allows 60 API requests a minute per token.
/* oxlint-disable no-await-in-loop */

import type { Mapping, Store } from "./db.ts";
import { type GithubClient, type GithubPullRequest, type PullRequestState } from "./github.ts";
import { PlaneError, type PlaneClient } from "./plane.ts";

/** A pull request can name several work items; more than this is treated as noise. */
const MAX_REFERENCES = 10;
/** Plane stores a link title in 255 characters. */
const MAX_TITLE = 255;

const STATE_LABEL: Record<PullRequestState, string> = {
  draft: "Draft",
  open: "Open",
  merged: "Merged",
  closed: "Closed",
};

/**
 * Finds work item ids such as BOON-12 for one project. Matching ignores case,
 * because branch names are usually lower case ("boon-12-fix-login"), and it
 * requires a boundary on both sides so "RIBBON-12" and "BOON-123abc"-style
 * neighbours do not match the wrong item.
 */
export function extractReferences(texts: string[], projectIdentifier: string): number[] {
  const escaped = projectIdentifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?<![A-Za-z0-9])${escaped}-(\\d{1,9})(?![A-Za-z0-9])`, "gi");
  const found = new Set<number>();
  for (const text of texts) {
    for (const match of text.matchAll(pattern)) {
      const n = Number(match[1]);
      if (n > 0) found.add(n);
    }
  }
  return [...found].toSorted((a, b) => a - b).slice(0, MAX_REFERENCES);
}

export function linkTitle(repoFullName: string, pr: GithubPullRequest): string {
  const title = `[${STATE_LABEL[pr.state]}] ${repoFullName}#${pr.number}: ${pr.title}`.replace(/\s+/g, " ").trim();
  return title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1)}…` : title;
}

export interface SyncResult {
  created: number;
  updated: number;
  removed: number;
  /** Work items moved to another state by a state rule. */
  moved: number;
  /** References that name a work item which does not exist in the linked project. */
  unknown: number;
}

// One pull request is synced at a time, so two webhooks for the same pull
// request (for example "opened" then "edited") cannot both create a link.
const inFlight = new Map<string, Promise<unknown>>();

export function syncPullRequest(
  store: Store,
  plane: PlaneClient,
  mapping: Mapping,
  pr: GithubPullRequest
): Promise<SyncResult> {
  const key = `${mapping.repoId}#${pr.number}`;
  const previous = inFlight.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => syncNow(store, plane, mapping, pr));
  inFlight.set(key, run);
  void run
    .catch(() => undefined)
    .finally(() => {
      if (inFlight.get(key) === run) inFlight.delete(key);
    });
  return run;
}

async function syncNow(store: Store, plane: PlaneClient, mapping: Mapping, pr: GithubPullRequest): Promise<SyncResult> {
  const result: SyncResult = { created: 0, updated: 0, removed: 0, moved: 0, unknown: 0 };
  // State rules fire when the pull request changes state, and for a work item
  // it starts naming. They do not fire on every edit, so a person who moves a
  // work item by hand is not overruled the next time the description changes.
  const stateChanged = store.getPullRequest(mapping.repoId, pr.number)?.state !== pr.state;
  const toMove: Array<{ sequenceId: number; issueId: string }> = [];
  const wanted = extractReferences([pr.headRef, pr.title, pr.body], mapping.planeProjectIdentifier);
  // State rules move only the work items the pull request is about: those in
  // its branch or title. Work items it merely mentions in the description
  // ("BOON-84 must add the token") are linked but left where they are.
  const named = new Set(extractReferences([pr.headRef, pr.title], mapping.planeProjectIdentifier));
  const title = linkTitle(mapping.repoFullName, pr);
  const existing = store.listPrLinks(mapping.repoId, pr.number);

  // References that were removed from the pull request lose their link.
  for (const link of existing) {
    if (wanted.includes(link.sequenceId)) continue;
    if (!link.dismissed) {
      await plane.deleteLink(link.planeProjectId, link.planeIssueId, link.planeLinkId);
      result.removed++;
    }
    store.deletePrLink(link.id);
  }

  for (const sequenceId of wanted) {
    const link = existing.find((l) => l.sequenceId === sequenceId);
    if (link) {
      if (link.dismissed) continue;
      const becameNamed = named.has(sequenceId) && !link.named;
      if (link.named !== named.has(sequenceId)) store.setPrLinkNamed(link.id, named.has(sequenceId));
      // A work item the pull request starts naming gets the rule for its current state.
      if (becameNamed) toMove.push({ sequenceId, issueId: link.planeIssueId });
      if (link.linkTitle === title) continue;
      const stillThere = await plane.updateLinkTitle(link.planeProjectId, link.planeIssueId, link.planeLinkId, title);
      if (stillThere) {
        store.setPrLinkTitle(link.id, title);
        result.updated++;
        if (stateChanged && named.has(sequenceId) && !becameNamed) toMove.push({ sequenceId, issueId: link.planeIssueId });
      } else {
        // Someone deleted the link in Plane. Respect that and do not recreate it.
        store.dismissPrLink(link.id);
      }
      continue;
    }

    const item = await plane.getWorkItem(mapping.planeProjectIdentifier, sequenceId);
    if (!item || (item.projectId !== "" && item.projectId !== mapping.planeProjectId)) {
      result.unknown++;
      continue;
    }

    let planeLinkId: string;
    try {
      planeLinkId = (await plane.createLink(mapping.planeProjectId, item.id, { title, url: pr.htmlUrl })).id;
      result.created++;
    } catch (error) {
      // Plane refuses a second link with the same URL on one work item. That
      // happens if a person already pasted the pull request there, or if an
      // earlier attempt created the link but failed before recording it.
      if (!(error instanceof PlaneError) || error.status !== 400) throw error;
      const same = (await plane.listLinks(mapping.planeProjectId, item.id)).find((l) => l.url === pr.htmlUrl);
      if (!same) throw error;
      if (same.title !== title) await plane.updateLinkTitle(mapping.planeProjectId, item.id, same.id, title);
      planeLinkId = same.id;
      result.updated++;
    }
    store.savePrLink({
      repoId: mapping.repoId,
      number: pr.number,
      sequenceId,
      planeProjectId: mapping.planeProjectId,
      planeIssueId: item.id,
      planeLinkId,
      linkTitle: title,
      named: named.has(sequenceId),
    });
    if (named.has(sequenceId)) toMove.push({ sequenceId, issueId: item.id });
  }

  for (const target of toMove) {
    if (await applyStateRule(store, plane, mapping, pr, target.sequenceId, target.issueId)) result.moved++;
  }

  // Recorded last: if anything above failed, the pull request still counts as
  // not synced and the periodic catch-up tries it again.
  store.upsertPullRequest({
    repoId: mapping.repoId,
    number: pr.number,
    title: pr.title,
    state: pr.state,
    htmlUrl: pr.htmlUrl,
    remoteUpdatedAt: pr.updatedAt,
  });
  return result;
}

/** State groups that mean a person considers the work item finished. */
const FINISHED_GROUPS = new Set(["completed", "cancelled"]);

/**
 * Moves one work item according to the repository's rule for the pull
 * request's state. Returns whether it moved. It deliberately does nothing when:
 * - state rules are off, or there is no rule for this pull request state;
 * - the pull request ended (merged or closed) but another pull request that
 *   names the same work item is still in progress;
 * - the work item is already finished (completed or cancelled), so work that
 *   someone closed is never reopened or re-closed by a pull request;
 * - the rule names a state that no longer exists in the project.
 */
async function applyStateRule(
  store: Store,
  plane: PlaneClient,
  mapping: Mapping,
  pr: GithubPullRequest,
  sequenceId: number,
  issueId: string
): Promise<boolean> {
  if (!mapping.stateAutomation) return false;
  const rule = store.getStateRules(mapping.repoId)[pr.state];
  if (!rule) return false;
  if (
    (pr.state === "merged" || pr.state === "closed") &&
    store.countOtherActivePullRequests(issueId, mapping.repoId, pr.number) > 0
  ) {
    return false;
  }

  const states = await plane.listStates(mapping.planeProjectId);
  const target = states.find((s) => s.id === rule.stateId);
  if (!target) {
    store.recordFailure(
      "state-rules",
      `${mapping.repoFullName}: the rule for ${pr.state} pull requests names the state "${rule.stateName}", which no longer exists in ${mapping.planeProjectName}. Choose another on the settings page.`
    );
    return false;
  }

  const item = await plane.getWorkItem(mapping.planeProjectIdentifier, sequenceId);
  if (!item || item.id !== issueId || item.stateId === target.id) return false;
  const current = states.find((s) => s.id === item.stateId);
  if (current && FINISHED_GROUPS.has(current.group)) return false;

  await plane.setWorkItemState(mapping.planeProjectId, issueId, target.id);
  return true;
}

const MAX_PAGES = 3;

/**
 * Syncs pull requests whose webhook never arrived. GitHub does not retry a
 * failed delivery, so without this a pull request opened while the service or
 * its tunnel was down would never be linked.
 *
 * The first run for a repository looks at its open pull requests. Later runs
 * look at everything updated since the previous run.
 */
export async function catchUpPullRequests(store: Store, github: GithubClient, plane: PlaneClient): Promise<string[]> {
  const errors: string[] = [];
  const app = store.getApp();
  const secrets = store.getAppSecrets();
  if (!app || !secrets || !plane.configured) return errors;

  for (const mapping of store.listMappings()) {
    if (mapping.status !== "active" || !mapping.prLinking) continue;
    const repo = store.getRepository(mapping.repoId);
    if (!repo) continue;
    const cursorKey = `pr_cursor:${mapping.repoId}`;
    const cursor = store.getMeta(cursorKey);
    // Same shape as GitHub's timestamps (no milliseconds), so the two compare as text.
    const startedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

    try {
      const pending: GithubPullRequest[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const batch = await github.listPullRequests(
          app.appId,
          secrets.pem,
          repo.installationId,
          repo.fullName,
          cursor ? "all" : "open",
          page
        );
        const fresh = cursor ? batch.filter((pr) => pr.updatedAt > cursor) : batch;
        pending.push(...fresh);
        if (batch.length < 100 || fresh.length < batch.length) break;
      }

      // Oldest first, so the cursor only ever moves past work that succeeded.
      pending.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
      let reached = cursor;
      for (const pr of pending) {
        const stored = store.getPullRequest(mapping.repoId, pr.number);
        if (!stored || stored.remoteUpdatedAt !== pr.updatedAt) await syncPullRequest(store, plane, mapping, pr);
        if (pr.updatedAt && (!reached || pr.updatedAt > reached)) reached = pr.updatedAt;
        if (reached) store.setMeta(cursorKey, reached);
      }
      if (!reached) store.setMeta(cursorKey, startedAt);
    } catch (error) {
      const message = `pull request catch-up for ${repo.fullName}: ${error instanceof Error ? error.message : String(error)}`;
      errors.push(message);
      store.recordFailure("pr-linking", message);
    }
  }
  return errors;
}
