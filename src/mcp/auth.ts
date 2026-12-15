/**
 * Inbound authentication for the HTTP transport.
 *
 * Two independent methods; a request is accepted if ANY configured method accepts it:
 *
 *  1. Cloudflare Access: verifies the `Cf-Access-Jwt-Assertion` header (or the
 *     CF_Authorization cookie) that Cloudflare adds after the user passes the
 *     Access policy (SSO). Verification against the team's JWKS means requests
 *     that bypass Cloudflare are rejected.
 *  2. Static bearer token(s): `Authorization: Bearer <MCP_BEARER_TOKEN>`, for
 *     deployments without Cloudflare Access (or for scripts/service clients).
 *
 * Autotask API credentials never come from the request: they are always the
 * server's own AUTOTASK_* environment variables.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { HttpConfig } from '../utils/config.js';

export interface AuthResult {
  method: 'cloudflare-access' | 'bearer' | 'none';
  subject?: string | undefined;
}

export interface AuthLogger {
  warn: (msg: string, ...args: any[]) => void;
}

export interface Authenticator {
  /** Which methods are configured. */
  methods: { bearer: boolean; cloudflareAccess: boolean };
  /** True when at least one method is configured. */
  enabled: boolean;
  /** Returns the accepted identity, or undefined to reject (401). */
  authenticate(req: IncomingMessage): Promise<AuthResult | undefined>;
}

const digest = (value: string) => createHash('sha256').update(value).digest();

function headerValue(value: string | string[] | undefined): string | undefined {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function cfToken(req: IncomingMessage): string | undefined {
  const header = headerValue(req.headers['cf-access-jwt-assertion']);
  if (header) return header;
  const cookie = headerValue(req.headers.cookie) ?? '';
  const match = /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(cookie);
  return match?.[1];
}

export function createAuthenticator(config: HttpConfig, logger: AuthLogger): Authenticator {
  const bearerDigests = config.bearerTokens.map(digest);
  const cfEnabled = Boolean(config.cfAccessTeamDomain && config.cfAccessAud.length > 0);
  const cfIssuer = cfEnabled ? `https://${config.cfAccessTeamDomain}` : '';
  const cfJwks = cfEnabled ? createRemoteJWKSet(new URL(`${cfIssuer}/cdn-cgi/access/certs`)) : undefined;

  function checkBearer(req: IncomingMessage): AuthResult | undefined {
    if (bearerDigests.length === 0) return undefined;
    const header = headerValue(req.headers.authorization) ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match || !match[1]) return undefined;
    const presented = digest(match[1].trim());
    // Compare fixed-length digests in constant time
    const ok = bearerDigests.some((expected) => timingSafeEqual(expected, presented));
    return ok ? { method: 'bearer', subject: 'bearer-token' } : undefined;
  }

  async function checkCloudflare(req: IncomingMessage): Promise<AuthResult | undefined> {
    if (!cfJwks) return undefined;
    const token = cfToken(req);
    if (!token) return undefined;
    try {
      const { payload } = await jwtVerify(token, cfJwks, { issuer: cfIssuer, audience: config.cfAccessAud });
      const claims = payload as JWTPayload & { email?: string; common_name?: string };
      return { method: 'cloudflare-access', subject: claims.email ?? claims.common_name ?? claims.sub };
    } catch (error) {
      logger.warn(`Rejected Cloudflare Access JWT: ${String(error)}`);
      return undefined;
    }
  }

  const methods = { bearer: bearerDigests.length > 0, cloudflareAccess: cfEnabled };
  const enabled = methods.bearer || methods.cloudflareAccess;

  return {
    methods,
    enabled,
    async authenticate(req) {
      if (!enabled) return { method: 'none' };
      return (await checkCloudflare(req)) ?? checkBearer(req);
    },
  };
}

/**
 * Host-header allowlist check (DNS-rebinding protection). An empty allowlist
 * accepts any host. The port is ignored; IPv6 brackets are handled.
 */
export function isAllowedHost(hostHeader: string | undefined, allowedHosts: string[]): boolean {
  if (allowedHosts.length === 0) return true;
  if (!hostHeader) return false;
  const host = hostHeader.trim().toLowerCase();
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.replace(/:\d+$/, '');
  return allowedHosts.some((allowed) => allowed.trim().toLowerCase() === name);
}
