'use strict';

(() => {
  const desktopJy = window.VideoFusionDesktop?.jianying || null;
  const DEFAULT_AUTO_PROMPT =
    '基于上传的全部原始素材直接智能剪辑成片：自动挑选精彩画面并合理编排镜头节奏，' +
    '添加流畅转场、匹配清晰字幕与贴合氛围的背景音乐，并进行智能调色与画质优化，输出高质量成片。';

  const jy = {
    connected: false,
    connecting: false,
    serverInfo: null,
    projects: [],
    selectedMediaIds: new Set(),
    selectedJobIds: new Set(),
    activeTask: null,
    pollTimer: null,
    lastExportedPath: '',
    queueConfig: {
      auto_enqueue_on_sync: true,
      auto_start_on_sync: true,
      skip_llm_on_sync: true,
      auto_mark_feishu: true,
      auto_declip_with_agy: true,
      declip_min_severity: 'high',
      kind: 'editor',
      resolution: '1080P',
      format: 'MP4',
      export_dir: '',
      default_prompt: DEFAULT_AUTO_PROMPT,
    },
    queueItems: [],
    queueRunning: false,
    queuePaused: false,
    queueWaitingInteraction: false,
    activeQueueItemId: null,
    currentStage: 0, // 0..5
    interactionResolver: null,
  };

  function el(id) {
    return document.getElementById(id);
  }

  function genRequestId(prefix = 'vf') {
    const rand = Math.random().toString(36).slice(2, 10);
    return `${prefix}_${Date.now()}_${rand}`;
  }

  function showJyToast(msg) {
    if (typeof toast === 'function') toast(msg);
  }

  function switchToTab(tabName) {
    for (const option of document.querySelectorAll('.tab')) {
      const isTarget = option.dataset.tab === tabName;
      option.classList.toggle('active', isTarget);
      option.setAttribute('aria-pressed', String(isTarget));
    }
    for (const name of ['media', 'ai', 'jianying']) {
      el(name + '-page')?.classList.toggle('hidden', name !== tabName);
    }
    if (tabName === 'jianying') {
      refreshAssetPickers();
      renderQueue();
    }
  }

  function showBanner(kind, htmlText, buttons = []) {
    const banner = el('jy-global-banner');
    const textEl = el('jy-global-banner-text');
    const actEl = el('jy-global-banner-actions');
    if (!banner || !textEl || !actEl) return;
    banner.className = `jy-global-banner ${kind}`;
    textEl.textContent = htmlText;
    actEl.replaceChildren();
    for (const b of buttons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = b.className || 'button subtle compact';
      btn.textContent = b.label;
      btn.addEventListener('click', b.onClick);
      actEl.append(btn);
    }
  }

  function hideBanner() {
    el('jy-global-banner')?.classList.add('hidden');
  }

  function setStatus(badgeText, badgeKind, detailText, detailClass = '') {
    const badge = el('jy-status-badge');
    const detail = el('jy-status-detail');
    if (badge) {
      badge.textContent = `剪映专业版 · ${badgeText}`;
    }
    if (detail) {
      detail.textContent = detailText;
      detail.className = `jy-status-text${detailClass ? ' ' + detailClass : ''}`;
    }
  }

  function updateExportButtonState() {
    const btn = el('jy-export-btn');
    if (!btn) return;
    const targetProject = el('jy-target-project')?.value || '';
    const hasTarget = Boolean(
      jy.connected && (
        jy.activeTask?.projectId ||
        jy.activeTask?.taskId ||
        jy.activeTask?.workspaceId ||
        targetProject
      )
    );
    btn.disabled = !hasTarget;
  }

  function updateSelectedCount() {
    const total = jy.selectedMediaIds.size + jy.selectedJobIds.size;
    const countEl = el('jy-selected-count');
    if (countEl) countEl.textContent = `已选 ${total} / 10`;
  }

  function refreshAssetPickers() {
    const container = el('jy-asset-picker');
    if (!container) return;
    const mediaList = (typeof state !== 'undefined' && Array.isArray(state.media)) ? state.media : [];
    const completedJobs = typeof resultsById !== 'undefined' ? Array.from(resultsById.values()) : [];

    const validMedia = new Set(mediaList.map(m => m.id));
    for (const id of Array.from(jy.selectedMediaIds)) {
      if (!validMedia.has(id)) jy.selectedMediaIds.delete(id);
    }
    const validJobs = new Set(completedJobs.map(j => j.id));
    for (const id of Array.from(jy.selectedJobIds)) {
      if (!validJobs.has(id)) jy.selectedJobIds.delete(id);
    }

    container.replaceChildren();
    if (!mediaList.length && !completedJobs.length) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.style.margin = '4px 0';
      empty.textContent = '暂无可用素材或成片，请先在“素材”页导入文件或一键同步飞书。';
      container.append(empty);
      updateSelectedCount();
      return;
    }

    const addOption = (id, name, tag, isJob) => {
      const label = document.createElement('label');
      label.className = 'jy-asset-option';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      const setRef = isJob ? jy.selectedJobIds : jy.selectedMediaIds;
      cb.checked = setRef.has(id);
      cb.addEventListener('change', () => {
        if (cb.checked) {
          if (jy.selectedMediaIds.size + jy.selectedJobIds.size >= 10) {
            cb.checked = false;
            showJyToast('单条手动提交最多选 10 个素材（批量队列支持自动分批）');
            return;
          }
          setRef.add(id);
        } else {
          setRef.delete(id);
        }
        updateSelectedCount();
      });
      const span = document.createElement('span');
      span.textContent = name;
      span.title = name;
      const meta = document.createElement('small');
      meta.textContent = tag;
      label.append(cb, span, meta);
      container.append(label);
    };

    for (const job of completedJobs) {
      addOption(job.id, job.output_filename || '混剪成片.mp4', '成片', true);
    }
    for (const m of mediaList) {
      const labelMap = { video: '视频', image: '图片', audio: '音频' };
      addOption(m.id, m.name, labelMap[m.type] || '素材', false);
    }
    updateSelectedCount();
  }

  // ==================== Queue Persistence & Config ====================

  function applyConfigToUi() {
    const c = jy.queueConfig;
    if (el('jy-cfg-auto-declip')) el('jy-cfg-auto-declip').checked = c.auto_declip_with_agy !== false;
    if (el('jy-cfg-skip-llm')) el('jy-cfg-skip-llm').checked = Boolean(c.skip_llm_on_sync);
    if (el('jy-cfg-auto-enqueue')) el('jy-cfg-auto-enqueue').checked = Boolean(c.auto_enqueue_on_sync);
    if (el('jy-cfg-auto-start')) el('jy-cfg-auto-start').checked = Boolean(c.auto_start_on_sync);
    if (el('jy-cfg-auto-mark')) el('jy-cfg-auto-mark').checked = Boolean(c.auto_mark_feishu);
    if (el('jy-cfg-default-prompt')) el('jy-cfg-default-prompt').value = c.default_prompt || DEFAULT_AUTO_PROMPT;
    if (el('jy-export-resolution') && c.resolution) el('jy-export-resolution').value = c.resolution;
    if (el('jy-export-format') && c.format) el('jy-export-format').value = c.format;
    if (el('jy-export-dir') && c.export_dir) el('jy-export-dir').value = c.export_dir;
  }

  function readConfigFromUi() {
    jy.queueConfig = {
      ...jy.queueConfig,
      auto_declip_with_agy: el('jy-cfg-auto-declip') ? Boolean(el('jy-cfg-auto-declip').checked) : true,
      skip_llm_on_sync: Boolean(el('jy-cfg-skip-llm')?.checked),
      auto_enqueue_on_sync: Boolean(el('jy-cfg-auto-enqueue')?.checked),
      auto_start_on_sync: Boolean(el('jy-cfg-auto-start')?.checked),
      auto_mark_feishu: Boolean(el('jy-cfg-auto-mark')?.checked),
      default_prompt: (el('jy-cfg-default-prompt')?.value || '').trim() || DEFAULT_AUTO_PROMPT,
      resolution: el('jy-export-resolution')?.value || '1080P',
      format: el('jy-export-format')?.value || 'MP4',
      export_dir: (el('jy-export-dir')?.value || '').trim(),
    };
    return jy.queueConfig;
  }

  async function loadQueueFromServer() {
    try {
      const data = await request('/api/jianying/queue');
      if (data?.config && typeof data.config === 'object') {
        jy.queueConfig = { ...jy.queueConfig, ...data.config };
      }
      if (Array.isArray(data?.items)) {
        // 软件重启后，之前中断在 running/waiting 的条目恢复为 queued 方便断点续跑
        jy.queueItems = data.items.map(it => (
          ['running', 'waiting'].includes(it.status)
            ? { ...it, status: 'queued', note: '上次运行中断，等待重新启动队列继续执行' }
            : it
        ));
      }
      applyConfigToUi();
      renderQueue();
    } catch {
      applyConfigToUi();
    }
  }

  async function persistQueue() {
    try {
      await post('/api/jianying/queue', {
        config: jy.queueConfig,
        items: jy.queueItems,
      });
    } catch {
      // ignore background save failure
    }
  }

  function renderPipeline() {
    const wrap = el('jy-queue-pipeline');
    if (!wrap) return;
    for (const node of wrap.querySelectorAll('.jy-stage')) {
      const n = Number(node.dataset.stage || 0);
      node.classList.remove('done', 'active', 'wait');
      if (jy.currentStage > 0) {
        if (n < jy.currentStage) node.classList.add('done');
        else if (n === jy.currentStage) node.classList.add(jy.queueWaitingInteraction ? 'wait' : 'active');
      }
    }
  }

  function renderQueue() {
    renderPipeline();
    const list = el('jy-queue-list');
    const badge = el('jy-queue-badge');
    const startBtn = el('jy-queue-start-btn');
    const pauseBtn = el('jy-queue-pause-btn');

    const total = jy.queueItems.length;
    const done = jy.queueItems.filter(i => i.status === 'done').length;
    const queued = jy.queueItems.filter(i => i.status === 'queued').length;

    if (badge) {
      if (jy.queueWaitingInteraction) {
        badge.className = 'badge pending';
        badge.textContent = `等待确认 · ${done}/${total}`;
      } else if (jy.queueRunning) {
        badge.className = 'badge pending';
        badge.textContent = `串行生产中 · ${done}/${total}`;
      } else if (jy.queuePaused && queued > 0) {
        badge.className = 'badge edited';
        badge.textContent = `已暂停 · 待跑 ${queued} 条`;
      } else {
        badge.className = 'badge edited';
        badge.textContent = total ? `已完成 ${done}/${total}` : '空闲 · 0 条';
      }
    }

    if (startBtn && pauseBtn) {
      startBtn.classList.toggle('hidden', jy.queueRunning && !jy.queuePaused);
      pauseBtn.classList.toggle('hidden', !jy.queueRunning || jy.queuePaused);
      startBtn.textContent = jy.queuePaused ? '▶ 恢复队列' : '▶ 启动队列';
    }

    if (!list) return;
    list.replaceChildren();
    if (!jy.queueItems.length) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.style.margin = '4px 0';
      p.textContent = '队列为空。点击顶部「⟳ 一键同步」或「＋ 导入全部待剪辑」即可批量自动成片。';
      list.append(p);
      return;
    }

    const statusLabel = {
      queued: ['排队中', 'edited'],
      running: ['执行中', 'pending'],
      waiting: ['待确认', 'pending'],
      done: ['已完成', 'pending'],
      failed: ['失败', 'edited'],
    };

    for (const item of jy.queueItems) {
      const card = document.createElement('div');
      card.className = `jy-queue-item ${item.status === 'running' ? 'running' : item.status === 'waiting' ? 'waiting' : item.status === 'failed' ? 'failed' : ''}`;

      const top = document.createElement('div');
      top.className = 'jy-row-between';
      const titleWrap = document.createElement('div');
      titleWrap.className = 'inline-action-row';
      const title = document.createElement('strong');
      title.style.fontSize = '12px';
      title.textContent = item.name;
      const [stText, stKind] = statusLabel[item.status] || [item.status, 'edited'];
      const stBadge = document.createElement('span');
      stBadge.className = `badge ${stKind}`;
      stBadge.textContent = stText;
      titleWrap.append(title, stBadge);
      if (item.feishu_marked) {
        const fb = document.createElement('span');
        fb.className = 'badge pending';
        fb.textContent = '飞书已回写';
        titleWrap.append(fb);
      }
      const meta = document.createElement('small');
      meta.textContent = `${(item.media_ids || []).length} 素材`;
      top.append(titleWrap, meta);

      const note = document.createElement('p');
      note.className = `jy-status-text${item.status === 'failed' ? ' err' : item.status === 'done' ? ' ok' : ''}`;
      note.textContent = item.note || (item.status === 'queued' ? '等待串行执行…' : '');

      const actions = document.createElement('div');
      actions.className = 'inline-action-row';
      if (item.status === 'done' && item.imported_media_id) {
        const playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'button primary compact';
        playBtn.textContent = '▷ 播放成片';
        playBtn.addEventListener('click', () => {
          if (typeof playMedia === 'function') {
            playMedia({
              type: 'video',
              name: item.exported_name || item.name,
              url: `/api/media/${encodeURIComponent(item.imported_media_id)}/stream`,
            });
          }
        });
        actions.append(playBtn);
      }
      if (item.status === 'failed') {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'button subtle compact';
        retryBtn.textContent = '重试';
        retryBtn.addEventListener('click', () => {
          item.status = 'queued';
          item.note = '已重新加入队列';
          void persistQueue();
          renderQueue();
          if (!jy.queueRunning) void startQueueRunner();
        });
        actions.append(retryBtn);
      }
      if (item.status === 'queued') {
        const upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'button subtle compact';
        upBtn.textContent = '置顶';
        upBtn.addEventListener('click', () => {
          const idx = jy.queueItems.indexOf(item);
          if (idx > 0) {
            jy.queueItems.splice(idx, 1);
            const firstQueued = jy.queueItems.findIndex(x => x.status === 'queued');
            jy.queueItems.splice(firstQueued === -1 ? 0 : firstQueued, 0, item);
            void persistQueue();
            renderQueue();
          }
        });
        actions.append(upBtn);
      }
      if (item.status !== 'running' && item.status !== 'waiting') {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'button danger compact';
        delBtn.textContent = '移出';
        delBtn.addEventListener('click', () => {
          jy.queueItems = jy.queueItems.filter(x => x.id !== item.id);
          void persistQueue();
          renderQueue();
        });
        actions.append(delBtn);
      }

      card.append(top, note);
      if (actions.childNodes.length) card.append(actions);
      list.append(card);
    }
  }

  function enqueueFolders(folders) {
    const existingFolderIds = new Set(
      jy.queueItems
        .filter(it => ['queued', 'running', 'waiting'].includes(it.status))
        .map(it => it.folder_id)
    );
    let added = 0;
    for (const folder of folders) {
      if (!folder?.id || existingFolderIds.has(folder.id)) continue;
      const mediaIds = Array.isArray(folder.media_ids) ? folder.media_ids.filter(Boolean) : [];
      if (!mediaIds.length) continue;
      const refImgIds = Array.isArray(folder.reference_image_ids) ? folder.reference_image_ids.filter(Boolean) : [];
      jy.queueItems.push({
        id: genRequestId('q'),
        folder_id: folder.id,
        feishu_record_id: folder.feishu_record_id || '',
        name: folder.name || '飞书剪映任务',
        prompt: (folder.prompt || '').trim() || jy.queueConfig.default_prompt || DEFAULT_AUTO_PROMPT,
        media_ids: mediaIds,
        reference_image_ids: refImgIds,
        declip_summary: '',
        status: 'queued',
        stage: 0,
        note: refImgIds.length
          ? `排队中（已关联 ${refImgIds.length} 张参考图，将先用本机 Antigravity 自动去穿模再送剪映）`
          : (mediaIds.length > 10 ? `排队中（${mediaIds.length} 个素材将自动分批导入同一工程）` : '排队中，等待剪映自动成片'),
        project_id: '',
        task_id: '',
        exported_path: '',
        exported_name: '',
        imported_media_id: '',
        feishu_marked: false,
      });
      existingFolderIds.add(folder.id);
      added++;
    }
    if (added > 0) {
      void persistQueue();
      renderQueue();
    }
    return added;
  }

  function importAllPendingFolders() {
    const folders = (typeof state !== 'undefined' && Array.isArray(state.taskFolders)) ? state.taskFolders : [];
    const pending = folders.filter(f => !f.feishu_edited && (f.media_ids || []).length > 0);
    const added = enqueueFolders(pending);
    if (added > 0) showJyToast(`已将 ${added} 个待剪辑任务加入剪映队列`);
    else showJyToast('没有新的待剪辑任务可加入（可能已在队列中或缺少素材）');
    return added;
  }

  async function onFeishuSyncCompleted(syncedFolderIds = []) {
    readConfigFromUi();
    if (!jy.queueConfig.auto_enqueue_on_sync) return;
    const folders = (typeof state !== 'undefined' && Array.isArray(state.taskFolders)) ? state.taskFolders : [];
    const idSet = new Set(Array.isArray(syncedFolderIds) ? syncedFolderIds : []);
    const candidates = idSet.size
      ? folders.filter(f => idSet.has(f.id) && !f.feishu_edited)
      : folders.filter(f => f.feishu_record_id && !f.feishu_edited);
    const added = enqueueFolders(candidates);
    if (added > 0) {
      showJyToast(`飞书同步完成：已自动将 ${added} 条任务加入剪映队列`);
      if (jy.queueConfig.auto_start_on_sync) {
        switchToTab('jianying');
        void startQueueRunner();
      }
    }
  }

  function extractProjectId(data, fallback = '') {
    if (!data || typeof data !== 'object') return fallback;
    return data.projectId || data.project_id ||
      data.targetProjectId || data.target_project_id ||
      data.resumeAction?.arguments?.projectId ||
      data.blockedRequest?.arguments?.projectId ||
      data.project?.projectId || data.project?.project_id || fallback;
  }

  function extractSwitchAction(data, fallbackProjectId = '') {
    if (!data || typeof data !== 'object') return null;
    const ra = data.resumeAction || data.nextAction;
    if (ra && typeof ra.tool === 'string' && ra.arguments && typeof ra.arguments === 'object') {
      return { tool: ra.tool, args: { ...ra.arguments } };
    }
    const targetPid = extractProjectId(data, fallbackProjectId);
    const fromPid = data.switchFromProjectId || data.currentProjectId || data.current_project_id || '';
    const pageToken = data.switchFromPageToken || '';
    if (targetPid && fromPid) {
      return {
        tool: 'open_project',
        args: { kind: 'editor', projectId: targetPid, confirmed: true, switchFromProjectId: fromPid },
      };
    }
    if (targetPid && pageToken) {
      return {
        tool: 'open_project',
        args: { kind: 'editor', projectId: targetPid, confirmed: true, switchFromPageToken: pageToken },
      };
    }
    return null;
  }

  async function waitEditorReady(targetProjectId = '', maxMs = 15000) {
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      const stRes = await desktopJy.callTool('get_jianying_state', { kind: 'editor' }, 15000).catch(() => null);
      const st = stRes?.data || {};
      const curPid = st.projectId || st.project_id || st.currentProjectId || st.project?.projectId || '';
      if ((st.ready || st.agentReady || st.agentSessionReady) && (!targetProjectId || !curPid || curPid === targetProjectId)) {
        return st;
      }
      await new Promise(r => setTimeout(r, 1200));
    }
    return null;
  }

  async function forceOpenEditorProject(targetProjectId, onProgress, initialSwitchData = null) {
    if (!targetProjectId && !initialSwitchData) return false;
    let switchData = initialSwitchData;

    if (!switchData && targetProjectId) {
      onProgress?.('正在自动打开目标剪映工程…');
      const openRes = await desktopJy.callTool('open_project', { kind: 'editor', projectId: targetProjectId }, 30000);
      if (openRes?.ok && !openRes.isError) {
        const od = openRes.data || {};
        if (od.code !== 'project_switch_required' && od.code !== 'tool_page_switch_required') {
          await waitEditorReady(targetProjectId, 10000);
          return true;
        }
        switchData = od;
      } else {
        switchData = openRes?.data || null;
      }
    }

    if (switchData) {
      let currentSwitchData = switchData;
      for (let swTry = 0; swTry < 2; swTry++) {
        let action = extractSwitchAction(currentSwitchData, targetProjectId);
        if (!action && targetProjectId) {
          const curState = await desktopJy.callTool('get_jianying_state', { kind: 'editor' }, 15000).catch(() => null);
          const curPid = extractProjectId(curState?.data, '');
          if (curPid && curPid !== targetProjectId) {
            action = {
              tool: 'open_project',
              args: { kind: 'editor', projectId: targetProjectId, confirmed: true, switchFromProjectId: curPid },
            };
          }
        }
        if (!action) break;
        onProgress?.('正在自动确认切换剪映工程（保存旧草稿并打开目标草稿）…');
        const swRes = await desktopJy.callTool(action.tool, action.args, 45000);
        const swData = swRes?.data || {};
        if (swRes?.ok && !swRes.isError && swData.code !== 'project_switch_source_changed') {
          const pidAfter = extractProjectId(swData, targetProjectId || action.args.projectId || '');
          await waitEditorReady(pidAfter, 15000);
          return true;
        }
        if (swData.code === 'project_switch_source_changed' && targetProjectId && swTry === 0) {
          onProgress?.('剪映当前草稿已变化，正在重新获取最新切换信息并重试…');
          const reOpen = await desktopJy.callTool('open_project', { kind: 'editor', projectId: targetProjectId }, 30000);
          currentSwitchData = reOpen?.data || {};
          if (reOpen?.ok && !reOpen.isError && currentSwitchData.code !== 'project_switch_required' && currentSwitchData.code !== 'tool_page_switch_required') {
            await waitEditorReady(targetProjectId, 10000);
            return true;
          }
          continue;
        }
        throw new Error(`自动切换剪映工程失败：${swRes?.error || swRes?.text || '未知错误'}`);
      }
    }
    return false;
  }

  async function submitEditorTaskWithAutoSwitch(toolName, args, onProgress) {
    let res = await desktopJy.callTool(toolName, args, 90000);
    if (!res?.ok) throw new Error(res?.error || '提交剪映任务失败');
    let data = res.data || {};
    let projectId = extractProjectId(data, args.projectId || '');

    for (let retry = 0; retry < 2; retry++) {
      const code = String(data?.code || '');
      const status = String(data?.status || '').toLowerCase();
      if (code === 'project_switch_required' || code === 'tool_page_switch_required') {
        await forceOpenEditorProject(projectId, onProgress, data);
        const blocked = data.blockedRequest;
        if (blocked && typeof blocked.tool === 'string' && blocked.arguments && typeof blocked.arguments === 'object') {
          onProgress?.('工程已自动切换，正在继续提交原剪辑任务…');
          res = await desktopJy.callTool(blocked.tool, blocked.arguments, 90000);
        } else {
          const nextArgs = {
            kind: 'editor',
            projectId: projectId || extractProjectId(data, ''),
            requestId: args.requestId || genRequestId('swjy'),
            user_request: args.user_request,
          };
          if (args.hostConversationId) {
            nextArgs.hostConversationId = args.hostConversationId;
          }
          if (Array.isArray(args.attachments) && args.attachments.length) {
            nextArgs.attachments = args.attachments;
          }
          onProgress?.('工程已自动切换，正在向目标工程提交剪辑任务…');
          res = await desktopJy.callTool('open_and_submit_task', nextArgs, 90000);
        }
        if (!res?.ok) throw new Error(res?.error || '切换工程后提交剪映任务失败');
        data = res.data || {};
        projectId = extractProjectId(data, projectId);
        continue;
      }
      if (status === 'not_submitted' || res.isError) {
        throw new Error(data?.error || data?.message || res.text || '剪映未受理该任务（not_submitted）');
      }
      break;
    }

    const finalStatus = String(data?.status || '').toLowerCase();
    const taskId = data?.taskId || data?.task_id || '';
    if (finalStatus === 'not_submitted' || data?.code === 'project_switch_required' || data?.code === 'tool_page_switch_required') {
      throw new Error(data?.error || data?.message || '剪映仍需确认切换工程，任务未提交');
    }
    return { data, projectId, taskId };
  }

  // ==================== Serial 5-Stage Batch Runner ====================

  async function runSingleQueueItem(item) {
    const cfg = readConfigFromUi();
    jy.activeQueueItemId = item.id;
    item.status = 'running';
    // 每条批量队列任务使用独立的 hostConversationId，避免第 2 条起触发「目标工程与本对话原绑定不一致」
    if (!item.host_conversation_id) {
      item.host_conversation_id = `vf-item-${item.id}`;
    }
    const itemConvId = item.host_conversation_id;

    // Stage 1: Optional Antigravity automatic declipping + Prepare attachments (chunked by <= 10)
    jy.currentStage = 1;
    item.stage = 1;
    let workingMediaIds = [...(item.media_ids || [])];
    const refImgIds = Array.isArray(item.reference_image_ids) ? item.reference_image_ids.filter(Boolean) : [];
    if (cfg.auto_declip_with_agy && refImgIds.length > 0) {
      item.note = `阶段 1/5：正在调用本机 Antigravity 对照 ${refImgIds.length} 张参考图识别并切除穿模…`;
      renderQueue();
      await persistQueue();
      const declipRes = await post('/api/jianying/declip-folder', {
        media_ids: workingMediaIds,
        reference_image_ids: refImgIds,
        antigravity_path: (typeof state !== 'undefined' ? state.ai?.antigravity_path : '') || '',
        agent_model: (typeof state !== 'undefined' ? state.ai?.agent_model : '') || '',
        min_severity: cfg.declip_min_severity || 'high',
      });
      if (declipRes.aborted) {
        throw new Error(declipRes.abort_reason || '检测到整片大面积穿模，已中止避免浪费积分');
      }
      if (Array.isArray(declipRes.cleaned_media_ids) && declipRes.cleaned_media_ids.length) {
        workingMediaIds = declipRes.cleaned_media_ids;
      }
      if (declipRes.total_removed_segments > 0) {
        item.declip_summary = `已自动切除 ${declipRes.total_removed_segments} 处穿模（共 ${declipRes.total_removed_seconds}s）`;
        item.note = `阶段 1/5：${item.declip_summary}，正在准备素材送入剪映…`;
      } else {
        item.declip_summary = 'Antigravity 质检通过（未发现明显穿模）';
        item.note = `阶段 1/5：${item.declip_summary}，正在准备素材送入剪映…`;
      }
      renderQueue();
      await persistQueue();
    } else {
      item.note = `阶段 1/5：正在准备 ${workingMediaIds.length} 个本地素材路径…`;
      renderQueue();
      await persistQueue();
    }

    const chunks = [];
    for (let i = 0; i < workingMediaIds.length; i += 10) {
      chunks.push(workingMediaIds.slice(i, i + 10));
    }
    const preparedBatches = [];
    for (const chunk of chunks) {
      const prepared = await post('/api/jianying/prepare-attachments', { media_ids: chunk, job_ids: [] });
      preparedBatches.push(prepared.attachments || []);
    }

    // Stage 2: Submit to Jianying MCP (multi-track editor direct auto-edit)
    jy.currentStage = 2;
    item.stage = 2;
    item.note = '阶段 2/5：正在创建剪映多轨工程并提交自动成片任务…';
    renderQueue();
    await persistQueue();

    let projectId = item.project_id || '';
    let taskId = '';
    let lastData = null;

    if (preparedBatches.length === 1) {
      const reqId = genRequestId('qjy');
      const submitted = await submitEditorTaskWithAutoSwitch('create_and_submit_task', {
        kind: 'editor',
        hostConversationId: itemConvId,
        requestId: reqId,
        name: item.name.slice(0, 100),
        user_request: item.prompt,
        attachments: preparedBatches[0],
      }, msg => {
        item.note = `阶段 2/5：${msg}`;
        renderQueue();
      });
      lastData = submitted.data;
      projectId = submitted.projectId || projectId;
      taskId = submitted.taskId || '';
    } else {
      // >10 attachments: per official routing-and-recipes.md, serially import batches <=10 then run edit
      for (let b = 0; b < preparedBatches.length; b++) {
        item.note = `阶段 2/5：正在分批导入素材 (${b + 1}/${preparedBatches.length})…`;
        renderQueue();
        const batchReq = genRequestId(`imp${b}`);
        const tool = b === 0 ? 'create_and_submit_task' : 'open_and_submit_task';
        const args = {
          kind: 'editor',
          hostConversationId: itemConvId,
          requestId: batchReq,
          user_request: `仅接收并导入本批素材（第 ${b + 1}/${preparedBatches.length} 批），核对可用性，暂不提前剪辑。`,
          attachments: preparedBatches[b],
        };
        if (b === 0) args.name = item.name.slice(0, 100);
        else args.projectId = projectId;
        const subBatch = await submitEditorTaskWithAutoSwitch(tool, args, msg => {
          item.note = `阶段 2/5：${msg}`;
          renderQueue();
        });
        projectId = subBatch.projectId || projectId;
        if (subBatch.taskId) await waitForJianyingTask(item, 'editor', subBatch.taskId, subBatch.data);
      }
      const subFinal = await submitEditorTaskWithAutoSwitch('open_and_submit_task', {
        kind: 'editor',
        hostConversationId: itemConvId,
        projectId,
        requestId: genRequestId('edit'),
        user_request: item.prompt,
        attachments: [],
      }, msg => {
        item.note = `阶段 2/5：${msg}`;
        renderQueue();
      });
      lastData = subFinal.data;
      projectId = subFinal.projectId || projectId;
      taskId = subFinal.taskId || '';
    }

    if (!taskId && !['completed', 'done', 'succeeded'].includes(String(lastData?.status || '').toLowerCase())) {
      throw new Error(lastData?.error || lastData?.message || '剪映未返回有效 taskId，任务未启动');
    }

    item.project_id = projectId;
    item.task_id = taskId;
    jy.activeTask = {
      kind: 'editor',
      taskId,
      projectId,
      workspaceId: '',
      resumeToken: '',
      requestId: genRequestId('trk'),
      syncToken: '',
      cursor: undefined,
      status: lastData?.status || 'running',
    };
    updateTaskCard(lastData, false);

    // Stage 3: Poll get_task until completed (auto-suspend on interaction card)
    jy.currentStage = 3;
    item.stage = 3;
    item.note = '阶段 3/5：剪映内置剪辑 Agent 正在自动剪辑成片…';
    renderQueue();
    await persistQueue();

    const finalTaskData = taskId ? await waitForJianyingTask(item, 'editor', taskId, lastData) : lastData;
    projectId = finalTaskData?.projectId || finalTaskData?.project_id || item.project_id;
    item.project_id = projectId;

    // Stage 4: Auto export 1080P MP4 via export_video
    jy.currentStage = 4;
    item.stage = 4;
    item.note = `阶段 4/5：正在导出 ${cfg.resolution || '1080P'} ${cfg.format || 'MP4'} 成片…`;
    renderQueue();
    await persistQueue();

    if (!projectId) {
      throw new Error('剪映未返回 projectId，无法自动触发导出。');
    }
    const expArgs = {
      projectId,
      requestId: genRequestId('qexp'),
      confirmed: true,
      resolution: cfg.resolution || '1080P',
      format: cfg.format || 'MP4',
      title: item.name.slice(0, 120),
    };
    if (cfg.export_dir) expArgs.directory = cfg.export_dir;

    const exportedPath = await exportAndPoll(expArgs, msg => {
      item.note = `阶段 4/5：${msg}`;
      renderQueue();
    });
    item.exported_path = exportedPath;

    // Stage 5: Import exported MP4 to VideoFusion media library & mark Feishu edited
    jy.currentStage = 5;
    item.stage = 5;
    item.note = '阶段 5/5：正在入库成片并回写飞书状态…';
    renderQueue();
    await persistQueue();

    if (exportedPath) {
      try {
        const imported = await post('/api/jianying/import-file', { path: exportedPath });
        item.imported_media_id = imported.id;
        item.exported_name = imported.name;
        if (typeof state !== 'undefined' && Array.isArray(state.media)) {
          state.media.push(imported);
          if (typeof renderMedia === 'function') renderMedia();
        }
        if (typeof playMedia === 'function') {
          playMedia({
            type: imported.type || 'video',
            name: imported.name,
            url: `/api/media/${encodeURIComponent(imported.id)}/stream`,
          });
        }
      } catch {
        // Export succeeded even if import fails
      }
    }

    if (cfg.auto_mark_feishu && item.feishu_record_id && item.folder_id) {
      const appId = (typeof state !== 'undefined' ? state.ai?.feishu_app_id : '') || '';
      const appSecret = (typeof state !== 'undefined' ? state.ai?.feishu_app_secret : '') || '';
      if (appId && appSecret) {
        try {
          await post('/api/feishu/mark-edited', {
            task_folder_id: item.folder_id,
            feishu_app_id: appId,
            feishu_app_secret: appSecret,
          });
          item.feishu_marked = true;
          if (typeof loadTaskFolders === 'function') await loadTaskFolders();
        } catch {
          // Keep done status even if Feishu writeback fails
        }
      }
    }

    item.status = 'done';
    const declipPart = item.declip_summary ? ` · ${item.declip_summary}` : '';
    item.note = exportedPath
      ? `✅ 已导出 ${cfg.resolution || '1080P'} 并自动在右侧播放${declipPart}${item.feishu_marked ? ' · 飞书已回写' : ''}`
      : `✅ 剪映已完成剪辑与导出${declipPart}`;
    showBanner(
      'ok',
      `✅ 任务「${item.name}」已完成并导出 ${cfg.resolution || '1080P'}，已在右侧播放器自动预览！`,
      [{ label: '知道了', className: 'button subtle compact', onClick: hideBanner }]
    );
    showJyToast(`✅ 完成：${item.name}`);
    await persistQueue();
    renderQueue();
  }

  async function waitForJianyingTask(item, kind, taskId, initialData) {
    let data = initialData || {};
    let syncToken = data?.heartbeat?.arguments?.syncToken || '';
    let cursor = data?.heartbeat?.arguments?.cursor;

    for (let i = 0; i < 600; i++) {
      const st = String(data?.status || data?.state || '').toLowerCase();
      if (['completed', 'done', 'succeeded'].includes(st)) {
        updateTaskCard(data, false);
        return data;
      }
      if (['failed', 'error', 'cancelled', 'canceled'].includes(st)) {
        const errText = data?.failure?.message || data?.message || `剪映任务终止 (${st})`;
        throw new Error(errText);
      }

      const interaction = data?.interaction || data?.pendingInteraction || null;
      const card = data?.cardPresentation || (Array.isArray(data?.cardPresentations) ? data.cardPresentations[0] : null);
      if (interaction || card) {
        jy.queueWaitingInteraction = true;
        item.status = 'waiting';
        item.note = `⏸ 队列已挂起：${card?.title || interaction?.title || '剪映需要你确认（登录 / 积分 / 方案）'}`;
        updateTaskCard(data, false);
        renderQueue();
        await persistQueue();
        showJyToast(`任务「${item.name}」需要你在“剪映 MCP”中确认后继续`);
        showBanner(
          'warn',
          `⏸ 剪映正在等你确认：任务「${item.name}」停在第 3 阶段（登录 / 积分 / 方案确认）。`,
          [{
            label: '我已确认，继续导出 1080P',
            className: 'button primary compact',
            onClick: () => {
              hideBanner();
              if (jy.interactionResolver) {
                const r = jy.interactionResolver;
                jy.interactionResolver = null;
                r();
              }
            },
          }]
        );

        // 等待用户点确认或点刷新
        await new Promise(resolve => { jy.interactionResolver = resolve; });
        jy.queueWaitingInteraction = false;
        item.status = 'running';
        item.note = '阶段 3/5：已收到确认，剪映继续执行…';
        renderQueue();
      }

      const waitMs = Math.max(
        2500,
        Math.min(Number(data?.heartbeat?.pollAfterMs || (data?.heartbeat?.afterSeconds || 4) * 1000), 15000)
      );
      await new Promise(r => setTimeout(r, waitMs));

      const args = { kind, taskId, waitSeconds: 5 };
      if (syncToken) args.syncToken = syncToken;
      if (typeof cursor === 'number') args.cursor = cursor;

      const res = await desktopJy.callTool('get_task', args, 35000);
      if (!res?.ok) {
        item.note = `阶段 3/5：轮询重试中（${res?.error || '连接波动'}）…`;
        renderQueue();
        continue;
      }
      data = res.data || {};
      const hbArgs = data?.heartbeat?.arguments || {};
      if (hbArgs.syncToken) syncToken = hbArgs.syncToken;
      if (typeof hbArgs.cursor === 'number') cursor = hbArgs.cursor;
      const reply = data?.lastMessage || data?.answer || data?.message || '';
      if (reply) item.note = `阶段 3/5：${reply.slice(0, 120)}`;
      updateTaskCard(data, false);
      renderQueue();
    }
    throw new Error('等待剪映成片超时。');
  }

  async function exportAndPoll(expArgs, onProgress) {
    let res = await desktopJy.callTool('export_video', expArgs, 120000);
    if (!res?.ok || res.isError) {
      throw new Error(res?.error || res?.text || '触发导出失败');
    }
    let data = res.data || {};
    for (let attempt = 0; attempt < 180; attempt++) {
      const outPath = findExportedPath(data);
      const st = String(data.status || data.state || '').toLowerCase();
      if (['completed', 'done', 'ready', 'succeeded'].includes(st)) {
        return outPath || '';
      }
      if (outPath && !st) {
        return outPath;
      }
      if (['failed', 'error', 'cancelled', 'canceled'].includes(st)) {
        throw new Error(data.failure?.message || data.message || '导出失败');
      }
      if (st === 'waiting_user' && String(data.message || '').includes('打开要导出的原工程') && expArgs.projectId && attempt < 2) {
        await forceOpenEditorProject(expArgs.projectId, onProgress, data.code ? data : null);
        res = await desktopJy.callTool('export_video', expArgs, 120000);
        if (!res?.ok || res.isError) throw new Error(res?.error || res?.text || '重新触发导出失败');
        data = res.data || {};
        continue;
      }
      const hbArgs = data.heartbeat?.arguments;
      if (!hbArgs) {
        return outPath || '';
      }
      const msg = data.message ? ` · ${data.message}` : '';
      onProgress(`导出中… (${data.progress !== undefined ? data.progress + '%' : st || '处理中'}${msg})`);
      const waitMs = Math.max(
        2500,
        Math.min(Number(data.heartbeat?.pollAfterMs || (data.heartbeat?.afterSeconds || 4) * 1000), 10000)
      );
      await new Promise(r => setTimeout(r, waitMs));
      res = await desktopJy.callTool('export_video', hbArgs, 60000);
      if (!res?.ok || res.isError) throw new Error(res?.error || res?.text || '查询导出状态失败');
      data = res.data || {};
    }
    const lastSt = String(data.status || data.state || 'unknown');
    throw new Error(`导出超时（最后状态：${lastSt}${data.message ? ' / ' + data.message : ''}）。`);
  }

  async function startQueueRunner() {
    if (!desktopJy) {
      showJyToast('请通过桌面版 VideoFusion Studio 运行剪映批量队列');
      return;
    }
    jy.queuePaused = false;
    if (jy.queueRunning) {
      renderQueue();
      return;
    }
    if (!jy.connected) {
      const ok = await connectJianying();
      if (!ok) return;
    }
    const hasQueued = jy.queueItems.some(i => i.status === 'queued');
    if (!hasQueued) {
      showJyToast('队列中没有待执行的任务');
      return;
    }

    jy.queueRunning = true;
    renderQueue();

    try {
      while (!jy.queuePaused) {
        const nextItem = jy.queueItems.find(i => i.status === 'queued');
        if (!nextItem) break;
        try {
          await runSingleQueueItem(nextItem);
        } catch (err) {
          const msg = String(err?.message || err);
          nextItem.status = 'failed';
          nextItem.note = `失败：${msg}`;
          await persistQueue();
          renderQueue();
          // 遇到登录、积分或客户端未安装阻断时自动暂停整个队列
          if (/登录|积分|余额|会员|未安装|upgrade|login|credit/i.test(msg)) {
            jy.queuePaused = true;
            showJyToast(`队列已自动暂停：${msg}`);
            break;
          }
          showJyToast(`任务「${nextItem.name}」失败，继续下一条`);
        } finally {
          jy.activeQueueItemId = null;
          jy.currentStage = 0;
          jy.queueWaitingInteraction = false;
        }
        if (!jy.queuePaused && jy.queueItems.some(i => i.status === 'queued')) {
          await new Promise(r => setTimeout(r, 3000));
        }
      }
    } finally {
      jy.queueRunning = false;
      jy.currentStage = 0;
      renderQueue();
      void loadProjects();
      if (!jy.queuePaused && !jy.queueItems.some(i => i.status === 'queued')) {
        showJyToast('剪映批量队列已全部执行完成');
      }
    }
  }

  function pauseQueueRunner() {
    jy.queuePaused = true;
    renderQueue();
    showJyToast('队列将在当前任务结束后暂停');
  }

  // ==================== Connection, Projects & Manual Single Task ====================

  function extractInstallSummary(installation, loginState) {
    const parts = [];
    if (installation && typeof installation === 'object') {
      const installed = installation.installed ?? installation.isInstalled;
      const ver = installation.version || installation.clientVersion || '';
      if (installed === false) parts.push('剪映专业版：未检测到安装');
      else if (installed === true) parts.push(`剪映专业版：已安装${ver ? ' (' + ver + ')' : ''}`);
    }
    if (loginState && typeof loginState === 'object') {
      const loggedIn = loginState.loggedIn ?? loginState.isLoggedIn ?? loginState.logged_in;
      if (loggedIn === true) parts.push('账号：已登录');
      else if (loggedIn === false) parts.push('账号：未登录（请在剪映客户端中完成登录）');
    }
    return parts.join(' · ');
  }

  async function connectJianying() {
    if (!desktopJy) {
      setStatus('仅桌面版可用', 'edited', '当前在普通浏览器模式运行，剪映 MCP 直连需要在 VideoFusion Studio Electron 桌面客户端中使用。', 'err');
      return false;
    }
    if (jy.connecting) return false;
    jy.connecting = true;
    const btn = el('jy-connect-btn');
    if (btn) { btn.disabled = true; btn.textContent = '连接中…'; }
    setStatus('连接中', 'pending', '正在启动内置 @capcut/jianying-mcp 并完成 STDIO 握手…');
    try {
      const res = await desktopJy.connect();
      if (!res?.ok) {
        jy.connected = false;
        setStatus('连接失败', 'edited', `连接失败：${res?.error || '未知错误'}`, 'err');
        showJyToast(`剪映 MCP 连接失败：${res?.error || '未知错误'}`);
        return false;
      }
      jy.connected = true;
      jy.serverInfo = res.serverInfo;
      const exportDirInput = el('jy-export-dir');
      if (exportDirInput && !exportDirInput.value && res.defaultExportDir) {
        exportDirInput.value = res.defaultExportDir;
        jy.queueConfig.export_dir = res.defaultExportDir;
      }
      const ver = res.serverInfo?.version ? ` v${res.serverInfo.version}` : '';
      const summary = extractInstallSummary(res.installation, res.loginState);
      setStatus(
        `已连接${ver}`,
        'pending',
        `MCP 服务就绪（${res.toolCount || 0} 个工具）${summary ? '\n' + summary : ''}`,
        'ok'
      );
      if (el('jy-refresh-projects-btn')) el('jy-refresh-projects-btn').disabled = false;
      if (el('jy-disconnect-btn')) el('jy-disconnect-btn').disabled = false;
      updateExportButtonState();
      await loadProjects();
      showJyToast('剪映 MCP 已连接');
      return true;
    } catch (err) {
      jy.connected = false;
      setStatus('连接异常', 'edited', String(err?.message || err), 'err');
      return false;
    } finally {
      jy.connecting = false;
      if (btn) { btn.disabled = false; btn.textContent = jy.connected ? '重新检测' : '连接剪映'; }
    }
  }

  async function disconnectJianying() {
    stopPolling();
    jy.queuePaused = true;
    if (desktopJy) await desktopJy.disconnect().catch(() => {});
    jy.connected = false;
    setStatus('已断开', 'edited', '已断开剪映 MCP 连接，点击“连接剪映”可重新启动。');
    if (el('jy-refresh-projects-btn')) el('jy-refresh-projects-btn').disabled = true;
    if (el('jy-disconnect-btn')) el('jy-disconnect-btn').disabled = true;
    updateExportButtonState();
  }

  function renderProjects(items) {
    jy.projects = Array.isArray(items) ? items : [];
    const list = el('jy-project-list');
    const select = el('jy-target-project');
    const count = el('jy-projects-count');
    if (count) count.textContent = `${jy.projects.length} 个`;

    if (select) {
      const prev = select.value;
      select.replaceChildren();
      const def = document.createElement('option');
      def.value = '';
      def.textContent = '新建剪映工程';
      select.append(def);
      for (const p of jy.projects) {
        const pid = p.project_id || p.projectId || p.id;
        if (!pid) continue;
        const opt = document.createElement('option');
        opt.value = `${p.kind || 'editor'}::${pid}`;
        opt.textContent = `[${p.kind === 'hub' ? 'Hub' : '多轨'}] ${p.draft_name || p.name || pid}`;
        select.append(opt);
      }
      if (prev) select.value = prev;
    }

    if (!list) return;
    list.replaceChildren();
    if (!jy.projects.length) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = '未找到剪映本地草稿（新建任务后会自动出现在这里）。';
      list.append(p);
      return;
    }
    for (const proj of jy.projects) {
      const pid = proj.project_id || proj.projectId || proj.id;
      const pKind = proj.kind || 'editor';
      const pName = proj.draft_name || proj.name || pid;
      const row = document.createElement('div');
      row.className = 'jy-project-item';
      const info = document.createElement('div');
      info.className = 'jy-project-info';
      const title = document.createElement('strong');
      title.textContent = pName;
      title.title = pName;
      const meta = document.createElement('small');
      const timeText = proj.updated_at_iso ? proj.updated_at_iso.slice(0, 16).replace('T', ' ') : '';
      meta.textContent = `${pKind === 'hub' ? 'Hub 画布' : '多轨工程'}${timeText ? ' · ' + timeText : ''}`;
      info.append(title, meta);

      const actions = document.createElement('div');
      actions.className = 'inline-action-row';
      const useBtn = document.createElement('button');
      useBtn.type = 'button';
      useBtn.className = 'button subtle compact';
      useBtn.textContent = '选中';
      useBtn.addEventListener('click', () => {
        if (select) select.value = `${pKind}::${pid}`;
        const kindSel = el('jy-kind');
        if (kindSel) kindSel.value = pKind;
        syncKindUi();
        updateExportButtonState();
        showJyToast(`已选中剪映草稿：${pName}`);
      });
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'button subtle compact';
      openBtn.textContent = '打开';
      openBtn.addEventListener('click', async () => {
        const res = await desktopJy.callTool('open_project', { kind: pKind, projectId: pid });
        if (!res?.ok || res.isError) showJyToast(`打开草稿失败：${res?.error || res?.text || '未知错误'}`);
        else showJyToast(`已在剪映中打开：${pName}`);
      });
      actions.append(useBtn, openBtn);
      row.append(info, actions);
      list.append(row);
    }
    updateExportButtonState();
  }

  async function loadProjects() {
    if (!jy.connected || !desktopJy) return;
    const query = (el('jy-project-query')?.value || '').trim();
    const args = { pageSize: 20 };
    if (query) args.query = query;
    const res = await desktopJy.callTool('list_projects', args, 25000);
    if (!res?.ok) return;
    const data = res.data;
    const items = Array.isArray(data)
      ? data
      : (data?.projects || data?.items || data?.data?.projects || []);
    renderProjects(items);
  }

  function syncKindUi() {
    const kind = el('jy-kind')?.value || 'editor';
    el('jy-project-name-row')?.classList.toggle('hidden', kind === 'hub');
  }

  function stopPolling() {
    if (jy.pollTimer) {
      clearTimeout(jy.pollTimer);
      jy.pollTimer = null;
    }
  }

  function renderInteraction(data) {
    const box = el('jy-interaction-box');
    if (!box) return;
    box.replaceChildren();
    const interaction = data?.interaction || data?.pendingInteraction || null;
    const card = data?.cardPresentation || (Array.isArray(data?.cardPresentations) ? data.cardPresentations[0] : null);
    if (!interaction && !card) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    const title = document.createElement('strong');
    title.textContent = card?.title || interaction?.title || '剪映需要你确认后继续';
    const desc = document.createElement('p');
    desc.className = 'jy-status-text';
    desc.textContent = card?.message || card?.description || interaction?.message || JSON.stringify(interaction || card, null, 2);
    box.append(title, desc);

    const iType = interaction?.interactionType || interaction?.type;
    const iId = interaction?.interactionId || interaction?.id;
    const btnRow = document.createElement('div');
    btnRow.className = 'inline-action-row';
    if (jy.activeTask?.taskId && iId && iType) {
      if (iType === 'commerce') {
        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'button primary compact';
        confirmBtn.textContent = '确认积分消耗并继续';
        confirmBtn.addEventListener('click', () => void sendInteraction({
          kind: jy.activeTask.kind,
          taskId: jy.activeTask.taskId,
          interactionId: iId,
          interactionType: 'commerce',
          requestId: genRequestId('resp'),
          confirmed: true,
          confirmationRevision: interaction.confirmationRevision || interaction?.commerce?.confirmationRevision,
        }));
        btnRow.append(confirmBtn);
      } else if (iType === 'generation' || iType === 'permission') {
        const approveBtn = document.createElement('button');
        approveBtn.type = 'button';
        approveBtn.className = 'button primary compact';
        approveBtn.textContent = '同意并继续';
        approveBtn.addEventListener('click', () => {
          const payload = {
            kind: jy.activeTask.kind,
            taskId: jy.activeTask.taskId,
            interactionId: iId,
            interactionType: iType,
            requestId: genRequestId('resp'),
            expectedRevision: interaction.expectedRevision || interaction.revision || 1,
            actionId: 'approve',
          };
          if (iType === 'permission' && interaction.operationRevision) payload.operationRevision = interaction.operationRevision;
          if (iType === 'generation' && Array.isArray(interaction.generationAttemptIds)) payload.generationAttemptIds = interaction.generationAttemptIds;
          void sendInteraction(payload);
        });
        btnRow.append(approveBtn);
      } else if (iType === 'script') {
        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = 'button primary compact';
        okBtn.textContent = '确认当前口播稿并继续';
        okBtn.addEventListener('click', () => void sendInteraction({
          kind: jy.activeTask.kind,
          taskId: jy.activeTask.taskId,
          interactionId: iId,
          interactionType: 'script',
          requestId: genRequestId('resp'),
        }));
        btnRow.append(okBtn);
      }
    }
    if (jy.queueWaitingInteraction) {
      const contBtn = document.createElement('button');
      contBtn.type = 'button';
      contBtn.className = 'button subtle compact';
      contBtn.textContent = '我已在剪映中处理，继续轮询';
      contBtn.addEventListener('click', () => {
        el('jy-interaction-box')?.classList.add('hidden');
        if (jy.interactionResolver) {
          const r = jy.interactionResolver;
          jy.interactionResolver = null;
          r();
        }
      });
      btnRow.append(contBtn);
    }
    if (btnRow.childNodes.length) box.append(btnRow);
  }

  async function sendInteraction(payload) {
    const res = await desktopJy.callTool('respond_interaction', payload, 30000);
    if (!res?.ok || res.isError) {
      showJyToast(`确认回传失败：${res?.error || res?.text || '未知错误'}`);
      return;
    }
    showJyToast('已回传确认，剪映正在继续执行');
    el('jy-interaction-box')?.classList.add('hidden');
    if (jy.interactionResolver) {
      const r = jy.interactionResolver;
      jy.interactionResolver = null;
      r();
    } else {
      schedulePoll(1500);
    }
  }

  function updateTaskCard(data, allowAutoPoll = true) {
    const card = el('jy-task-card');
    if (!card || !jy.activeTask) return;
    card.classList.remove('hidden');

    if (data && typeof data === 'object') {
      if (data.taskId || data.task_id) jy.activeTask.taskId = data.taskId || data.task_id;
      if (data.projectId || data.project_id) jy.activeTask.projectId = data.projectId || data.project_id;
      if (data.workspaceId || data.workspace_id) jy.activeTask.workspaceId = data.workspaceId || data.workspace_id;
      if (data.resumeToken || data.resumeAction?.arguments?.resumeToken) {
        jy.activeTask.resumeToken = data.resumeToken || data.resumeAction?.arguments?.resumeToken;
      }
      const hbArgs = data.heartbeat?.arguments || {};
      if (hbArgs.syncToken) jy.activeTask.syncToken = hbArgs.syncToken;
      if (typeof hbArgs.cursor === 'number') jy.activeTask.cursor = hbArgs.cursor;
    }

    const status = String(data?.status || data?.state || jy.activeTask.status || 'running').toLowerCase();
    jy.activeTask.status = status;

    el('jy-task-title').textContent = `剪映任务 (${jy.activeTask.kind === 'hub' ? 'Hub' : '多轨'}) ${jy.activeTask.taskId ? '#' + jy.activeTask.taskId.slice(0, 8) : ''}`;
    const badge = el('jy-task-badge');
    const isDone = ['completed', 'done', 'succeeded'].includes(status);
    const isFail = ['failed', 'error', 'cancelled', 'canceled'].includes(status);
    badge.textContent = isDone ? '已完成' : isFail ? '已停止/失败' : status;
    badge.className = `badge ${isDone ? 'pending' : 'edited'}`;

    const reply = data?.lastMessage || data?.answer || data?.message || data?.failure?.message || '';
    const msgEl = el('jy-task-message');
    msgEl.textContent = reply || (typeof data === 'string' ? data : JSON.stringify(data, null, 2).slice(0, 800));
    msgEl.className = `jy-status-text${isFail ? ' err' : isDone ? ' ok' : ''}`;

    el('jy-resume-hub-btn')?.classList.toggle('hidden', !jy.activeTask.resumeToken);
    renderInteraction(data);
    updateExportButtonState();

    if (allowAutoPoll) {
      if (isDone || isFail) {
        stopPolling();
        void loadProjects();
      } else if (jy.activeTask.taskId) {
        const waitSec = Number(data?.heartbeat?.afterSeconds || data?.heartbeat?.waitSeconds || 5);
        schedulePoll(Math.max(2500, Math.min(waitSec * 1000, 15000)));
      }
    }
  }

  function schedulePoll(ms = 4000) {
    stopPolling();
    jy.pollTimer = setTimeout(() => void pollCurrentTask(), ms);
  }

  async function pollCurrentTask() {
    if (!jy.connected || !jy.activeTask?.taskId || !desktopJy) return;
    const args = {
      kind: jy.activeTask.kind,
      taskId: jy.activeTask.taskId,
      waitSeconds: 5,
    };
    if (jy.activeTask.syncToken) args.syncToken = jy.activeTask.syncToken;
    if (typeof jy.activeTask.cursor === 'number') args.cursor = jy.activeTask.cursor;
    const res = await desktopJy.callTool('get_task', args, 35000);
    if (!res?.ok) {
      el('jy-task-message').textContent = `轮询失败：${res?.error || '未知错误'}`;
      if (!jy.queueRunning) schedulePoll(6000);
      return;
    }
    updateTaskCard(res.data, !jy.queueRunning);
  }

  async function submitJianyingTask() {
    if (!desktopJy) {
      showJyToast('请通过桌面版 VideoFusion Studio 运行剪映 MCP');
      return;
    }
    if (!jy.connected) {
      const ok = await connectJianying();
      if (!ok) return;
    }
    const prompt = (el('jy-prompt')?.value || '').trim();
    if (!prompt) {
      showJyToast('请先填写给剪映的制作要求');
      return;
    }

    const submitBtn = el('jy-submit-btn');
    submitBtn.disabled = true;
    submitBtn.textContent = '正在准备素材并提交剪映…';
    try {
      let attachments = [];
      if (jy.selectedMediaIds.size || jy.selectedJobIds.size) {
        const prepared = await post('/api/jianying/prepare-attachments', {
          media_ids: Array.from(jy.selectedMediaIds),
          job_ids: Array.from(jy.selectedJobIds),
        });
        attachments = prepared.attachments || [];
      }

      const targetVal = el('jy-target-project')?.value || '';
      const selectedKind = el('jy-kind')?.value || 'editor';
      const requestId = genRequestId('jy');
      let toolName = 'create_and_submit_task';
      let args;

      if (targetVal.includes('::')) {
        const [pKind, projectId] = targetVal.split('::');
        toolName = 'open_and_submit_task';
        args = { kind: pKind || selectedKind, projectId, requestId, user_request: prompt };
      } else {
        args = { kind: selectedKind, requestId, user_request: prompt };
        const projectName = (el('jy-project-name')?.value || '').trim();
        if (selectedKind === 'editor' && projectName) args.name = projectName;
      }
      if (attachments.length) args.attachments = attachments;

      const res = await desktopJy.callTool(toolName, args, 90000);
      if (!res?.ok || res.isError) throw new Error(res?.error || res?.text || '提交剪映任务失败');
      const data = res.data || {};
      jy.activeTask = {
        kind: args.kind,
        taskId: data.taskId || data.task_id || '',
        projectId: data.projectId || data.project_id || args.projectId || '',
        workspaceId: data.workspaceId || data.workspace_id || '',
        resumeToken: data.resumeToken || data.resumeAction?.arguments?.resumeToken || '',
        requestId,
        syncToken: '',
        cursor: undefined,
        status: data.status || 'running',
      };
      updateTaskCard(data, true);
      showJyToast('已提交给剪映专业版');
    } catch (err) {
      showJyToast(`提交失败：${err.message || err}`);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '✦ 发送给剪映执行';
    }
  }

  async function resumeHubTask() {
    if (!jy.activeTask?.resumeToken || !desktopJy) return;
    const btn = el('jy-resume-hub-btn');
    btn.disabled = true;
    try {
      const res = await desktopJy.callTool('resume_open_and_submit_task', {
        resumeToken: jy.activeTask.resumeToken,
      }, 60000);
      if (!res?.ok || res.isError) {
        showJyToast(`续接 Hub 任务失败：${res?.error || res?.text || '未知错误'}`);
        return;
      }
      jy.activeTask.resumeToken = '';
      updateTaskCard(res.data || {}, true);
      showJyToast('已续接 Hub 任务');
    } finally {
      btn.disabled = false;
    }
  }

  async function cancelCurrentTask() {
    if (!jy.activeTask?.taskId || !desktopJy) return;
    stopPolling();
    const res = await desktopJy.callTool('cancel_task', {
      kind: jy.activeTask.kind,
      taskId: jy.activeTask.taskId,
    }, 20000);
    if (!res?.ok || res.isError) {
      showJyToast(`取消失败：${res?.error || res?.text || '未知错误'}`);
      return;
    }
    jy.activeTask.status = 'cancelled';
    updateTaskCard({ status: 'cancelled', message: '任务已取消。' }, false);
    showJyToast('已取消剪映任务');
  }

  function findExportedPath(data) {
    if (!data || typeof data !== 'object') return '';
    return data.outputPath || data.output_path || data.filePath || data.file_path ||
      data.videoPath || data.video_path ||
      data.artifact?.path || data.artifacts?.[0]?.path || data.files?.[0]?.path || '';
  }

  async function runExportVideo() {
    if (!jy.connected || !desktopJy) return;
    const statusEl = el('jy-export-status');
    const importBtn = el('jy-import-exported-btn');
    const exportBtn = el('jy-export-btn');
    importBtn?.classList.add('hidden');
    jy.lastExportedPath = '';

    const targetVal = el('jy-target-project')?.value || '';
    const selectedKind = targetVal.includes('::') ? targetVal.split('::')[0] : (jy.activeTask?.kind || el('jy-kind')?.value || 'editor');
    const projectId = targetVal.includes('::') ? targetVal.split('::')[1] : (jy.activeTask?.projectId || '');

    const args = {
      resolution: el('jy-export-resolution')?.value || '1080P',
      format: el('jy-export-format')?.value || 'MP4',
    };
    const title = (el('jy-export-title')?.value || '').trim();
    const directory = (el('jy-export-dir')?.value || '').trim();
    if (title) args.title = title;
    if (directory) args.directory = directory;

    if (selectedKind === 'hub') {
      if (jy.activeTask?.taskId) args.taskId = jy.activeTask.taskId;
      else if (jy.activeTask?.workspaceId || projectId) args.workspaceId = jy.activeTask?.workspaceId || projectId;
      else { showJyToast('请先提交或选择一个 Hub 任务再导出'); return; }
    } else {
      if (!projectId) { showJyToast('请先提交一个多轨任务或在下方草稿列表选中一个多轨工程'); return; }
      args.projectId = projectId;
      args.requestId = genRequestId('exp');
      args.confirmed = true;
    }

    exportBtn.disabled = true;
    statusEl.className = 'jy-status-text';
    statusEl.textContent = '正在向剪映发起导出…';
    try {
      const outPath = await exportAndPoll(args, msg => { statusEl.textContent = msg; });
      if (outPath) {
        jy.lastExportedPath = outPath;
        statusEl.className = 'jy-status-text ok';
        statusEl.textContent = `导出成功：${outPath}`;
        importBtn?.classList.remove('hidden');
        showJyToast('剪映导出完成');
      } else {
        statusEl.className = 'jy-status-text ok';
        statusEl.textContent = '导出请求已由剪映受理，请在剪映客户端查看导出进度。';
      }
    } catch (err) {
      statusEl.className = 'jy-status-text err';
      statusEl.textContent = `导出失败：${err.message || err}`;
      showJyToast(`导出失败：${err.message || err}`);
    } finally {
      updateExportButtonState();
    }
  }

  async function importExportedFile() {
    if (!jy.lastExportedPath) return;
    const btn = el('jy-import-exported-btn');
    btn.disabled = true;
    try {
      const media = await post('/api/jianying/import-file', { path: jy.lastExportedPath });
      if (typeof state !== 'undefined' && Array.isArray(state.media)) {
        state.media.push(media);
        if (typeof renderMedia === 'function') renderMedia();
      }
      if (typeof playMedia === 'function') {
        playMedia({
          type: media.type || 'video',
          name: media.name,
          url: `/api/media/${encodeURIComponent(media.id)}/stream`,
        });
      }
      showJyToast(`已导入素材库并开始播放：${media.name}`);
      refreshAssetPickers();
    } catch (err) {
      showJyToast(`导入失败：${err.message || err}`);
    } finally {
      btn.disabled = false;
    }
  }

  function prefillFromFolder(folder) {
    if (!folder) return;
    const added = enqueueFolders([folder]);
    switchToTab('jianying');
    if (added > 0) showJyToast(`已将任务文件夹“${folder.name}”加入剪映自动成片队列`);
    else showJyToast(`任务文件夹“${folder.name}”已在剪映队列中`);
  }

  function prefillFromJob(job) {
    if (!job?.id) return;
    jy.selectedMediaIds.clear();
    jy.selectedJobIds.clear();
    jy.selectedJobIds.add(job.id);
    const baseName = (job.output_filename || '成片').replace(/\.[^.]+$/, '');
    if (el('jy-project-name')) el('jy-project-name').value = `${baseName}_剪映精修`;
    if (el('jy-export-title')) el('jy-export-title').value = `${baseName}_1080P`;
    if (el('jy-prompt')) {
      el('jy-prompt').value = '对这段成片进行画质优化、智能调色和字幕包装，保持原内容完整，准备导出 1080P 高清视频。';
    }
    if (el('jy-target-project')) el('jy-target-project').value = '';
    if (el('jy-kind')) el('jy-kind').value = 'editor';
    const manualDetails = el('jy-manual-section');
    if (manualDetails) manualDetails.open = true;
    syncKindUi();
    switchToTab('jianying');
    showJyToast(`已将成片“${job.output_filename || baseName}”带入剪映单条精修区`);
  }

  function bindEvents() {
    el('jy-connect-btn')?.addEventListener('click', () => void connectJianying());
    el('jy-disconnect-btn')?.addEventListener('click', () => void disconnectJianying());
    el('jy-refresh-projects-btn')?.addEventListener('click', () => void loadProjects());
    el('jy-project-search-btn')?.addEventListener('click', () => void loadProjects());
    el('jy-kind')?.addEventListener('change', syncKindUi);
    el('jy-target-project')?.addEventListener('change', updateExportButtonState);
    el('jy-submit-btn')?.addEventListener('click', () => void submitJianyingTask());
    el('jy-resume-hub-btn')?.addEventListener('click', () => void resumeHubTask());
    el('jy-poll-now-btn')?.addEventListener('click', () => void pollCurrentTask());
    el('jy-cancel-btn')?.addEventListener('click', () => void cancelCurrentTask());
    el('jy-export-btn')?.addEventListener('click', () => void runExportVideo());
    el('jy-import-exported-btn')?.addEventListener('click', () => void importExportedFile());

    el('jy-queue-start-btn')?.addEventListener('click', () => void startQueueRunner());
    el('jy-queue-pause-btn')?.addEventListener('click', pauseQueueRunner);
    el('jy-queue-sync-feishu-btn')?.addEventListener('click', () => {
      if (typeof runFeishuSync === 'function') void runFeishuSync();
      else importAllPendingFolders();
    });
    el('jy-queue-import-pending-btn')?.addEventListener('click', () => importAllPendingFolders());
    el('jy-queue-clear-done-btn')?.addEventListener('click', () => {
      jy.queueItems = jy.queueItems.filter(i => i.status !== 'done');
      void persistQueue();
      renderQueue();
    });

    for (const id of [
      'jy-cfg-auto-declip', 'jy-cfg-skip-llm', 'jy-cfg-auto-enqueue', 'jy-cfg-auto-start',
      'jy-cfg-auto-mark', 'jy-cfg-default-prompt',
      'jy-export-resolution', 'jy-export-format', 'jy-export-dir',
    ]) {
      el(id)?.addEventListener('change', () => {
        readConfigFromUi();
        void persistQueue();
      });
    }

    el('jy-choose-dir-btn')?.addEventListener('click', async () => {
      if (!desktopJy) return;
      const res = await desktopJy.chooseExportDir();
      if (res?.ok && !res.canceled && res.directory) {
        el('jy-export-dir').value = res.directory;
        readConfigFromUi();
        void persistQueue();
      }
    });

    if (!desktopJy) {
      setStatus('浏览器预览模式', 'edited', '剪映 MCP 直连需要在桌面版 VideoFusion Studio 中运行。');
    }
    syncKindUi();
    refreshAssetPickers();
    void loadQueueFromServer();
  }

  window.JianyingStudio = {
    connect: connectJianying,
    refreshAssetPickers,
    prefillFromFolder,
    prefillFromJob,
    getQueueConfig: () => readConfigFromUi(),
    onFeishuSyncCompleted,
    startQueue: startQueueRunner,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindEvents);
  } else {
    bindEvents();
  }
})();
