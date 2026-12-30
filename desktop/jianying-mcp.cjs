'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

const CHANNELS = {
  connect: 'videofusion:jianying:connect',
  callTool: 'videofusion:jianying:call-tool',
  chooseExportDir: 'videofusion:jianying:choose-export-dir',
  disconnect: 'videofusion:jianying:disconnect',
};

const ALLOWED_TOOLS = new Set([
  'get_jianying_installation',
  'get_jianying_login_state',
  'get_jianying_state',
  'list_projects',
  'create_project',
  'open_project',
  'create_and_submit_task',
  'open_and_submit_task',
  'resume_open_and_submit_task',
  'submit_task',
  'get_task',
  'cancel_task',
  'respond_interaction',
  'export_video',
  'find_nodes',
  'preview_video',
  'preview_export_artifact',
  'get_agent_sessions',
  'switch_agent_session',
  'set_assistant',
  'set_editor_window_layout',
  'install_jianying',
  'show_client_install',
  'show_client_update',
  'show_task_interaction',
  'get_deeplink',
]);

const DEFAULT_TIMEOUT_MS = 60000;
const INIT_TIMEOUT_MS = 45000;

function defaultSpawnSpec(platform = process.platform) {
  if (platform === 'win32') {
    return {
      command: 'cmd.exe',
      args: ['/d', '/c', 'npx', '-y', '--registry=https://registry.npmjs.org/', '@capcut/jianying-mcp@latest'],
    };
  }
  return {
    command: 'npx',
    args: ['-y', '--registry=https://registry.npmjs.org/', '@capcut/jianying-mcp@latest'],
  };
}

function parseToolResult(result) {
  if (!result || typeof result !== 'object') {
    return { isError: false, data: result ?? null, text: '' };
  }
  const isError = Boolean(result.isError);
  if (result.structuredContent !== undefined) {
    return {
      isError,
      data: result.structuredContent,
      text: typeof result.structuredContent === 'string'
        ? result.structuredContent
        : JSON.stringify(result.structuredContent),
      raw: result,
    };
  }
  const content = Array.isArray(result.content) ? result.content : [];
  const texts = content
    .filter(item => item && item.type === 'text' && typeof item.text === 'string')
    .map(item => item.text);
  const combined = texts.join('\n').trim();
  let parsed = null;
  if (combined) {
    try {
      parsed = JSON.parse(combined);
    } catch {
      parsed = null;
    }
  }
  return {
    isError,
    data: parsed !== null ? parsed : (combined || result),
    text: combined,
    raw: result,
  };
}

function createJianyingMcpClient(options = {}) {
  const spawnSpec = options.spawnSpec || defaultSpawnSpec();
  const spawnFn = options.spawn || spawn;
  const initTimeoutMs = options.initTimeoutMs || INIT_TIMEOUT_MS;
  const hostConversationId = options.hostConversationId || `videofusion-${randomUUID()}`;

  let child = null;
  let buffer = '';
  let stderrLog = '';
  let nextId = 1;
  let serverInfo = null;
  let instructions = '';
  let connected = false;
  let connectPromise = null;
  const pending = new Map();

  function rejectAllPending(error) {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(error);
      pending.delete(id);
    }
  }

  function handleLine(rawLine) {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id === undefined || msg.id === null) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(msg.id);
    if (msg.error) {
      const errMsg = msg.error.message || JSON.stringify(msg.error);
      entry.reject(new Error(`剪映 MCP 错误 (${msg.error.code ?? 'unknown'}): ${errMsg}`));
    } else {
      entry.resolve(msg.result);
    }
  }

  function sendNotification(method, params) {
    if (!child || !child.stdin || child.stdin.destroyed) return;
    const payload = params === undefined
      ? { jsonrpc: '2.0', method }
      : { jsonrpc: '2.0', method, params };
    child.stdin.write(JSON.stringify(payload) + '\n');
  }

  function sendRequest(method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (!child || !child.stdin || child.stdin.destroyed) {
        reject(new Error('剪映 MCP 进程未连接。'));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`剪映 MCP 调用 ${method} 超时 (${Math.round(timeoutMs / 1000)}s)。`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  async function ensureConnected() {
    if (connected && child && child.exitCode === null) return { serverInfo, instructions, hostConversationId };
    if (connectPromise) return connectPromise;

    connectPromise = (async () => {
      buffer = '';
      stderrLog = '';
      const proc = spawnFn(spawnSpec.command, spawnSpec.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...(options.env || {}) },
      });
      child = proc;

      proc.stdout.on('data', chunk => {
        buffer += chunk.toString('utf8');
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          handleLine(line);
        }
      });

      proc.stderr.on('data', chunk => {
        stderrLog = (stderrLog + chunk.toString('utf8')).slice(-4000);
      });

      proc.on('error', err => {
        connected = false;
        rejectAllPending(new Error(`无法启动剪映 MCP 进程：${err.message}`));
      });

      proc.on('exit', (code, signal) => {
        const wasCurrent = child === proc;
        if (wasCurrent) {
          connected = false;
          child = null;
        }
        const detail = stderrLog.trim() ? `\n${stderrLog.trim().slice(-600)}` : '';
        rejectAllPending(new Error(`剪映 MCP 进程已退出 (code=${code}, signal=${signal})${detail}`));
      });

      const initResult = await sendRequest('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'videofusion-studio', version: '0.1.6' },
      }, initTimeoutMs);

      serverInfo = initResult?.serverInfo || { name: 'jianying-mcp', version: 'unknown' };
      instructions = typeof initResult?.instructions === 'string' ? initResult.instructions : '';
      sendNotification('notifications/initialized');
      connected = true;
      return { serverInfo, instructions, hostConversationId };
    })();

    try {
      return await connectPromise;
    } catch (err) {
      await close();
      throw err;
    } finally {
      connectPromise = null;
    }
  }

  async function listTools() {
    await ensureConnected();
    const res = await sendRequest('tools/list', {}, 20000);
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async function callTool(name, args = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (typeof name !== 'string' || !ALLOWED_TOOLS.has(name)) {
      throw new Error(`不允许调用的剪映 MCP 工具：${String(name)}`);
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new Error('工具参数必须是 JSON 对象。');
    }
    await ensureConnected();
    const safeTimeout = Math.max(5000, Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 180000));
    const result = await sendRequest('tools/call', { name, arguments: args }, safeTimeout);
    return parseToolResult(result);
  }

  async function close() {
    connected = false;
    const proc = child;
    child = null;
    rejectAllPending(new Error('剪映 MCP 连接已关闭。'));
    if (proc && proc.exitCode === null) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
      if (process.platform === 'win32' && proc.pid) {
        try {
          spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } catch {
          try { proc.kill(); } catch { /* ignore */ }
        }
      } else {
        try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      }
    }
  }

  return {
    ensureConnected,
    listTools,
    callTool,
    close,
    getHostConversationId: () => hostConversationId,
    isConnected: () => connected && Boolean(child && child.exitCode === null),
  };
}

function registerJianyingMcpHandlers(ipcMain, { webContents, pageUrl, client, dialog, getWindow, defaultExportDir }) {
  const isAllowed = event => event.sender === webContents &&
    event.senderFrame === webContents.mainFrame &&
    event.senderFrame?.url === pageUrl;

  ipcMain.handle(CHANNELS.connect, async event => {
    if (!isAllowed(event)) return { ok: false, error: 'denied' };
    try {
      const info = await client.ensureConnected();
      const tools = await client.listTools();
      let installation = null;
      let loginState = null;
      try {
        installation = await client.callTool('get_jianying_installation', {}, 15000);
      } catch (err) {
        installation = { isError: true, text: err.message };
      }
      try {
        loginState = await client.callTool('get_jianying_login_state', {}, 15000);
      } catch (err) {
        loginState = { isError: true, text: err.message };
      }
      return {
        ok: true,
        serverInfo: info.serverInfo,
        hostConversationId: info.hostConversationId,
        toolCount: tools.length,
        toolNames: tools.map(t => t.name),
        installation: installation?.data ?? null,
        loginState: loginState?.data ?? null,
        defaultExportDir: defaultExportDir || path.join(os.homedir(), 'Downloads'),
      };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle(CHANNELS.callTool, async (event, payload) => {
    if (!isAllowed(event)) return { ok: false, error: 'denied' };
    if (!payload || typeof payload !== 'object') return { ok: false, error: '无效的调用参数。' };
    const { name, args = {}, timeoutMs } = payload;
    try {
      const finalArgs = { ...args };
      if ((name === 'create_and_submit_task' || name === 'open_and_submit_task') && !finalArgs.hostConversationId) {
        finalArgs.hostConversationId = client.getHostConversationId();
      }
      const result = await client.callTool(name, finalArgs, timeoutMs);
      return { ok: true, ...result };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  ipcMain.handle(CHANNELS.chooseExportDir, async event => {
    if (!isAllowed(event)) return { ok: false, error: 'denied' };
    if (!dialog) return { ok: false, error: '当前环境不支持选择文件夹。' };
    const parent = typeof getWindow === 'function' ? getWindow() : undefined;
    const res = await dialog.showOpenDialog(parent, {
      title: '选择剪映成片导出目录',
      defaultPath: defaultExportDir || path.join(os.homedir(), 'Downloads'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths?.length) return { ok: true, canceled: true, directory: '' };
    return { ok: true, canceled: false, directory: res.filePaths[0] };
  });

  ipcMain.handle(CHANNELS.disconnect, async event => {
    if (!isAllowed(event)) return { ok: false, error: 'denied' };
    await client.close();
    return { ok: true };
  });
}

module.exports = {
  ALLOWED_TOOLS,
  CHANNELS,
  createJianyingMcpClient,
  defaultSpawnSpec,
  parseToolResult,
  registerJianyingMcpHandlers,
};
