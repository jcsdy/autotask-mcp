// READ_ONLY mode: write tools are hidden from listings and refused when called.

import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { TOOL_DEFINITIONS, isAllowedInReadOnly } from '../src/handlers/tool.definitions';
import { AutotaskService } from '../src/services/autotask.service';
import { loadEnvironmentConfig } from '../src/utils/config';
import { Logger } from '../src/utils/logger';

const logger = new Logger('error');

function handler(readOnly: boolean, lazy = false) {
  const service = new AutotaskService({ name: 'test', version: '0', autotask: {} }, logger);
  return { service, handler: new AutotaskToolHandler(service, logger, lazy, false, readOnly) };
}

function parse(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? '{}');
}

afterEach(() => jest.restoreAllMocks());

describe('READ_ONLY config', () => {
  const saved = process.env.READ_ONLY;
  afterEach(() => {
    if (saved === undefined) delete process.env.READ_ONLY;
    else process.env.READ_ONLY = saved;
  });

  it('defaults to read-only', () => {
    delete process.env.READ_ONLY;
    expect(loadEnvironmentConfig().readOnly).toBe(true);
  });

  it('READ_ONLY=false enables writes', () => {
    process.env.READ_ONLY = 'false';
    expect(loadEnvironmentConfig().readOnly).toBe(false);
  });
});

describe('isAllowedInReadOnly', () => {
  it('allows read tools and the execute meta-tool, not writes', () => {
    expect(isAllowedInReadOnly('autotask_search_tickets')).toBe(true);
    expect(isAllowedInReadOnly('autotask_get_ticket_details')).toBe(true);
    expect(isAllowedInReadOnly('autotask_list_categories')).toBe(true);
    expect(isAllowedInReadOnly('autotask_execute_tool')).toBe(true);
    expect(isAllowedInReadOnly('autotask_create_ticket')).toBe(false);
    expect(isAllowedInReadOnly('autotask_update_ticket')).toBe(false);
    expect(isAllowedInReadOnly('autotask_delete_ticket_charge')).toBe(false);
    expect(isAllowedInReadOnly('autotask_revert_ticket_update')).toBe(false);
    expect(isAllowedInReadOnly('autotask_raw_request')).toBe(false);
  });
});

describe('AutotaskToolHandler in read-only mode', () => {
  it('lists only read-only tools', async () => {
    const tools = await handler(true).handler.listTools();
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.length).toBeLessThan(TOOL_DEFINITIONS.length);
    for (const tool of tools) {
      if (tool.name !== 'autotask_execute_tool') expect(tool.annotations?.readOnlyHint).toBe(true);
    }
    expect(tools.map(t => t.name)).not.toContain('autotask_create_ticket');
  });

  it('lists every tool when writes are enabled', async () => {
    expect(await handler(false).handler.listTools()).toHaveLength(TOOL_DEFINITIONS.length);
  });

  it('refuses a write tool without calling Autotask', async () => {
    const { handler: h } = handler(true);
    const create = jest.spyOn(AutotaskService.prototype, 'createTicket').mockResolvedValue(1 as never);
    const result = await h.callTool('autotask_create_ticket', { companyID: 1, title: 'x' });
    expect(result.isError).toBe(true);
    expect(parse(result).error).toContain('read-only mode');
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a write tool dispatched through autotask_execute_tool', async () => {
    const { handler: h } = handler(true, true);
    const update = jest.spyOn(AutotaskService.prototype, 'updateTicket').mockResolvedValue(undefined);
    const result = await h.callTool('autotask_execute_tool', {
      toolName: 'autotask_update_ticket',
      arguments: { ticketId: 1, status: 5 },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('read-only mode');
    expect(update).not.toHaveBeenCalled();
  });

  it('hides write tools from lazy-loading category listings', async () => {
    const { handler: h } = handler(true, true);
    const result = await h.callTool('autotask_list_category_tools', { category: 'tickets' });
    const names = (parse(result).data as Array<{ name: string }>).map(t => t.name);
    expect(names).toContain('autotask_search_tickets');
    expect(names).not.toContain('autotask_create_ticket');
  });
});
