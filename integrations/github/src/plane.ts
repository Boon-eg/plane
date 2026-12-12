/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

// Pagination is sequential by nature: each page needs the previous page's cursor.
/* oxlint-disable no-await-in-loop */

import type { Config } from "./config.ts";
import type { FetchLike } from "./github.ts";

// Talks to Plane only through its public REST API (/api/v1/, X-Api-Key).
// Verified against Plane v1.5.1: apps/api/plane/api/urls/project.py and
// apps/api/plane/utils/paginator.py (results / next_cursor / next_page_results).

export class PlaneError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "PlaneError";
    this.status = status;
  }
}

export interface PlaneProject {
  id: string;
  name: string;
  identifier: string;
}

export interface PlaneWorkItem {
  id: string;
  projectId: string;
  name: string;
  /** Id of the work item's current state. Empty if Plane did not say. */
  stateId: string;
}

export interface PlaneState {
  id: string;
  name: string;
  /** backlog, unstarted, started, completed, cancelled or triage. */
  group: string;
}

export interface PlaneLink {
  id: string;
  url: string;
  title: string;
}

interface Page<T> {
  results?: T[];
  next_cursor?: string;
  next_page_results?: boolean;
}

export class PlaneClient {
  private readonly config: Config;
  private readonly fetchImpl: FetchLike;

  constructor(config: Config, fetchImpl: FetchLike = fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  get configured(): boolean {
    return this.config.planeApiToken !== "";
  }

  /** Performs a request under the workspace. Returns null for a 204. */
  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.configured) throw new PlaneError(0, "PLANE_API_TOKEN is not set");
    const url = `${this.config.planeBaseUrl}/api/v1/workspaces/${encodeURIComponent(this.config.planeWorkspaceSlug)}${path}`;
    const headers: Record<string, string> = { "X-Api-Key": this.config.planeApiToken, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await this.fetchImpl(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const hint =
        response.status === 401 || response.status === 403
          ? "the API token was rejected, or its user may not do this"
          : response.status === 404
            ? "not found, or the token's user is not a member"
            : response.status === 429
              ? "rate limited by Plane"
              : response.statusText;
      const detail = response.status === 400 ? await response.text().catch(() => "") : "";
      throw new PlaneError(
        response.status,
        `Plane ${method} ${path} failed: ${response.status} (${hint})${detail ? ` ${detail.slice(0, 200)}` : ""}`
      );
    }
    if (response.status === 204) return null as T;
    return (await response.json()) as T;
  }

  private get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  async listProjects(): Promise<PlaneProject[]> {
    const projects: PlaneProject[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page++) {
      const query: string = cursor ? `?per_page=100&cursor=${encodeURIComponent(cursor)}` : "?per_page=100";
      const body: Page<Record<string, unknown>> | Array<Record<string, unknown>> = await this.get(`/projects/${query}`);
      const results = Array.isArray(body) ? body : (body.results ?? []);
      for (const p of results) {
        projects.push({ id: String(p.id), name: String(p.name), identifier: String(p.identifier) });
      }
      if (Array.isArray(body) || !body.next_page_results || !body.next_cursor) break;
      cursor = body.next_cursor;
    }
    return projects;
  }

  // ---- Work items and their links ---------------------------------------
  // Verified against Plane v1.5.1: apps/api/plane/api/urls/work_item.py,
  // views/issue.py (IssueLink*APIEndpoint) and serializers/issue.py. A link
  // takes a title (255 characters at most) and a URL; Plane rejects a second
  // link with the same URL on the same work item with a 400.

  /** Looks up a work item by its readable id, e.g. BOON-12. Null when it does not exist. */
  async getWorkItem(projectIdentifier: string, sequenceId: number): Promise<PlaneWorkItem | null> {
    try {
      const r = await this.get<Record<string, any>>(
        `/work-items/${encodeURIComponent(projectIdentifier)}-${sequenceId}/`
      );
      const project = typeof r.project === "object" && r.project !== null ? r.project.id : r.project;
      const state = typeof r.state === "object" && r.state !== null ? r.state.id : r.state;
      return {
        id: String(r.id),
        projectId: String(project ?? ""),
        name: String(r.name ?? ""),
        stateId: String(state ?? ""),
      };
    } catch (error) {
      if (error instanceof PlaneError && error.status === 404) return null;
      throw error;
    }
  }

  // ---- States ------------------------------------------------------------
  // Verified against Plane v1.5.1: apps/api/plane/api/urls/state.py, and
  // serializers/issue.py, which accepts `state` on a work item PATCH only if
  // the state belongs to the same project.

  private readonly stateCache = new Map<string, { at: number; states: PlaneState[] }>();

  /** A project's states. Cached briefly, because every pull request event needs them. */
  async listStates(projectId: string, maxAgeMs = 60_000): Promise<PlaneState[]> {
    const cached = this.stateCache.get(projectId);
    if (cached && Date.now() - cached.at < maxAgeMs) return cached.states;
    const body = await this.get<Page<Record<string, unknown>> | Array<Record<string, unknown>>>(
      `/projects/${encodeURIComponent(projectId)}/states/?per_page=100`
    );
    const results = Array.isArray(body) ? body : (body.results ?? []);
    const states = results.map((s) => ({ id: String(s.id), name: String(s.name), group: String(s.group ?? "") }));
    this.stateCache.set(projectId, { at: Date.now(), states });
    return states;
  }

  async setWorkItemState(projectId: string, workItemId: string, stateId: string): Promise<void> {
    await this.updateWorkItem(projectId, workItemId, { stateId });
  }

  private linksPath(projectId: string, workItemId: string): string {
    return `/projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(workItemId)}/links/`;
  }

  async listLinks(projectId: string, workItemId: string): Promise<PlaneLink[]> {
    const body = await this.get<Page<Record<string, unknown>> | Array<Record<string, unknown>>>(
      `${this.linksPath(projectId, workItemId)}?per_page=100`
    );
    const results = Array.isArray(body) ? body : (body.results ?? []);
    return results.map((l) => ({ id: String(l.id), url: String(l.url), title: String(l.title ?? "") }));
  }

  async createLink(projectId: string, workItemId: string, link: { title: string; url: string }): Promise<PlaneLink> {
    const r = await this.request<Record<string, unknown>>("POST", this.linksPath(projectId, workItemId), link);
    return { id: String(r.id), url: String(r.url), title: String(r.title ?? "") };
  }

  /** Returns false when the link no longer exists. */
  async updateLinkTitle(projectId: string, workItemId: string, linkId: string, title: string): Promise<boolean> {
    try {
      await this.request("PATCH", `${this.linksPath(projectId, workItemId)}${encodeURIComponent(linkId)}/`, { title });
      return true;
    } catch (error) {
      if (error instanceof PlaneError && error.status === 404) return false;
      throw error;
    }
  }

  /** Deleting a link that is already gone counts as done. */
  async deleteLink(projectId: string, workItemId: string, linkId: string): Promise<void> {
    try {
      await this.request("DELETE", `${this.linksPath(projectId, workItemId)}${encodeURIComponent(linkId)}/`);
    } catch (error) {
      if (error instanceof PlaneError && error.status === 404) return;
      throw error;
    }
  }

  // ---- Creating and changing work items (issue sync) ----------------------
  // Verified against Plane v1.5.1: apps/api/plane/api/views/issue.py. Creating
  // a work item or comment with an external_source and external_id that already
  // exist answers 409, which makes a retried creation safe.

  private workItemsPath(projectId: string): string {
    return `/projects/${encodeURIComponent(projectId)}/work-items/`;
  }

  async getWorkItemById(projectId: string, workItemId: string): Promise<PlaneWorkItem | null> {
    try {
      const r = await this.get<Record<string, any>>(
        `${this.workItemsPath(projectId)}${encodeURIComponent(workItemId)}/`
      );
      const state = typeof r.state === "object" && r.state !== null ? r.state.id : r.state;
      return { id: String(r.id), projectId, name: String(r.name ?? ""), stateId: String(state ?? "") };
    } catch (error) {
      if (error instanceof PlaneError && error.status === 404) return null;
      throw error;
    }
  }

  /**
   * Creates a work item that mirrors something elsewhere. If one with the same
   * external id already exists in the project, returns that one instead.
   */
  async createExternalWorkItem(
    projectId: string,
    item: { name: string; descriptionHtml: string; externalSource: string; externalId: string }
  ): Promise<{ id: string; sequenceId: number; created: boolean }> {
    try {
      const r = await this.request<Record<string, unknown>>("POST", this.workItemsPath(projectId), {
        name: item.name,
        description_html: item.descriptionHtml,
        external_source: item.externalSource,
        external_id: item.externalId,
      });
      return { id: String(r.id), sequenceId: Number(r.sequence_id), created: true };
    } catch (error) {
      if (!(error instanceof PlaneError) || error.status !== 409) throw error;
      const existing = await this.get<Record<string, unknown>>(
        `${this.workItemsPath(projectId)}?external_source=${encodeURIComponent(item.externalSource)}&external_id=${encodeURIComponent(item.externalId)}`
      );
      return { id: String(existing.id), sequenceId: Number(existing.sequence_id), created: false };
    }
  }

  async updateWorkItem(
    projectId: string,
    workItemId: string,
    change: { name?: string; descriptionHtml?: string; stateId?: string }
  ): Promise<void> {
    const body: Record<string, string> = {};
    if (change.name !== undefined) body.name = change.name;
    if (change.descriptionHtml !== undefined) body.description_html = change.descriptionHtml;
    if (change.stateId !== undefined) body.state = change.stateId;
    await this.request("PATCH", `${this.workItemsPath(projectId)}${encodeURIComponent(workItemId)}/`, body);
  }

  /** Adds a comment. Returns its id, or null if a comment with this external id already exists. */
  async createExternalComment(
    projectId: string,
    workItemId: string,
    comment: { html: string; externalSource: string; externalId: string }
  ): Promise<string | null> {
    try {
      const r = await this.request<Record<string, unknown>>(
        "POST",
        `${this.workItemsPath(projectId)}${encodeURIComponent(workItemId)}/comments/`,
        { comment_html: comment.html, external_source: comment.externalSource, external_id: comment.externalId }
      );
      return String(r.id);
    } catch (error) {
      if (error instanceof PlaneError && error.status === 409) return null;
      throw error;
    }
  }
}
