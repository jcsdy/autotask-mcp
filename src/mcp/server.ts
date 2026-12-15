// Main MCP Server Implementation
// Handles the Model Context Protocol server setup and integration with Autotask.
// Autotask credentials come from AUTOTASK_* environment variables; HTTP
// clients authenticate with Cloudflare Access and/or a bearer token.
//
// Serving is built on the v2 SDK's dual-era entries: one shared
// McpServerFactory feeds createMcpHandler (HTTP, modern 2026-07-28 envelope
// traffic natively + 2025-era traffic via the default stateless legacy
// fallback) and serveStdio (stdio, same factory, era pinned per connection).

import {
  createMcpHandler,
  Server,
  ProtocolError,
  ProtocolErrorCode,
  type McpHttpHandler,
  type McpServerFactory,
} from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { toNodeHandler } from '@modelcontextprotocol/node';

import { createServer, IncomingMessage, ServerResponse, Server as HttpServer } from 'node:http';
import { AutotaskService } from '../services/autotask.service.js';
import { Logger } from '../utils/logger.js';
import { McpServerConfig } from '../types/mcp.js';
import {
  AutotaskCredentials,
  EnvironmentConfig,
  getServerVersion,
  parseImpersonationHeader,
} from '../utils/config.js';
import { AutotaskResourceHandler } from '../handlers/resource.handler.js';
import { AutotaskToolHandler } from '../handlers/tool.handler.js';
import { registerPromptHandlers } from './prompts.js';
import { createAuthenticator, isAllowedHost } from './auth.js';

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export class AutotaskMcpServer {
  private config: McpServerConfig;
  private autotaskService: AutotaskService;
  private resourceHandler: AutotaskResourceHandler;
  private toolHandler: AutotaskToolHandler;
  private logger: Logger;
  private envConfig: EnvironmentConfig | undefined;
  private httpServer?: HttpServer;
  private mcpHandler: McpHttpHandler | undefined;
  private stdioHandle: StdioServerHandle | undefined;
  private lazyLoading: boolean;
  private readOnly: boolean;

  constructor(config: McpServerConfig, logger: Logger, envConfig?: EnvironmentConfig) {
    this.logger = logger;
    this.config = config;
    this.envConfig = envConfig;

    // Initialize Autotask service
    this.autotaskService = new AutotaskService(config, logger);
    this.lazyLoading = envConfig?.lazyLoading ?? false;
    this.readOnly = envConfig?.readOnly ?? false;

    // Initialize handlers
    this.resourceHandler = new AutotaskResourceHandler(this.autotaskService, logger);
    this.toolHandler = new AutotaskToolHandler(this.autotaskService, logger, this.lazyLoading, envConfig?.changeReceipts === 'on', this.readOnly);
  }

  /**
   * The shared per-request/per-connection server factory consumed by every
   * serving entry (createMcpHandler for HTTP, serveStdio for stdio). One
   * factory backs both protocol eras, so the tool surface can never drift
   * between legacy (2025) and modern (2026-07-28) clients.
   *
   * Over HTTP an authenticated caller may send X-Impersonation-Resource-Id to
   * override AUTOTASK_IMPERSONATION_RESOURCE_ID for that request only. stdio
   * connections have no requestInfo and always use the env configuration.
   */
  public requestFactory(): McpServerFactory {
    return (ctx) => {
      if (ctx.requestInfo) {
        const impersonationResourceId = parseImpersonationHeader(
          Object.fromEntries(ctx.requestInfo.headers) as Record<string, string | undefined>,
          this.logger
        );
        if (impersonationResourceId !== undefined) {
          return this.createRequestServer(this.envCredentialsWithImpersonation(impersonationResourceId));
        }
      }
      return this.createRequestServer();
    };
  }

  /**
   * Create a fresh MCP Server with all handlers registered.
   * Called per-request in HTTP (stateless) mode so each initialize gets a clean server.
   *
   * When explicit credentials are given, per-request handlers are passed so each request is fully
   * isolated — no shared mutable state between concurrent requests.
   */
  private createFreshServer(
    perRequestToolHandler?: AutotaskToolHandler,
    perRequestResourceHandler?: AutotaskResourceHandler,
  ): Server {
    const server = new Server(
      {
        name: this.config.name,
        version: this.config.version,
      },
      {
        capabilities: {
          resources: {
            subscribe: false,
            listChanged: true
          },
          tools: {
            listChanged: true
          },
          prompts: {
            listChanged: false
          },
          extensions: {
            'io.modelcontextprotocol/ui': {}
          }
        },
        instructions: this.getServerInstructions()
      }
    );

    server.onerror = (error) => {
      this.logger.error('MCP Server error:', error);
    };

    server.oninitialized = () => {
      this.logger.info('MCP Server initialized and ready to serve requests');
    };

    const toolHandler = perRequestToolHandler ?? this.toolHandler;
    const resourceHandler = perRequestResourceHandler ?? this.resourceHandler;
    this.setupHandlers(server, toolHandler, resourceHandler);
    toolHandler.setServer(server);

    return server;
  }

  /**
   * Env credentials with a per-request impersonation override.
   */
  private envCredentialsWithImpersonation(impersonationResourceId: number): AutotaskCredentials {
    return {
      username: this.config.autotask.username,
      secret: this.config.autotask.secret,
      integrationCode: this.config.autotask.integrationCode,
      apiUrl: this.config.autotask.apiUrl,
      impersonationResourceId,
    };
  }

  /**
   * Build per-request service + handlers from explicit credentials.
   * Returns fully isolated instances that won't be affected by concurrent requests.
   */
  private buildPerRequestHandlers(credentials: AutotaskCredentials, changeReceipts: boolean): {
    toolHandler: AutotaskToolHandler;
    resourceHandler: AutotaskResourceHandler;
  } {
    const autotaskConfig: McpServerConfig['autotask'] = {};
    if (credentials.username) autotaskConfig.username = credentials.username;
    if (credentials.secret) autotaskConfig.secret = credentials.secret;
    if (credentials.integrationCode) autotaskConfig.integrationCode = credentials.integrationCode;
    if (credentials.apiUrl) autotaskConfig.apiUrl = credentials.apiUrl;
    if (credentials.impersonationResourceId) {
      autotaskConfig.impersonationResourceId = credentials.impersonationResourceId;
    }

    const requestConfig: McpServerConfig = {
      name: this.envConfig?.server?.name || 'autotask-mcp',
      version: getServerVersion(this.envConfig?.server?.version),
      autotask: autotaskConfig,
    };

    const service = new AutotaskService(requestConfig, this.logger);
    return {
      resourceHandler: new AutotaskResourceHandler(service, this.logger),
      toolHandler: new AutotaskToolHandler(service, this.logger, this.lazyLoading, changeReceipts, this.readOnly),
    };
  }

  /**
   * Build a fresh MCP `Server` for a single request, optionally bound to
   * explicit credentials. When `credentials` carry a full
   * username/secret/integrationCode triple, an isolated per-request service +
   * handlers are created; otherwise the default (env-configured) handlers are
   * used.
   */
  public createRequestServer(
    credentials?: AutotaskCredentials,
    changeReceipts = this.envConfig?.changeReceipts === 'on'
  ): Server {
    if (
      credentials &&
      credentials.username &&
      credentials.secret &&
      credentials.integrationCode
    ) {
      const { toolHandler, resourceHandler } =
        this.buildPerRequestHandlers(credentials, changeReceipts);
      return this.createFreshServer(toolHandler, resourceHandler);
    }
    if (changeReceipts && this.envConfig?.changeReceipts !== 'on') {
      return this.createFreshServer(
        new AutotaskToolHandler(this.autotaskService, this.logger, this.lazyLoading, changeReceipts, this.readOnly)
      );
    }
    return this.createFreshServer();
  }

  /**
   * Set up all MCP request handlers
   */
  private setupHandlers(
    server: Server,
    toolHandler: AutotaskToolHandler,
    resourceHandler: AutotaskResourceHandler,
  ): void {
    this.logger.info('Setting up MCP request handlers...');

    // List available resources
    server.setRequestHandler('resources/list', async () => {
      try {
        this.logger.debug('Handling list resources request');
        const resources = await resourceHandler.listResources();
        return { resources };
      } catch (error) {
        this.logger.error('Failed to list resources:', error);
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Failed to list resources: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      }
    });

    // Read a specific resource
    server.setRequestHandler('resources/read', async (request) => {
      try {
        this.logger.debug(`Handling read resource request for: ${request.params.uri}`);
        const content = await resourceHandler.readResource(request.params.uri);
        return { contents: [content] };
      } catch (error) {
        this.logger.error(`Failed to read resource ${request.params.uri}:`, error);
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Failed to read resource: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      }
    });

    // List available tools
    server.setRequestHandler('tools/list', async () => {
      try {
        this.logger.debug('Handling list tools request');
        const tools = await toolHandler.listTools();
        return { tools };
      } catch (error) {
        this.logger.error('Failed to list tools:', error);
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Failed to list tools: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      }
    });

    // Call a tool
    server.setRequestHandler('tools/call', async (request) => {
      try {
        this.logger.debug(`Handling tool call: ${request.params.name}`);
        const result = await toolHandler.callTool(
          request.params.name,
          request.params.arguments || {}
        );
        return {
          content: result.content,
          isError: result.isError,
          structuredContent: result.structuredContent,
          ...(result._meta ? { _meta: result._meta } : {})
        };
      } catch (error) {
        this.logger.error(`Failed to call tool ${request.params.name}:`, error);
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Failed to call tool: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      }
    });

    // Register prompt handlers
    registerPromptHandlers(server);

    this.logger.info('MCP request handlers set up successfully');
  }

  /**
   * Start the MCP server with the configured transport
   */
  async start(): Promise<void> {
    const transportType = this.envConfig?.transport?.type || 'stdio';
    this.logger.info(
      `Starting Autotask MCP Server with ${transportType} transport` +
        (this.readOnly ? ' (read-only: write tools disabled; set READ_ONLY=false to enable)' : '') + '...'
    );

    if (transportType === 'http') {
      await this.startHttpTransport();
    } else {
      await this.startStdioTransport();
    }
  }

  /**
   * Start with stdio transport (default)
   *
   * serveStdio owns the era decision for the connection: a classic 2025
   * `initialize` handshake pins a legacy-era instance, a modern opening pins
   * a 2026-07-28 instance — both built by the same factory.
   */
  private async startStdioTransport(): Promise<void> {
    this.stdioHandle = serveStdio(this.requestFactory(), {
      onerror: (error) => this.logger.error('MCP stdio serving error:', error),
    });
    this.logger.info('Autotask MCP Server started and connected to stdio transport');
  }

  /**
   * Listen address of the HTTP server. Undefined until the HTTP transport is listening.
   */
  boundHttpAddress(): { address: string; port: number } | undefined {
    const address = this.httpServer?.address();
    if (!address || typeof address === 'string') return undefined;
    return { address: address.address, port: address.port };
  }

  /**
   * Start with HTTP Streamable transport.
   *
   * Refuses to start without an inbound auth method (Cloudflare Access and/or
   * bearer token) unless ALLOW_UNAUTHENTICATED=true.
   */
  private async startHttpTransport(): Promise<void> {
    const port = this.envConfig?.transport?.port ?? 8080;
    const host = this.envConfig?.transport?.host ?? '0.0.0.0';
    const http = this.envConfig?.http ?? {
      path: '/mcp',
      allowedHosts: [],
      bearerTokens: [],
      cfAccessTeamDomain: undefined,
      cfAccessAud: [],
      allowUnauthenticated: false,
    };
    const auth = createAuthenticator(http, this.logger);

    if (!auth.enabled && !http.allowUnauthenticated) {
      this.logger.error(
        'Refusing to start the HTTP server without authentication. Configure CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD ' +
          '(Cloudflare Access) and/or MCP_BEARER_TOKEN, or set ALLOW_UNAUTHENTICATED=true if the port is only ' +
          'reachable from a trusted network.'
      );
      process.exit(1);
    }

    // One dual-era handler for the process: modern (2026-07-28 envelope)
    // traffic is served natively; legacy 2025-era traffic is served by the
    // stateless fallback — a fresh factory-built server per request.
    this.mcpHandler = createMcpHandler(this.requestFactory(), {
      legacy: 'stateless',
      onerror: (error) => this.logger.error('MCP handler error:', error),
    });
    const nodeMcpHandler = toNodeHandler(this.mcpHandler, {
      onerror: (error) => this.logger.error('MCP node adapter error:', error),
    });

    const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      // Only the path is used, so parse against a fixed base rather than the
      // client-supplied Host header.
      let url: URL;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        sendJson(res, 400, { error: 'Bad request' });
        return;
      }

      // CORS headers so browser-based MCP clients can reach the server.
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Cf-Access-Jwt-Assertion, X-Impersonation-Resource-Id'
      );
      res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
      res.setHeader('Access-Control-Max-Age', '86400');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      // DNS-rebinding protection
      if (!isAllowedHost(req.headers.host, http.allowedHosts)) {
        this.logger.warn(`Rejected request with Host header not in ALLOWED_HOSTS: ${req.headers.host ?? '(none)'}`);
        sendJson(res, 403, {
          jsonrpc: '2.0',
          error: { code: -32000, message: `Invalid Host: ${req.headers.host ?? ''}` },
          id: null,
        });
        return;
      }

      // Unauthenticated liveness probe (no secrets, no upstream calls)
      if (url.pathname === '/health' || url.pathname === '/healthz') {
        sendJson(res, 200, {
          status: 'ok',
          name: this.config.name,
          version: getServerVersion(this.envConfig?.server?.version),
          mcpTransport: 'http',
          readOnly: this.readOnly,
          autotaskConfigured: Boolean(
            this.config.autotask.username && this.config.autotask.secret && this.config.autotask.integrationCode
          ),
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (url.pathname === http.path) {
        const identity = await auth.authenticate(req);
        if (!identity) {
          this.logger.info(`Rejected unauthenticated request to ${url.pathname}`);
          sendJson(
            res,
            401,
            { jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null },
            auth.methods.bearer ? { 'WWW-Authenticate': 'Bearer realm="autotask-mcp"' } : {}
          );
          return;
        }
        this.logger.debug(`Authenticated request via ${identity.method}${identity.subject ? ` (${identity.subject})` : ''}`);

        // Cast: the adapter's duck-typed NodeIncomingMessageLike declares
        // `method?: string`, which node:http's IncomingMessage doesn't satisfy
        // under exactOptionalPropertyTypes.
        await nodeMcpHandler(req as unknown as Parameters<typeof nodeMcpHandler>[0], res);
        return;
      }

      sendJson(res, 404, { error: 'Not found', endpoints: [http.path, '/health'] });
    };

    this.httpServer = createServer((req, res) => {
      handle(req, res).catch((err) => {
        this.logger.error('HTTP request error:', err);
        if (!res.headersSent) {
          sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
        } else {
          res.end();
        }
      });
    });

    await new Promise<void>((resolve) => {
      this.httpServer!.listen(port, host, () => {
        const bound = this.httpServer!.address();
        const shown = bound && typeof bound !== 'string' ? `${bound.address}:${bound.port}` : `${host}:${port}`;
        this.logger.info(`Autotask MCP Server listening on http://${shown}${http.path}`);
        this.logger.info(`Health check available at http://${shown}/health`);
        this.logger.info(
          `Inbound auth: ${
            auth.enabled
              ? [auth.methods.cloudflareAccess && 'Cloudflare Access', auth.methods.bearer && 'bearer token']
                  .filter(Boolean)
                  .join(' + ')
              : 'DISABLED (ALLOW_UNAUTHENTICATED=true)'
          }; allowed hosts: ${http.allowedHosts.length > 0 ? http.allowedHosts.join(', ') : 'any'}; ` +
            `read-only: ${this.readOnly}`
        );
        resolve();
      });
    });
  }

  /**
   * Stop the server gracefully
   */
  async stop(): Promise<void> {
    this.logger.info('Stopping Autotask MCP Server...');
    if (this.httpServer) {
      await new Promise<void>((resolve, reject) => {
        this.httpServer!.close((err) => err ? reject(err) : resolve());
      });
    }
    if (this.mcpHandler) {
      await this.mcpHandler.close();
      this.mcpHandler = undefined;
    }
    if (this.stdioHandle) {
      await this.stdioHandle.close();
      this.stdioHandle = undefined;
    }
    this.logger.info('Autotask MCP Server stopped');
  }

  /**
   * Get server instructions for clients
   */
  private getServerInstructions(): string {
    return `
# Autotask MCP Server

This server provides access to Kaseya Autotask PSA data and operations through the Model Context Protocol.

## Available Resources:
- **autotask://companies/{id}** - Get company details by ID
- **autotask://companies** - List all companies
- **autotask://contacts/{id}** - Get contact details by ID  
- **autotask://contacts** - List all contacts
- **autotask://tickets/{id}** - Get ticket details by ID
- **autotask://tickets** - List all tickets

## Progressive Discovery (Lazy Loading):
When LAZY_LOADING=true, only 3 meta-tools are exposed initially:
- **autotask_list_categories** - List all available tool categories with descriptions and tool counts
- **autotask_list_category_tools** - Get full tool schemas for a specific category
- **autotask_execute_tool** - Execute any tool by name with arguments (used in lazy loading mode)

Use autotask_list_categories to discover available tool categories, then autotask_list_category_tools to get full schemas for a category, then autotask_execute_tool to call the desired tool.

## Available Tools (39 total):
- Companies: search, create, update
- Contacts: search, create
- Tickets: search, get details, create
- Time entries: create
- Projects: search, create
- Resources: search
- Notes: get/search/create for tickets, projects, companies
- Attachments: get/search ticket attachments
- Financial: expense reports, quotes, quote items (CRUD), invoices, contracts
- Sales: opportunities, products, services, service bundles
- Configuration items: search
- Tasks: search, create
- Picklists: list queues, list ticket statuses, list ticket priorities, get field info
- Utility: test connection

## Read-only mode:
When the server runs with READ_ONLY=true (the default), tools that create, update or delete data are not available. If the user asks for a change, tell them the server is read-only.

## Picklist Discovery:
Use autotask_list_queues, autotask_list_ticket_statuses, or autotask_list_ticket_priorities to discover valid IDs before filtering. Use autotask_get_field_info for any entity's field definitions and picklist values.

## ID-to-Name Mapping:
All search and detail tools automatically include human-readable names for company and resource IDs in an _enhanced field on each result.

## Authentication:
This server requires valid Autotask API credentials. Ensure you have:
- AUTOTASK_USERNAME (API user email)
- AUTOTASK_SECRET (API secret key)
- AUTOTASK_INTEGRATION_CODE (integration code)

For more information, visit: https://github.com/jcsdy/autotask-mcp
`.trim();
  }
}