/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";

import type {
  FailureRow,
  GithubAppRecord,
  IssueLinkRow,
  Installation,
  LinkedPullRequestRow,
  Mapping,
  Repository,
  StateRules,
  WebhookEventRow,
} from "./db.ts";
import type { PlaneProject, PlaneState } from "./plane.ts";

// Server-rendered pages. Every interpolated value goes through hono/html,
// which escapes it. No secret is ever passed to a view.

type Markup = HtmlEscapedString | Promise<HtmlEscapedString>;

const CSS = `
:root { color-scheme: light dark; --fg:#1f2328; --muted:#59636e; --bg:#fff; --card:#f6f8fa; --line:#d1d9e0; --ok:#1a7f37; --warn:#9a6700; --bad:#cf222e; --accent:#0969da; }
@media (prefers-color-scheme: dark) { :root { --fg:#f0f6fc; --muted:#9198a1; --bg:#0d1117; --card:#151b23; --line:#3d444d; --ok:#3fb950; --warn:#d29922; --bad:#f85149; --accent:#4493f8; } }
* { box-sizing: border-box; }
body { font: 14px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); margin: 0; }
main { max-width: 920px; margin: 0 auto; padding: 24px 16px 64px; }
h1 { font-size: 20px; margin: 0 0 4px; } h2 { font-size: 16px; margin: 0 0 12px; }
p { margin: 0 0 12px; } .muted { color: var(--muted); }
section { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 16px; margin-top: 16px; }
table { width: 100%; border-collapse: collapse; } th, td { text-align: left; padding: 6px 8px; border-top: 1px solid var(--line); vertical-align: middle; }
th { font-weight: 600; border-top: 0; color: var(--muted); }
button, .button { font: inherit; padding: 5px 12px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); cursor: pointer; text-decoration: none; display: inline-block; }
button.primary, .button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
input[type=text], input[type=password], select { font: inherit; padding: 5px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); max-width: 100%; }
label { margin-right: 10px; white-space: nowrap; }
.tag { display: inline-block; padding: 0 8px; border-radius: 999px; border: 1px solid currentColor; font-size: 12px; }
.ok { color: var(--ok); } .warn { color: var(--warn); } .bad { color: var(--bad); }
.flash { border: 1px solid var(--line); border-left: 4px solid var(--accent); border-radius: 6px; padding: 10px 12px; margin-top: 16px; background: var(--card); }
.flash.bad { border-left-color: var(--bad); color: var(--fg); }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
header.top { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
form.inline { display: inline; }
`;

export function layout(title: string, body: Markup): Markup {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>${title}</title>
        <style>
          ${raw(CSS)}
        </style>
      </head>
      <body>
        <main>${body}</main>
      </body>
    </html>`;
}

const FLASH: Record<string, { text: string; bad?: boolean }> = {
  app_created: { text: "GitHub App created. Next, connect it to your organization." },
  connected: { text: "GitHub connected. Repositories you granted are listed below." },
  refreshed: { text: "Refreshed from GitHub and Plane." },
  refresh_failed: { text: "Refresh finished with errors. See recent failures below.", bad: true },
  mapping_saved: { text: "Mapping saved." },
  rules_saved: { text: "State rules saved." },
  app_forgotten: {
    text: "The GitHub App was forgotten here. Delete it on GitHub too, then create a new one. Repository links are kept and resume once the new app is connected.",
  },
  mapping_removed: { text: "Mapping removed." },
  install_requested: {
    text: "Installation requested. An organization owner has to approve it on GitHub before it appears here.",
  },
  bad_state: { text: "That link was not started from this page or has expired. Please try again.", bad: true },
  install_denied: {
    text: "Your GitHub account does not have access to that installation, so it was not connected.",
    bad: true,
  },
  github_error: { text: "GitHub returned an error. See recent failures below.", bad: true },
  app_exists: { text: "A GitHub App is already set up for this integration.", bad: true },
  no_app: { text: "Create the GitHub App first.", bad: true },
  bad_input: { text: "That request was not valid. Nothing was changed.", bad: true },
  plane_error: { text: "Plane could not be reached, so nothing was changed. See recent failures below.", bad: true },
  logged_out: { text: "Signed out." },
  not_owner: {
    text: "That GitHub account is not an owner of the organization that owns this integration's app, so it cannot open this page.",
    bad: true,
  },
  login_failed: { text: "GitHub sign-in did not complete. Try again.", bad: true },
};

export function flash(code: string | undefined): Markup {
  const entry = code ? FLASH[code] : undefined;
  if (!entry) return html``;
  return html`<div class="flash ${entry.bad ? "bad" : ""}" role="status">${entry.text}</div>`;
}

export function loginPage(
  base: string,
  opts: { error?: string; msg?: string; github: boolean; setupSecret: boolean }
): Markup {
  return layout(
    "Sign in · Plane GitHub integration",
    html`<h1>Plane GitHub integration</h1>
      ${flash(opts.msg)} ${opts.error ? html`<div class="flash bad" role="alert">${opts.error}</div>` : html``}
      ${
        opts.github
          ? html`<section>
              <p>Owners of the GitHub organization that owns this integration's app can sign in.</p>
              <a class="button primary" href="${base}/login/github">Sign in with GitHub</a>
            </section>`
          : html``
      }
      ${
        opts.setupSecret
          ? html`<section>
              <p class="muted">
                ${
                  opts.github
                    ? "Recovery sign-in is switched on (ALLOW_SETUP_SECRET_LOGIN). Switch it off when you are done."
                    : "First-time setup: sign in with the setup secret from this service's environment. After the GitHub App is created, sign-in is through GitHub."
                }
              </p>
              <form method="post" action="${base}/login" class="row">
                <label for="secret">Setup secret</label>
                <input id="secret" name="secret" type="password" autocomplete="current-password" required />
                <button class="${opts.github ? "" : "primary"}" type="submit">Sign in</button>
              </form>
            </section>`
          : html``
      }`
  );
}

/** Intermediate page: the browser has to POST the manifest to GitHub itself. */
export function manifestHandoffPage(postUrl: string, manifestJson: string, org: string): Markup {
  return layout(
    "Create GitHub App",
    html`<h1>Create the GitHub App</h1>
      <p>
        You are about to leave for GitHub to create an app owned by <strong>${org}</strong>. GitHub will show you the
        app's name and permissions before anything is created. You need to be an owner of that organization.
      </p>
      <section>
        <form method="post" action="${postUrl}">
          <input type="hidden" name="manifest" value="${manifestJson}" />
          <button class="primary" type="submit">Continue to GitHub</button>
        </form>
      </section>`
  );
}

function statusTag(status: string): Markup {
  const cls = status === "active" || status === "granted" ? "ok" : status === "suspended" ? "warn" : "bad";
  return html`<span class="tag ${cls}">${status.replaceAll("_", " ")}</span>`;
}

function when(iso: string | null): string {
  return iso ? iso.replace("T", " ").replace(/\.\d+Z$/, " UTC") : "never";
}

export interface DashboardData {
  base: string;
  csrf: string;
  msg?: string;
  workspaceSlug: string;
  planeConfigured: boolean;
  planeError: string | null;
  planeLastOkAt: string | null;
  projects: PlaneProject[];
  app: GithubAppRecord | null;
  defaultOrg: string;
  installations: Installation[];
  repositories: Repository[];
  mappings: Mapping[];
  webhooksEnabled: boolean;
  lastGithubWebhookAt: string | null;
  lastReconcileAt: string | null;
  failures: FailureRow[];
  deliveries: WebhookEventRow[];
  linkedPullRequests: LinkedPullRequestRow[];
  /** States of each linked Plane project, by project id. Missing if Plane could not be asked. */
  statesByProject: Record<string, PlaneState[]>;
  /** Saved state rules, by repository id. */
  rulesByRepo: Record<number, StateRules>;
  /** For repositories with issue sync ticked: when it started (null if not yet) and whether GitHub allows it. */
  issueSyncByRepo: Record<number, { since: string | null; githubAllows: boolean }>;
  planeWebhookConfigured: boolean;
  lastPlaneWebhookAt: string | null;
  mirroredIssues: IssueLinkRow[];
  /** False while the app cannot yet confirm organization owners, so the setup secret is still accepted. */
  githubSignInReady: boolean;
  signedInAs: string | null;
}

/** Pull request states a rule can be set for, in the order they usually happen. */
export const RULE_STATES: Array<{ key: string; label: string }> = [
  { key: "draft", label: "Draft opened" },
  { key: "open", label: "Open, ready for review" },
  { key: "merged", label: "Merged" },
  { key: "closed", label: "Closed without merging" },
];

/** What the form suggests before anything is saved. Nothing moves until it is saved. */
function suggestedState(prState: string, states: PlaneState[]): string {
  const group = prState === "merged" ? "completed" : prState === "closed" ? "" : "started";
  return states.find((s) => s.group === group)?.id ?? "";
}

export function dashboardPage(d: DashboardData): Markup {
  const csrfField = html`<input type="hidden" name="csrf" value="${d.csrf}" />`;
  const activeInstallations = d.installations.filter((i) => i.status !== "removed");
  const mappedRepoIds = new Set(d.mappings.map((m) => m.repoId));
  const unmapped = d.repositories.filter((r) => r.status === "granted" && !mappedRepoIds.has(r.repoId));
  const canMap = d.planeConfigured && !d.planeError && d.projects.length > 0;

  const planeSection = html`<section>
    <h2>1. Plane</h2>
    ${
      !d.planeConfigured
        ? html`
            <p>
              <span class="tag bad">not configured</span> Set <code>PLANE_API_TOKEN</code> in this service's environment and restart
              it. Create the token in Plane under a dedicated user for this integration.
            </p>
          `
        : d.planeError
          ? html`<p><span class="tag bad">unreachable</span> ${d.planeError}</p>`
          : html`<p>
            <span class="tag ok">connected</span> Workspace <strong>${d.workspaceSlug}</strong>, ${d.projects.length}
            project${d.projects.length === 1 ? "" : "s"} visible.
          </p>`
    }
  </section>`;

  const appSection = html`<section>
    <h2>2. GitHub App</h2>
    ${
      d.app
        ? html`<p>
          <span class="tag ok">created</span>
            <a href="${d.app.htmlUrl}" rel="noreferrer">${d.app.name}</a>, owned by
            <strong>${d.app.ownerLogin}</strong>.
          </p>
          ${
            d.githubSignInReady
              ? html`<p class="muted">
                  This page opens with GitHub sign-in for owners of ${d.app.ownerLogin}${d.signedInAs ? html` (you are signed in as ${d.signedInAs})` : html``}.
                </p>`
              : html`<p>
                  <span class="tag warn">sign-in not secured</span> This page still opens with the setup secret.
                  GitHub sign-in for owners of ${d.app.ownerLogin} starts once the app is installed on
                  ${d.app.ownerLogin} with the organization permission "Members" (read-only). Add it in the app's
                  settings on GitHub, approve the request on the installation, then press "Refresh now".
                </p>`
          }
          <details>
            <summary>Replace this app</summary>
            <p class="muted">
              Use this when the app's addresses must change, for example after setting a public webhook address. It
              forgets the app and its connection here; repository links are kept. Delete the old app on GitHub yourself,
              under the organization's Developer settings, before creating a new one with the same name.
            </p>
            <form method="post" action="${d.base}/github/app/forget">
              ${csrfField}
              <button type="submit">Forget this app</button>
            </form>
          </details>`
        : html`<p>The integration needs its own GitHub App. This creates one in your organization with read-only access
            to pull requests; you confirm it on GitHub.</p>
          <form method="post" action="${d.base}/github/app/start" class="row">
            ${csrfField}
            <label for="org">GitHub organization</label>
            <input id="org" name="org" type="text" value="${d.defaultOrg}" required pattern="[A-Za-z0-9][A-Za-z0-9-]*" />
            <button class="primary" type="submit">Create GitHub App</button>
          </form>`
    }
  </section>`;

  const installSection = html`<section>
    <h2>3. Connection</h2>
    ${
      !d.app
        ? html`
            <p class="muted">Create the GitHub App first.</p>
          `
        : html`${
            activeInstallations.length === 0
              ? html`
                  <p>Not connected yet. On GitHub you choose the organization and which repositories to share.</p>
                `
              : html`<table>
                <tr>
                  <th>Account</th>
                  <th>Repositories</th>
                  <th>Status</th>
                  <th>Connected by</th>
                </tr>
                ${d.installations.map(
                  (i) =>
                    html`<tr>
                      <td>${i.accountLogin}</td>
                      <td>${i.repositorySelection === "all" ? "All repositories" : "Selected repositories"}</td>
                      <td>${statusTag(i.status)}</td>
                      <td>${i.verifiedByLogin}</td>
                    </tr>`
                )}
              </table>`
          }
          <div class="row" style="margin-top:12px">
            <a class="button primary" href="${d.base}/github/install/start"
              >${activeInstallations.length === 0 ? "Connect GitHub" : "Change repositories on GitHub"}</a
            >
            <form method="post" action="${d.base}/refresh" class="inline">
              ${csrfField}
              <button type="submit">Refresh now</button>
            </form>
          </div>`
    }
  </section>`;

  const projectOptions = (selected?: string) =>
    d.projects.map(
      (p) => html`<option value="${p.id}" ${p.id === selected ? "selected" : ""}>${p.name} (${p.identifier})</option>`
    );

  const features = (m?: Mapping) =>
    html`<label><input type="checkbox" name="pr_linking" ${!m || m.prLinking ? "checked" : ""} /> PR linking</label>
      <label><input type="checkbox" name="state_automation" ${!m || m.stateAutomation ? "checked" : ""} /> State rules</label>
      <label><input type="checkbox" name="issue_sync" ${m?.issueSync ? "checked" : ""} /> Issue sync</label>`;

  const issueSyncRow = (m: Mapping) => {
    const info = d.issueSyncByRepo[m.repoId];
    const problems = [
      info?.since
        ? null
        : html`
            Press <strong>Save</strong> on this repository to start it.
          `,
      info?.githubAllows === false
        ? html`
            The GitHub App lacks the Issues permission (read and write) or the Issues and Issue comment events. Add them in the
            app's settings on GitHub and approve the request on the installation, or use "Replace this app".
          `
        : null,
      d.planeWebhookConfigured
        ? null
        : html`
            Changes made in Plane are not sent to GitHub until a Plane webhook is set up (<code>PLANE_WEBHOOK_SECRET</code>).
          `,
    ].filter((p) => p !== null);
    return html`<tr>
      <td></td>
      <td colspan="4">
        Issue sync for ${m.repoFullName}
        ${
          !info?.since
            ? html`
                <span class="tag warn">not started</span>
              `
            : problems.length > 0
              ? html`
                  <span class="tag warn">needs attention</span>
                `
              : html`
                  <span class="tag ok">running</span>
                `
        }
        ${info?.since ? html`<span class="muted">mirroring issues opened since ${when(info.since)}</span>` : html``}
        ${problems.length > 0 ? html`<ul>${problems.map((p) => html`<li>${p}</li>`)}</ul>` : html``}
      </td>
    </tr>`;
  };

  const rulesRow = (m: Mapping) => {
    const states = d.statesByProject[m.planeProjectId];
    const saved = d.rulesByRepo[m.repoId];
    const hasSaved = saved !== undefined;
    return html`<tr>
      <td></td>
      <td colspan="4">
        <details ${hasSaved ? "" : "open"}>
          <summary>
            State rules for ${m.repoFullName}
            ${
              hasSaved
                ? html`
                    <span class="tag ok">saved</span>
                  `
                : html`
                    <span class="tag warn">not saved</span> nothing moves until you save
                  `
            }
          </summary>
          ${
            !states
              ? html`
                  <p class="muted">Plane's states could not be loaded for this project.</p>
                `
              : html`<form method="post" action="${d.base}/mappings/${m.id}/rules">
                  ${csrfField}
                  <table>
                    <tr>
                      <th>When a pull request is</th>
                      <th>Move its work items to</th>
                    </tr>
                    ${RULE_STATES.map((rs) => {
                      const selected = saved ? (saved[rs.key]?.stateId ?? "") : suggestedState(rs.key, states);
                      return html`<tr>
                        <td><label for="rule-${m.id}-${rs.key}">${rs.label}</label></td>
                        <td>
                          <select id="rule-${m.id}-${rs.key}" name="rule_${rs.key}">
                            <option value="" ${selected === "" ? "selected" : ""}>Do not move</option>
                            ${states.map(
                              (s) =>
                                html`<option value="${s.id}" ${s.id === selected ? "selected" : ""}>
                                  ${s.name} (${s.group})
                                </option>`
                            )}
                          </select>
                        </td>
                      </tr>`;
                    })}
                  </table>
                  <p class="muted">
                    A work item that is already completed or cancelled is left alone. When several pull requests name
                    the same work item, the Merged and Closed rules wait until none of them is still open.
                  </p>
                  <button type="submit">Save state rules</button>
                </form>`
          }
        </details>
      </td>
    </tr>`;
  };

  const mappingSection = html`<section>
    <h2>4. Repositories and projects</h2>
    ${
      d.mappings.length === 0 && unmapped.length === 0
        ? html`
            <p class="muted">No repositories have been shared with the integration yet.</p>
          `
        : html`<table>
          <tr>
            <th>Repository</th>
            <th>Plane project</th>
            <th>Features</th>
            <th>Status</th>
            <th></th>
          </tr>
          ${d.mappings.map(
            (m) =>
              html`<tr>
                <td>${m.repoFullName}</td>
                <td colspan="2">
                  <form method="post" action="${d.base}/mappings" class="row" id="map-${m.id}">
                    ${csrfField}
                    <input type="hidden" name="repo_id" value="${m.repoId}" />
                    ${
                      canMap
                        ? html`<select name="project_id" aria-label="Plane project for ${m.repoFullName}">
                          ${projectOptions(m.planeProjectId)}
                        </select>`
                        : html`<span>${m.planeProjectName} (${m.planeProjectIdentifier})</span>`
                    }
                    ${features(m)} ${
                      canMap && m.status !== "repo_revoked"
                        ? html`
                            <button type="submit">Save</button>
                          `
                        : html``
                    }
                  </form>
                </td>
                <td>${statusTag(m.status)}</td>
                <td>
                  <form method="post" action="${d.base}/mappings/${m.id}/delete" class="inline">
                    ${csrfField}
                    <button type="submit">Remove</button>
                  </form>
                </td>
              </tr>
              ${m.stateAutomation ? rulesRow(m) : html``} ${m.issueSync ? issueSyncRow(m) : html``}`
          )}
          ${unmapped.map(
            (r) =>
              html`<tr>
                <td>${r.fullName}${
                  r.private
                    ? html`
                        <span class="muted">(private)</span>
                      `
                    : html``
                }</td>
                <td colspan="2">
                  ${
                    canMap
                      ? html`<form method="post" action="${d.base}/mappings" class="row">
                        ${csrfField}
                        <input type="hidden" name="repo_id" value="${r.repoId}" />
                        <select name="project_id" aria-label="Plane project for ${r.fullName}">
                          ${projectOptions()}
                        </select>
                        ${features()}
                        <button class="primary" type="submit">Link</button>
                      </form>`
                      : html`
                          <span class="muted">Connect Plane to link this repository.</span>
                        `
                  }
                </td>
                <td><span class="muted">not linked</span></td>
                <td></td>
              </tr>`
          )}
        </table>
        <p class="muted" style="margin-top:12px">
          With PR linking on, a pull request that names a work item of the linked project in its branch, title or
          description (for example <code>${d.mappings[0]?.planeProjectIdentifier ?? "ABC"}-12</code>) is added to that
          work item as a link, and the link's title follows the pull request's state. With State rules on, the work
          item also moves to the state you choose as the pull request progresses. With Issue sync on, an issue opened
          on GitHub from then on becomes a work item, and titles, open or closed state and new comments are kept the
          same on both sides. Issues that already existed are not imported.
        </p>`
    }
  </section>`;

  const prSection = html`<section>
    <h2>Linked pull requests</h2>
    ${
      d.linkedPullRequests.length === 0
        ? html`
            <p class="muted">No pull request has been linked to a work item yet.</p>
          `
        : html`<table>
            <tr>
              <th>Pull request</th>
              <th>State</th>
              <th>Work items</th>
            </tr>
            ${d.linkedPullRequests.map(
              (pr) =>
                html`<tr>
                  <td><a href="${pr.htmlUrl}" rel="noreferrer">${pr.repoFullName}#${pr.number}</a> ${pr.title}</td>
                  <td>${pr.state}</td>
                  <td>${pr.workItems.join(", ")}</td>
                </tr>`
            )}
          </table>`
    }
  </section>`;

  const issuesSection = html`<section>
    <h2>Mirrored issues</h2>
    ${
      d.mirroredIssues.length === 0
        ? html`
            <p class="muted">No GitHub issue is mirrored to a work item yet.</p>
          `
        : html`<table>
            <tr>
              <th>GitHub issue</th>
              <th>Work item</th>
              <th>State</th>
              <th>Title</th>
            </tr>
            ${d.mirroredIssues.map(
              (i) =>
                html`<tr>
                  <td><a href="${i.htmlUrl}" rel="noreferrer">${i.repoFullName}#${i.number}</a></td>
                  <td>${i.identifier}-${i.planeSequenceId}</td>
                  <td>${i.syncedState}</td>
                  <td>${i.syncedTitle}</td>
                </tr>`
            )}
          </table>`
    }
  </section>`;

  const healthSection = html`<section>
    <h2>Health</h2>
    <table>
      <tr>
        <td>Webhooks from GitHub</td>
        <td>
          ${
            d.webhooksEnabled
              ? html`enabled, last received ${when(d.lastGithubWebhookAt)}`
              : html`
                  <span class="tag warn">off</span> This address is not reachable from the internet, so changes are picked up by the
                  periodic refresh instead.
                `
          }
        </td>
      </tr>
      <tr>
        <td>Webhooks from Plane</td>
        <td>
          ${
            d.planeWebhookConfigured
              ? html`configured, last received ${when(d.lastPlaneWebhookAt)}`
              : html`<span class="tag warn">not set up</span> Only needed for issue sync. Create a webhook in Plane
                  pointing at this service's <code>${d.base}/webhooks/plane</code> address and put its secret in
                  <code>PLANE_WEBHOOK_SECRET</code>.`
          }
        </td>
      </tr>
      <tr>
        <td>Last refresh</td>
        <td>${when(d.lastReconcileAt)}</td>
      </tr>
      <tr>
        <td>Plane last reachable</td>
        <td>${when(d.planeLastOkAt)}</td>
      </tr>
    </table>
    ${
      d.failures.length > 0
        ? html`<h2 style="margin-top:16px">Recent failures</h2>
          <table>
            ${d.failures.map(
              (f) => html`<tr>
                <td class="muted" style="white-space:nowrap">${when(f.at)}</td>
                <td>${f.source}</td>
                <td>${f.summary}</td>
              </tr>`
            )}
          </table>`
        : html``
    }
    ${
      d.deliveries.length > 0
        ? html`<h2 style="margin-top:16px">Recent webhook deliveries</h2>
          <table>
            ${d.deliveries.map(
              (e) => html`<tr>
                <td class="muted" style="white-space:nowrap">${when(e.receivedAt)}</td>
                <td>${e.event}${e.action ? `.${e.action}` : ""}</td>
                <td>${e.outcome.replaceAll("_", " ")}</td>
              </tr>`
            )}
          </table>`
        : html``
    }
  </section>`;

  return layout(
    "Plane GitHub integration",
    html`<header class="top">
        <div>
          <h1>Plane GitHub integration</h1>
          <p class="muted">Connect GitHub repositories to projects in the ${d.workspaceSlug} workspace.</p>
        </div>
        <form method="post" action="${d.base}/logout">
          ${csrfField}
          <button type="submit">Sign out</button>
        </form>
      </header>
      ${flash(d.msg)} ${planeSection} ${appSection} ${installSection} ${mappingSection} ${prSection} ${issuesSection} ${healthSection}`
  );
}
