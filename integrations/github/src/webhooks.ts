/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { hmacSha256Hex, safeEqual, verifyGithubSignature } from "./crypto.ts";
import type { Mapping, Store } from "./db.ts";
import { toComment, toIssue, toPullRequest, type GithubClient } from "./github.ts";
import {
  issueSyncSince,
  syncGithubComment,
  syncGithubIssue,
  syncPlaneComment,
  syncPlaneIssue,
  unlinkGithubIssue,
  unlinkPlaneIssue,
  type SyncContext,
} from "./issuesync.ts";
import type { PlaneClient } from "./plane.ts";
import { syncPullRequest } from "./prlinks.ts";

export interface WebhookResult {
  status: 200 | 400 | 401 | 500 | 503;
  outcome: string;
}

interface RepoPayload {
  id: number;
  full_name: string;
  private: boolean;
}

/** Pull request actions that can change which work items a pull request names, or its state. */
const PR_ACTIONS = new Set(["opened", "edited", "reopened", "closed", "ready_for_review", "converted_to_draft"]);

/**
 * Handles one GitHub webhook delivery: changes to the installation itself,
 * and pull requests in repositories linked to a Plane project.
 *
 * Safe to call twice with the same delivery: the second call changes nothing.
 * A delivery that failed (for example because Plane was unreachable) answers
 * 500 and may be redelivered; the periodic catch-up covers it otherwise.
 */
export async function handleGithubWebhook(
  store: Store,
  plane: PlaneClient,
  github: GithubClient,
  headers: { signature?: string; delivery?: string; event?: string },
  rawBody: Buffer
): Promise<WebhookResult> {
  const secrets = store.getAppSecrets();
  if (!secrets || !secrets.webhookSecret) return { status: 503, outcome: "no_app" };

  // Reject anything unsigned or wrongly signed before looking at the payload.
  if (!verifyGithubSignature(secrets.webhookSecret, rawBody, headers.signature)) {
    return { status: 401, outcome: "bad_signature" };
  }
  if (!headers.delivery || !headers.event) return { status: 400, outcome: "missing_headers" };

  let payload: Record<string, any>;
  try {
    payload = JSON.parse(rawBody.toString("utf8")) as Record<string, any>;
  } catch {
    return { status: 400, outcome: "bad_json" };
  }

  const action = typeof payload.action === "string" ? payload.action : "";
  if (!store.recordDelivery(headers.delivery, "github", headers.event, action)) {
    return { status: 200, outcome: "duplicate" };
  }

  try {
    const outcome =
      headers.event === "pull_request"
        ? await applyPullRequest(store, plane, action, payload)
        : headers.event === "issues" || headers.event === "issue_comment"
          ? await applyIssueEvent({ store, plane, github }, headers.event, action, payload)
          : apply(store, headers.event, action, payload);
    store.setDeliveryOutcome(headers.delivery, outcome);
    return { status: 200, outcome };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    store.setDeliveryOutcome(headers.delivery, "error");
    store.recordFailure("github-webhook", `${headers.event}.${action}: ${message}`);
    return { status: 500, outcome: "error" };
  }
}

async function applyPullRequest(
  store: Store,
  plane: PlaneClient,
  action: string,
  payload: Record<string, any>
): Promise<string> {
  if (!PR_ACTIONS.has(action)) return "ignored";

  // Same trust rule as below: only installations that went through the
  // verified setup flow, and only repositories they were granted.
  const installation = store.getInstallation(Number(payload.installation?.id));
  if (!installation) return "ignored_unknown_installation";
  if (installation.status !== "active") return "ignored_installation_inactive";
  const repo = store.getRepository(Number(payload.repository?.id));
  if (!repo || repo.installationId !== installation.installationId || repo.status !== "granted") {
    return "ignored_unknown_repository";
  }

  const mapping = store.getMappingByRepo(repo.repoId);
  if (!mapping) return "ignored_not_linked";
  if (mapping.status !== "active") return "ignored_link_paused";
  if (!mapping.prLinking) return "ignored_pr_linking_off";
  if (!plane.configured) return "ignored_plane_not_configured";

  const pr = toPullRequest(payload.pull_request);
  if (!pr) return "ignored_bad_payload";

  const r = await syncPullRequest(store, plane, mapping, pr);
  const parts = [
    r.created ? `${r.created} linked` : "",
    r.updated ? `${r.updated} updated` : "",
    r.removed ? `${r.removed} removed` : "",
    r.moved ? `${r.moved} moved` : "",
    r.unknown ? `${r.unknown} unknown work item` : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "no work item named";
}

/** Finds the linked repository an event is about, applying the same trust rule as pull requests. */
function trustedMapping(store: Store, payload: Record<string, any>): Mapping | string {
  const installation = store.getInstallation(Number(payload.installation?.id));
  if (!installation) return "ignored_unknown_installation";
  if (installation.status !== "active") return "ignored_installation_inactive";
  const repo = store.getRepository(Number(payload.repository?.id));
  if (!repo || repo.installationId !== installation.installationId || repo.status !== "granted") {
    return "ignored_unknown_repository";
  }
  return store.getMappingByRepo(repo.repoId) ?? "ignored_not_linked";
}

const ISSUE_ACTIONS = new Set(["opened", "edited", "closed", "reopened", "deleted", "transferred"]);

async function applyIssueEvent(
  ctx: SyncContext,
  event: string,
  action: string,
  payload: Record<string, any>
): Promise<string> {
  if (event === "issues" ? !ISSUE_ACTIONS.has(action) : action !== "created") return "ignored";
  const mapping = trustedMapping(ctx.store, payload);
  if (typeof mapping === "string") return mapping;
  if (!issueSyncSince(ctx.store, mapping)) return "ignored_issue_sync_off";
  if (!ctx.plane.configured) return "ignored_plane_not_configured";

  const issue = toIssue(payload.issue);
  if (!issue) return "ignored_bad_payload";
  if (issue.isPullRequest) return "ignored_pull_request";

  if (event === "issue_comment") {
    const comment = toComment(payload.comment);
    return comment ? syncGithubComment(ctx, mapping, issue.number, comment) : "ignored_bad_payload";
  }
  if (action === "deleted" || action === "transferred") return unlinkGithubIssue(ctx, mapping.repoId, issue.number);
  // Only a newly opened issue creates a work item; older issues are not imported.
  return syncGithubIssue(ctx, mapping, issue, action === "opened");
}

/**
 * Handles one webhook from Plane. Plane signs the JSON body with the webhook's
 * secret (X-Plane-Signature, hex HMAC-SHA256) and retries failed deliveries
 * itself, with a new delivery id each time; handling is idempotent regardless.
 */
export async function handlePlaneWebhook(
  ctx: SyncContext,
  secret: string,
  workspaceSlug: string,
  headers: { signature?: string; delivery?: string; event?: string },
  rawBody: Buffer
): Promise<WebhookResult> {
  if (!secret) return { status: 503, outcome: "not_configured" };
  if (!headers.signature || !safeEqual(hmacSha256Hex(secret, rawBody), headers.signature.trim().toLowerCase())) {
    return { status: 401, outcome: "bad_signature" };
  }
  if (!headers.delivery || !headers.event) return { status: 400, outcome: "missing_headers" };

  let payload: Record<string, any>;
  try {
    payload = JSON.parse(rawBody.toString("utf8")) as Record<string, any>;
  } catch {
    return { status: 400, outcome: "bad_json" };
  }
  const action = typeof payload.action === "string" ? payload.action : "";
  if (!ctx.store.recordDelivery(headers.delivery, "plane", headers.event, action)) {
    return { status: 200, outcome: "duplicate" };
  }

  try {
    const outcome = await applyPlaneEvent(ctx, workspaceSlug, headers.event, action, payload);
    ctx.store.setDeliveryOutcome(headers.delivery, outcome);
    return { status: 200, outcome };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.store.setDeliveryOutcome(headers.delivery, "error");
    ctx.store.recordFailure("plane-webhook", `${headers.event}.${action}: ${message}`);
    return { status: 500, outcome: "error" };
  }
}

async function applyPlaneEvent(
  ctx: SyncContext,
  workspaceSlug: string,
  event: string,
  action: string,
  payload: Record<string, any>
): Promise<string> {
  if (payload.workspace_slug !== undefined && payload.workspace_slug !== workspaceSlug)
    return "ignored_other_workspace";
  const data = (payload.data ?? {}) as Record<string, any>;
  const id = typeof data.id === "string" ? data.id : "";
  if (!id) return "ignored";
  const deleted = action === "delete" || action === "deleted";

  if (event === "issue") {
    if (deleted) return unlinkPlaneIssue(ctx, id);
    if (action !== "update" && action !== "updated") return "ignored";
    const state = data.state;
    return syncPlaneIssue(ctx, {
      id,
      name: typeof data.name === "string" ? data.name : "",
      stateGroup: typeof state === "object" && state !== null ? String(state.group ?? "") : "",
      stateId: typeof state === "object" && state !== null ? String(state.id ?? "") : String(state ?? ""),
    });
  }
  if (event === "issue_comment") {
    if (deleted || (action !== "create" && action !== "created")) return "ignored";
    const actor = payload.activity?.actor;
    return syncPlaneComment(ctx, {
      id,
      issueId: String(data.issue ?? ""),
      html: String(data.comment_html ?? ""),
      externalSource: String(data.external_source ?? ""),
      authorName: String(actor?.display_name ?? actor?.first_name ?? ""),
    });
  }
  return "ignored";
}

function apply(store: Store, event: string, action: string, payload: Record<string, any>): string {
  if (event === "ping") return "ok";

  const installationId = Number(payload.installation?.id);
  if (event !== "installation" && event !== "installation_repositories") return "ignored";
  if (!Number.isInteger(installationId)) return "ignored";

  // Only installations that went through the verified setup flow are trusted.
  // A webhook cannot introduce a new one.
  const known = store.getInstallation(installationId);
  if (!known) return "ignored_unknown_installation";

  if (event === "installation") {
    if (action === "deleted") {
      store.updateInstallationState(installationId, "removed");
      store.replaceInstallationRepositories(installationId, []);
    } else if (action === "suspend") {
      store.updateInstallationState(installationId, "suspended");
    } else if (action === "unsuspend") {
      store.updateInstallationState(installationId, "active");
    } else {
      return "ignored";
    }
  } else {
    if (known.status === "removed") return "ignored";
    const selection = typeof payload.repository_selection === "string" ? payload.repository_selection : undefined;
    store.updateInstallationState(installationId, known.status, selection);
    for (const repo of (payload.repositories_added ?? []) as RepoPayload[]) {
      store.grantRepository({
        repoId: Number(repo.id),
        installationId,
        fullName: String(repo.full_name),
        private: Boolean(repo.private),
      });
    }
    for (const repo of (payload.repositories_removed ?? []) as RepoPayload[]) {
      const existing = store.getRepository(Number(repo.id));
      if (existing && existing.installationId === installationId) store.revokeRepository(existing.repoId);
    }
  }

  // Plane was not consulted here, so project existence is left as it was.
  store.recomputeMappingStatuses(null);
  return "applied";
}
