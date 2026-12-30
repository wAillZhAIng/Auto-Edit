'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CHANNELS,
  createJianyingMcpClient,
  defaultSpawnSpec,
  parseToolResult,
  registerJianyingMcpHandlers,
} = require('../desktop/jianying-mcp.cjs');

const MOCK_MCP_SERVER = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-jianying-mcp', version: '0.9.0' },
        instructions: 'mock instructions',
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          { name: 'get_jianying_installation' },
          { name: 'get_jianying_login_state' },
          { name: 'list_projects' },
          { name: 'create_and_submit_task' },
        ],
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params;
    const body = name === 'list_projects'
      ? { projects: [{ project_id: 'p_1', draft_name: '测试草稿', kind: 'editor' }] }
      : { ok: true, tool: name, echo: args };
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(body) }],
        isError: false,
      },
    }) + '\\n');
  }
});
`;

test('defaultSpawnSpec matches platform rules', () => {
  const win = defaultSpawnSpec('win32');
  assert.equal(win.command, 'cmd.exe');
  assert.ok(win.args.includes('@capcut/jianying-mcp@latest'));
  const mac = defaultSpawnSpec('darwin');
  assert.equal(mac.command, 'npx');
  assert.ok(mac.args.includes('@capcut/jianying-mcp@latest'));
});

test('parseToolResult decodes JSON text and structuredContent', () => {
  const r1 = parseToolResult({ content: [{ type: 'text', text: '{"a":1}' }], isError: false });
  assert.deepEqual(r1.data, { a: 1 });
  assert.equal(r1.isError, false);
  const r2 = parseToolResult({ structuredContent: { status: 'ready' }, isError: false });
  assert.deepEqual(r2.data, { status: 'ready' });
});

test('createJianyingMcpClient performs STDIO handshake, calls tools, and enforces whitelist', async () => {
  const client = createJianyingMcpClient({
    spawnSpec: { command: process.execPath, args: ['-e', MOCK_MCP_SERVER] },
    initTimeoutMs: 5000,
    hostConversationId: 'vf-test-conv',
  });
  try {
    const info = await client.ensureConnected();
    assert.equal(info.serverInfo.name, 'mock-jianying-mcp');
    assert.equal(client.isConnected(), true);

    const tools = await client.listTools();
    assert.equal(tools.length, 4);

    const listRes = await client.callTool('list_projects', { pageSize: 10 }, 5000);
    assert.equal(listRes.isError, false);
    assert.equal(listRes.data.projects[0].project_id, 'p_1');

    await assert.rejects(
      () => client.callTool('unauthorized_tool', {}),
      /不允许调用/
    );
  } finally {
    await client.close();
  }
});

test('registerJianyingMcpHandlers enforces sender origin and injects hostConversationId', async () => {
  const client = createJianyingMcpClient({
    spawnSpec: { command: process.execPath, args: ['-e', MOCK_MCP_SERVER] },
    initTimeoutMs: 5000,
    hostConversationId: 'vf-conv-123',
  });
  const handlers = new Map();
  const fakeIpcMain = {
    handle(channel, fn) { handlers.set(channel, fn); },
  };
  const pageUrl = 'http://127.0.0.1:9999/';
  const mainFrame = { url: pageUrl };
  const webContents = { mainFrame };
  const validEvent = { sender: webContents, senderFrame: mainFrame };
  const badEvent = { sender: {}, senderFrame: { url: 'https://evil.example/' } };

  registerJianyingMcpHandlers(fakeIpcMain, {
    webContents,
    pageUrl,
    client,
    defaultExportDir: '/tmp/exports',
  });

  try {
    const denied = await handlers.get(CHANNELS.connect)(badEvent);
    assert.equal(denied.ok, false);
    assert.equal(denied.error, 'denied');

    const conn = await handlers.get(CHANNELS.connect)(validEvent);
    assert.equal(conn.ok, true);
    assert.equal(conn.toolCount, 4);
    assert.equal(conn.hostConversationId, 'vf-conv-123');

    const callRes = await handlers.get(CHANNELS.callTool)(validEvent, {
      name: 'create_and_submit_task',
      args: { kind: 'editor', requestId: 'req_1', user_request: '测试精修' },
    });
    assert.equal(callRes.ok, true);
    assert.equal(callRes.data.echo.hostConversationId, 'vf-conv-123');
  } finally {
    await client.close();
  }
});
