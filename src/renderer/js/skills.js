// AI 技能包：技能库页面、公共工具（浮层、菜单）、导入、技能详情与编辑
// 运行与结果见 skillsRun.js，软件内生成见 skillsGen.js。三个文件共用 window.Skx 命名空间。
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
            const { html, codes } = window.TerminalAiPanel.renderMarkdown(src);
            return { html, codes };
        }
        return { html: `<pre class="skx-pre">${esc(src)}</pre>`, codes: [] };
    }

    /** 绑定 markdown 中代码块的「复制」按钮 */
    function bindMdCodes(container, codes) {
        container.querySelectorAll('[data-code-act="copy"]').forEach(btn => {
            btn.addEventListener('click', () => copyText(codes[Number(btn.dataset.code)] || ''));
        });
    }

    // ---- 事件总线（主进程 skill:event） ----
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

    /** items: [{ label, onClick, danger, sub, sep, head, disabled }] */
    function showMenu(anchor, items, { align = 'left' } = {}) {
        closeMenu();
        const el = document.createElement('div');
        el.className = 'skx-menu';
        el.innerHTML = items.map((it, i) => {
            if (it.sep) return '<div class="skx-menu-sep"></div>';
            if (it.head) return `<div class="skx-menu-head">${esc(it.head)}</div>`;
            return `<div class="skx-menu-item${it.danger ? ' danger' : ''}${it.sub ? ' sub' : ''}" data-i="${i}" ${it.disabled ? 'style="opacity:.45;pointer-events:none"' : ''}>${esc(it.label)}</div>`;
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

    /**
     * 打开浮层。返回 { el, body, foot, head, close, setTitle }
     * opts: { title, width, full, flush, footer: html, onClose, escClose }
     */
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

    const MODE_LABEL = { report: '报告', check: '检查' };
    const SEVERITY_LABEL = { critical: '严重', warning: '警告', normal: '正常', unknown: '未知' };
    const STATUS_LABEL = { ok: '正常', warn: '警告', fail: '不通过', unknown: '未知', skip: '不适用' };

    // ------------------------------------------------------------------
    // 技能库页面
    // ------------------------------------------------------------------
    const state = { packs: [], drafts: [], search: '', mode: '', tag: '', loaded: false };

    async function refresh() {
        try {
            const [packs, drafts] = await Promise.all([call('list'), call('gen:list')]);
            state.packs = packs;
            state.drafts = drafts;
            state.loaded = true;
            renderLibrary();
            updateNavDot();
        } catch (e) {
            notify(`加载技能库失败：${e.message}`, 'error');
        }
    }

    function updateNavDot() {
        const nav = document.querySelector('.nav-item[data-page="skills"]');
        if (!nav) return;
        const has = state.packs.some(p => p.builtin_update);
        let dot = nav.querySelector('.skx-nav-dot');
        if (has && !dot) {
            dot = document.createElement('span');
            dot.className = 'skx-nav-dot skx-dot warn';
            dot.style.marginLeft = 'auto';
            dot.title = '有内置技能更新';
            nav.appendChild(dot);
        } else if (!has && dot) dot.remove();
    }

    function filtered() {
        const q = state.search.trim().toLowerCase();
        return state.packs.filter(p => {
            if (state.mode && p.mode !== state.mode) return false;
            if (state.tag && !(p.tags || []).includes(state.tag)) return false;
            if (q && !`${p.name} ${p.description} ${p.id} ${(p.tags || []).join(' ')}`.toLowerCase().includes(q)) return false;
            return true;
        });
    }

    function lastRunText(p) {
        const r = p.last_run;
        if (!r) return '<span class="skx-faint">还没有运行过</span>';
        const s = r.summary || {};
        let res = '';
        if (p.mode === 'check') res = s.fail || s.warn ? `<span class="skx-badge fail">${s.fail || 0} 不通过</span><span class="skx-badge warn">${s.warn || 0} 警告</span>` : '<span class="skx-badge ok">全部正常</span>';
        else res = s.critical ? `<span class="skx-badge critical">${s.critical} 严重</span>` : s.warning ? `<span class="skx-badge warning">${s.warning} 警告</span>` : '';
        return `<a href="#" data-act="open-run" data-run="${esc(r.id)}">${fmtAgo(r.at)} · ${s.hosts || 0} 台</a> ${res}`;
    }

    function cardHtml(p) {
        const tags = (p.tags || []).slice(0, 4).map(t => `<span class="skx-chip">${esc(t)}</span>`).join('');
        const update = p.builtin_update ? `<span class="skx-badge update" data-act="builtin-update" title="内置版本 ${esc(p.builtin_update.to)} 可用">内置版本有更新</span>` : '';
        const review = p.review && p.review.verdict === 'needs_fix' && !p.review.stale ? `<span class="skx-badge warn" title="独立审查发现问题">审查 ${p.review.issues} 项</span>` : '';
        return `
            <div class="skx-card" data-id="${esc(p.id)}">
                <div class="skx-card-title">
                    <button class="skx-pin${p.pinned ? ' on' : ''}" data-act="pin" title="${p.pinned ? '取消置顶' : '置顶（同时出现在主机和终端的右键菜单中）'}">${p.pinned ? '★' : '☆'}</button>
                    <span class="name" data-act="open">${esc(p.name)}</span>
                    <span class="skx-badge ${p.mode}">${MODE_LABEL[p.mode] || p.mode}</span>
                </div>
                <div class="skx-card-desc">${esc(p.description || '')}</div>
                <div class="skx-card-meta">${tags}${update}${review}</div>
                <div class="skx-card-meta">${lastRunText(p)}</div>
                <div class="skx-card-foot">
                    <button class="btn btn-primary btn-sm" data-act="run">运行</button>
                    <button class="btn btn-secondary btn-sm" data-act="open">查看</button>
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
        const drafts = state.drafts.length ? `
            <div class="skx-drafts">
                <span class="skx-muted" style="font-size:12.5px;align-self:center">未完成的草稿：</span>
                ${state.drafts.map(d => `<span class="skx-draft-chip" data-act="open-gen" data-gen="${esc(d.id)}"><span class="skx-dot ${d.stage === 'ready' ? 'ok' : d.step ? 'running' : ''}"></span>${esc(d.title || '未命名')}<span class="skx-faint">${fmtAgo(d.updated_at)}</span></span>`).join('')}
            </div>` : '';
        const section = (title, items, emptyHtml) => `
            <div class="skx-section-title">${title}<span class="skx-faint" style="font-weight:400">${items.length}</span></div>
            ${items.length ? `<div class="skx-grid">${items.map(cardHtml).join('')}</div>` : emptyHtml}`;
        const noMine = state.search || state.mode || state.tag
            ? '<div class="skx-faint" style="font-size:12.5px;padding:4px 0 8px">没有匹配的技能</div>'
            : `<div class="skx-empty"><h3>还没有自己的技能</h3><div>直接运行下方的内置技能，或者用一句话让 AI 帮你生成一个专项排查/巡检技能。</div>
               <div style="margin-top:14px"><button class="btn btn-primary" data-act="new">新建技能</button></div></div>`;
        root.innerHTML = drafts
            + (mine.length || !(state.search || state.mode || state.tag) ? section('我的技能', mine, noMine) : '')
            + section('内置技能', builtin, '<div class="skx-faint" style="font-size:12.5px">没有匹配的内置技能</div>');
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
                case 'open': return openSkill(id);
                case 'pin':
                    await call('setPinned', id, !p.pinned).catch(err => notify(err.message, 'error'));
                    return refresh();
                case 'more': return showMenu(a, cardMenu(p), { align: 'right' });
                case 'open-run': return window.Skx.openRunView(a.dataset.run);
                case 'open-gen': return window.Skx.openGen({ sessionId: a.dataset.gen });
                case 'builtin-update': return openBuiltinUpdate(id);
                case 'new': return window.Skx.openGen({});
                default: return undefined;
            }
        });
        document.getElementById('skillsSearch')?.addEventListener('input', e => { state.search = e.target.value; renderLibrary(); });
        document.getElementById('skillsModeFilter')?.addEventListener('change', e => { state.mode = e.target.value; renderLibrary(); });
        document.getElementById('skillsTagFilter')?.addEventListener('change', e => { state.tag = e.target.value; renderLibrary(); });
        document.getElementById('skillsNewBtn')?.addEventListener('click', () => window.Skx.openGen({}));
        document.getElementById('skillsRunsBtn')?.addEventListener('click', () => openRunHistory());
        document.getElementById('skillsMoreBtn')?.addEventListener('click', e => showMenu(e.currentTarget, [
            { label: '导入技能…', onClick: () => openImport() },
            { label: '在外部 AI 中生成…', onClick: () => openExternalAi() },
            { label: '导出全部我的技能…', onClick: () => exportSkills(state.packs.filter(p => p.source !== 'builtin').map(p => p.id)) },
            { sep: true },
            { label: '恢复已隐藏的内置技能', onClick: async () => { const n = await call('restoreHidden'); notify(n ? `已恢复 ${n} 个内置技能` : '没有隐藏的内置技能', 'success'); refresh(); } }
        ], { align: 'right' }));
        // 拖拽导入
        const page = document.getElementById('page-skills');
        page.addEventListener('dragover', e => { if ([...(e.dataTransfer.types || [])].includes('Files')) e.preventDefault(); });
        page.addEventListener('drop', async e => {
            const files = [...(e.dataTransfer.files || [])].filter(f => /\.(wxskill|txt|md)$/i.test(f.name));
            if (!files.length) return;
            e.preventDefault();
            const texts = [];
            for (const f of files) {
                try { texts.push(await call('readDroppedFile', f.path)); } catch (err) { notify(`${f.name}：${err.message}`, 'error'); }
            }
            if (texts.length) openImport({ files: texts });
        });
        onEvent(ev => {
            if (['run_done', 'gen'].includes(ev.type) && isPageVisible()) refreshSoon();
        });
    }

    let refreshTimer = null;
    function refreshSoon() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 400); }
    function isPageVisible() { const p = document.getElementById('page-skills'); return p && p.style.display !== 'none'; }

    function cardMenu(p) {
        const items = [
            { label: '运行', onClick: () => window.Skx.openRunDialog({ skillId: p.id }) },
            { label: '试运行（单台主机，显示校验信息）', onClick: () => window.Skx.openRunDialog({ skillId: p.id, trial: true }) },
            { label: '运行记录', onClick: () => openRunHistory(p.id) },
            { sep: true },
            { label: '查看与编辑', onClick: () => openSkill(p.id) },
            { label: '复制并修改', onClick: () => cloneSkill(p.id) }
        ];
        if (p.source !== 'builtin') items.push({ label: '让 AI 修改…', onClick: () => askAiModify(p.id) });
        items.push(
            { label: p.pinned ? '取消置顶' : '置顶', onClick: async () => { await call('setPinned', p.id, !p.pinned); refresh(); } },
            { label: '导出…', onClick: () => exportSkills([p.id]) },
            { label: '复制为文本（分享）', onClick: async () => copyText(await call('exportText', p.id)) },
            { sep: true },
            { label: p.source === 'builtin' ? '隐藏' : '删除', danger: true, onClick: () => removeSkill(p) }
        );
        return items;
    }

    async function cloneSkill(id) {
        try {
            const c = await call('clone', id);
            notify(`已复制为「${c.name}」`, 'success');
            await refresh();
            openSkill(c.id);
        } catch (e) { notify(e.message, 'error'); }
    }

    async function removeSkill(p) {
        const ok = await confirmBox(p.source === 'builtin' ? `隐藏内置技能「${p.name}」？可以在「更多 → 恢复已隐藏的内置技能」中恢复。` : `删除技能「${p.name}」？运行记录会保留。`, p.source === 'builtin' ? '隐藏技能' : '删除技能');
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

    function askAiModify(id) {
        const o = overlay({ title: '让 AI 修改技能', width: '560px', footer: '<span class="skx-grow"></span><button class="btn btn-secondary" data-act="cancel">取消</button><button class="btn btn-primary" data-act="ok">开始修改</button>' });
        o.body.innerHTML = `<div class="skx-field"><label>想怎么改？</label><textarea class="form-control" rows="4" placeholder="例如：把日志路径默认值改为 /data/logs/app.log；再采集一下 Tomcat 线程池状态"></textarea><div class="help">AI 会给出修改方案，确认后在后台修改、校验和审查，完成后可以先试运行，满意再发布覆盖原技能。</div></div>`;
        const ta = o.body.querySelector('textarea');
        ta.focus();
        o.foot.addEventListener('click', async e => {
            const act = e.target.dataset.act;
            if (act === 'cancel') o.close();
            if (act === 'ok') {
                const text = ta.value.trim();
                if (!text) return ta.focus();
                if (!(await ensureAiConfigured())) return;
                o.close();
                window.Skx.openGen({ kind: 'modify', skillId: id, requirement: text });
            }
        });
    }

    // ------------------------------------------------------------------
    // 技能详情与编辑
    // ------------------------------------------------------------------
    async function openSkill(id, { tab = 'form' } = {}) {
        let p;
        try { p = await call('get', id); } catch (e) { return notify(e.message, 'error'); }
        const readonly = p.source === 'builtin';
        const o = overlay({ title: p.name, width: '980px', full: true });
        o.head.innerHTML = `<span class="skx-badge ${p.mode}">${MODE_LABEL[p.mode]}</span><span class="skx-faint skx-mono" style="font-size:12px">v${esc(p.version)}</span>${p.status === 'draft' ? '<span class="skx-badge warn">草稿</span>' : ''}`;
        const tabs = [['form', '基本信息'], ['scripts', '采集脚本'], ['presets', '参数预设'], ['runs', '运行记录'], ['advanced', '高级']];
        o.body.classList.add('flush');
        o.body.innerHTML = `<div class="skx-main"><div class="skx-tabs">${tabs.map(([k, l]) => `<div class="skx-tab" data-tab="${k}">${l}</div>`).join('')}</div><div class="skx-tabbody"></div></div>`;
        const body = o.body.querySelector('.skx-tabbody');
        o.foot.innerHTML = `
            ${readonly ? '<span class="skx-grow">内置技能不能直接修改，复制后可以自由修改。</span><button class="btn btn-secondary" data-act="clone">复制并修改</button>' : '<span class="skx-grow"></span>'}
            ${!readonly ? '<button class="btn btn-secondary" data-act="ai">让 AI 修改…</button>' : ''}
            <button class="btn btn-secondary" data-act="trial">试运行</button>
            <button class="btn btn-primary" data-act="run">运行</button>
            ${!readonly ? '<button class="btn btn-primary" data-act="save">保存</button>' : ''}`;

        let current = tab;
        const show = k => {
            current = k;
            o.body.querySelectorAll('.skx-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === k));
            o.foot.querySelector('[data-act="save"]')?.classList.toggle('skx-hidden', !['form', 'advanced'].includes(k));
            if (k === 'form') renderForm();
            if (k === 'scripts') renderScripts();
            if (k === 'presets') renderPresets();
            if (k === 'runs') renderRuns();
            if (k === 'advanced') renderAdvanced();
        };
        o.body.querySelector('.skx-tabs').addEventListener('click', e => { const t = e.target.closest('.skx-tab'); if (t) show(t.dataset.tab); });

        const dis = readonly ? 'disabled' : '';
        function renderForm() {
            const m = p.manifest;
            const review = p.review_full && p.review_full.issues && p.review_full.issues.length ? `
                <div class="skx-note ${p.review_full.verdict === 'pass' ? '' : 'warn'}"><b>独立审查${p.review && p.review.stale ? '（内容已修改，结果可能过期）' : ''}：</b>${p.review_full.verdict === 'pass' ? '通过' : '发现需要处理的问题'}
                <ul>${p.review_full.issues.map(i => `<li>[${esc(i.severity)}] ${esc(i.file)}${i.line ? ` 第 ${i.line} 行` : ''}：${esc(i.problem)}${i.fix ? `<br><span class="skx-muted">建议：${esc(i.fix)}</span>` : ''}</li>`).join('')}</ul></div>` : '';
            body.innerHTML = `
                ${p.builtin_update ? `<div class="skx-note warn">内置版本 ${esc(p.builtin_update.to)} 可用（你的副本基于 ${esc(p.builtin_update.from)}）。<a href="#" data-act="upd">查看差异</a></div>` : ''}
                ${review}
                <div class="skx-two">
                    <div class="skx-field"><label>名称</label><input class="form-control" data-f="name" value="${esc(p.name)}" ${dis}></div>
                    <div class="skx-field"><label>标签（逗号分隔）</label><input class="form-control" data-f="tags" value="${esc((p.tags || []).join('，'))}" ${dis}></div>
                </div>
                <div class="skx-field"><label>说明</label><textarea class="form-control" data-f="description" rows="2" ${dis} style="font-family:inherit">${esc(p.description || '')}</textarea></div>
                ${(m.params || []).length ? `<div class="skx-field"><label>参数</label>
                    <table class="skx-table"><thead><tr><th style="width:26%">标签</th><th style="width:16%">变量</th><th style="width:22%">默认值</th><th>说明</th></tr></thead><tbody>
                    ${m.params.map(x => `<tr data-key="${esc(x.key)}">
                        <td><input class="form-control" data-p="label" value="${esc(x.label)}" ${dis}></td>
                        <td class="skx-mono skx-muted">${esc(x.key)}<div class="skx-faint">${esc(x.type)}${x.required ? ' · 必填' : ''}</div></td>
                        <td>${x.type === 'secret' ? '<span class="skx-faint">口令不能设置默认值</span>' : x.type === 'enum' ? `<select class="form-control" data-p="default" ${dis}>${(x.options || []).map(op => `<option ${op === x.default ? 'selected' : ''}>${esc(op)}</option>`).join('')}</select>` : `<input class="form-control" data-p="default" value="${esc(x.default)}" ${dis}>`}</td>
                        <td><input class="form-control" data-p="help" value="${esc(x.help || '')}" ${dis}></td></tr>`).join('')}
                    </tbody></table><div class="help">增删参数请使用「让 AI 修改」或「高级」编辑。</div></div>` : ''}
                ${m.mode === 'check' ? `<div class="skx-field"><label>检查项（${m.checks.length}）</label>
                    <table class="skx-table"><thead><tr><th>名称</th><th style="width:30%">分类</th><th style="width:12%">单位</th></tr></thead><tbody>
                    ${m.checks.map(c => `<tr data-check="${esc(c.id)}"><td><input class="form-control" data-c="name" value="${esc(c.name)}" ${dis}></td><td><input class="form-control" data-c="category" value="${esc(c.category || '')}" ${dis}></td><td class="skx-muted">${esc(c.unit || '')}</td></tr>`).join('')}
                    </tbody></table><div class="help">判定阈值在「参数」中调整；检查项 id 用于历史对比，不能修改。</div></div>` : ''}
                <div class="skx-field"><label>分析重点（发给 AI 的领域知识）</label>
                    <textarea class="form-control" data-f="prompt" rows="12" ${dis}>${esc(p.files[m.ai.prompt] || '')}</textarea>
                    <div class="help">写这类问题该关注什么、各项数据怎么判断、建议中需要注意什么。不需要规定输出格式。</div></div>`;
            body.querySelector('[data-act="upd"]')?.addEventListener('click', e => { e.preventDefault(); openBuiltinUpdate(p.id); });
        }

        function renderScripts() {
            const m = p.manifest;
            body.innerHTML = m.scripts.map((s, i) => `
                <div class="skx-field" data-script="${esc(s.file)}">
                    <div class="skx-row" style="margin-bottom:6px">
                        <span class="skx-mono skx-muted">${i + 1}.</span>
                        <input class="form-control" data-s="title" value="${esc(s.title)}" style="max-width:320px" ${dis}>
                        <span class="skx-muted" style="font-size:12px">超时</span>
                        <input class="form-control" data-s="timeout_sec" type="number" min="1" max="600" value="${s.timeout_sec}" style="width:90px" ${dis}><span class="skx-muted" style="font-size:12px">秒</span>
                        ${s.sudo ? '<span class="skx-badge warn">sudo</span>' : ''}
                        <span class="skx-grow"></span><span class="skx-faint skx-mono" style="font-size:12px">${esc(s.file)}</span>
                    </div>
                    <div class="skx-code">${esc(p.files[s.file] || '')}</div>
                </div>`).join('') + '<div class="help skx-muted" style="font-size:12px">脚本源码在「高级」中修改；修改采集内容推荐使用「让 AI 修改」，平台会自动校验和审查。</div>';
        }

        function renderPresets() {
            const list = p.presets || [];
            body.innerHTML = list.length ? `<table class="skx-table"><thead><tr><th>名称</th><th>参数值</th><th style="width:120px"></th></tr></thead><tbody>
                ${list.map(x => `<tr data-pre="${esc(x.id)}"><td>${esc(x.name)}${x.is_default ? ' <span class="skx-badge ok">默认</span>' : ''}</td>
                <td class="skx-mono" style="font-size:12px">${Object.entries(x.values || {}).map(([k, v]) => `${esc(k)}=${v === '__SAVED__' ? '（已保存口令）' : esc(v)}`).join('<br>')}</td>
                <td><button class="btn btn-secondary btn-sm" data-act="del-pre">删除</button></td></tr>`).join('')}
            </tbody></table>` : '<div class="skx-empty" style="padding:24px">还没有参数预设。在运行时填好参数后，点击「保存为预设」即可，例如为不同服务各保存一组路径和关键字。</div>';
            body.querySelectorAll('[data-act="del-pre"]').forEach(b => b.addEventListener('click', async () => {
                const pid = b.closest('tr').dataset.pre;
                if (!(await confirmBox('删除这个预设？'))) return;
                await call('deletePreset', p.id, pid);
                p = await call('get', p.id);
                renderPresets();
            }));
        }

        async function renderRuns() {
            body.innerHTML = '<div class="skx-muted">加载中…</div>';
            const runs = await call('listRuns', { skillId: p.id });
            body.innerHTML = runsTable(runs);
            bindRunsTable(body, () => renderRuns());
        }

        function renderAdvanced() {
            const files = Object.keys(p.files).sort((a, b) => (a === 'skill.yaml' ? -1 : b === 'skill.yaml' ? 1 : a.localeCompare(b)));
            body.innerHTML = `<div class="skx-note">直接编辑技能包文件。保存时执行完整校验（只读检查、风险扫描、一致性）；内容变化而版本号未变时自动升级 PATCH 版本号。</div>
                ${files.map(f => `<div class="skx-field"><label class="skx-mono">${esc(f)}</label><textarea class="form-control" data-file="${esc(f)}" rows="${f.startsWith('scripts/') ? 18 : 8}" ${dis} spellcheck="false">${esc(p.files[f])}</textarea></div>`).join('')}`;
        }

        o.foot.addEventListener('click', async e => {
            const act = e.target.dataset.act;
            if (!act) return;
            if (act === 'clone') { o.close(); return cloneSkill(p.id); }
            if (act === 'ai') return askAiModify(p.id);
            if (act === 'trial') return window.Skx.openRunDialog({ skillId: p.id, trial: true });
            if (act === 'run') return window.Skx.openRunDialog({ skillId: p.id });
            if (act === 'save') {
                try {
                    let res;
                    if (current === 'advanced') {
                        const files = {};
                        body.querySelectorAll('textarea[data-file]').forEach(t => { files[t.dataset.file] = t.value; });
                        res = await saveWithRiskAck(acks => call('updateFiles', p.id, files, acks), { files });
                    } else {
                        const form = { params: [], checks: [], scripts: [] };
                        const v = sel => body.querySelector(sel);
                        if (current === 'form') {
                            form.name = v('[data-f="name"]').value;
                            form.description = v('[data-f="description"]').value;
                            form.tags = v('[data-f="tags"]').value.split(/[,，]/).map(s => s.trim()).filter(Boolean);
                            form.prompt = v('[data-f="prompt"]').value;
                            body.querySelectorAll('tr[data-key]').forEach(tr => {
                                const d = tr.querySelector('[data-p="default"]');
                                form.params.push({ key: tr.dataset.key, label: tr.querySelector('[data-p="label"]').value, help: tr.querySelector('[data-p="help"]').value, ...(d ? { default: d.value } : {}) });
                            });
                            body.querySelectorAll('tr[data-check]').forEach(tr => form.checks.push({ id: tr.dataset.check, name: tr.querySelector('[data-c="name"]').value, category: tr.querySelector('[data-c="category"]').value }));
                        }
                        res = await call('updateForm', p.id, form);
                    }
                    notify(res.version !== p.version ? `已保存，版本升级为 ${res.version}` : '没有修改', 'success');
                    p = await call('get', p.id);
                    o.setTitle(p.name);
                    o.head.querySelector('.skx-mono').textContent = `v${p.version}`;
                    show(current);
                    refresh();
                } catch (err) {
                    showIssues(err);
                }
            }
        });
        // 运行中的修改在表单外的 tab 不显示保存按钮
        show(tab);
    }

    /** 保存时遇到中危项：让用户逐项确认后重试 */
    async function saveWithRiskAck(fn, { files } = {}) {
        try {
            return await fn(undefined);
        } catch (e) {
            if (!e.riskKeys || !files) throw e;
            const v = await call('validate', { files });
            const ok = await confirmRisks(v.riskKeys);
            if (!ok) throw new Error('已取消保存');
            return fn(v.riskKeys.map(k => k.key));
        }
    }

    function confirmRisks(riskKeys) {
        return new Promise(resolve => {
            const o = overlay({ title: '确认中危操作', width: '640px', onClose: () => resolve(false), footer: '<span class="skx-grow">勾选全部项目后才能继续</span><button class="btn btn-secondary" data-act="no">取消</button><button class="btn btn-warning" data-act="yes" disabled>确认并继续</button>' });
            o.body.innerHTML = `<div class="skx-note warn">以下命令不会修改系统，但可能影响目标进程或发送数据，请确认在故障排查时执行是可以接受的。</div>
                ${riskKeys.map((k, i) => `<label class="skx-issue" style="cursor:pointer"><input type="checkbox" data-i="${i}"><span><b>${esc(k.issue.file)} 第 ${k.issue.line} 行</b>：${esc(k.issue.message)}<br><code>${esc(k.issue.snippet || '')}</code></span></label>`).join('')}`;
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
            <span class="skx-grow"><span class="skx-mono skx-muted">${esc(i.file || '技能包')}${i.line ? `:${i.line}` : ''}</span> ${esc(i.message)}${i.snippet ? `<br><code>${esc(i.snippet)}</code>` : ''}</span></div>`).join('')}</div>`;
    }

    function showIssues(err) {
        if (!err.issues || !err.issues.length) return notify(err.message, 'error');
        const o = overlay({ title: err.message, width: '720px', footer: '<span class="skx-grow"></span><button class="btn btn-primary" data-act="ok">知道了</button>' });
        o.body.innerHTML = issuesHtml(err.issues.filter(i => i.level !== 'warning').concat(err.issues.filter(i => i.level === 'warning')));
        o.foot.addEventListener('click', () => o.close());
    }

    // ------------------------------------------------------------------
    // 运行记录
    // ------------------------------------------------------------------
    function runsTable(runs) {
        if (!runs.length) return '<div class="skx-empty" style="padding:24px">还没有运行记录</div>';
        const trig = { manual: '手动', trial: '试运行', schedule: '定时' };
        return `<table class="skx-table"><thead><tr><th>时间</th><th>技能</th><th>主机</th><th>结果</th><th>AI</th><th>类型</th><th style="width:130px"></th></tr></thead><tbody>
            ${runs.map(r => {
        const res = r.mode === 'check'
            ? `${r.fail ? `<span class="skx-badge fail">${r.fail} 不通过</span>` : ''}${r.warn ? `<span class="skx-badge warn">${r.warn} 警告</span>` : ''}${!r.fail && !r.warn && r.status === 'done' ? '<span class="skx-badge ok">正常</span>' : ''}`
            : `${r.critical ? `<span class="skx-badge critical">${r.critical} 严重</span>` : ''}${r.warning ? `<span class="skx-badge warning">${r.warning} 警告</span>` : ''}`;
        return `<tr data-run="${esc(r.id)}"><td class="skx-mono">${fmtTime(r.created_at)}</td><td>${esc(r.skill_name)} <span class="skx-faint">v${esc(r.skill_version)}</span></td>
                <td>${r.hosts}${r.failed ? ` <span class="skx-badge fail">${r.failed} 失败</span>` : ''}</td><td>${r.status === 'running' ? '<span class="skx-badge">运行中</span>' : r.status === 'stopped' ? '<span class="skx-badge">已停止</span>' : res}</td>
                <td class="skx-muted">${esc({ done: '完成', partial: '部分失败', failed: '失败', running: '分析中', disabled: '未分析', skipped: '无需分析', pending: '等待' }[r.ai_status] || r.ai_status || '')}</td>
                <td class="skx-muted">${trig[r.trigger] || r.trigger}${r.keep ? ' · 保留' : ''}${r.files_purged ? ' · 输出已清理' : ''}</td>
                <td><button class="btn btn-secondary btn-sm" data-act="view">查看</button> <button class="btn btn-secondary btn-sm" data-act="del" title="删除">删除</button></td></tr>`;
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
        const o = overlay({ title: skillId ? '运行记录' : '全部运行记录', width: '1000px', footer: false });
        const load = async () => {
            const runs = await call('listRuns', { skillId, limit: 200 });
            o.body.innerHTML = runsTable(runs);
        };
        bindRunsTable(o.body, load);
        await load();
    }

    // ------------------------------------------------------------------
    // 导入（高级）
    // ------------------------------------------------------------------
    function openImport({ text = '', files = [] } = {}) {
        const o = overlay({ title: '导入技能', width: '900px', full: true });
        let queue = files.slice();
        let result = null;
        let currentText = text;
        const stage = { name: 'input' };

        const renderInput = () => {
            stage.name = 'input';
            o.body.innerHTML = `
                <div class="skx-note">粘贴外部 AI 的完整回复、别人分享的技能文本，或者选择 / 拖入 .wxskill 文件。标记之外的说明文字会被忽略，常见格式问题会自动修复。</div>
                <textarea class="form-control" rows="20" spellcheck="false" placeholder="<<<WXSKILL spec=1>>> …… <<<END WXSKILL>>>">${esc(currentText)}</textarea>`;
            o.foot.innerHTML = '<button class="btn btn-secondary" data-act="pick">选择文件…</button><span class="skx-grow"></span><button class="btn btn-secondary" data-act="cancel">取消</button><button class="btn btn-primary" data-act="check">校验</button>';
        };

        const renderResult = () => {
            stage.name = 'result';
            const r = result;
            const blocking = r.issues.filter(i => i.level === 'error' || i.level === 'risk_high');
            const medium = r.riskKeys || [];
            const warnings = r.issues.filter(i => i.level === 'warning');
            const m = r.manifest;
            const conflict = r.conflict ? `<div class="skx-field"><label>已存在 id 为 ${esc(r.conflict.id)} 的技能「${esc(r.conflict.name)}」 v${esc(r.conflict.version)}（导入的是 v${esc(m.version)}）</label>
                <div class="skx-seg" data-group="action">
                    ${r.conflict.source === 'builtin' ? '' : `<button data-v="overwrite" class="${r.conflict.cmp >= 0 ? 'active' : ''}">${r.conflict.cmp > 0 ? '升级' : '覆盖'}</button>`}
                    <button data-v="copy" class="${r.conflict.cmp < 0 || r.conflict.source === 'builtin' ? 'active' : ''}">另存为副本</button>
                </div>${r.conflict.cmp < 0 ? '<div class="help">导入的版本低于已有版本。</div>' : ''}</div>` : '';
            const scripts = m ? m.scripts.map(s => `<details class="skx-section" data-script><summary><span class="skx-mono">${esc(s.file)}</span> <span class="skx-muted">${esc(s.title)} · 超时 ${s.timeout_sec}s${s.sudo ? ' · sudo' : ''}</span></summary><div class="skx-code" style="border:none;border-top:1px solid var(--border-subtle);border-radius:0;max-height:none">${esc(r.files[s.file] || '')}</div></details>`).join('') : '';
            o.body.innerHTML = `
                ${r.ok ? '' : `<div class="skx-note err"><b>不能导入：</b>有 ${blocking.length} 个必须解决的问题。可以交给 AI 修复后再导入。</div>`}
                ${r.truncated ? '<div class="skx-note err">内容不完整（缺少结束标记），可能是 AI 的输出被截断了，请让 AI 继续输出或重新输出完整技能包。</div>' : ''}
                ${r.fixes.length ? `<div class="skx-note">已自动修复：<ul>${r.fixes.map(f => `<li>${esc(f)}</li>`).join('')}</ul></div>` : ''}
                ${blocking.length ? `<div class="skx-field"><label>必须解决的问题</label>${issuesHtml(blocking)}</div>` : ''}
                ${warnings.length ? `<div class="skx-field"><label>警告（不影响导入）</label>${issuesHtml(warnings)}</div>` : ''}
                ${m ? `<div class="skx-field"><label>技能</label><div class="skx-kv"><div>名称</div><div>${esc(m.name)} <span class="skx-badge ${m.mode}">${MODE_LABEL[m.mode] || m.mode}</span> <span class="skx-faint skx-mono">${esc(m.id)} v${esc(m.version)}</span></div>
                    <div>说明</div><div>${esc(m.description || '—')}</div>
                    <div>参数</div><div>${(m.params || []).map(x => `${esc(x.label)}${x.default ? `=<span class="skx-mono">${esc(x.default)}</span>` : ''}`).join('，') || '无'}</div>
                    ${m.mode === 'check' ? `<div>检查项</div><div>${m.checks.length} 项</div>` : ''}</div></div>` : ''}
                ${conflict}
                ${medium.length ? `<div class="skx-field"><label>需要确认的中危项</label>${medium.map((k, i) => `<label class="skx-issue" style="cursor:pointer"><input type="checkbox" data-risk="${i}"><span>${esc(k.issue.file)} 第 ${k.issue.line} 行：${esc(k.issue.message)}<br><code>${esc(k.issue.snippet || '')}</code></span></label>`).join('')}</div>` : ''}
                ${scripts ? `<div class="skx-field"><label>采集脚本（导入前请展开阅读全部脚本）</label>${scripts}</div>
                    <div class="skx-field"><label>分析提示词</label><div class="skx-code">${esc(r.files[m.ai.prompt] || '')}</div></div>` : ''}`;
            o.foot.innerHTML = `
                <button class="btn btn-secondary" data-act="back">返回修改</button>
                ${!r.ok ? '<button class="btn btn-secondary" data-act="ai-fix">交给 AI 修复</button><button class="btn btn-secondary" data-act="copy-fix">复制给外部 AI 修复</button>' : ''}
                <span class="skx-grow" data-hint></span>
                ${queue.length ? `<button class="btn btn-secondary" data-act="skip">跳过，下一个（剩余 ${queue.length}）</button>` : ''}
                <button class="btn btn-primary" data-act="import" ${r.ok ? '' : 'disabled'}>导入</button>`;
            updateImportBtn();
            o.body.addEventListener('toggle', updateImportBtn, true);
            o.body.addEventListener('change', updateImportBtn);
            o.body.querySelectorAll('.skx-seg[data-group] button').forEach(b => b.addEventListener('click', () => {
                b.parentElement.querySelectorAll('button').forEach(x => x.classList.toggle('active', x === b));
            }));
        };

        function updateImportBtn() {
            if (stage.name !== 'result' || !result || !result.ok) return;
            const btn = o.foot.querySelector('[data-act="import"]');
            const hint = o.foot.querySelector('[data-hint]');
            // 导入他人分享的技能前必须展开看过全部脚本（需求 5.11.2）
            o.body.querySelectorAll('details[data-script]').forEach(d => { if (d.open) d.dataset.seen = '1'; });
            const unread = [...o.body.querySelectorAll('details[data-script]')].some(d => !d.dataset.seen);
            const unchecked = [...o.body.querySelectorAll('input[data-risk]')].some(c => !c.checked);
            btn.disabled = unread || unchecked;
            hint.textContent = unread ? '请展开阅读全部采集脚本' : unchecked ? '请确认全部中危项' : '';
        }

        const check = async () => {
            const ta = stage.name === 'input' && o.body.querySelector('textarea');
            if (ta) currentText = ta.value;
            if (!currentText.trim()) return notify('请粘贴技能内容或选择文件', 'warning');
            try {
                result = await call('validate', { text: currentText });
                renderResult();
            } catch (e) { notify(e.message, 'error'); }
        };

        const nextFromQueue = async () => {
            const f = queue.shift();
            if (!f) { o.close(); return; }
            if (f.error) { notify(`${f.name}：${f.error}`, 'error'); return nextFromQueue(); }
            o.setTitle(`导入技能：${f.name}`);
            currentText = f.text;
            await check();
        };

        o.foot.addEventListener('click', async e => {
            const act = e.target.dataset.act;
            if (!act) return;
            if (act === 'cancel') return o.close();
            if (act === 'check') return check();
            if (act === 'back') return renderInput();
            if (act === 'skip') return nextFromQueue();
            if (act === 'pick') {
                const picked = await call('pickImportFiles');
                if (!picked.length) return;
                queue = picked;
                return nextFromQueue();
            }
            if (act === 'copy-fix') {
                const issues = result.issues.filter(i => i.level !== 'warning').map(i => `- [导入校验] ${i.file || '技能包'}${i.line ? ` 第 ${i.line} 行` : ''}：${i.message}${i.snippet ? `（${i.snippet}）` : ''}`).join('\n');
                return copyText(await call('externalFixPrompt', { issues, text: currentText }));
            }
            if (act === 'ai-fix') {
                if (!(await ensureAiConfigured())) return;
                const issues = result.issues.filter(i => i.level !== 'warning').map(i => `- [导入校验] ${i.file || '技能包'}${i.line ? ` 第 ${i.line} 行` : ''}：${i.message}${i.snippet ? `（${i.snippet}）` : ''}`).join('\n');
                o.close();
                window.Skx.openGen({ kind: 'repair', repair: { text: currentText, issues } });
                return;
            }
            if (act === 'import') {
                const seg = o.body.querySelector('.skx-seg[data-group="action"] button.active');
                const riskAck = (result.riskKeys || []).map(k => k.key);
                try {
                    const saved = await call('save', { files: result.files, action: seg ? seg.dataset.v : 'new', riskAck, source: 'imported', origin: { type: 'import' } });
                    notify(`已导入「${saved.name}」`, 'success');
                    refresh();
                    if (queue.length) return nextFromQueue();
                    o.close();
                    const go = await confirmBox(`「${saved.name}」已导入。现在试运行一次？`, '导入成功');
                    if (go) window.Skx.openRunDialog({ skillId: saved.id, trial: true });
                } catch (err) { showIssues(err); }
            }
        });

        if (queue.length) nextFromQueue();
        else if (text) check();
        else renderInput();
    }

    // ------------------------------------------------------------------
    // 在外部 AI 中生成
    // ------------------------------------------------------------------
    function openExternalAi() {
        const o = overlay({ title: '在外部 AI 中生成技能', width: '620px', footer: '<span class="skx-grow"></span><button class="btn btn-secondary" data-act="copy">复制生成提示词</button><button class="btn btn-primary" data-act="import">已生成，去导入</button>' });
        o.body.innerHTML = `
            <div class="skx-note">适合想用更强外部模型（ChatGPT、Claude、DeepSeek、Kimi 等）的情况。软件内的「新建技能」可以自动完成校验和修复，通常更省事。</div>
            <ol style="line-height:2;font-size:13px;padding-left:20px">
                <li>点击「复制生成提示词」，粘贴到外部 AI 的对话中；</li>
                <li>在后面描述你的需求，例如「帮我建一个排查 Nginx 502 的技能」，回答 AI 的问题并确认设计；</li>
                <li>复制 AI 输出的完整技能包，回到这里点击「已生成，去导入」并粘贴。</li>
            </ol>`;
        o.foot.addEventListener('click', async e => {
            if (e.target.dataset.act === 'copy') copyText(await call('externalPrompt'));
            if (e.target.dataset.act === 'import') { o.close(); openImport(); }
        });
    }

    // ------------------------------------------------------------------
    // 内置技能更新
    // ------------------------------------------------------------------
    function lineDiff(a, b) {
        const x = String(a || '').split('\n'), y = String(b || '').split('\n');
        const n = x.length, m = y.length;
        if (n * m > 4e6) return `<div class="skx-faint">文件过大，不显示差异</div>`;
        const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
        for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        const out = [];
        let i = 0, j = 0;
        while (i < n || j < m) {
            if (i < n && j < m && x[i] === y[j]) { out.push(`<div>  ${esc(x[i])}</div>`); i++; j++; }
            else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) { out.push(`<div class="add">+ ${esc(y[j])}</div>`); j++; }
            else { out.push(`<div class="del">- ${esc(x[i])}</div>`); i++; }
        }
        return out.join('');
    }

    async function openBuiltinUpdate(id) {
        let d, p;
        try { [d, p] = await Promise.all([call('builtinDiff', id), call('get', id)]); } catch (e) { return notify(e.message, 'error'); }
        const o = overlay({ title: `内置版本更新：${p.name}`, width: '1000px', full: true });
        const files = [...new Set([...Object.keys(d.builtin_new || {}), ...Object.keys(d.local || {})])].sort();
        const block = (title, from, to) => `<div class="skx-field"><label>${title}</label>${files.map(f => {
            const a = (from || {})[f] || '', b = (to || {})[f] || '';
            if (a === b) return '';
            return `<details class="skx-section"><summary class="skx-mono">${esc(f)}</summary><div class="skx-code skx-diff" style="border:none;max-height:none">${lineDiff(a, b)}</div></details>`;
        }).join('') || '<div class="skx-faint">没有差异</div>'}</div>`;
        o.body.innerHTML = `<div class="skx-note">内置技能已从 ${esc(d.from)} 更新到 ${esc(d.to)}。你的副本不会被自动覆盖。</div>
            ${d.builtin_old ? block(`内置旧版 ${esc(d.from)} → 内置新版 ${esc(d.to)}`, d.builtin_old, d.builtin_new) : ''}
            ${block(`${d.builtin_old ? '内置旧版' : '内置新版'} → 你的版本`, d.builtin_old || d.builtin_new, d.local)}`;
        o.foot.innerHTML = '<button class="btn btn-secondary" data-act="ignore">忽略此次更新</button><button class="btn btn-secondary" data-act="merge">用 AI 合并…</button><span class="skx-grow"></span><button class="btn btn-primary" data-act="adopt">采用内置新版（你的版本另存为副本）</button>';
        o.foot.addEventListener('click', async e => {
            const act = e.target.dataset.act;
            try {
                if (act === 'ignore') { await call('ignoreBuiltin', id); notify('已忽略此次更新', 'success'); o.close(); refresh(); }
                if (act === 'adopt') { const r = await call('adoptBuiltin', id); notify('已更新为内置新版，旧版本已另存为副本', 'success'); o.close(); refresh(); void r; }
                if (act === 'merge') {
                    if (!(await ensureAiConfigured())) return;
                    o.close();
                    window.Skx.openGen({
                        kind: 'modify', skillId: id,
                        requirement: `内置版本已从 ${d.from} 更新到 ${d.to}。请把内置新版中的改进合并到当前技能中，保留当前技能中用户自己的修改。参考资料中是内置新版的全部文件。`,
                        context: Object.entries(d.builtin_new || {}).map(([f, c]) => `<<<FILE ${f}>>>\n${c}`).join('\n')
                    });
                }
            } catch (err) { notify(err.message, 'error'); }
        });
    }

    // ------------------------------------------------------------------
    // 主机列表 / 终端的快捷入口
    // ------------------------------------------------------------------
    /** 在 anchor 处弹出置顶技能菜单，选择后对 hostIds 运行 */
    async function quickRunMenu(anchor, hostIds) {
        let menu = [];
        try { menu = await call('pinnedMenu'); } catch (e) { /* 忽略 */ }
        const items = [{ head: hostIds.length > 1 ? `对 ${hostIds.length} 台主机运行技能` : '运行技能' }];
        for (const s of menu) {
            items.push({ label: `${s.name}`, onClick: () => window.Skx.openRunDialog({ skillId: s.id, hostIds }) });
            for (const pre of s.presets) items.push({ label: pre.name, sub: true, onClick: () => window.Skx.quickStart({ skillId: s.id, hostIds, presetId: pre.id }) });
        }
        if (!menu.length) items.push({ label: '（还没有置顶的技能）', disabled: true });
        items.push({ sep: true }, { label: '全部技能…', onClick: () => window.Skx.openRunDialog({ hostIds }) });
        showMenu(anchor, items);
    }

    // ------------------------------------------------------------------
    // 导出
    // ------------------------------------------------------------------
    window.Skx = Object.assign(window.Skx || {}, {
        call, esc, notify, copyText, fmtTime, fmtAgo, confirmBox, renderMd, bindMdCodes, onEvent, showMenu, closeMenu, overlay,
        ensureAiConfigured, loadHosts, hostName, issuesHtml, showIssues, confirmRisks, saveWithRiskAck,
        MODE_LABEL, SEVERITY_LABEL, STATUS_LABEL,
        refresh, openSkill, openImport, openExternalAi, openBuiltinUpdate, openRunHistory, quickRunMenu,
        state
    });

    window.SkillLibraryPage = {
        init() {
            bindLibrary();
            refresh();
        }
    };

    // 启动后检查内置更新提示点（不弹窗）
    setTimeout(() => { call('list').then(p => { state.packs = p; updateNavDot(); }).catch(() => {}); }, 3000);
})();
