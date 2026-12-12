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

  private async get<T>(path: string): Promise<T> {
    if (!this.configured) throw new PlaneError(0, "PLANE_API_TOKEN is not set");
    const url = `${this.config.planeBaseUrl}/api/v1/workspaces/${encodeURIComponent(this.config.planeWorkspaceSlug)}${path}`;
    const response = await this.fetchImpl(url, {
      headers: { "X-Api-Key": this.config.planeApiToken, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const hint =
        response.status === 401 || response.status === 403
          ? "the API token was rejected"
          : response.status === 404
            ? "workspace not found, or the token's user is not a member of it"
            : response.status === 429
              ? "rate limited by Plane"
              : response.statusText;
      throw new PlaneError(response.status, `Plane GET ${path} failed: ${response.status} (${hint})`);
    }
    return (await response.json()) as T;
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
}
