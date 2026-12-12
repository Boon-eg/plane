/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { verifyGithubSignature } from "./crypto.ts";
import type { Store } from "./db.ts";

export interface WebhookResult {
  status: 200 | 400 | 401 | 500 | 503;
  outcome: string;
}

interface RepoPayload {
  id: number;
  full_name: string;
  private: boolean;
}

/**
 * Handles one GitHub webhook delivery. This stage reacts to changes in the
 * installation itself; pull request and issue events are recorded and ignored
 * until the stages that use them are built.
 *
 * Safe to call twice with the same delivery: the second call changes nothing.
 */
export function handleGithubWebhook(
  store: Store,
  headers: { signature?: string; delivery?: string; event?: string },
  rawBody: Buffer
): WebhookResult {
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
    const outcome = apply(store, headers.event, action, payload);
    store.setDeliveryOutcome(headers.delivery, outcome);
    return { status: 200, outcome };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    store.setDeliveryOutcome(headers.delivery, "error");
    store.recordFailure("github-webhook", `${headers.event}.${action}: ${message}`);
    return { status: 500, outcome: "error" };
  }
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
