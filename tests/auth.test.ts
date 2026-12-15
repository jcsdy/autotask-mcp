// Unit tests for the inbound authenticator (Cloudflare Access JWT + bearer).

jest.mock('jose', () => ({
  createRemoteJWKSet: jest.fn(() => 'jwks'),
  jwtVerify: jest.fn(),
}));

import type { IncomingMessage } from 'node:http';
import { jwtVerify } from 'jose';
import { createAuthenticator, isAllowedHost } from '../src/mcp/auth.js';
import type { HttpConfig } from '../src/utils/config.js';

const logger = { warn: jest.fn() };

function config(overrides: Partial<HttpConfig> = {}): HttpConfig {
  return {
    path: '/mcp',
    allowedHosts: [],
    bearerTokens: [],
    cfAccessTeamDomain: undefined,
    cfAccessAud: [],
    allowUnauthenticated: false,
    ...overrides,
  };
}

function req(headers: Record<string, string>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

describe('createAuthenticator', () => {
  beforeEach(() => jest.clearAllMocks());

  it('is disabled with no methods configured and admits as "none"', async () => {
    const auth = createAuthenticator(config(), logger);
    expect(auth.enabled).toBe(false);
    await expect(auth.authenticate(req({}))).resolves.toEqual({ method: 'none' });
  });

  it('accepts any of several bearer tokens and rejects others', async () => {
    const auth = createAuthenticator(config({ bearerTokens: ['one', 'two'] }), logger);
    expect(auth.methods).toEqual({ bearer: true, cloudflareAccess: false });
    await expect(auth.authenticate(req({ authorization: 'Bearer two' }))).resolves.toMatchObject({ method: 'bearer' });
    await expect(auth.authenticate(req({ authorization: 'Bearer three' }))).resolves.toBeUndefined();
    await expect(auth.authenticate(req({ authorization: 'Basic one' }))).resolves.toBeUndefined();
    await expect(auth.authenticate(req({}))).resolves.toBeUndefined();
  });

  it('verifies the Cloudflare Access JWT against the team issuer and AUD', async () => {
    (jwtVerify as jest.Mock).mockResolvedValue({ payload: { email: 'jo@example.com' } });
    const auth = createAuthenticator(
      config({ cfAccessTeamDomain: 'acme.cloudflareaccess.com', cfAccessAud: ['aud-tag'] }),
      logger
    );
    expect(auth.methods.cloudflareAccess).toBe(true);
    const result = await auth.authenticate(req({ 'cf-access-jwt-assertion': 'jwt' }));
    expect(result).toEqual({ method: 'cloudflare-access', subject: 'jo@example.com' });
    expect(jwtVerify).toHaveBeenCalledWith('jwt', 'jwks', {
      issuer: 'https://acme.cloudflareaccess.com',
      audience: ['aud-tag'],
    });
  });

  it('reads the CF_Authorization cookie when the header is absent', async () => {
    (jwtVerify as jest.Mock).mockResolvedValue({ payload: { sub: 'service' } });
    const auth = createAuthenticator(config({ cfAccessTeamDomain: 'acme.cloudflareaccess.com', cfAccessAud: ['a'] }), logger);
    await expect(auth.authenticate(req({ cookie: 'x=1; CF_Authorization=cookiejwt' }))).resolves.toMatchObject({
      method: 'cloudflare-access',
    });
    expect(jwtVerify).toHaveBeenCalledWith('cookiejwt', 'jwks', expect.anything());
  });

  it('rejects an invalid JWT but still allows a valid bearer token', async () => {
    (jwtVerify as jest.Mock).mockRejectedValue(new Error('bad signature'));
    const auth = createAuthenticator(
      config({ cfAccessTeamDomain: 'acme.cloudflareaccess.com', cfAccessAud: ['a'], bearerTokens: ['tok'] }),
      logger
    );
    await expect(auth.authenticate(req({ 'cf-access-jwt-assertion': 'jwt' }))).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
    await expect(
      auth.authenticate(req({ 'cf-access-jwt-assertion': 'jwt', authorization: 'Bearer tok' }))
    ).resolves.toMatchObject({ method: 'bearer' });
  });

  it('needs both team domain and AUD to enable Cloudflare Access', () => {
    expect(createAuthenticator(config({ cfAccessTeamDomain: 'acme.cloudflareaccess.com' }), logger).enabled).toBe(false);
    expect(createAuthenticator(config({ cfAccessAud: ['a'] }), logger).enabled).toBe(false);
  });
});

describe('isAllowedHost', () => {
  it('allows everything with an empty list', () => {
    expect(isAllowedHost('anything', [])).toBe(true);
  });
  it('matches hostnames case-insensitively and ignores the port', () => {
    const list = ['autotask-mcp.example.com', 'localhost', '127.0.0.1'];
    expect(isAllowedHost('Autotask-MCP.example.com', list)).toBe(true);
    expect(isAllowedHost('localhost:8080', list)).toBe(true);
    expect(isAllowedHost('127.0.0.1:8080', list)).toBe(true);
    expect(isAllowedHost('evil.example.com', list)).toBe(false);
    expect(isAllowedHost(undefined, list)).toBe(false);
  });
  it('handles IPv6 literals', () => {
    expect(isAllowedHost('[::1]:8080', ['[::1]'])).toBe(true);
  });
});
