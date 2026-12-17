// 极简技能库（v2）：技能库列表、统一双栏工作台（1 脚本 + 1 提示词 + AI 辅助）、导入导出、运行记录。
// 运行弹窗与报告结果页见 skillsRun.js，共用 window.Skx 命名空间。
(function () {
    'use strict';

    const { ipcRenderer } = require('electron');

    // ------------------------------------------------------------------
    // 公共工具
    // ------------------------------------------------------------------
    async function call(name, ...args) {
        const r = await ipcRenderer.invoke(`skill:${name}`, ...args);
        if (!r || !r.success) {
            const e = new Error((r && r.message) || '操作失败');
            e.issues = r && r.issues;
            e.riskKeys = r && r.riskKeys;
            throw e;
        }
        return r.data;
    }

    const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

    function notify(msg, type = 'info') {
        const n = window.Utils && window.Utils.notify;
        if (n && n[type]) n[type](msg); else if (n && n.info) n.info(msg); else console.log(`[${type}] ${msg}`);
    }

    function copyText(text) {
        try { require('electron').clipboard.writeText(String(text || '')); notify('已复制到剪贴板', 'success'); }
        catch (e) { navigator.clipboard && navigator.clipboard.writeText(String(text || '')); }
    }

    function fmtTime(iso) {
        if (!iso) return '';
        const d = new Date(iso);
        const p = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    function fmtAgo(iso) {
        if (!iso) return '';
        const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
        if (s < 60) return '刚刚';
        if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
        if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
        if (s < 86400 * 30) return `${Math.floor(s / 86400)} 天前`;
        return fmtTime(iso).slice(0, 10);
    }

    async function confirmBox(message, title = '确认') {
        if (window.Utils && window.Utils.confirm) return window.Utils.confirm(message, title);
        return window.confirm(message);
    }

    function renderMd(src) {
        if (window.TerminalAiPanel && window.TerminalAiPanel.renderMarkdown) {
            return window.TerminalAiPanel.renderMarkdown(src);
        }
        return { html: `<pre class="skx-pre">${esc(src)}</pre>`, codes: [] };
    }

    function bindMdCodes(container, codes) {
        container.querySelectorAll('[data-code-act="copy"]').forEach(btn => {
            btn.addEventListener('click', () => copyText(codes[Number(btn.dataset.code)] || ''));
        });
    }

    // ---- 事件总线 ----
    const listeners = new Set();
    ipcRenderer.on('skill:event', (e, payload) => {
        for (const fn of [...listeners]) {
            try { fn(payload); } catch (err) { console.error('[skills] 事件处理失败', err); }
        }
    });
    function onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); }

    // ---- 下拉菜单 ----
    let openMenuEl = null;
    function closeMenu() { if (openMenuEl) { openMenuEl.remove(); openMenuEl = null; } }
    document.addEventListener('mousedown', e => { if (openMenuEl && !openMenuEl.contains(e.target)) closeMenu(); });
    window.addEventListener('blur', closeMenu);

    function showMenu(anchor, items, { align = 'left' } = {}) {
        closeMenu();
        const el = document.createElement('div');
        el.className = 'skx-menu';
        el.innerHTML = items.map((it, i) => {
            if (it.sep) return '<div class="skx-menu-sep"></div>';
            if (it.head) return `<div class="skx-menu-head">${esc(it.head)}</div>`;
            return `<div class="skx-menu-item${it.danger ? ' danger' : ''}" data-i="${i}" ${it.disabled ? 'style="opacity:.45;pointer-events:none"' : ''}>${esc(it.label)}</div>`;
        }).join('');
        document.body.appendChild(el);
        const r = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, bottom: anchor.y, top: anchor.y };
        const w = el.offsetWidth, h = el.offsetHeight;
        let left = align === 'right' ? r.right - w : r.left;
        let top = r.bottom + 4;
        if (left + w > window.innerWidth - 8) left = window.innerWidth - w - 8;
        if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 4);
        el.style.left = `${Math.max(8, left)}px`;
        el.style.top = `${top}px`;
        el.addEventListener('click', e => {
            const item = e.target.closest('.skx-menu-item');
            if (!item) return;
            const it = items[Number(item.dataset.i)];
            closeMenu();
            if (it && it.onClick) it.onClick();
        });
        openMenuEl = el;
        return el;
    }

    // ---- 浮层面板 ----
    const overlays = [];
    document.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || !overlays.length) return;
        const top = overlays[overlays.length - 1];
        if (top.escClose !== false) top.close();
    });

    function overlay(opts = {}) {
        const wrap = document.createElement('div');
        wrap.className = 'skx-overlay';
        wrap.innerHTML = `
            <div class="skx-panel${opts.full ? ' full' : ''}" style="max-width:${opts.width || '760px'}">
                <div class="skx-panel-head"><h3></h3><div class="skx-head-extra skx-row"></div><button class="skx-close" title="关闭">&times;</button></div>
                <div class="skx-panel-body${opts.flush ? ' flush' : ''}"></div>
                <div class="skx-panel-foot${opts.footer === false ? ' skx-hidden' : ''}"></div>
            </div>`;
        document.body.appendChild(wrap);
        const o = {
            el: wrap,
            head: wrap.querySelector('.skx-head-extra'),
            body: wrap.querySelector('.skx-panel-body'),
            foot: wrap.querySelector('.skx-panel-foot'),
            escClose: opts.escClose,
            closed: false,
            setTitle(t) { wrap.querySelector('h3').textContent = t; },
            close() {
                if (o.closed) return;
                if (opts.beforeClose && opts.beforeClose() === false) return;
                o.closed = true;
                wrap.remove();
                const i = overlays.indexOf(o);
                if (i >= 0) overlays.splice(i, 1);
                if (opts.onClose) opts.onClose();
            }
        };
        o.setTitle(opts.title || '');
        if (typeof opts.footer === 'string') o.foot.innerHTML = opts.footer;
        wrap.querySelector('.skx-close').addEventListener('click', () => o.close());
        overlays.push(o);
        return o;
    }

    async function ensureAiConfigured() {
        try {
            const r = await ipcRenderer.invoke('ai:getSettings');
            const d = r && r.data;
            if (!d || !d.baseUrl || !d.model || !d.hasKey) {
                notify('请先在 设置 → 大模型接入 中配置大模型', 'warning');
                return false;
            }
            return true;
        } catch (e) { return true; }
    }

    let hostCache = null;
    async function loadHosts(force = false) {
        if (!hostCache || force) {
            try { hostCache = await new window.HostService().loadHosts(); } catch (e) { hostCache = []; }
        }
        return hostCache;
    }
    function hostName(h) { return h ? (h.hostname || h.name || h.ip || `#${h.id}`) : ''; }

    const SEVERITY_LABEL = { critical: '严重', warning: '警告', normal: '正常', unknown: '未知' };

    // ------------------------------------------------------------------
    // 技能库列表页面
    // ------------------------------------------------------------------
    const state = { packs: [], search: '', tag: '', loaded: false };

    async function refresh() {
        try {
            state.packs = await call('list');
            state.loaded = true;
            renderLibrary();
        } catch (e) {
            notify(`加载技能库失败：${e.message}`, 'error');
        }
    }

    function filtered() {
        const q = state.search.trim().toLowerCase();
        return state.packs.filter(p => {
            if (state.tag && !(p.tags || []).includes(state.tag)) return false;
            if (q && !`${p.name} ${p.description} ${p.id} ${(p.tags || []).join(' ')}`.toLowerCase().includes(q)) return false;
            return true;
        });
    }

    function lastRunText(p) {
        const r = p.last_run;
        if (!r) return '<span class="skx-faint">还没有运行过</span>';
        const s = r.summary || {};
        const badge = s.critical
            ? `<span class="skx-badge critical">${s.critical} 严重</span>`
            : s.warning
                ? `<span class="skx-badge warning">${s.warning} 警告</span>`
                : s.failed
                    ? `<span class="skx-badge fail">${s.failed} 失败</span>`
                    : '<span class="skx-badge ok">正常</span>';
        return `<a href="#" data-act="open-run" data-run="${esc(r.id)}">${fmtAgo(r.at)} · ${s.hosts || 0} 台</a> ${badge}`;
    }

    function cardHtml(p) {
        const tags = (p.tags || []).slice(0, 4).map(t => `<span class="skx-chip">${esc(t)}</span>`).join('');
        const mod = p.modified ? '<span class="skx-badge info" title="已修改内置默认内容，编辑页可随时恢复默认">已自定义</span>' : '';
        return `
            <div class="skx-card" data-id="${esc(p.id)}">
                <div class="skx-card-title">
                    <button class="skx-pin${p.pinned ? ' on' : ''}" data-act="pin" title="${p.pinned ? '取消置顶' : '置顶（同时出现在主机和终端的右键菜单中）'}">${p.pinned ? '★' : '☆'}</button>
                    <span class="name" data-act="edit">${esc(p.name)}</span>
                    ${mod}
                </div>
                <div class="skx-card-desc">${esc(p.description || '一个只读采集脚本 + 一段 AI 分析提示词')}</div>
                <div class="skx-card-meta">${tags}</div>
                <div class="skx-card-meta">${lastRunText(p)}</div>
                <div class="skx-card-foot">
                    <button class="btn btn-primary btn-sm" data-act="run">运行</button>
                    <button class="btn btn-secondary btn-sm" data-act="edit">编辑</button>
                    <span class="skx-grow"></span>
                    <button class="btn btn-secondary btn-sm" data-act="more" title="更多操作">⋯</button>
                </div>
            </div>`;
    }

    function renderLibrary() {
        const root = document.getElementById('skillsContent');
        if (!root) return;
        const tagSel = document.getElementById('skillsTagFilter');
        if (tagSel) {
            const tags = [...new Set(state.packs.flatMap(p => p.tags || []))].sort();
            const cur = state.tag;
            tagSel.innerHTML = '<option value="">全部标签</option>' + tags.map(t => `<option value="${esc(t)}" ${t === cur ? 'selected' : ''}>${esc(t)}</option>`).join('');
        }
        const list = filtered();
        const mine = list.filter(p => p.source !== 'builtin');
        const builtin = list.filter(p => p.source === 'builtin');
        const section = (title, items) => `
            <div class="skx-section-title">${title}<span class="skx-faint" style="font-weight:400">${items.length}</span></div>
            <div class="skx-grid">${items.map(cardHtml).join('')}</div>`;

        const intro = !mine.length && !state.search && !state.tag
            ? `<div class="skx-tipbar">
                <span class="skx-grow"><b>每个技能 = 1 个只读脚本 + 1 段 AI 提示词。</b>直接运行下方内置技能，或点「新建技能」粘贴脚本 / 让 AI 帮你写，也可直接把 <code>.md</code> 技能文件拖到这里导入。</span>
                <button class="btn btn-primary btn-sm" data-act="new">新建技能</button>
               </div>`
            : '';

        if (!list.length) {
            root.innerHTML = '<div class="skx-empty"><h3>没有匹配的技能</h3><div>试试清空搜索条件，或者新建一个技能。</div></div>';
            return;
        }
        root.innerHTML = intro
            + (mine.length ? section('我的技能', mine) : '')
            + (builtin.length ? section('内置技能', builtin) : '');
    }

    function bindLibrary() {
        const root = document.getElementById('skillsContent');
        if (!root || root._skxBound) return;
        root._skxBound = true;
        root.addEventListener('click', async e => {
            const a = e.target.closest('[data-act]');
            if (!a) return;
            e.preventDefault();
            const card = a.closest('.skx-card');
            const id = card && card.dataset.id;
            const p = id && state.packs.find(x => x.id === id);
            switch (a.dataset.act) {
                case 'run': return window.Skx.openRunDialog({ skillId: id });
                case 'edit': return openWorkbench({ id });
                case 'pin':
                    await call('setPinned', id, !p.pinned).catch(err => notify(err.message, 'error'));
                    return refresh();
                case 'more': return showMenu(a, cardMenu(p), { align: 'right' });
                case 'open-run': return window.Skx.openRunView(a.dataset.run);
                case 'new': return openWorkbench({});
                default: return undefined;
            }
        });
        document.getElementById('skillsSearch')?.addEventListener('input', e => { state.search = e.target.value; renderLibrary(); });
        document.getElementById('skillsTagFilter')?.addEventListener('change', e => { state.tag = e.target.value; renderLibrary(); });
        document.getElementById('skillsNewBtn')?.addEventListener('click', () => openWorkbench({}));
        document.getElementById('skillsImportBtn')?.addEventListener('click', () => openImport());
        document.getElementById('skillsRunsBtn')?.addEventListener('click', () => openRunHistory());
        document.getElementById('skillsMoreBtn')?.addEventListener('click', e => showMenu(e.currentTarget, [
            { label: '导入技能（.md / .wxskill）…', onClick: () => openImport() },
            { label: '导出全部我的技能…', onClick: () => exportSkills(state.packs.filter(p => p.source !== 'builtin').map(p => p.id)) },
            { sep: true },
            { label: '恢复已隐藏的内置技能', onClick: async () => { const n = await call('restoreHidden'); notify(n ? `已恢复 ${n} 个内置技能` : '没有隐藏的内置技能', 'success'); refresh(); } }
        ], { align: 'right' }));

        // 拖拽导入
        const page = document.getElementById('page-skills');
        page.addEventListener('dragover', e => { if ([...(e.dataTransfer.types || [])].includes('Files')) e.preventDefault(); });
        page.addEventListener('drop', async e => {
            const files = [...(e.dataTransfer.files || [])].filter(f => /\.(md|wxskill|txt|json|sh)$/i.test(f.name));
            if (!files.length) return;
            e.preventDefault();
            const texts = [];
            for (const f of files) {
                try { texts.push(await call('readDroppedFile', f.path)); } catch (err) { notify(`${f.name}：${err.message}`, 'error'); }
            }
            if (texts.length) openImport({ files: texts });
        });
        onEvent(ev => {
            if (ev.type === 'run_done' && isPageVisible()) refreshSoon();
        });
    }

    let refreshTimer = null;
    function refreshSoon() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 400); }
    function isPageVisible() { const p = document.getElementById('page-skills'); return p && p.style.display !== 'none'; }

    function cardMenu(p) {
        const items = [
            { label: '运行', onClick: () => window.Skx.openRunDialog({ skillId: p.id }) },
            { label: '编辑', onClick: () => openWorkbench({ id: p.id }) },
            { label: '复制一份', onClick: () => cloneSkill(p.id) },
            { label: '运行记录', onClick: () => openRunHistory(p.id) },
            { sep: true },
            { label: p.pinned ? '取消置顶' : '置顶到右键菜单', onClick: async () => { await call('setPinned', p.id, !p.pinned); refresh(); } },
            { label: '导出为 .md 文件…', onClick: () => exportSkills([p.id]) },
            { label: '复制 Markdown（分享）', onClick: async () => copyText(await call('exportText', p.id)) }
        ];
        if (p.modified && p.has_builtin_default) {
            items.push({ sep: true }, { label: '恢复内置默认版本', onClick: () => resetBuiltinSkill(p) });
        }
        items.push({ sep: true }, { label: p.source === 'builtin' ? '隐藏' : '删除', danger: true, onClick: () => removeSkill(p) });
        return items;
    }

    async function cloneSkill(id) {
        try {
            const c = await call('clone', id);
            notify(`已复制为「${c.name}」`, 'success');
            await refresh();
            openWorkbench({ id: c.id });
        } catch (e) { notify(e.message, 'error'); }
    }

    async function resetBuiltinSkill(p) {
        if (!(await confirmBox(`将「${p.name}」恢复为内置默认脚本和提示词？你所做的自定义修改会被覆盖。`, '恢复默认'))) return;
        try {
            await call('resetBuiltin', p.id);
            notify('已恢复为默认版本', 'success');
            refresh();
        } catch (e) { notify(e.message, 'error'); }
    }

    async function removeSkill(p) {
        const ok = await confirmBox(
            p.source === 'builtin'
                ? `隐藏内置技能「${p.name}」？可在「更多 → 恢复已隐藏的内置技能」中找回。`
                : `删除技能「${p.name}」？历史运行记录会保留。`,
            p.source === 'builtin' ? '隐藏技能' : '删除技能'
        );
        if (!ok) return;
        try { await call('remove', p.id); refresh(); } catch (e) { notify(e.message, 'error'); }
    }

    async function exportSkills(ids) {
        if (!ids.length) return notify('没有可导出的技能', 'warning');
        try {
            const r = await call('exportFiles', ids);
            if (!r.canceled) notify(`已导出 ${r.count} 个技能`, 'success');
        } catch (e) { notify(e.message, 'error'); }
    }

    // ------------------------------------------------------------------
    // 统一双栏工作台（新建 / 直接编辑 / AI 辅助 / 一键试跑）
    // ------------------------------------------------------------------
    const QUICK_EXAMPLES = [
        '排查 Nginx 502/504 错误',
        'MySQL 慢查询与连接数排查',
        'Redis 内存与持久化巡检',
        '定位磁盘爆满与大文件',
        'Docker 容器异常状态排查'
    ];

    async function openWorkbench({ id = null, preset = null, fixContext = null } = {}) {
        let data = {
            id: '',
            name: '',
            description: '',
            tags: [],
            script: '#!/usr/bin/env bash\nexport LC_ALL=C\n\necho "=== 基本信息 ==="\nhostname\nuptime\n',
            prompt: '',
            timeout_sec: 120,
            sudo: false,
            source: 'local',
            modified: false,
            has_builtin_default: false
        };
        const isNew = !id;
        if (id) {
            try { data = await call('get', id); } catch (e) { return notify(e.message, 'error'); }
        } else if (preset) {
            data = { ...data, ...preset, id: '' };
        }

        const o = overlay({ title: isNew ? '新建技能' : `编辑：${data.name}`, width: '1180px', full: true, flush: true });
        o.body.classList.add('flush');

        const updateHeader = () => {
            o.setTitle(data.id ? `编辑：${data.name || '未命名'}` : '新建技能');
            o.head.innerHTML = [
                data.source === 'builtin' ? '<span class="skx-badge">内置</span>' : '',
                data.modified ? '<span class="skx-badge info">已自定义</span>' : ''
            ].join('');
        };
        updateHeader();

        const showExamples = isNew && !preset;
        o.body.innerHTML = `
            <div class="skx-wb">
                <div class="skx-wb-top">
                    <div class="skx-wb-meta">
                        <input class="form-control" data-f="name" placeholder="技能名称，例如：Nginx 502 排查" value="${esc(data.name)}">
                        <input class="form-control" data-f="description" placeholder="一句话说明解决什么问题（选填）" value="${esc(data.description)}">
                        <input class="form-control" data-f="tags" placeholder="标签，逗号分隔（如 故障排查, Nginx）" value="${esc((data.tags || []).join(', '))}">
                    </div>
                    <div class="skx-wb-ai">
                        <span style="font-size:13px;font-weight:600;white-space:nowrap">✨ AI 助手</span>
                        <input class="form-control" data-role="ai-input" placeholder="${isNew ? '一句话描述想排查或巡检什么，AI 直接帮你写出脚本和提示词…' : '告诉 AI 想怎么改，例如：增加磁盘 IO 检查、把磁盘告警阈值调到 80%…'}">
                        <button class="btn btn-primary btn-sm" data-act="ai-gen">${isNew ? '一键生成' : 'AI 修改'}</button>
                    </div>
                    ${showExamples ? `<div class="skx-wb-examples"><span class="skx-muted">试试：</span>${QUICK_EXAMPLES.map(x => `<span class="skx-wb-ex" data-ex="${esc(x)}">${esc(x)}</span>`).join('')}</div>` : ''}
                    <div data-role="banner" class="skx-hidden"></div>
                </div>
                <div class="skx-wb-panes">
                    <div class="skx-wb-pane">
                        <div class="skx-wb-pane-head">
                            <span>1. 只读采集脚本（Bash）</span>
                            <span class="skx-grow"></span>
                            <label class="skx-wb-opt">超时 <input class="form-control" type="number" min="5" max="600" data-f="timeout_sec" value="${data.timeout_sec}"> 秒</label>
                            <label class="skx-wb-opt" style="cursor:pointer"><input type="checkbox" data-f="sudo" ${data.sudo ? 'checked' : ''}> sudo</label>
                        </div>
                        <textarea class="skx-mono" data-f="script" spellcheck="false" placeholder="#!/usr/bin/env bash&#10;在这里编写或粘贴只读采集脚本（支持 === 段落标题 === 分段）">${esc(data.script)}</textarea>
                    </div>
                    <div class="skx-wb-pane">
                        <div class="skx-wb-pane-head">
                            <span>2. AI 分析提示词</span>
                            <span class="skx-grow"></span>
                            <button class="btn btn-secondary btn-sm" data-act="ai-prompt" title="让 AI 阅读左侧脚本，自动写出配套分析提示词">✨ 根据脚本生成提示词</button>
                        </div>
                        <textarea data-f="prompt" placeholder="写清楚 AI 应该重点看哪些指标、什么数值算警告/严重、常见根因是什么、给建议时需要注意什么。&#10;&#10;留空也可以直接运行，平台会自动使用通用分析指令。">${esc(data.prompt)}</textarea>
                    </div>
                </div>
            </div>`;

        const renderFoot = () => {
            o.foot.innerHTML = `
                ${data.modified && data.has_builtin_default ? '<button class="btn btn-secondary" data-act="reset">恢复默认</button>' : ''}
                ${data.id ? '<button class="btn btn-secondary" data-act="runs">运行记录</button>' : ''}
                <span class="skx-grow" data-role="status">保存时自动进行只读安全扫描，不修改远端主机状态</span>
                <button class="btn btn-secondary" data-act="trial">试跑一台</button>
                <button class="btn btn-primary" data-act="save">保存</button>`;
        };
        renderFoot();

        const $ = sel => o.body.querySelector(sel);
        const banner = $('[data-role="banner"]');
        const aiInput = $('[data-role="ai-input"]');
        const scriptEl = $('[data-f="script"]');

        // 脚本框支持 Tab 键输入 4 个空格
        scriptEl.addEventListener('keydown', e => {
            if (e.key !== 'Tab') return;
            e.preventDefault();
            const s = scriptEl.selectionStart, end = scriptEl.selectionEnd;
            scriptEl.value = scriptEl.value.slice(0, s) + '    ' + scriptEl.value.slice(end);
            scriptEl.selectionStart = scriptEl.selectionEnd = s + 4;
        });

        function readForm() {
            return {
                id: data.id || undefined,
                name: $('[data-f="name"]').value.trim(),
                description: $('[data-f="description"]').value.trim(),
                tags: $('[data-f="tags"]').value.split(/[,，]/).map(s => s.trim()).filter(Boolean),
                script: scriptEl.value,
                prompt: $('[data-f="prompt"]').value,
                timeout_sec: Number($('[data-f="timeout_sec"]').value) || 120,
                sudo: $('[data-f="sudo"]').checked
            };
        }

        function writeForm(s) {
            if (s.name !== undefined) $('[data-f="name"]').value = s.name;
            if (s.description !== undefined) $('[data-f="description"]').value = s.description;
            if (s.tags !== undefined) $('[data-f="tags"]').value = (s.tags || []).join(', ');
            if (s.script !== undefined) scriptEl.value = s.script;
            if (s.prompt !== undefined) $('[data-f="prompt"]').value = s.prompt;
            if (s.timeout_sec !== undefined) $('[data-f="timeout_sec"]').value = s.timeout_sec;
            if (s.sudo !== undefined) $('[data-f="sudo"]').checked = !!s.sudo;
        }

        function setBanner(html, type = '') {
            if (!html) { banner.className = 'skx-hidden'; banner.innerHTML = ''; return; }
            banner.className = `skx-note ${type}`;
            banner.style.marginBottom = '0';
            banner.innerHTML = html;
        }

        function setBusy(btn, busy, label) {
            if (!btn) return;
            if (busy) {
                btn._orig = btn.innerHTML;
                btn.disabled = true;
                btn.innerHTML = `<span class="skx-spinner"></span> ${esc(label || '处理中…')}`;
            } else {
                btn.disabled = false;
                if (btn._orig) btn.innerHTML = btn._orig;
            }
        }

        async function runAiGenerate() {
            const req = aiInput.value.trim();
            if (!req) return aiInput.focus();
            if (!(await ensureAiConfigured())) return;
            const btn = $('[data-act="ai-gen"]');
            setBusy(btn, true, '生成中…');
            setBanner('');
            try {
                const cur = readForm();
                // 新建且仍是默认占位脚本时，视为从零生成
                const isPlaceholder = !data.id && cur.script.trim() === '#!/usr/bin/env bash\nexport LC_ALL=C\n\necho "=== 基本信息 ==="\nhostname\nuptime' && !cur.prompt.trim();
                const res = await call('ai:generate', { requirement: req, current: isPlaceholder ? null : cur });
                writeForm(res.skill);
                aiInput.value = '';
                const highOrErr = (res.issues || []).filter(i => i.level === 'error' || i.level === 'risk_high');
                if (highOrErr.length) {
                    setBanner(`AI 已生成内容，但安全检查发现 ${highOrErr.length} 个需要修改的问题：${highOrErr.map(i => esc(i.message)).join('；')}`, 'warn');
                } else {
                    setBanner('✓ AI 已填充脚本和提示词。你可以直接点「试跑一台」验证效果，或手动微调后保存。');
                }
                notify('AI 生成完成', 'success');
            } catch (e) {
                notify(`AI 生成失败：${e.message}`, 'error');
            } finally {
                setBusy(btn, false);
            }
        }

        async function runAiPrompt() {
            const cur = readForm();
            if (!cur.script.trim()) return notify('请先在左侧输入或粘贴采集脚本', 'warning');
            if (!(await ensureAiConfigured())) return;
            const btn = $('[data-act="ai-prompt"]');
            setBusy(btn, true, '生成中…');
            try {
                const res = await call('ai:generatePrompt', cur);
                writeForm({ name: res.name, description: res.description, tags: res.tags, prompt: res.prompt });
                notify('提示词已生成', 'success');
            } catch (e) {
                notify(`生成提示词失败：${e.message}`, 'error');
            } finally {
                setBusy(btn, false);
            }
        }

        async function runAiFix(issuesText, envText) {
            if (!(await ensureAiConfigured())) return;
            const btn = $('[data-act="ai-gen"]');
            setBusy(btn, true, '修复中…');
            setBanner('正在让 AI 根据运行报错自动修复脚本…');
            try {
                const res = await call('ai:fix', { skill: readForm(), issuesText, envText });
                writeForm(res.skill);
                setBanner(`✓ AI 已修复脚本${res.skill.note ? `（${esc(res.skill.note)}）` : ''}，建议点击「试跑一台」重新验证。`);
                notify('脚本已修复', 'success');
            } catch (e) {
                setBanner(`自动修复失败：${esc(e.message)}`, 'err');
            } finally {
                setBusy(btn, false);
            }
        }

        o.body.addEventListener('click', e => {
            const ex = e.target.closest('[data-ex]');
            if (ex) { aiInput.value = ex.dataset.ex; runAiGenerate(); return; }
            const act = e.target.closest('[data-act]')?.dataset.act;
            if (act === 'ai-gen') runAiGenerate();
            if (act === 'ai-prompt') runAiPrompt();
            if (act === 'auto-fix' && fixContext) runAiFix(fixContext.issuesText, fixContext.envText);
        });
        aiInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); runAiGenerate(); } });

        o.foot.addEventListener('click', async e => {
            const act = e.target.closest('[data-act]')?.dataset.act;
            if (!act) return;
            if (act === 'runs' && data.id) return openRunHistory(data.id);
            if (act === 'reset' && data.id) {
                if (!(await confirmBox(`将「${data.name}」恢复为内置默认内容？`, '恢复默认'))) return;
                try {
                    data = await call('resetBuiltin', data.id);
                    writeForm(data);
                    updateHeader();
                    renderFoot();
                    setBanner('已恢复内置默认版本');
                    refresh();
                } catch (err) { notify(err.message, 'error'); }
                return;
            }
            if (act === 'trial') {
                const cur = readForm();
                if (!cur.script.trim()) return notify('请先编写采集脚本', 'warning');
                window.Skx.openRunDialog({
                    skillId: data.id || undefined,
                    trial: true,
                    overrideSkill: cur
                });
                return;
            }
            if (act === 'save') {
                const cur = readForm();
                try {
                    const saved = await saveWithRiskAck(acks => call('save', { ...cur, riskAck: acks }));
                    data = saved;
                    updateHeader();
                    renderFoot();
                    notify('已保存', 'success');
                    refresh();
                } catch (err) {
                    showIssues(err);
                }
            }
        });

        // 从运行结果页「去修复」跳转过来时，展示报错并支持一键让 AI 修复
        if (fixContext && fixContext.issuesText) {
            setBanner(`<b>上次运行发现问题：</b>${esc(fixContext.issuesText.slice(0, 300))} <button class="btn btn-primary btn-sm" style="margin-left:8px" data-act="auto-fix">✨ 让 AI 一键修复</button>`, 'warn');
        }
    }

    /** 保存或运行时遇到中危项：让用户逐项确认后重试 */
    async function saveWithRiskAck(fn) {
        try {
            return await fn([]);
        } catch (e) {
            if (!e.riskKeys || !e.riskKeys.length) throw e;
            const ok = await confirmRisks(e.riskKeys);
            if (!ok) throw new Error('已取消操作');
            return fn(e.riskKeys.map(k => k.key));
        }
    }

    function confirmRisks(riskKeys) {
        return new Promise(resolve => {
            const o = overlay({ title: '确认中危操作', width: '640px', onClose: () => resolve(false), footer: '<span class="skx-grow">勾选全部项目后才能继续</span><button class="btn btn-secondary" data-act="no">取消</button><button class="btn btn-warning" data-act="yes" disabled>确认并继续</button>' });
            o.body.innerHTML = `<div class="skx-note warn">以下命令不会修改系统，但可能影响目标进程或发送请求，请确认可接受。</div>
                ${riskKeys.map((k, i) => `<label class="skx-issue" style="cursor:pointer"><input type="checkbox" data-i="${i}"><span><b>第 ${k.issue.line} 行</b>：${esc(k.issue.message)}<br><code>${esc(k.issue.snippet || '')}</code></span></label>`).join('')}`;
            const yes = o.foot.querySelector('[data-act="yes"]');
            o.body.addEventListener('change', () => { yes.disabled = [...o.body.querySelectorAll('input')].some(c => !c.checked); });
            o.foot.addEventListener('click', e => {
                if (e.target.dataset.act === 'no') o.close();
                if (e.target.dataset.act === 'yes') { o.closed = true; o.el.remove(); overlays.splice(overlays.indexOf(o), 1); resolve(true); }
            });
        });
    }

    function issuesHtml(issues = []) {
        const lv = { error: ['fail', '错误'], risk_high: ['fail', '高危'], risk_medium: ['warn', '中危'], warning: ['warn', '警告'] };
        return `<div class="skx-issues">${issues.map(i => `<div class="skx-issue"><span class="skx-badge ${(lv[i.level] || ['', i.level])[0]}">${(lv[i.level] || ['', i.level])[1]}</span>
            <span class="skx-grow"><span class="skx-mono skx-muted">${esc(i.file || '')}${i.line ? `:${i.line}` : ''}</span> ${esc(i.message)}${i.snippet ? `<br><code>${esc(i.snippet)}</code>` : ''}</span></div>`).join('')}</div>`;
    }

    function showIssues(err) {
        if (!err.issues || !err.issues.length) return notify(err.message, 'error');
        const o = overlay({ title: err.message, width: '700px', footer: '<span class="skx-grow"></span><button class="btn btn-primary" data-act="ok">知道了</button>' });
        o.body.innerHTML = issuesHtml(err.issues.filter(i => i.level !== 'warning').concat(err.issues.filter(i => i.level === 'warning')));
        o.foot.addEventListener('click', () => o.close());
    }

    // ------------------------------------------------------------------
    // 运行记录
    // ------------------------------------------------------------------
    function runsTable(runs) {
        if (!runs.length) return '<div class="skx-empty" style="padding:24px">还没有运行记录</div>';
        return `<table class="skx-table"><thead><tr><th>时间</th><th>技能</th><th>主机</th><th>结论</th><th>补充说明</th><th style="width:130px"></th></tr></thead><tbody>
            ${runs.map(r => {
                const res = r.status === 'running' ? '<span class="skx-badge">运行中</span>'
                    : r.status === 'stopped' ? '<span class="skx-badge">已停止</span>'
                    : r.critical ? `<span class="skx-badge critical">${r.critical} 严重</span>`
                    : r.warning ? `<span class="skx-badge warning">${r.warning} 警告</span>`
                    : r.failed ? `<span class="skx-badge fail">${r.failed} 失败</span>`
                    : '<span class="skx-badge ok">正常</span>';
                return `<tr data-run="${esc(r.id)}"><td class="skx-mono">${fmtTime(r.created_at)}</td>
                    <td>${esc(r.skill_name)}${r.trigger === 'trial' ? ' <span class="skx-faint">· 试跑</span>' : ''}${r.keep ? ' ★' : ''}</td>
                    <td>${r.hosts} 台</td><td>${res}</td>
                    <td class="skx-muted">${esc((r.note || '').slice(0, 40) || '—')}</td>
                    <td><button class="btn btn-secondary btn-sm" data-act="view">查看</button> <button class="btn btn-secondary btn-sm" data-act="del">删除</button></td></tr>`;
            }).join('')}</tbody></table>`;
    }

    function bindRunsTable(root, reload) {
        root.addEventListener('click', async e => {
            const b = e.target.closest('[data-act]');
            const tr = e.target.closest('tr[data-run]');
            if (!b || !tr) return;
            if (b.dataset.act === 'view') window.Skx.openRunView(tr.dataset.run);
            if (b.dataset.act === 'del') {
                if (!(await confirmBox('删除这条运行记录及其原始输出？'))) return;
                try { await call('deleteRun', tr.dataset.run); reload(); } catch (err) { notify(err.message, 'error'); }
            }
        });
    }

    async function openRunHistory(skillId) {
        const o = overlay({ title: skillId ? '运行记录' : '全部运行记录', width: '960px', footer: false });
        const load = async () => {
            const runs = await call('listRuns', { skillId, limit: 200 });
            o.body.innerHTML = runsTable(runs);
        };
        bindRunsTable(o.body, load);
        await load();
    }

    // ------------------------------------------------------------------
    // 导入（支持 .md / .wxskill / .json / 纯 .sh）
    // ------------------------------------------------------------------
    function openImport({ text = '', files = [] } = {}) {
        const o = overlay({ title: '导入技能', width: '820px' });
        let queue = files.slice();
        let currentText = text;
        let parsed = null;

        const renderInput = () => {
            o.body.innerHTML = `
                <div class="skx-note">粘贴分享的 Markdown 技能、旧版 <code>.wxskill</code> 文本或任意只读 Shell 脚本，也可以选择本地文件导入。</div>
                <textarea class="form-control skx-mono" rows="16" spellcheck="false" placeholder="# 技能名称&#10;&#10;\`\`\`bash&#10;#!/usr/bin/env bash&#10;...&#10;\`\`\`&#10;&#10;## 分析提示词&#10;...">${esc(currentText)}</textarea>`;
            o.foot.innerHTML = '<button class="btn btn-secondary" data-act="pick">选择文件…</button><span class="skx-grow"></span><button class="btn btn-secondary" data-act="cancel">取消</button><button class="btn btn-primary" data-act="check">解析预览</button>';
        };

        const renderPreview = () => {
            const r = parsed;
            const s = r.skill || {};
            const blocking = (r.issues || []).filter(i => i.level === 'error' || i.level === 'risk_high');
            o.body.innerHTML = `
                ${r.legacy ? '<div class="skx-note">检测到旧版 .wxskill 格式，已自动合并为单脚本 + 提示词。</div>' : ''}
                ${blocking.length ? `<div class="skx-note err">发现 ${blocking.length} 个阻塞问题，请载入工作台修改后再保存。</div>` : '<div class="skx-note">只读安全检查通过，请核对脚本内容后导入。</div>'}
                ${(r.issues || []).length ? issuesHtml(r.issues) : ''}
                <div class="skx-field" style="margin-top:10px"><label>名称与说明</label><div><b>${esc(s.name || '（未命名）')}</b> · ${esc(s.description || '无说明')}</div></div>
                ${r.conflict ? `<div class="skx-field"><label>已存在同名 ID 技能「${esc(r.conflict.name)}」</label>
                    <select class="form-control" data-role="conflict" style="max-width:280px"><option value="copy">另存为新技能（推荐）</option><option value="overwrite">覆盖原技能</option></select></div>` : ''}
                <div class="skx-field"><label>采集脚本预览</label><pre class="skx-pre">${esc(s.script || '')}</pre></div>
                <div class="skx-field"><label>分析提示词预览</label><pre class="skx-pre">${esc(s.prompt || '（空）')}</pre></div>`;
            o.foot.innerHTML = `
                <button class="btn btn-secondary" data-act="back">返回</button>
                <span class="skx-grow">${queue.length ? `队列还有 ${queue.length} 个文件` : ''}</span>
                <button class="btn btn-secondary" data-act="edit-in-wb">载入工作台编辑</button>
                <button class="btn btn-primary" data-act="import" ${blocking.length ? 'disabled' : ''}>确认导入</button>`;
        };

        const checkText = async (txt) => {
            currentText = txt;
            try {
                parsed = await call('validate', { text: txt });
                renderPreview();
            } catch (e) { notify(e.message, 'error'); }
        };

        o.foot.addEventListener('click', async e => {
            const act = e.target.closest('[data-act]')?.dataset.act;
            if (!act) return;
            if (act === 'cancel') return o.close();
            if (act === 'back') return renderInput();
            if (act === 'pick') {
                const picked = await call('pickImportFiles');
                if (!picked.length) return;
                const valid = picked.filter(f => !f.error && f.text);
                picked.filter(f => f.error).forEach(f => notify(`${f.name}：${f.error}`, 'error'));
                if (!valid.length) return;
                queue = valid.slice(1);
                return checkText(valid[0].text);
            }
            if (act === 'check') {
                const txt = o.body.querySelector('textarea').value.trim();
                if (!txt) return notify('请粘贴内容或选择文件', 'warning');
                return checkText(txt);
            }
            if (act === 'edit-in-wb') {
                const s = (parsed && parsed.skill) || {};
                o.close();
                return openWorkbench({ preset: s });
            }
            if (act === 'import') {
                const s = parsed.skill;
                const conflictAction = o.body.querySelector('[data-role="conflict"]')?.value || 'copy';
                try {
                    const saved = await saveWithRiskAck(acks => call('save', { ...s, source: 'imported', conflictAction, riskAck: acks }));
                    notify(`已导入「${saved.name}」`, 'success');
                    refresh();
                    if (queue.length) { const next = queue.shift(); return checkText(next.text); }
                    o.close();
                } catch (err) { showIssues(err); }
            }
        });

        if (queue.length) { const first = queue.shift(); checkText(first.text); }
        else if (text) checkText(text);
        else renderInput();
    }

    // ------------------------------------------------------------------
    // 主机列表 / 终端的快捷入口
    // ------------------------------------------------------------------
    async function quickRunMenu(anchor, hostIds) {
        let menu = [];
        try { menu = await call('pinnedMenu'); } catch (e) { /* 忽略 */ }
        const items = [{ head: hostIds.length > 1 ? `对 ${hostIds.length} 台主机运行技能` : '运行技能' }];
        for (const s of menu) {
            items.push({ label: s.name, onClick: () => window.Skx.openRunDialog({ skillId: s.id, hostIds }) });
        }
        if (!menu.length) items.push({ label: '（可点击卡片星标置顶常用技能）', disabled: true });
        items.push({ sep: true }, { label: '选择其他技能…', onClick: () => window.Skx.openRunDialog({ hostIds }) });
        showMenu(anchor, items);
    }

    // ------------------------------------------------------------------
    // 导出
    // ------------------------------------------------------------------
    window.Skx = Object.assign(window.Skx || {}, {
        call, esc, notify, copyText, fmtTime, fmtAgo, confirmBox, renderMd, bindMdCodes, onEvent, showMenu, closeMenu, overlay,
        ensureAiConfigured, loadHosts, hostName, issuesHtml, showIssues, confirmRisks, saveWithRiskAck,
        SEVERITY_LABEL,
        refresh, openWorkbench, openImport, openRunHistory, quickRunMenu,
        state
    });

    window.SkillLibraryPage = {
        init() {
            bindLibrary();
            refresh();
        }
    };
})();
