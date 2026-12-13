# GitHub integration for Plane Community Edition

A standalone service that connects GitHub repositories to projects in a self-hosted Plane workspace. It talks to Plane
only through Plane's public REST API, keeps its own database, and is served under the same domain as Plane at
`/integrations/github/`.

This is an independent implementation for the Community Edition. It shares no code with Plane's commercial GitHub
integration.

## Status

| Stage                    | What it does                                                                                                      | State                                                                       |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 1. Connect and configure | Create the GitHub App, install it on an organization, link repositories to Plane projects, show connection health | Built; automated tests pass; not yet run against a real GitHub organization |
| 2. Pull request linking  | Link a PR to the work item its branch, title or body names                                                        | Built; automated tests pass                                                 |
| 3. State automation      | Move work items between states on PR events                                                                       | Built; automated tests pass                                                 |
| 4. Issue sync            | Two-way sync of issues and comments                                                                               | Built; automated tests pass                                                 |

## Pull request linking

With "PR linking" on for a repository, a pull request that names a work item of the linked project is added to that work
item as a link.

- **What counts as naming a work item:** the project's identifier, a dash and a number (`BOON-12`), in the branch name,
  the title or the description. Case is ignored, so the branch `boon-12-fix-login` works. Only the project linked to
  that repository is considered, and at most 10 work items per pull request.
- **The link's title** shows the state, for example `[Open] Boon-eg/app#7: Fix login`, and changes to `[Draft]`,
  `[Merged]` or `[Closed]` as the pull request does.
- **Editing the pull request** adds links for newly named work items and removes links for ones no longer named.
- **A link you delete in Plane stays deleted.** The integration does not put it back.
- **A link you added by hand** with the same address is adopted and retitled, not duplicated.
- **A reference to a work item that does not exist** is ignored. If the work item is created later, the link appears the
  next time the pull request changes.
- **Missed webhooks:** each refresh reads pull requests updated since the previous one and syncs any it has not seen.
  The first refresh for a repository looks at its open pull requests only.

It needs the GitHub App to deliver `pull_request` events, which means a public webhook address (see below). Without
one it falls back to the refresh alone, with a delay of up to the refresh interval.

## How it stays out of the way of upstream Plane

This folder is self-contained: its own `package.json`, lockfile and `pnpm-workspace.yaml`, and it is not a member of the
Plane monorepo workspace. Rebasing the fork onto a new Plane release cannot conflict with anything in here.

Files edited outside this folder (keep this list current):

| File                      | Change                                                                                                                        |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `apps/proxy/Caddyfile.ce` | Two lines routing `/integrations/github/*` to this service (`GITHUB_INTEGRATION_UPSTREAM`, default `github-integration:3100`) |

## Run it locally

Requires Node 22.22 or newer. There is no build step: Node runs the TypeScript directly.

```bash
cp .env.example .env
```

Fill in `.env`: generate `ENCRYPTION_KEY`, `SESSION_SECRET` and `SETUP_SECRET`, set `PLANE_WORKSPACE_SLUG`, and add
`PLANE_API_TOKEN` (see below). Then:

```bash
pnpm install
```

```bash
node --env-file=.env src/server.ts
```

Open `http://localhost:3100/integrations/github/` and sign in with the value of `SETUP_SECRET`.

Or with Docker, next to a local Plane install:

```bash
docker compose up -d --build
```

## Setup steps a person has to do

These need your own accounts, so the service does not do them for you.

1. **Plane user and token.** In Plane, create a user for the integration (for example "GitHub Sync"), add it to the
   workspace, and create a personal access token for it. Put the token in `PLANE_API_TOKEN` and restart the service.
   A dedicated user matters later: changes the integration makes are attributed to it, which is how sync loops are
   avoided.
2. **Create the GitHub App.** On the settings page, enter the organization and choose "Create GitHub App". GitHub shows
   the app's name and permissions; confirm there. You must be an owner of the organization.
3. **Connect.** Choose "Connect GitHub". On GitHub, pick the organization and the repositories to share. On return you
   are asked to sign in with GitHub once, so the service can confirm you really have access to that installation.
4. **Link repositories.** Pick a Plane project for each repository.

## Configuration

See `.env.example` for every variable. The important ones:

| Variable               | Meaning                                                                                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_ORIGIN`        | Where users and GitHub reach the service. The GitHub App's redirect and webhook addresses are built from it and fixed when the app is created. |
| `BASE_PATH`            | Path prefix, default `/integrations/github`. Must match the proxy route.                                                                       |
| `ENCRYPTION_KEY`       | Encrypts the GitHub App's private key, client secret and webhook secret in the database. Losing it means recreating the app.                   |
| `SETUP_SECRET`         | Signs you in to the settings page until the GitHub App exists. After that, sign-in is through GitHub.                                          |
| `PLANE_API_TOKEN`      | Token of the integration's Plane user.                                                                                                         |
| `PLANE_WEBHOOK_SECRET` | Issue sync only. Secret of the webhook you create in Plane pointing at this service.                                                           |

## How it handles the awkward cases

- **Forged install redirect.** GitHub warns that the `installation_id` on the redirect can be spoofed. Nothing is stored
  until the user signs in with GitHub and GitHub confirms that user can access that installation.
- **Forged or replayed redirects.** Every redirect to GitHub carries a random state value that works once and expires.
- **Webhooks.** Unsigned or wrongly signed deliveries are rejected. Each delivery id is processed once; a delivery that
  failed can be redelivered. A webhook can never introduce an installation that did not go through the verified flow.
- **Missed events.** GitHub does not retry failed deliveries, and a localhost address receives none. A periodic refresh
  (default every 5 minutes, plus "Refresh now") re-reads installations, repositories and Plane projects.
- **Outages.** If GitHub or Plane cannot be reached, the failure is recorded and no status is changed. An outage is never
  treated as "uninstalled" or "project deleted".
- **Change after setup.** A removed repository, a suspended or uninstalled app, and a deleted Plane project each pause
  the affected links and show why on the settings page.

GitHub webhooks are switched off automatically when `PUBLIC_ORIGIN` is a localhost address.

## State rules

With "State rules" on for a repository, a work item moves to a Plane state you choose as its pull request progresses.
Rules are set per repository on the settings page, one for each pull request state: draft opened, open and ready for
review, merged, closed without merging. Each can be "Do not move".

- **Nothing moves until you save the rules.** The form suggests defaults (the project's first "started" state for draft
  and open, its first "completed" state for merged) but they are only suggestions until saved.
- **Rules fire on a change of pull request state**, and for a work item the pull request starts naming. They do not
  fire on every edit, so a work item moved by hand is not pulled back by a later change to the description.
- **Only work items named in the branch or title move.** A work item mentioned only in the description (for example
  "BOON-84 must add the token") is linked but stays where it is, and it does not hold back another pull request's
  merge. Putting it in the title later moves it.
- **A work item that is completed or cancelled is left alone.**
- **Several pull requests for one work item:** the merged and closed rules wait until no other pull request naming it
  is still draft or open.
- **A rule whose state was deleted in Plane** moves nothing and is reported under Health.
- **Linking a repository to a different project** discards its rules, since they named the old project's states.

State changes appear in Plane as made by the user who owns `PLANE_API_TOKEN`, which is the reason to give the
integration its own user.

## Issue sync

Tick "Issue sync" for a repository and press Save. From that moment:

| What happens                                          | Result on the other side                                                           |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------- |
| An issue is opened on GitHub                          | A work item is created in the linked project, with a link back to the GitHub issue |
| The GitHub title changes                              | The work item is renamed                                                           |
| The GitHub description changes                        | The work item's description is replaced                                            |
| The GitHub issue is closed as completed / not planned | The work item moves to the project's first Completed / Cancelled state             |
| The GitHub issue is reopened                          | A finished work item moves to the first Unstarted state                            |
| Someone comments on GitHub                            | The comment is added in Plane, starting with who wrote it                          |
| The work item is renamed in Plane                     | The GitHub issue is renamed                                                        |
| The work item moves into Completed or Cancelled       | The GitHub issue is closed (completed / not planned)                               |
| The work item moves out of those                      | The GitHub issue is reopened                                                       |
| Someone comments in Plane                             | The comment is posted on GitHub by the app, starting with who wrote it             |

Deliberate limits:

- **Only issues opened on GitHub after sync was started are mirrored.** Existing issues are never imported, and a work
  item created in Plane does not create a GitHub issue.
- **The description goes one way, GitHub to Plane.** GitHub text is escaped and shown as typed (Markdown is not
  rendered), so nothing from GitHub can inject markup into Plane. Editing the description in Plane is overwritten by
  the next GitHub edit.
- **Comment edits and deletions are not copied.** Labels, assignees, milestones and attachments are not synced.
- **Deleting either side stops mirroring** and leaves the other side alone.
- **Linking the repository to another project, or unticking Issue sync, forgets the pairings.** Mirroring starts
  afresh from the next save.

The settings page shows per repository whether issue sync is running and what is missing.

### What it needs

1. **GitHub App**: the Issues permission (read and write) and the Issues and Issue comment events. Apps created before
   stage 4 lack them: add them under the app's "Permissions & events" on GitHub, then approve the request on the
   installation. Apps created from now on ask for them.
2. **A Plane webhook** (workspace settings, Webhooks) with the address
   `<this service>/integrations/github/webhooks/plane` and the events Work items and Work item comments. Put the secret
   Plane shows into `PLANE_WEBHOOK_SECRET` and restart this service. Without it, GitHub changes still reach Plane but
   nothing goes from Plane to GitHub.
3. **Plane must be allowed to call that address.** Plane refuses webhook addresses that resolve to private networks or
   to its own host. When this service sits on a private network next to Plane, add its hostname to
   `WEBHOOK_ALLOWED_HOSTS` in Plane's environment and restart Plane's api and worker.

### How a change is kept from bouncing back

Each pairing stores the title, open/closed state and description that both sides last agreed on. A change that matches
the stored value is the integration's own write coming back and is ignored. The stored value is updated before the
write to the other side and restored if that write fails, and work on one issue is done one step at a time. Comments
are told apart by origin: the app's own comments on GitHub and Plane comments marked as coming from GitHub are skipped.
This does not depend on which Plane user owns the API token.

Missed GitHub webhooks are caught up by the periodic refresh. Plane retries its own failed deliveries.

## Webhooks during local development

GitHub only delivers webhooks to a public https address, and refuses to create an app whose webhook address is on
localhost. To receive them locally, put a tunnel in front of the webhook path only and set `WEBHOOK_PUBLIC_ORIGIN` to
the tunnel's origin. The settings page and the sign-in redirects stay on `PUBLIC_ORIGIN`.

- Forward exactly `/integrations/github/webhooks/github` and answer 404 for everything else. That endpoint rejects any
  request not signed by GitHub.
- Set `WEBHOOK_PUBLIC_ORIGIN` before creating the GitHub App: the webhook address is fixed when the app is created.
- If an app already exists, use "Replace this app" on the settings page, delete the old app on GitHub, then create a
  new one. Repository links are kept.

## Tests

```bash
pnpm test
```

```bash
pnpm typecheck
```

The tests run the real routes against in-memory stand-ins for GitHub and Plane.

## Signing in to the settings page

- **Before a GitHub App exists**, the page is opened with `SETUP_SECRET`. That is the only way to start, because
  GitHub sign-in needs the app.
- **The app needs the organization permission "Members" (read-only)**, installed on the organization that owns it.
  GitHub will not say who owns an organization without it. Apps created from now on ask for it; for an older app, add
  it in the app's settings and approve the request on the installation. Until the service sees that permission, the
  setup secret keeps working and the page shows "sign-in not secured", so a missing permission cannot lock you out.
- **Once the app exists with that permission**, the setup secret is refused. Sign-in goes through GitHub and only **owners of the
  organization that owns the app** get in. Members, outside collaborators and owners of other organizations are turned
  away, and each refusal is listed under "Recent failures".
- "Replace this app" removes the app, so the setup secret works again until the new app is created.
- If GitHub sign-in is ever broken, set `ALLOW_SETUP_SECRET_LOGIN=1`, restart, sign in with the secret, fix it, and
  remove the variable again.

A session lasts 8 hours. Ownership is checked at sign-in, not again during the session.

## Before hosting it publicly

- Create a separate GitHub App for the hosted address; the local app's addresses point at localhost.
- Build the proxy image from this fork so the `/integrations/github/*` route exists, and set
  `GITHUB_INTEGRATION_UPSTREAM` to the service's internal address.
- Leave `ALLOW_SETUP_SECRET_LOGIN` unset.

## Not in scope yet

GitHub Enterprise Server, GitLab, screens inside Plane's own UI, per-user GitHub account linking, commit-level linking.
