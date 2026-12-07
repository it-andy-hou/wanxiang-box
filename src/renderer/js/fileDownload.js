// 批量文件下载（回收）页面逻辑
(function() {
    'use strict';

    const { ipcRenderer } = require('electron');
    const SAVE_DIR_KEY = 'wx.fileDownload.saveDir';

    let taskService;
    let hostService;
    let selectedHosts = [];
    let currentTaskId = null;
    let currentTaskDir = null;
    let lastFailedHostIds = [];
    let executionStartTime = null;
    let executionTimer = null;
    let hostRows = {}; // hostId -> 进度行元素引用

    const $ = (id) => document.getElementById(id);

    function escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text == null ? '' : String(text);
        return div.innerHTML;
    }

    function formatBytes(bytes) {
        if (!bytes || bytes <= 0) return '0 B';
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
        const v = bytes / Math.pow(1024, i);
        return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
    }

    function formatDate(date, format) {
        const pad = (n) => String(n).padStart(2, '0');
        return format
            .replace('YYYY', date.getFullYear())
            .replace('MM', pad(date.getMonth() + 1))
            .replace('DD', pad(date.getDate()))
            .replace('HH', pad(date.getHours()))
            .replace('mm', pad(date.getMinutes()))
            .replace('ss', pad(date.getSeconds()));
    }

    function showMessage(message, type = 'info') {
        const n = window.Utils && window.Utils.notify;
        if (n && n[type]) n[type](message);
        else console.log(`[${type}] ${message}`);
    }

    async function init() {
        taskService = new window.TaskService();
        hostService = new window.HostService();
        bindEvents();
        await initSaveDir();
        await loadTaskHistory();
    }

    let eventsBound = false;
    function bindEvents() {
        if (eventsBound) return;
        eventsBound = true;
        $('fdCreateTaskBtn').addEventListener('click', showTaskConfig);
        $('fdCancelTaskBtn').addEventListener('click', hideTaskConfig);
        $('fdSelectHostsBtn').addEventListener('click', () => {
            window.HostSelectorDialog.open(selectedHosts, (ids) => { selectedHosts = ids; updateSelectedHostsList(); })
                .catch(e => showMessage('加载主机列表失败: ' + e.message, 'error'));
        });
        $('fdClearHostsBtn').addEventListener('click', () => { selectedHosts = []; updateSelectedHostsList(); });
        $('fdSelectedHostsList').addEventListener('click', (e) => {
            const btn = e.target.closest('.te-host-remove-btn');
            if (!btn) return;
            const id = parseInt(btn.dataset.hostId, 10);
            selectedHosts = selectedHosts.filter(h => h !== id);
            updateSelectedHostsList();
        });
        $('fdSelectDirBtn').addEventListener('click', selectSaveDir);
        $('fdCompress').addEventListener('change', updateLayoutState);
        document.querySelectorAll('input[name="fdLayout"]').forEach(r => r.addEventListener('change', updateLayoutState));
        $('fdPreviewBtn').addEventListener('click', runPreview);
        $('fdStartBtn').addEventListener('click', startExecution);
        $('fdStopBtn').addEventListener('click', stopExecution);
        $('fdOpenDirBtn').addEventListener('click', () => openDir(currentTaskDir));
        $('fdRetryFailedBtn').addEventListener('click', retryFailedHosts);
        $('fdClearLogBtn').addEventListener('click', () => { $('fdExecutionLog').innerHTML = ''; });
        $('fdCopyLogBtn').addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText($('fdExecutionLog').textContent);
                showMessage('日志已复制到剪贴板', 'success');
            } catch (e) {
                showMessage('复制失败', 'error');
            }
        });
        $('fdTaskHistoryTable').addEventListener('click', (e) => {
            const btn = e.target.closest('.fd-open-dir-btn');
            if (btn) openDir(btn.dataset.dir);
        });
    }

    // ---------- 表单 ----------

    async function initSaveDir() {
        const input = $('fdSaveDir');
        if (input.value) return;
        const saved = localStorage.getItem(SAVE_DIR_KEY);
        input.value = saved || await ipcRenderer.invoke('file-download:default-dir');
        updateLayoutState();
    }

    async function selectSaveDir() {
        const r = await ipcRenderer.invoke('show-open-dialog', {
            title: '选择本地保存目录',
            defaultPath: $('fdSaveDir').value || undefined,
            properties: ['openDirectory', 'createDirectory']
        });
        if (r && !r.canceled && r.filePaths && r.filePaths[0]) {
            $('fdSaveDir').value = r.filePaths[0];
            localStorage.setItem(SAVE_DIR_KEY, r.filePaths[0]);
            updateLayoutState();
        }
    }

    // 压缩模式固定按完整路径归档；同时刷新目录结构预览
    function updateLayoutState() {
        const compress = $('fdCompress').checked;
        const flat = document.querySelector('input[name="fdLayout"][value="flat"]');
        const full = document.querySelector('input[name="fdLayout"][value="full"]');
        flat.disabled = compress;
        if (compress) full.checked = true;
        const layout = full.checked ? 'full' : 'flat';
        const dir = $('fdSaveDir').value || '<保存目录>';
        const sample = layout === 'full' ? 'var/log/app/app.log' : 'app.log';
        $('fdLayoutPreview').textContent = `${dir}/文件下载_时间/10.0.0.1/${sample}`;
    }

    function showTaskConfig() {
        $('fdTaskConfigSection').style.display = 'block';
        $('fdTaskHistorySection').style.display = 'none';
        resetTaskForm();
    }

    function hideTaskConfig() {
        $('fdTaskConfigSection').style.display = 'none';
        $('fdTaskHistorySection').style.display = 'block';
        loadTaskHistory();
    }

    function resetTaskForm() {
        selectedHosts = [];
        currentTaskId = null;
        updateSelectedHostsList();
        $('fdPatterns').value = '';
        $('fdPreviewResult').style.display = 'none';
        $('fdPreviewResult').innerHTML = '';
        $('fdPreviewSummary').textContent = '';
        $('fdMonitorSection').style.display = 'none';
        $('fdStartBtn').style.display = 'inline-block';
        $('fdStopBtn').style.display = 'none';
        updateLayoutState();
    }

    async function updateSelectedHostsList() {
        const countSpan = $('fdSelectedHostsCount');
        const listDiv = $('fdSelectedHostsList');
        $('fdSelectHostsBtn').textContent = selectedHosts.length > 0 ? '编辑已选主机' : '从主机管理选择';
        if (selectedHosts.length === 0) {
            countSpan.textContent = '';
            listDiv.innerHTML = '<span class="te-host-empty">未选择主机</span>';
            return;
        }
        countSpan.textContent = `已选择 ${selectedHosts.length} 台主机`;
        const hosts = await hostService.loadHosts();
        const byId = new Map(hosts.map(h => [h.id, h]));
        listDiv.innerHTML = `
            <table class="table te-host-table">
                <thead><tr><th>IP地址</th><th>应用名称</th><th>负责人</th><th></th></tr></thead>
                <tbody>
                    ${selectedHosts.map(id => {
                        const h = byId.get(id);
                        if (!h) return '';
                        return `<tr>
                            <td class="te-host-table-ip">${escapeHtml(h.ip)}</td>
                            <td>${escapeHtml(h.appName || h.app_name || '-')}</td>
                            <td>${escapeHtml(h.owner || '-')}</td>
                            <td class="te-host-table-action"><button type="button" class="te-host-remove-btn" data-host-id="${h.id}" title="移除该主机"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button></td>
                        </tr>`;
                    }).join('')}
                </tbody>
            </table>`;
    }

    // 读取并做前端校验（主进程会再校验一次）
    function collectOptions() {
        const patterns = $('fdPatterns').value.split('\n').map(s => s.trim()).filter(Boolean);
        if (patterns.length === 0) throw new Error('请填写远程路径');
        const bad = patterns.find(p => !p.startsWith('/'));
        if (bad) throw new Error(`请使用绝对路径（以 / 开头）: ${bad}`);
        if (selectedHosts.length === 0) throw new Error('请选择目标主机');
        const saveDir = $('fdSaveDir').value.trim();
        if (!saveDir) throw new Error('请选择本地保存目录');
        const maxMb = Math.max(0, parseFloat($('fdMaxSizeMb').value) || 0);
        return {
            patterns,
            hostIds: [...selectedHosts],
            saveDir,
            useSudo: $('fdUseSudo').checked,
            compress: $('fdCompress').checked,
            layout: document.querySelector('input[name="fdLayout"]:checked')?.value || 'flat',
            maxFileSize: Math.round(maxMb * 1024 * 1024),
            concurrency: Math.min(20, Math.max(1, parseInt($('fdConcurrency').value, 10) || 1)),
            timeout: Math.max(10, parseInt($('fdTimeout').value, 10) || 120) * 1000
        };
    }

    // ---------- 预检 ----------

    async function runPreview() {
        let opts;
        try { opts = collectOptions(); } catch (e) { showMessage(e.message, 'warning'); return; }
        const btn = $('fdPreviewBtn');
        btn.disabled = true;
        $('fdPreviewSummary').textContent = `正在检查 ${opts.hostIds.length} 台主机...`;
        try {
            const results = await ipcRenderer.invoke('file-download:preview', opts);
            renderPreview(results);
        } catch (e) {
            $('fdPreviewSummary').textContent = '';
            showMessage('预检失败: ' + e.message, 'error');
        } finally {
            btn.disabled = false;
        }
    }

    function renderPreview(results) {
        const ok = results.filter(r => r.success);
        const totalFiles = ok.reduce((n, r) => n + r.count, 0);
        const totalBytes = ok.reduce((n, r) => n + r.bytes, 0);
        const oversize = ok.reduce((n, r) => n + r.oversizeCount, 0);
        const failed = results.length - ok.length;
        $('fdPreviewSummary').textContent =
            `共 ${totalFiles} 个文件，${formatBytes(totalBytes)}` +
            (oversize ? `；${oversize} 个超限将跳过` : '') +
            (failed ? `；${failed} 台主机检查失败` : '');
        const box = $('fdPreviewResult');
        box.style.display = 'block';
        box.innerHTML = `
            <table class="table" style="font-size: 0.85rem;">
                <thead><tr><th>IP</th><th>文件数</th><th>大小</th><th>超限跳过</th><th>说明</th></tr></thead>
                <tbody>
                ${results.map(r => r.success ? `
                    <tr>
                        <td style="font-family: var(--font-mono);">${escapeHtml(r.ip)}</td>
                        <td>${r.count}</td>
                        <td>${formatBytes(r.bytes)}</td>
                        <td>${r.oversizeCount ? `<span style="color: var(--status-warning-fg);">${r.oversizeCount}（${formatBytes(r.oversizeBytes)}）</span>` : '-'}</td>
                        <td style="color: var(--text-muted);">${escapeHtml([
                            r.missing.length ? `未匹配: ${r.missing.join(', ')}` : '',
                            ...(r.warnings || [])
                        ].filter(Boolean).join('；') || '-')}</td>
                    </tr>` : `
                    <tr>
                        <td style="font-family: var(--font-mono);">${escapeHtml(r.ip)}</td>
                        <td colspan="4" style="color: var(--status-critical-fg);">${escapeHtml(r.error)}</td>
                    </tr>`).join('')}
                </tbody>
            </table>`;
    }

    // ---------- 执行 ----------

    async function startExecution() {
        let opts;
        try { opts = collectOptions(); } catch (e) { showMessage(e.message, 'warning'); return; }
        localStorage.setItem(SAVE_DIR_KEY, opts.saveDir);

        try {
            const taskName = `文件下载_${formatDate(new Date(), 'YYYYMMDD_HHmmss')}`;
            const task = await taskService.createTask({
                task_name: taskName,
                script_id: null,
                is_temporary_command: 0,
                is_file_download: 1,
                target_path: opts.saveDir,
                host_ids: opts.hostIds,
                parameters: { patterns: opts.patterns, useSudo: opts.useSudo, compress: opts.compress,
                    layout: opts.layout, maxFileSize: opts.maxFileSize,
                    concurrency: opts.concurrency, timeout: opts.timeout }
            });
            currentTaskId = task.id;
            currentTaskDir = null;
            lastFailedHostIds = [];

            // 重置监控区
            hostRows = {};
            $('fdHostProgressList').innerHTML = '';
            $('fdExecutionLog').innerHTML = '';
            $('fdTotalCount').textContent = opts.hostIds.length;
            ['fdSuccessCount', 'fdFailedCount', 'fdEmptyCount'].forEach(id => { $(id).textContent = '0'; });
            setProgress(0);
            $('fdOpenDirBtn').style.display = 'none';
            $('fdRetryFailedBtn').style.display = 'none';
            $('fdMonitorSection').style.display = 'block';
            $('fdMonitorSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
            $('fdStartBtn').style.display = 'none';
            $('fdStopBtn').style.display = 'inline-block';
            startTimer();

            await ipcRenderer.invoke('execute-file-download', { taskId: currentTaskId, ...opts });
        } catch (e) {
            console.error('文件下载任务失败:', e);
            appendLog(`错误: ${e.message}`, 'error');
            showMessage('文件下载任务失败: ' + e.message, 'error');
            finishUi();
        }
    }

    async function stopExecution() {
        if (!currentTaskId) return;
        await ipcRenderer.invoke('file-download:stop', currentTaskId);
        appendLog('已请求停止，正在断开连接...', 'warning');
    }

    function retryFailedHosts() {
        if (lastFailedHostIds.length === 0) return;
        selectedHosts = [...lastFailedHostIds];
        updateSelectedHostsList();
        $('fdMonitorSection').style.display = 'none';
        $('fdStartBtn').style.display = 'inline-block';
        $('fdStopBtn').style.display = 'none';
        currentTaskId = null;
        showMessage(`已选中 ${selectedHosts.length} 台失败主机，确认参数后点击「开始下载」`, 'info');
        $('fdTaskConfigSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    async function openDir(dir) {
        if (!dir) return;
        const r = await ipcRenderer.invoke('file-download:open-dir', dir);
        if (!r.success) showMessage(r.message || '打开目录失败', 'error');
    }

    function finishUi() {
        stopTimer();
        $('fdStartBtn').style.display = 'inline-block';
        $('fdStopBtn').style.display = 'none';
    }

    function startTimer() {
        stopTimer();
        executionStartTime = Date.now();
        executionTimer = setInterval(() => {
            const s = Math.floor((Date.now() - executionStartTime) / 1000);
            $('fdExecutionTime').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
        }, 1000);
    }

    function stopTimer() {
        if (executionTimer) { clearInterval(executionTimer); executionTimer = null; }
    }

    function setProgress(p) {
        $('fdOverallProgress').textContent = `${p}%`;
        $('fdProgressFill').style.width = `${p}%`;
    }

    function appendLog(message, type = 'info') {
        const logDiv = $('fdExecutionLog');
        const colors = { success: 'var(--status-healthy-fg)', error: 'var(--status-critical-fg)', warning: 'var(--status-warning-fg)', info: 'var(--text-body)' };
        const entry = document.createElement('div');
        entry.innerHTML = `<span style="color: var(--text-faint);">[${formatDate(new Date(), 'HH:mm:ss')}]</span> <span style="color: ${colors[type] || colors.info};">${escapeHtml(message)}</span>`;
        logDiv.appendChild(entry);
        while (logDiv.children.length > 2000) logDiv.removeChild(logDiv.firstChild);
        logDiv.scrollTop = logDiv.scrollHeight;
    }

    // ---------- 主机进度行 ----------

    const STATUS_TEXT = {
        running: ['下载中', 'var(--primary)'],
        success: ['成功', 'var(--status-healthy-fg)'],
        empty: ['无文件', 'var(--status-warning-fg)'],
        failed: ['失败', 'var(--status-critical-fg)'],
        cancelled: ['已取消', 'var(--text-muted)']
    };

    function getHostRow(hostId, hostIp) {
        let row = hostRows[hostId];
        if (row) return row;
        const el = document.createElement('div');
        el.style.cssText = 'margin-bottom: 0.6rem; padding: 0.6rem 0.75rem; border: 1px solid var(--border-subtle); border-radius: 8px; background: var(--surface-card);';
        el.innerHTML = `
            <div style="display: flex; justify-content: space-between; gap: 1rem; margin-bottom: 0.35rem; font-size: 0.85rem;">
                <span><span class="fd-ip" style="font-family: var(--font-mono); font-weight: 600;"></span>
                      <span class="fd-status" style="margin-left: 0.5rem;"></span></span>
                <span class="fd-detail" style="color: var(--text-muted); font-family: var(--font-mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"></span>
            </div>
            <div class="progress-bar"><div class="progress-fill" style="width: 0%;"></div></div>`;
        $('fdHostProgressList').appendChild(el);
        el.querySelector('.fd-ip').textContent = hostIp;
        row = { el, fill: el.querySelector('.progress-fill'), status: el.querySelector('.fd-status'),
            detail: el.querySelector('.fd-detail'), lastBytes: 0, lastTime: Date.now() };
        hostRows[hostId] = row;
        return row;
    }

    function setRowStatus(row, status) {
        const [text, color] = STATUS_TEXT[status] || [status, 'var(--text-muted)'];
        row.status.textContent = text;
        row.status.style.color = color;
        if (status !== 'running') {
            row.fill.style.width = '100%';
            row.fill.style.background = color;
        }
    }

    function updateFileProgress(d) {
        const row = getHostRow(d.hostId, d.hostIp);
        const now = Date.now();
        const elapsed = (now - row.lastTime) / 1000;
        let speed = '';
        if (elapsed > 0 && d.doneBytes >= row.lastBytes) {
            const v = (d.doneBytes - row.lastBytes) / elapsed;
            if (v > 0) speed = ` · ${formatBytes(v)}/s`;
        }
        row.lastBytes = d.doneBytes;
        row.lastTime = now;
        if (d.compressed) {
            // 压缩流无法预知最终大小，只显示已接收字节
            row.fill.style.width = '100%';
            row.fill.style.opacity = '0.4';
            row.detail.textContent = `压缩传输 · 已接收 ${formatBytes(d.transferred)}（原始 ${formatBytes(d.totalBytes)}）${speed}`;
            return;
        }
        const pct = d.totalBytes > 0 ? Math.round(d.doneBytes / d.totalBytes * 100) : 100;
        row.fill.style.width = `${pct}%`;
        row.detail.textContent = `${d.fileIndex}/${d.fileCount} ${d.fileName} · ${formatBytes(d.doneBytes)}/${formatBytes(d.totalBytes)}${speed}`;
    }

    function updateHostStatus(d) {
        const row = getHostRow(d.hostId, d.hostIp);
        setRowStatus(row, d.status);
        row.fill.style.opacity = '';
        if (d.stats) {
            const s = d.stats;
            row.detail.textContent = `下载 ${s.downloaded} 个 · ${formatBytes(s.bytes)}` +
                (s.skipped ? ` · 跳过 ${s.skipped}` : '') + (s.failed ? ` · 失败 ${s.failed}` : '');
        }
        if (d.error) row.detail.title = d.error;
    }

    // 独立事件通道，避免与其他页面的 task-progress 监听互相清除
    ipcRenderer.removeAllListeners('file-download-progress');
    ipcRenderer.on('file-download-progress', (event, d) => {
        if (!currentTaskId || String(d.taskId) !== String(currentTaskId)) return;
        switch (d.type) {
            case 'log':
                appendLog(d.message, d.logType);
                break;
            case 'file-progress':
                updateFileProgress(d);
                break;
            case 'host':
                updateHostStatus(d);
                break;
            case 'summary':
                setProgress(d.progress);
                $('fdSuccessCount').textContent = d.successCount;
                $('fdFailedCount').textContent = d.failedCount;
                $('fdEmptyCount').textContent = d.emptyCount;
                break;
            case 'completed':
                finishUi();
                currentTaskDir = d.taskDir || null;
                lastFailedHostIds = d.failedHostIds || [];
                $('fdOpenDirBtn').style.display = currentTaskDir ? 'inline-block' : 'none';
                $('fdRetryFailedBtn').style.display = lastFailedHostIds.length ? 'inline-block' : 'none';
                if (d.status === 'completed') {
                    const msg = `下载完成：${d.totalFiles} 个文件，${formatBytes(d.totalBytes)}；成功 ${d.successCount} 台，无文件 ${d.emptyCount} 台，失败 ${d.failedCount} 台`;
                    appendLog(msg, d.failedCount ? 'warning' : 'success');
                    showMessage(d.failedCount ? '下载完成，部分主机失败' : '下载完成', d.failedCount ? 'warning' : 'success');
                } else if (d.status === 'cancelled') {
                    appendLog('任务已取消', 'warning');
                    showMessage('下载任务已取消', 'warning');
                } else if (d.error) {
                    appendLog(`任务失败: ${d.error}`, 'error');
                }
                break;
        }
    });

    // ---------- 历史 ----------

    async function loadTaskHistory() {
        try {
            const tasks = (await taskService.getTasks())
                .filter(t => t.is_file_download === 1 || t.is_file_download === '1' || t.is_file_download === true)
                .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
            const tbody = document.querySelector('#fdTaskHistoryTable tbody');
            if (tasks.length === 0) {
                tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; color: var(--text-muted);">暂无执行历史</td></tr>';
                return;
            }
            const statusMap = {
                completed: ['已完成', 'success'], failed: ['失败', 'danger'], running: ['运行中', 'primary'],
                cancelled: ['已取消', 'secondary'], pending: ['等待中', 'secondary']
            };
            tbody.innerHTML = tasks.map(t => {
                const [text, cls] = statusMap[t.status] || ['等待中', 'secondary'];
                const params = t.parameters || {};
                const patterns = params.patterns || [];
                const dir = params.taskDir || '';
                return `<tr>
                    <td>${t.id}</td>
                    <td>${escapeHtml(t.task_name)}</td>
                    <td style="font-family: var(--font-mono); font-size: 0.8rem; max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(patterns.join('\n'))}">${escapeHtml(patterns.join(', ') || '-')}</td>
                    <td>${t.total_hosts || 0}</td>
                    <td><span class="badge badge-success">${t.success_hosts || 0}</span> / <span class="badge badge-danger">${t.failed_hosts || 0}</span></td>
                    <td><span class="badge badge-${cls}">${text}</span></td>
                    <td>${t.created_at ? new Date(t.created_at).toLocaleString('zh-CN') : '-'}</td>
                    <td>${dir ? `<button class="btn btn-sm btn-secondary fd-open-dir-btn" data-dir="${escapeHtml(dir)}">打开目录</button>` : '-'}</td>
                </tr>`;
            }).join('');
        } catch (e) {
            console.error('加载下载历史失败:', e);
        }
    }

    window.FileDownloadPage = {
        _initialized: false,
        init() {
            if (!this._initialized) {
                this._initialized = true;
                init();
            } else {
                loadTaskHistory();
            }
        }
    };
})();
