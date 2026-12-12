/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { serve } from "@hono/node-server";

import { createApp } from "./app.ts";
import { loadConfig, webhookUrl } from "./config.ts";
import { Store } from "./db.ts";
import { GithubClient } from "./github.ts";
import { PlaneClient } from "./plane.ts";
import { reconcile } from "./reconcile.ts";

const config = loadConfig();
const store = new Store(config.databasePath, config.encryptionKey);
const github = new GithubClient(config);
const plane = new PlaneClient(config);
const app = createApp({ config, store, github, plane });

// Loopback by default, so running it directly never exposes it to the network.
// The container image sets HOST=0.0.0.0 and publishes the port on loopback only.
const hostname = process.env.HOST?.trim() || "127.0.0.1";

let reconciling = false;
async function runReconcile(): Promise<void> {
  if (reconciling) return;
  reconciling = true;
  try {
    const result = await reconcile(store, github, plane);
    if (result.errors.length > 0)
      console.error(`[reconcile] ${result.errors.length} error(s): ${result.errors.join("; ")}`);
  } catch (error) {
    console.error("[reconcile] failed:", error instanceof Error ? error.message : error);
  } finally {
    reconciling = false;
  }
}

const server = serve({ fetch: app.fetch, port: config.port, hostname }, (info) => {
  console.log(`[server] listening on ${info.address}:${info.port}, serving ${config.publicOrigin}${config.basePath}/`);
  console.log(
    `[server] GitHub webhooks ${config.webhooksEnabled ? `enabled at ${webhookUrl(config)}` : "off (address is not public)"}`
  );
  if (!plane.configured)
    console.log("[server] PLANE_API_TOKEN is not set; the Plane connection will show as not configured");
});

void runReconcile();
const timer = setInterval(() => void runReconcile(), config.reconcileIntervalSeconds * 1000);

function shutdown(): void {
  clearInterval(timer);
  server.close(() => {
    store.close();
    process.exit(0);
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
