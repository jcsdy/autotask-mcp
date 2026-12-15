// Configuration Utility
// Loads configuration from environment variables. Autotask API credentials
// come only from AUTOTASK_* environment variables; inbound HTTP clients are
// authenticated separately (Cloudflare Access and/or bearer token, see
// src/mcp/auth.ts) and never supply Autotask credentials themselves.

import { McpServerConfig } from '../types/mcp.js';
import { LogLevel } from './logger.js';
import { abortError } from './abort.js';
// `resolveJsonModule` is enabled in tsconfig. We read package.json so the
// runtime can report its actual built version in the MCP initialize handshake
// and the /health endpoint. The Dockerfile patches this file's `version` field
// from the APP_VERSION build arg (the release tag) before `npm run build`.
import packageJson from '../../package.json';

/**
 * Resolve the running server version. Single source of truth for both the
 * `serverInfo.version` MCP handshake value and the `/health` response.
 * Priority: explicit override > package.json > 'unknown'.
 */
export function getServerVersion(override?: string): string {
  return override || packageJson.version || 'unknown';
}

export type TransportType = 'stdio' | 'http';
export type ChangeReceiptsMode = 'off' | 'on';

export interface HttpConfig {
  /** MCP endpoint path (MCP_PATH, default /mcp). */
  path: string;
  /** Host-header allowlist (ALLOWED_HOSTS). Empty = accept any host. */
  allowedHosts: string[];
  /** Static bearer tokens (MCP_BEARER_TOKEN / MCP_BEARER_TOKENS, comma-separated). */
  bearerTokens: string[];
  /** Cloudflare Zero Trust team domain, e.g. acme.cloudflareaccess.com. */
  cfAccessTeamDomain: string | undefined;
  /** Cloudflare Access application AUD tag(s), comma-separated. */
  cfAccessAud: string[];
  /** Start HTTP with no inbound auth (ALLOW_UNAUTHENTICATED). Trusted networks only. */
  allowUnauthenticated: boolean;
}

export interface EnvironmentConfig {
  autotask: {
    username?: string;
    secret?: string;
    integrationCode?: string;
    apiUrl?: string;
    /** Default Autotask resource to impersonate (AUTOTASK_IMPERSONATION_RESOURCE_ID). */
    impersonationResourceId?: number;
  };
  server: {
    name: string;
    version: string;
  };
  transport: {
    type: TransportType;
    port: number;
    host: string;
  };
  http: HttpConfig;
  logging: {
    level: LogLevel;
    format: 'json' | 'simple';
  };
  lazyLoading?: boolean;
  changeReceipts?: ChangeReceiptsMode;
  /** Hide every tool that creates, changes or deletes data (READ_ONLY, default true). */
  readOnly?: boolean;
}

/**
 * Autotask credentials used to build a per-request service. Always derived
 * from the server's own AUTOTASK_* configuration; only the impersonation
 * resource can vary per request (X-Impersonation-Resource-Id).
 */
export interface AutotaskCredentials {
  username: string | undefined;
  secret: string | undefined;
  integrationCode: string | undefined;
  apiUrl: string | undefined;
  impersonationResourceId: number | undefined;
}

/** Request header that overrides AUTOTASK_IMPERSONATION_RESOURCE_ID for one request. */
export const IMPERSONATION_HEADER = 'x-impersonation-resource-id';

/**
 * Parse an impersonation resource ID, which must be a positive integer.
 * Returns undefined for absent or malformed values so a bad header degrades to
 * "no impersonation" rather than failing the request or forwarding nonsense to
 * Autotask.
 */
export function parseImpersonationResourceId(
  raw: string | undefined,
  logger?: { warn: (msg: string) => void }
): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    logger?.warn(`Ignoring invalid impersonation resource ID: ${JSON.stringify(raw)}`);
    return undefined;
  }
  return parsed;
}

/** Read X-Impersonation-Resource-Id from request headers. */
export function parseImpersonationHeader(
  headers: Record<string, string | string[] | undefined>,
  logger?: { warn: (msg: string) => void }
): number | undefined {
  const value = headers[IMPERSONATION_HEADER];
  return parseImpersonationResourceId(Array.isArray(value) ? value[0] : value, logger);
}

// Env-var parse warnings go to stderr (console.error), never stdout, which is
// the MCP channel in stdio mode.
const stderrWarn = { warn: (msg: string) => console.error(`[WARN] ${msg}`) };

let warnedInvalidChangeReceipts = false;

export function parseChangeReceiptsMode(
  raw: string | undefined,
  logger: { warn: (msg: string) => void } = stderrWarn
): ChangeReceiptsMode {
  if (raw === 'off' || raw === 'on') return raw;
  if (raw !== undefined && !warnedInvalidChangeReceipts) {
    warnedInvalidChangeReceipts = true;
    logger.warn('Invalid CHANGE_RECEIPTS value. Expected off or on. Using off.');
  }
  return 'off';
}

/** First non-empty, trimmed value among the given environment variables. */
function env(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function envBool(name: string, fallback: boolean): boolean {
  const value = env(name);
  if (value === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function envList(...names: string[]): string[] {
  return names.flatMap((name) =>
    (process.env[name] ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  );
}

function normaliseTeamDomain(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

/**
 * Load configuration from environment variables
 */
export function loadEnvironmentConfig(): EnvironmentConfig {
  const autotaskConfig: EnvironmentConfig['autotask'] = {};
  const username = env('AUTOTASK_USERNAME');
  const secret = env('AUTOTASK_SECRET');
  const integrationCode = env('AUTOTASK_INTEGRATION_CODE');
  const apiUrl = env('AUTOTASK_API_URL');
  const impersonationResourceId = parseImpersonationResourceId(
    env('AUTOTASK_IMPERSONATION_RESOURCE_ID'),
    stderrWarn
  );
  if (username) autotaskConfig.username = username;
  if (secret) autotaskConfig.secret = secret;
  if (integrationCode) autotaskConfig.integrationCode = integrationCode;
  if (apiUrl) autotaskConfig.apiUrl = apiUrl;
  if (impersonationResourceId) autotaskConfig.impersonationResourceId = impersonationResourceId;

  // TRANSPORT / HOST / PORT match the tdsynnex-mcp convention; the older
  // MCP_TRANSPORT / MCP_HTTP_HOST / MCP_HTTP_PORT names still work.
  const transportType = (env('TRANSPORT', 'MCP_TRANSPORT') ?? 'stdio').toLowerCase() as TransportType;
  if (transportType !== 'stdio' && transportType !== 'http') {
    throw new Error(`Invalid TRANSPORT value: "${transportType}". Must be "stdio" or "http".`);
  }
  const portRaw = env('PORT', 'MCP_HTTP_PORT') ?? '8080';
  const port = Number.parseInt(portRaw, 10);
  if (Number.isNaN(port)) throw new Error(`PORT must be an integer, got "${portRaw}"`);

  return {
    autotask: autotaskConfig,
    server: {
      name: env('MCP_SERVER_NAME') || 'autotask-mcp',
      version: getServerVersion(env('MCP_SERVER_VERSION', 'APP_VERSION')?.replace(/^v/, ''))
    },
    transport: {
      type: transportType,
      port,
      host: env('HOST', 'MCP_HTTP_HOST') || '0.0.0.0'
    },
    http: {
      path: env('MCP_PATH') || '/mcp',
      allowedHosts: envList('ALLOWED_HOSTS'),
      bearerTokens: envList('MCP_BEARER_TOKENS', 'MCP_BEARER_TOKEN'),
      cfAccessTeamDomain: normaliseTeamDomain(env('CF_ACCESS_TEAM_DOMAIN')),
      cfAccessAud: envList('CF_ACCESS_AUD'),
      allowUnauthenticated: envBool('ALLOW_UNAUTHENTICATED', false)
    },
    logging: {
      level: (env('LOG_LEVEL') as LogLevel) || 'info',
      format: (env('LOG_FORMAT') as 'json' | 'simple') || 'simple'
    },
    changeReceipts: parseChangeReceiptsMode(env('CHANGE_RECEIPTS')),
    lazyLoading: envBool('LAZY_LOADING', false),
    readOnly: envBool('READ_ONLY', true)
  };
}

/**
 * Merge environment config with MCP client configuration
 */
export function mergeWithMcpConfig(envConfig: EnvironmentConfig, mcpArgs?: Record<string, any>): McpServerConfig {
  // MCP client can override server configuration through arguments
  const serverConfig: McpServerConfig = {
    name: mcpArgs?.name || envConfig.server.name,
    version: mcpArgs?.version || envConfig.server.version,
    autotask: {
      username: mcpArgs?.autotask?.username || envConfig.autotask.username,
      secret: mcpArgs?.autotask?.secret || envConfig.autotask.secret,
      integrationCode: mcpArgs?.autotask?.integrationCode || envConfig.autotask.integrationCode,
      apiUrl: mcpArgs?.autotask?.apiUrl || envConfig.autotask.apiUrl
    }
  };

  // Carry the env-configured impersonation resource through. Dropping it here
  // made AUTOTASK_IMPERSONATION_RESOURCE_ID a silent no-op in env mode (#364):
  // writes ran as the API user with no ImpersonationResourceId header.
  const impersonationResourceId =
    parseImpersonationResourceId(
      mcpArgs?.autotask?.impersonationResourceId !== undefined
        ? String(mcpArgs.autotask.impersonationResourceId)
        : undefined
    ) ?? envConfig.autotask.impersonationResourceId;
  if (impersonationResourceId !== undefined) {
    serverConfig.autotask.impersonationResourceId = impersonationResourceId;
  }

  return serverConfig;
}

/**
 * In-memory cache of resolved zone URLs keyed by username (lowercased).
 * Populated by resolveAutotaskApiUrl on successful zone info lookup.
 * Never persisted to disk — lifetime == process lifetime.
 */
const zoneUrlCache = new Map<string, string>();

/**
 * Reset the zone URL cache. Intended for tests only.
 */
export function _resetZoneUrlCache(): void {
  zoneUrlCache.clear();
}

/**
 * Drop the cached zone URL for a single username. Call this when a real
 * Autotask API request (not the zoneInformation lookup itself) comes back
 * 401 — the cache has no TTL, so a data-center migration that moves a
 * tenant to a new zone after we've already cached the old one would
 * otherwise pin that tenant to the wrong host for the rest of the process
 * lifetime. The next resolveAutotaskApiUrl call re-resolves from scratch.
 */
export function invalidateZoneUrlCache(username: string): void {
  zoneUrlCache.delete(username.toLowerCase());
}

/**
 * Minimal logger shape accepted by resolveAutotaskApiUrl so we don't
 * have a hard dep on the Logger class (keeps this pre-auth bootstrap simple).
 */
export interface ZoneResolverLogger {
  info: (msg: string, ...args: any[]) => void;
  error: (msg: string, ...args: any[]) => void;
}

const ZONE_INFO_URL = 'https://webservices.autotask.net/atservicesrest/v1.0/zoneInformation';
const ZONE_DOCS_URL =
  'https://ww1.autotask.net/help/Content/AdminSetup/2ExtensionsIntegrations/APIs/REST/General_Topics/REST_Zones.htm';

/**
 * Resolve the Autotask API base URL.
 *
 * Precedence:
 *   1. If `explicitApiUrl` is set, return it (manual override always wins).
 *   2. Otherwise, if `username` is set, look up the tenant's zone via the
 *      unauthenticated zoneInformation endpoint, cache it, and return it.
 *   3. Otherwise, throw — caller must set AUTOTASK_API_URL manually.
 *
 * Intentionally uses native `fetch` (not the autotask-node SDK) because
 * this is a pre-auth bootstrap: the SDK needs a URL to construct itself.
 *
 * `opts.signal` (optional) cancels this caller's zone fetch: an aborted signal
 * throws an AbortError before any network call, and an abort mid-lookup throws
 * an AbortError without logging an error or writing the cache. Explicit URLs
 * and cache hits return immediately regardless of the signal. There is
 * deliberately no shared in-flight promise: every uncached caller does its own
 * fetch, so one caller's signal can never cancel another caller's lookup.
 */
export async function resolveAutotaskApiUrl(
  username: string | undefined,
  explicitApiUrl: string | undefined,
  logger: ZoneResolverLogger,
  fetchImpl: typeof fetch = fetch,
  opts?: { signal?: AbortSignal | undefined }
): Promise<string> {
  const signal = opts?.signal;
  if (explicitApiUrl) {
    return explicitApiUrl;
  }

  if (!username) {
    throw new Error(
      'Cannot auto-detect Autotask zone: AUTOTASK_USERNAME is not set. ' +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`
    );
  }

  const cacheKey = username.toLowerCase();
  const cached = zoneUrlCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  if (signal?.aborted) throw abortError('Autotask zone lookup aborted');

  const lookupUrl = `${ZONE_INFO_URL}?user=${encodeURIComponent(username)}`;
  let response: Response;
  try {
    response = await fetchImpl(lookupUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      ...(signal ? { signal } : {})
    });
  } catch (err) {
    if (signal?.aborted) throw abortError('Autotask zone lookup aborted');
    const message = err instanceof Error ? err.message : String(err);
    logger.error(
      `Failed to contact Autotask zone info endpoint: ${message}. ` +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`
    );
    throw new Error(
      `Autotask zone auto-detection failed (network error: ${message}). ` +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`,
      { cause: err }
    );
  }

  if (!response.ok) {
    logger.error(
      `Autotask zone info endpoint returned HTTP ${response.status} for user ${username}. ` +
        `Verify the username (API user email) is correct, or set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`
    );
    throw new Error(
      `Autotask zone auto-detection failed (HTTP ${response.status}). ` +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`
    );
  }

  let body: any;
  try {
    body = await response.json();
  } catch (err) {
    if (signal?.aborted) throw abortError('Autotask zone lookup aborted');
    logger.error(
      `Autotask zone info response was not valid JSON. ` +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`
    );
    throw new Error(
      `Autotask zone auto-detection failed (malformed response). ` +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`,
      { cause: err }
    );
  }

  if (signal?.aborted) throw abortError('Autotask zone lookup aborted');

  const url: unknown = body?.url;
  if (typeof url !== 'string' || url.length === 0) {
    logger.error(
      `Autotask zone info response missing "url" field. ` +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`
    );
    throw new Error(
      `Autotask zone auto-detection failed (missing url in response). ` +
        `Set AUTOTASK_API_URL manually — see ${ZONE_DOCS_URL}`
    );
  }

  const zoneName = typeof body?.zoneName === 'string' ? body.zoneName : 'unknown';
  logger.info(`Auto-detected Autotask zone "${zoneName}" for user ${username}: ${url}`);

  zoneUrlCache.set(cacheKey, url);
  return url;
}

/**
 * Get configuration help text
 */
export function getConfigHelp(): string {
  return `
Autotask MCP Server Configuration:

Autotask API (required):
  AUTOTASK_USERNAME          - Autotask API user (email)
  AUTOTASK_SECRET            - Autotask API secret
  AUTOTASK_INTEGRATION_CODE  - Autotask API tracking identifier (integration code)
  AUTOTASK_API_URL           - Zone URL (auto-detected when not set)

Inbound auth for HTTP (at least one):
  CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD - Cloudflare Access (SSO)
  MCP_BEARER_TOKEN           - Static bearer token(s), comma-separated
  ALLOW_UNAUTHENTICATED      - true to run HTTP with no auth (trusted networks only)

Server:
  TRANSPORT                  - stdio (default outside Docker) or http
  HOST / PORT                - HTTP bind address and port (default 0.0.0.0:8080)
  MCP_PATH                   - MCP endpoint path (default /mcp)
  ALLOWED_HOSTS              - Host-header allowlist, comma-separated
  READ_ONLY                  - true (default) hides tools that change data; false enables them
  LAZY_LOADING               - true to expose only the discovery meta-tools
  CHANGE_RECEIPTS            - off (default) or on
  LOG_LEVEL / LOG_FORMAT     - error|warn|info|debug and simple|json
`.trim();
}
