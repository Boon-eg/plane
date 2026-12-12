/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

export interface Config {
  port: number;
  /** Path prefix the service is served under, e.g. "/integrations/github". No trailing slash. */
  basePath: string;
  /** Public origin users and GitHub reach the service at, e.g. "https://plane.example.com". */
  publicOrigin: string;
  databasePath: string;
  /** 32-byte key, hex encoded, used to encrypt GitHub App secrets at rest. */
  encryptionKey: Buffer;
  sessionSecret: string;
  setupSecret: string;
  /** Break-glass: accept the setup secret even after a GitHub App exists. Off by default. */
  allowSetupSecretLogin: boolean;
  planeBaseUrl: string;
  planeWorkspaceSlug: string;
  planeApiToken: string;
  /** Secret of the webhook created in Plane for this service. Empty until one is set up. */
  planeWebhookSecret: string;
  githubApiUrl: string;
  githubWebUrl: string;
  defaultGithubOrg: string;
  /**
   * Origin GitHub delivers webhooks to. Same as publicOrigin unless
   * WEBHOOK_PUBLIC_ORIGIN is set, which lets a local setup expose only the
   * webhook path through a tunnel while the settings page stays on localhost.
   */
  webhookOrigin: string;
  /** Whether GitHub can deliver webhooks to webhookOrigin. Off for localhost. */
  webhooksEnabled: boolean;
  reconcileIntervalSeconds: number;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLocalOrigin(origin: string): boolean {
  const host = new URL(origin).hostname;
  return LOCAL_HOSTS.has(host) || host.endsWith(".localhost");
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function normaliseBasePath(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed === "") return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicOrigin = new URL(env.PUBLIC_ORIGIN?.trim() || "http://localhost:3100").origin;

  const keyHex = required(env, "ENCRYPTION_KEY");
  if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) {
    throw new Error("ENCRYPTION_KEY must be 64 hex characters (generate with: openssl rand -hex 32)");
  }

  const sessionSecret = required(env, "SESSION_SECRET");
  const setupSecret = required(env, "SETUP_SECRET");
  if (sessionSecret.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");
  if (setupSecret.length < 16) throw new Error("SETUP_SECRET must be at least 16 characters");

  const webhookOriginRaw = env.WEBHOOK_PUBLIC_ORIGIN?.trim();
  const webhookOrigin = webhookOriginRaw ? new URL(webhookOriginRaw).origin : publicOrigin;
  if (webhookOriginRaw && (isLocalOrigin(webhookOrigin) || !webhookOrigin.startsWith("https://"))) {
    throw new Error("WEBHOOK_PUBLIC_ORIGIN must be a public https address; leave it unset otherwise");
  }

  const webhooksRaw = env.WEBHOOKS_ENABLED?.trim().toLowerCase();
  const webhooksEnabled =
    webhooksRaw === "true" || webhooksRaw === "1"
      ? true
      : webhooksRaw === "false" || webhooksRaw === "0"
        ? false
        : !isLocalOrigin(webhookOrigin);

  return {
    port: Number(env.PORT ?? 3100),
    basePath: normaliseBasePath(env.BASE_PATH ?? "/integrations/github"),
    publicOrigin,
    databasePath: env.DATABASE_PATH?.trim() || "./data/integration.db",
    encryptionKey: Buffer.from(keyHex, "hex"),
    sessionSecret,
    setupSecret,
    allowSetupSecretLogin: env.ALLOW_SETUP_SECRET_LOGIN?.trim() === "1",
    planeBaseUrl: (env.PLANE_BASE_URL?.trim() || "http://localhost").replace(/\/+$/, ""),
    planeWorkspaceSlug: required(env, "PLANE_WORKSPACE_SLUG"),
    planeApiToken: env.PLANE_API_TOKEN?.trim() ?? "",
    planeWebhookSecret: env.PLANE_WEBHOOK_SECRET?.trim() ?? "",
    githubApiUrl: (env.GITHUB_API_URL?.trim() || "https://api.github.com").replace(/\/+$/, ""),
    githubWebUrl: (env.GITHUB_WEB_URL?.trim() || "https://github.com").replace(/\/+$/, ""),
    defaultGithubOrg: env.GITHUB_ORG?.trim() ?? "",
    webhookOrigin,
    webhooksEnabled,
    reconcileIntervalSeconds: Math.max(30, Number(env.RECONCILE_INTERVAL_SECONDS ?? 300)),
  };
}

/** Absolute public URL for a path inside the service. */
export function publicUrl(config: Config, path: string): string {
  return `${config.publicOrigin}${config.basePath}${path}`;
}

/** Address GitHub delivers webhooks to. */
export function webhookUrl(config: Config): string {
  return `${config.webhookOrigin}${config.basePath}/webhooks/github`;
}
