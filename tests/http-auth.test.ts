// HTTP transport: inbound auth (bearer token), Host allowlist, CORS and /health.

import { AutotaskMcpServer } from '../src/mcp/server.js';
import { Logger } from '../src/utils/logger.js';
import type { EnvironmentConfig, HttpConfig } from '../src/utils/config.js';

const TOKEN = 'test-bearer-token-0123456789';

function envConfig(http: Partial<HttpConfig> = {}): EnvironmentConfig {
  return {
    autotask: {},
    server: { name: 'autotask-mcp-test', version: '0.0.0-test' },
    transport: { type: 'http', port: 0, host: '127.0.0.1' },
    http: {
      path: '/mcp',
      allowedHosts: [],
      bearerTokens: [TOKEN],
      cfAccessTeamDomain: undefined,
      cfAccessAud: [],
      allowUnauthenticated: false,
      ...http,
    },
    logging: { level: 'error', format: 'simple' },
  };
}

async function startServer(http: Partial<HttpConfig> = {}): Promise<{ server: AutotaskMcpServer; base: string }> {
  const server = new AutotaskMcpServer(
    {
      name: 'autotask-mcp-test',
      version: '0.0.0-test',
      autotask: { username: 'user@example.com', secret: 'secret', integrationCode: 'code' },
    },
    new Logger('error', 'simple'),
    envConfig(http),
  );
  await server.start();
  const bound = server.boundHttpAddress();
  if (!bound) throw new Error('HTTP server did not bind a TCP port');
  return { server, base: `http://127.0.0.1:${bound.port}` };
}

const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'auth-test', version: '0.0.0' },
  },
};

function post(base: string, headers: Record<string, string> = {}) {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(initialize),
  });
}

describe('HTTP transport with a bearer token', () => {
  let server: AutotaskMcpServer;
  let base: string;

  beforeAll(async () => {
    ({ server, base } = await startServer());
  });
  afterAll(async () => {
    await server.stop();
  });

  it('rejects /mcp without a token', async () => {
    const res = await post(base);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('Bearer');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('rejects /mcp with the wrong token', async () => {
    const res = await post(base, { Authorization: 'Bearer wrong' });
    expect(res.status).toBe(401);
  });

  it('serves /mcp with the right token', async () => {
    const res = await post(base, { Authorization: `Bearer ${TOKEN}` });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"serverInfo"');
  });

  it('answers CORS preflight without auth', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://claude.ai',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type, authorization',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const allowHeaders = (res.headers.get('access-control-allow-headers') || '').toLowerCase();
    expect(allowHeaders).toContain('authorization');
    expect(allowHeaders).toContain('content-type');
  });

  it('serves /health without auth and reports configuration', async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; mcpTransport: string; autotaskConfigured: boolean };
    expect(body.status).toBe('ok');
    expect(body.mcpTransport).toBe('http');
    expect(body.autotaskConfigured).toBe(true);
  });

  it('answers 404 for unknown paths', async () => {
    const res = await fetch(`${base}/nope`);
    expect(res.status).toBe(404);
  });
});

describe('HTTP transport Host allowlist', () => {
  let server: AutotaskMcpServer;
  let base: string;

  beforeAll(async () => {
    ({ server, base } = await startServer({ allowedHosts: ['autotask-mcp.example.com', '127.0.0.1'] }));
  });
  afterAll(async () => {
    await server.stop();
  });

  it('accepts an allowed host', async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
  });

  it('rejects a host that is not allowed', async () => {
    const http = await import('node:http');
    const url = new URL(base);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: url.hostname, port: url.port, path: '/health', headers: { Host: 'evil.example.com' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
  });
});

describe('HTTP transport with ALLOW_UNAUTHENTICATED', () => {
  it('serves /mcp without a token', async () => {
    const { server, base } = await startServer({ bearerTokens: [], allowUnauthenticated: true });
    try {
      const res = await post(base);
      expect(res.status).toBe(200);
    } finally {
      await server.stop();
    }
  });
});
