/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

// Installations are refreshed one at a time on purpose, to stay well inside GitHub's rate limits.
/* oxlint-disable no-await-in-loop */

import type { Store } from "./db.ts";
import { GithubError, type GithubClient } from "./github.ts";
import type { PlaneClient } from "./plane.ts";
import { catchUpIssues } from "./issuesync.ts";
import { catchUpPullRequests } from "./prlinks.ts";

export interface ReconcileResult {
  githubOk: boolean;
  planeOk: boolean;
  errors: string[];
}

/**
 * Brings stored state back in line with GitHub and Plane. GitHub does not
 * retry failed webhook deliveries, and on localhost there are no webhooks at
 * all, so this is what notices a removed repository, a suspended or
 * uninstalled app, and a deleted Plane project.
 */
export const SIGN_IN_READY = "github_signin_ready";

/**
 * GitHub sign-in asks GitHub whether the user owns the app's organization.
 * GitHub only answers when the app is installed on that organization with the
 * Members permission. Until that is seen, the setup secret stays usable, so a
 * missing permission can never lock everyone out.
 */
export function noteSignInReadiness(
  store: Store,
  ownerLogin: string,
  remote: { accountLogin: string; suspended: boolean; canReadMembers: boolean }
): void {
  if (remote.accountLogin.toLowerCase() !== ownerLogin.toLowerCase()) return;
  store.setMeta(SIGN_IN_READY, !remote.suspended && remote.canReadMembers ? "1" : "0");
}

export async function reconcile(store: Store, github: GithubClient, plane: PlaneClient): Promise<ReconcileResult> {
  const errors: string[] = [];
  let githubOk = true;

  const app = store.getApp();
  const secrets = store.getAppSecrets();
  if (app && secrets) {
    for (const inst of store.listInstallations()) {
      if (inst.status === "removed") continue;
      try {
        const remote = await github.getInstallation(app.appId, secrets.pem, inst.installationId);
        store.updateInstallationState(
          inst.installationId,
          remote.suspended ? "suspended" : "active",
          remote.repositorySelection
        );
        // Shown on the settings page: issue sync cannot work without this.
        store.setMeta(`can_sync_issues:${inst.installationId}`, remote.canSyncIssues ? "1" : "0");
        noteSignInReadiness(store, app.ownerLogin, remote);
        if (!remote.suspended) {
          const repos = await github.listInstallationRepos(app.appId, secrets.pem, inst.installationId);
          store.replaceInstallationRepositories(inst.installationId, repos);
        }
      } catch (error) {
        if (error instanceof GithubError && error.status === 404) {
          // The app was uninstalled from this account.
          store.updateInstallationState(inst.installationId, "removed");
          store.replaceInstallationRepositories(inst.installationId, []);
        } else {
          githubOk = false;
          const message = error instanceof Error ? error.message : String(error);
          errors.push(message);
          store.recordFailure("github", message);
        }
      }
    }
  }

  let planeProjectIds: Set<string> | null = null;
  let planeOk = false;
  if (plane.configured) {
    try {
      const projects = await plane.listProjects();
      planeProjectIds = new Set(projects.map((p) => p.id));
      planeOk = true;
      store.setMeta("plane_last_ok_at", new Date().toISOString());
      store.setMeta("plane_last_error", "");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(message);
      store.setMeta("plane_last_error", message);
      store.recordFailure("plane", message);
    }
  }

  // With Plane unreachable, planeProjectIds stays null and no mapping is
  // flagged as "project missing" on the strength of an outage.
  store.recomputeMappingStatuses(planeProjectIds);

  // Pull requests whose webhook was missed. Skipped during an outage on either
  // side, so a half-reachable setup does not produce half-made links.
  if (githubOk && planeOk) {
    errors.push(...(await catchUpPullRequests(store, github, plane)));
    errors.push(...(await catchUpIssues({ store, github, plane })));
  }
  store.setMeta("last_reconcile_at", new Date().toISOString());
  return { githubOk, planeOk, errors };
}
