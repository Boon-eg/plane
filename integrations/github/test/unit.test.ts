/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import { decrypt, encrypt, hmacSha256Hex, verifyGithubSignature } from "../src/crypto.ts";
import { Store } from "../src/db.ts";
import { buildManifest } from "../src/github.ts";
import { PlaneClient } from "../src/plane.ts";
import { makeConfig, makeFetch, makeWorld, TEST_PEM } from "./helpers.ts";

const KEY = Buffer.from("ab".repeat(32), "hex");

test("encryption round-trips and rejects tampering", () => {
  const sealed = encrypt(KEY, "secret value");
  assert.equal(decrypt(KEY, sealed), "secret value");
  assert.notEqual(encrypt(KEY, "secret value"), sealed, "each encryption uses a fresh nonce");
  const raw = Buffer.from(sealed, "base64url");
  raw[raw.length - 1]! ^= 1;
  assert.throws(() => decrypt(KEY, raw.toString("base64url")));
  assert.throws(() => decrypt(Buffer.from("cd".repeat(32), "hex"), sealed));
});

test("GitHub signature check accepts only the right signature", () => {
  const body = Buffer.from('{"a":1}');
  const good = `sha256=${hmacSha256Hex("s3cret", body)}`;
  assert.equal(verifyGithubSignature("s3cret", body, good), true);
  assert.equal(verifyGithubSignature("other", body, good), false);
  assert.equal(verifyGithubSignature("s3cret", Buffer.from('{"a":2}'), good), false);
  assert.equal(verifyGithubSignature("s3cret", body, undefined), false);
  assert.equal(verifyGithubSignature("s3cret", body, good.replace("sha256=", "sha1=")), false);
});

test("config: webhooks default off on localhost and on for a public address", () => {
  assert.equal(makeConfig().webhooksEnabled, false);
  assert.equal(makeConfig({ PUBLIC_ORIGIN: "https://plane.example.com" }).webhooksEnabled, true);
  assert.equal(
    makeConfig({ PUBLIC_ORIGIN: "https://plane.example.com", WEBHOOKS_ENABLED: "false" }).webhooksEnabled,
    false
  );
  assert.equal(makeConfig({ BASE_PATH: "integrations/github/" }).basePath, "/integrations/github");
  assert.equal(makeConfig({ BASE_PATH: "/" }).basePath, "");
});

test("config: refuses weak or missing secrets", () => {
  const good = {
    ENCRYPTION_KEY: "ab".repeat(32),
    SESSION_SECRET: "s".repeat(40),
    SETUP_SECRET: "x".repeat(20),
    PLANE_WORKSPACE_SLUG: "boon",
  };
  assert.doesNotThrow(() => loadConfig(good));
  assert.throws(() => loadConfig({ ...good, ENCRYPTION_KEY: "short" }), /ENCRYPTION_KEY/);
  assert.throws(() => loadConfig({ ...good, SETUP_SECRET: "short" }), /SETUP_SECRET/);
  assert.throws(() => loadConfig({ ...good, SESSION_SECRET: "" }), /SESSION_SECRET/);
});

test("manifest: least permissions (issues is the only write), URLs under the base path, no webhook on localhost", () => {
  const local = buildManifest(makeConfig(), "acme") as any;
  assert.deepEqual(local.default_permissions, {
    metadata: "read",
    pull_requests: "read",
    issues: "write",
    members: "read",
  });
  assert.equal(local.public, false);
  assert.equal(local.redirect_url, "http://localhost:3100/integrations/github/github/app/callback");
  assert.equal(local.setup_url, "http://localhost:3100/integrations/github/github/install/callback");
  assert.deepEqual(local.callback_urls, ["http://localhost:3100/integrations/github/github/oauth/callback"]);
  // GitHub refuses a manifest with a localhost webhook address, active or not.
  assert.equal("hook_attributes" in local, false);
  assert.equal("default_events" in local, false);
  assert.ok(local.name.length <= 34, "GitHub limits app names to 34 characters");

  const hosted = buildManifest(makeConfig({ PUBLIC_ORIGIN: "https://plane.example.com" }), "acme") as any;
  assert.equal(hosted.hook_attributes.active, true);
  assert.equal(hosted.hook_attributes.url, "https://plane.example.com/integrations/github/webhooks/github");
  assert.deepEqual(hosted.default_events, ["pull_request", "issues", "issue_comment"]);

  // Local settings page, webhook path exposed through a tunnel.
  const tunnelled = buildManifest(makeConfig({ WEBHOOK_PUBLIC_ORIGIN: "https://hooks.example.com" }), "acme") as any;
  assert.equal(tunnelled.hook_attributes.url, "https://hooks.example.com/integrations/github/webhooks/github");
  assert.equal(tunnelled.redirect_url, "http://localhost:3100/integrations/github/github/app/callback");
  assert.throws(() => makeConfig({ WEBHOOK_PUBLIC_ORIGIN: "http://localhost:9999" }), /WEBHOOK_PUBLIC_ORIGIN/);
});

test("store: app secrets are encrypted on disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "pgi-"));
  const path = join(dir, "t.db");
  const store = new Store(path, KEY);
  store.saveApp(
    { appId: 1, slug: "s", name: "n", clientId: "cid", ownerLogin: "acme", htmlUrl: "https://github.com/apps/s" },
    { pem: TEST_PEM, clientSecret: "client-secret-marker", webhookSecret: "webhook-secret-marker" }
  );
  assert.equal(store.getAppSecrets()!.clientSecret, "client-secret-marker");
  store.close();
  const onDisk = readdirSync(dir)
    .map((f) => readFileSync(join(dir, f)).toString("latin1"))
    .join("");
  assert.ok(!onDisk.includes("client-secret-marker"));
  assert.ok(!onDisk.includes("webhook-secret-marker"));
  assert.ok(!onDisk.includes("PRIVATE KEY"));
});

test("store: state values work once, only for their purpose, and expire", () => {
  let clock = new Date("2026-01-01T00:00:00Z");
  const store = new Store(":memory:", KEY, () => clock);
  store.createState("abc", "manifest", { org: "acme" }, 60);
  assert.equal(store.consumeState("abc", "oauth"), null, "wrong purpose");
  assert.deepEqual(store.consumeState("abc", "manifest"), { org: "acme" });
  assert.equal(store.consumeState("abc", "manifest"), null, "single use");
  store.createState("old", "manifest", {}, 60);
  clock = new Date("2026-01-01T00:02:00Z");
  assert.equal(store.consumeState("old", "manifest"), null, "expired");
});

test("store: mapping status follows installation, repository and project", () => {
  const store = new Store(":memory:", KEY);
  store.upsertInstallation({
    installationId: 1,
    accountLogin: "acme",
    accountType: "Organization",
    repositorySelection: "selected",
    status: "active",
    verifiedByLogin: "octo",
  });
  store.grantRepository({ repoId: 11, installationId: 1, fullName: "acme/api", private: true });
  store.saveMapping({
    repoId: 11,
    planeProjectId: "p-1",
    planeProjectName: "Boon",
    planeProjectIdentifier: "BOON",
    prLinking: true,
    stateAutomation: true,
    issueSync: false,
  });
  const status = () => store.listMappings()[0]!.status;

  store.recomputeMappingStatuses(new Set(["p-1"]));
  assert.equal(status(), "active");
  store.recomputeMappingStatuses(new Set());
  assert.equal(status(), "project_missing");
  store.recomputeMappingStatuses(null);
  assert.equal(status(), "project_missing", "an unknown Plane state keeps the last known answer");
  store.recomputeMappingStatuses(new Set(["p-1"]));
  assert.equal(status(), "active");

  store.revokeRepository(11);
  store.recomputeMappingStatuses(new Set(["p-1"]));
  assert.equal(status(), "repo_revoked");
  store.updateInstallationState(1, "suspended");
  store.recomputeMappingStatuses(new Set(["p-1"]));
  assert.equal(status(), "installation_inactive", "installation problems take precedence");
});

test("store: a delivery is processed once, unless it previously failed", () => {
  const store = new Store(":memory:", KEY);
  assert.equal(store.recordDelivery("d1", "github", "ping", ""), true);
  assert.equal(store.recordDelivery("d1", "github", "ping", ""), false);
  store.setDeliveryOutcome("d1", "error");
  assert.equal(store.recordDelivery("d1", "github", "ping", ""), true, "failed deliveries can be redelivered");
});

test("plane client: lists projects and explains a rejected token", async () => {
  const world = makeWorld();
  const projects = await new PlaneClient(makeConfig(), makeFetch(world)).listProjects();
  assert.deepEqual(
    projects.map((p) => p.identifier),
    ["BOON", "OPS"]
  );
  const bad = new PlaneClient(makeConfig({ PLANE_API_TOKEN: "wrong" }), makeFetch(world));
  await assert.rejects(bad.listProjects(), /token was rejected/);
  const none = new PlaneClient(makeConfig({ PLANE_API_TOKEN: "" }), makeFetch(world));
  assert.equal(none.configured, false);
});

test("store: links made before the 'named' column are backfilled from the pull request title", () => {
  const dir = mkdtempSync(join(tmpdir(), "pgi-"));
  const path = join(dir, "t.db");
  const store = new Store(path, KEY);
  store.upsertInstallation({
    installationId: 1,
    accountLogin: "acme",
    accountType: "Organization",
    repositorySelection: "selected",
    status: "active",
    verifiedByLogin: "octo",
  });
  store.grantRepository({ repoId: 11, installationId: 1, fullName: "acme/api", private: true });
  store.saveMapping({
    repoId: 11,
    planeProjectId: "p-1",
    planeProjectName: "Boon",
    planeProjectIdentifier: "BOON",
    prLinking: true,
    stateAutomation: true,
    issueSync: false,
  });
  store.upsertPullRequest({
    repoId: 11,
    number: 7,
    title: "Fix login (boon-12)",
    state: "open",
    htmlUrl: "https://github.com/acme/api/pull/7",
    remoteUpdatedAt: "2026-12-12T10:00:00Z",
  });
  for (const sequenceId of [12, 1, 13]) {
    store.savePrLink({
      repoId: 11,
      number: 7,
      sequenceId,
      planeProjectId: "p-1",
      planeIssueId: `wi-${sequenceId}`,
      planeLinkId: `l-${sequenceId}`,
      linkTitle: "t",
      named: true,
    });
  }
  store.close();
  // Turn the file back into the previous schema, as a deployed database would be.
  const raw = new DatabaseSync(path);
  raw.exec("ALTER TABLE pr_links DROP COLUMN named");
  raw.close();

  const reopened = new Store(path, KEY);
  const named = reopened.listPrLinks(11, 7).map((l) => [l.sequenceId, l.named]);
  assert.deepEqual(named, [
    [1, false],
    [12, true],
    [13, false],
  ]);
  reopened.close();
  // Opening it again leaves the values alone.
  assert.deepEqual(
    new Store(path, KEY).listPrLinks(11, 7).map((l) => l.named),
    [false, true, false]
  );
});
