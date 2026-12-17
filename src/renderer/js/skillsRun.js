// 极简技能库（v2）：零参数运行弹窗 + 纯报告结果页（支持追问、用最新提示词重新分析、一键回工作台修复）。
(function () {
    'use strict';
    const S = window.Skx;
    const { call, esc, notify, overlay, showMenu, renderMd, bindMdCodes, onEvent, copyText, fmtTime, loadHosts, hostName, SEVERITY_LABEL, saveWithRiskAck } = S;

    // ------------------------------------------------------------------
    // 极简运行弹窗（选主机 + 选填补充说明 → 直接运行）
    // ------------------------------------------------------------------
    async function openRunDialog({ skillId, hostIds, trial = false, overrideSkill = null, initialNote = '' } = {}) {
        const packs = S.state.packs.length ? S.state.packs : await call('list').catch(() => []);
        const o = overlay({ title: trial ? '试跑技能（单台主机）' : '运行技能', width: '640px' });
        let p = null;
        let selected = (hostIds || []).map(String);
        const allHosts = await loadHosts(true);
        const byId = new Map(allHosts.map(h => [String(h.id), h]));

        async function loadSkill(id) {
            p = await call('get', id);
            if (!selected.length && p.last_hosts && p.last_hosts.length) {
                selected = p.last_hosts.map(String).filter(x => byId.has(x));
            }
            if (trial && selected.length > 1) selected = selected.slice(0, 1);
            render();
        }

        function render() {
            const skillName = overrideSkill ? (overrideSkill.name || '当前编辑中的技能') : (p ? p.name : '');
            const skillSel = !overrideSkill && !skillId
                ? `<div class="skx-field"><label>技能</label><select class="form-control" data-role="skill">${!p ? '<option value="">请选择技能</option>' : ''}${packs.map(x => `<option value="${esc(x.id)}" ${p && x.id === p.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></div>`
                : '';
            if (!overrideSkill && !p) {
                o.body.innerHTML = skillSel;
                o.foot.innerHTML = '';
                bindSkillSel();
                return;
            }
            const hostChips = selected.map(id => `<span class="skx-chip">${esc(hostName(byId.get(id)) || id)}<button data-rm="${esc(id)}" title="移除">&times;</button></span>`).join('');
            const multiHint = !trial && selected.length > 1
                ? `<span class="skx-faint" style="font-size:12px">${selected.length <= 10 ? '多台主机将自动合并对比分析' : '超过 10 台将逐台并发分析'}</span>`
                : '';
            o.setTitle(`${trial ? '试跑' : '运行'}：${skillName}`);
            o.body.innerHTML = `
                ${skillSel}
                ${!overrideSkill && p && p.description ? `<div class="skx-muted" style="font-size:12.5px;margin-bottom:12px">${esc(p.description)}</div>` : ''}
                <div class="skx-field">
                    <label>目标主机${trial ? '（1 台）' : `（${selected.length} 台）`}</label>
                    <div class="skx-row" style="flex-wrap:wrap">
                        <div class="skx-chips">${hostChips || '<span class="skx-faint">未选择主机</span>'}</div>
                        <button class="btn btn-secondary btn-sm" data-act="hosts">选择主机…</button>
                    </div>
                </div>
                <div class="skx-field">
                    <label>本次补充说明 <span class="skx-faint" style="font-weight:400">（选填，直接告诉 AI 排查背景）</span></label>
                    <textarea class="form-control" data-role="note" rows="2" style="font-family:inherit" placeholder="例如：重点看 order-service，刚才 14:20 发版后开始出现 502（留空直接运行）">${esc(initialNote)}</textarea>
                </div>
                <div class="skx-row" style="gap:16px">
                    <label class="skx-row" style="margin:0;font-weight:400;cursor:pointer;font-size:13px"><input type="checkbox" data-role="ai" checked> 采集完成后进行 AI 分析</label>
                    ${multiHint}
                </div>`;
            o.foot.innerHTML = '<span class="skx-grow"></span><button class="btn btn-secondary" data-act="cancel">取消</button><button class="btn btn-primary" data-act="start">开始运行</button>';
            bindSkillSel();
        }

        function bindSkillSel() {
            const sel = o.body.querySelector('[data-role="skill"]');
            if (sel) sel.addEventListener('change', () => { if (sel.value) loadSkill(sel.value); });
        }

        o.body.addEventListener('click', e => {
            const rm = e.target.closest('[data-rm]');
            if (rm) { selected = selected.filter(x => x !== rm.dataset.rm); render(); return; }
            const act = e.target.closest('[data-act]')?.dataset.act;
            if (act === 'hosts') {
                window.HostSelectorDialog.open(selected, ids => {
                    selected = (ids || []).map(String);
                    if (trial && selected.length > 1) { notify('试跑仅使用第一台主机', 'info'); selected = selected.slice(0, 1); }
                    render();
                });
            }
        });

        o.foot.addEventListener('click', async e => {
            const btn = e.target.closest('[data-act]');
            if (!btn) return;
            const act = btn.dataset.act;
            if (act === 'cancel') return o.close();
            if (act !== 'start') return;
            if (!selected.length) return notify('请先选择目标主机', 'warning');
            const aiEnabled = !!o.body.querySelector('[data-role="ai"]')?.checked;
            const note = o.body.querySelector('[data-role="note"]')?.value.trim() || '';
            if (aiEnabled && !(await S.ensureAiConfigured())) return;
            if (selected.length > 10 && aiEnabled && !(await S.confirmBox(`将对 ${selected.length} 台主机分别进行 AI 分析，确定继续？`, '确认'))) return;
            btn.disabled = true;
            try {
                const payload = { skillId: (p && p.id) || skillId, hostIds: selected, note, aiEnabled, trial, overrideSkill };
                const { runId } = await saveWithRiskAck(acks => call('startRun', { ...payload, riskAck: acks }));
                o.close();
                openRunView(runId);
            } catch (err) {
                btn.disabled = false;
                S.showIssues(err);
            }
        });

        if (overrideSkill) {
            if (skillId) {
                try {
                    const saved = await call('get', skillId);
                    if (!selected.length && saved.last_hosts && saved.last_hosts.length) {
                        selected = saved.last_hosts.map(String).filter(x => byId.has(x)).slice(0, 1);
                    }
                } catch (e) { /* 忽略 */ }
            }
            render();
        } else if (skillId) {
            await loadSkill(skillId);
        } else {
            render();
        }
    }

    // ------------------------------------------------------------------
    // 运行结果页（纯报告模式）
    // ------------------------------------------------------------------
    const HOST_STATUS = { pending: '等待', running: '执行中', done: '完成', failed: '失败', stopped: '已停止' };

    function scriptStatus(s) {
        if (!s) return ['', '未执行'];
        if (s.error && !s.stopped) return ['fail', s.error];
        if (s.stopped) return ['', '已停止'];
        if (s.timed_out) return ['warn', `超时（${s.timeout_sec || ''}s）`];
        if (s.exit_code === 0) return ['ok', '退出码 0'];
        if (s.exit_code === 1) return ['warn', '退出码 1'];
        return ['fail', `退出码 ${s.exit_code}`];
    }

    function highlight(text, query) {
        let h = esc(text).split('\n').map(l => {
            if (/^\s*\[CRIT\]/.test(l)) return `<span class="l-crit">${l}</span>`;
            if (/^\s*\[(WARN|TIMEOUT|ERROR)\]/.test(l)) return `<span class="l-warn">${l}</span>`;
            if (/^\s*\[SKIPPED\]/.test(l)) return `<span class="l-skip">${l}</span>`;
            return l;
        }).join('\n');
        if (query) {
            const q = esc(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            h = h.replace(new RegExp(q, 'gi'), m => `<mark>${m}</mark>`);
        }
        return h;
    }

    function envHtml(env) {
        if (!env) return '<span class="skx-faint">未采集</span>';
        return `<div class="skx-kv">
            <div>系统</div><div>${esc(env.os || '未知')}（${esc(env.arch || '')}）</div>
            <div>内核</div><div class="skx-mono">${esc(env.kernel || '')}</div>
            <div>Bash</div><div class="skx-mono">${esc(env.bash || '未知')}</div>
            <div>账号</div><div>${env.is_root ? 'root' : `${esc(env.user || '')}（非 root）`}</div>
            <div>容器</div><div>${env.container ? '是' : '否'}</div>
            ${env.sudo_ok !== undefined ? `<div>免密 sudo</div><div>${env.sudo_ok ? '可用' : '不可用'}</div>` : ''}
        </div>`;
    }

    function envText(env) {
        if (!env) return '';
        return `${env.os || '未知系统'}，内核 ${env.kernel || ''}，Bash ${env.bash || ''}，${env.is_root ? 'root' : `非 root（${env.user || ''}）`}，${env.container ? '容器' : '非容器'}`;
    }

    /** 汇总脚本层面的运行报错（供“去编辑器修复”一键带入） */
    function detectScriptProblems(run) {
        const problems = [];
        for (const h of run.hosts || []) {
            if (h.error) problems.push(`[${h.host_name}] 采集失败：${h.error}`);
            const s = h.script;
            if (!s) continue;
            if (s.timed_out) problems.push(`[${h.host_name}] 脚本超时（${s.timeout_sec}s）`);
            if (s.error && !s.stopped) problems.push(`[${h.host_name}] 执行出错：${s.error}`);
            if (s.exit_code !== null && s.exit_code > 2) problems.push(`[${h.host_name}] 脚本退出码 ${s.exit_code}`);
            const stderr = String(s.stderr || '').trim();
            if (/syntax error|command not found|unbound variable|bad substitution|integer expression expected/i.test(stderr)) {
                problems.push(`[${h.host_name}] stderr：${stderr.split('\n').slice(0, 4).join('；').slice(0, 300)}`);
            }
        }
        return problems;
    }

    async function openRunView(runId) {
        const o = overlay({ title: '运行结果', width: '1260px', full: true, flush: true });
        o.body.classList.add('flush');
        o.foot.classList.add('skx-hidden');

        let run = null;
        let sel = null;
        let tab = 'ai';
        let query = '';
        let analysisGen = {};
        const progress = {};
        let reloadTimer = null;

        const unsub = onEvent(ev => {
            if (ev.runId !== runId) return;
            if (ev.type === 'host_progress') {
                const e = ev.event || {};
                if (e.type === 'connect') progress[ev.index] = '连接中…';
                if (e.type === 'probe') progress[ev.index] = '已连接';
                if (e.type === 'script_start') progress[ev.index] = '采集中…';
                if (e.type === 'script_output') progress[ev.index] = (e.tail || '').trim().split('\n').pop();
                const el = o.body.querySelector(`[data-progress="${ev.index}"]`);
                if (el) el.textContent = progress[ev.index] || '';
                return;
            }
            clearTimeout(reloadTimer);
            reloadTimer = setTimeout(load, ev.type === 'host' ? 250 : 50);
        });
        const origClose = o.close;
        o.close = () => { unsub(); origClose(); };

        async function load() {
            try { run = await call('getRun', runId); } catch (e) { o.body.innerHTML = `<div class="skx-note err" style="margin:20px">${esc(e.message)}</div>`; return; }
            render();
        }

        let mdCodes = [];
        function md(src) {
            const { html, codes } = renderMd(src);
            mdCodes.push(codes);
            return `<div class="tai-md skx-md" data-mdi="${mdCodes.length - 1}">${html}</div>`;
        }
        function bindPendingMd() {
            o.body.querySelectorAll('[data-mdi]').forEach(el => bindMdCodes(el, mdCodes[Number(el.dataset.mdi)] || []));
            mdCodes = [];
        }

        function analysesFor(scopeKey) {
            return (run.ai && run.ai.analyses || []).filter(a => (scopeKey === 'merged' ? a.scope === 'merged' : String(a.host_id) === String(scopeKey)));
        }

        function pickAnalysis(scopeKey) {
            const list = analysesFor(scopeKey);
            if (!list.length) return null;
            const idx = analysisGen[scopeKey];
            return idx !== undefined && list[idx] ? list[idx] : list[list.length - 1];
        }

        function mergedExcerpt(content, hostNameStr) {
            const lines = String(content || '').split('\n');
            const row = lines.find(l => /^\s*\|/.test(l) && l.includes(hostNameStr));
            const start = lines.findIndex(l => /^#{2,4}\s+/.test(l) && l.replace(/[#*`\s]/g, '').includes(hostNameStr.replace(/\s/g, '')));
            let sub = '';
            if (start >= 0) {
                const level = lines[start].match(/^#+/)[0].length;
                let end = start + 1;
                while (end < lines.length && !(new RegExp(`^#{1,${level}}\\s`).test(lines[end]))) end++;
                sub = lines.slice(start, end).join('\n');
            }
            return `${row ? `| 主机 | 严重级别 | 主要问题 |\n|---|---|---|\n${row}\n\n` : ''}${sub || '合并报告中没有该主机的单独小节，详见完整合并报告。'}`;
        }

        function headerHtml(problems) {
            const done = run.hosts.filter(h => ['done', 'failed', 'stopped'].includes(h.status)).length;
            const total = run.hosts.length;
            const ai = run.ai || {};
            const aiText = { pending: '等待采集完成', running: 'AI 分析中…', done: 'AI 分析完成', partial: 'AI 分析部分失败', failed: 'AI 分析失败', skipped: '未分析', disabled: '未启用 AI 分析' }[ai.status] || '';
            const statusText = run.status === 'running' ? `采集中 ${done}/${total}` : run.status === 'collected' ? '采集完成' : run.status === 'stopped' ? '已停止' : '完成';
            const busy = run.status === 'running' || ai.status === 'running';
            return `<div class="skx-progress">
                <span class="skx-dot ${run.status === 'done' ? 'done' : run.status === 'stopped' ? '' : 'running'}"></span>
                <span>${statusText}</span><div class="skx-bar"><i style="width:${total ? Math.round(done * 100 / total) : 0}%"></i></div>
                <span>${ai.status === 'running' ? '<span class="skx-spinner"></span> ' : ''}${esc(aiText)}${ai.error && ai.status !== 'done' ? `：${esc(ai.error.slice(0, 100))}` : ''}</span>
                <span class="skx-grow"></span>
                <span class="skx-faint">${fmtTime(run.created_at)}${run.trigger === 'trial' ? ' · 试跑' : ''}</span>
                ${busy ? '<button class="btn btn-secondary btn-sm" data-act="stop">停止</button>' : `
                    ${problems.length ? '<button class="btn btn-warning btn-sm" data-act="goto-fix">去编辑器修复</button>' : ''}
                    <button class="btn btn-secondary btn-sm" data-act="rerun">再次运行</button>
                    <button class="btn btn-secondary btn-sm" data-act="reanalyze">重新分析 ▾</button>
                    <button class="btn btn-secondary btn-sm" data-act="export">导出 Markdown</button>
                    <button class="btn btn-secondary btn-sm" data-act="keep" title="标记保留后不会被自动清理">${run.keep ? '★ 已保留' : '☆ 保留'}</button>`}
            </div>`;
        }

        function aiReportHtml(scopeKey, host) {
            const ai = run.ai || {};
            const merged = run.multi_host === 'merged' && run.hosts.length > 1;
            const key = merged ? 'merged' : scopeKey;
            const list = analysesFor(key);
            const a = pickAnalysis(key);
            if (ai.status === 'running' && !a) return '<div class="skx-muted"><span class="skx-spinner"></span> AI 分析中…</div>';
            if (!a) {
                if (run.status === 'running' || ai.status === 'pending') return '<div class="skx-muted">采集完成后自动进行 AI 分析。</div>';
                if (!run.ai_enabled) return '<div class="skx-muted">本次运行未开启 AI 分析。<button class="btn btn-secondary btn-sm" data-act="reanalyze-now">现在分析</button></div>';
                if (host && host.error) return `<div class="skx-note err">该主机采集失败：${esc(host.error)}</div>`;
                return `<div class="skx-note err">暂无分析结果。${esc(ai.error || '')} <button class="btn btn-secondary btn-sm" data-act="reanalyze-now">重新分析</button></div>`;
            }
            const genSel = list.length > 1
                ? `<select class="form-control" data-role="gen" style="width:auto;display:inline-block;height:26px;padding:0 6px;font-size:12px">${list.map((x, i) => `<option value="${i}" ${x === a ? 'selected' : ''}>第 ${i + 1} 次分析 · ${fmtTime(x.created_at)}</option>`).join('')}</select>`
                : '';
            if (a.status !== 'success') return `${genSel}<div class="skx-note err">AI 分析失败：${esc(a.error)} <button class="btn btn-secondary btn-sm" data-act="reanalyze-now">重新分析</button></div>`;
            const content = merged && scopeKey !== 'merged' && host ? mergedExcerpt(a.content, host.host_name) : a.content;
            const chat = (a.chat || []).map(t => t.role === 'user' ? `<div class="skx-chat-q">问：${esc(t.content)}</div>` : md(t.content)).join('');
            return `
                ${run.note ? `<div class="skx-note"><b>本次补充说明：</b>${esc(run.note)}</div>` : ''}
                <div class="skx-row" style="margin-bottom:8px">
                    ${genSel}
                    <span class="skx-faint" style="font-size:12px">${a.usage ? `Token ${a.usage.total || 0}` : ''}${a.input_truncated ? ' · 输入有截断' : ''}</span>
                    <span class="skx-grow"></span>
                    ${merged && scopeKey !== 'merged' ? '<a href="#" data-act="sel-merged">查看完整合并报告</a>' : ''}
                    <button class="btn btn-secondary btn-sm" data-act="copy-report">复制报告</button>
                </div>
                ${md(content)}
                ${!merged || scopeKey === 'merged' ? `<div class="skx-chat">${chat}<div class="skx-chat-input"><textarea class="form-control" rows="2" placeholder="追问，例如：这个结论的依据是什么？下一步怎么验证？" data-role="ask"></textarea><button class="btn btn-primary" data-act="ask" data-analysis="${esc(a.id)}">追问</button></div></div>` : ''}`;
        }

        function rawOutputHtml(host) {
            if (!host || !host.script) return `<div class="skx-muted">${host && host.error ? `采集失败：${esc(host.error)}` : '暂无输出'}</div>`;
            const s = host.script;
            const [cls, label] = scriptStatus(s);
            const sections = s.sections || [];
            const visible = query ? sections.filter(x => `${x.title}\n${x.text}`.toLowerCase().includes(query.toLowerCase())) : sections;
            return `
                <div class="skx-row" style="margin-bottom:10px">
                    <input class="form-control" data-role="search" placeholder="搜索原始输出…" value="${esc(query)}" style="max-width:300px">
                    <span class="skx-badge ${cls}">${esc(label)}</span>
                    <span class="skx-faint skx-mono" style="font-size:12px">${((s.duration_ms || 0) / 1000).toFixed(1)}s · ${s.stdout_chars || 0} 字符</span>
                </div>
                ${visible.map(x => `<details class="skx-section ${x.crit ? 'crit' : x.warn ? 'warn' : ''}" ${x.crit || x.warn || query || visible.length <= 2 ? 'open' : ''}>
                    <summary>${x.crit ? '<span class="skx-dot fail"></span>' : x.warn ? '<span class="skx-dot warn"></span>' : ''}${esc(x.title || '输出内容')}</summary>
                    <pre class="skx-pre">${highlight(x.text, query)}</pre>
                </details>`).join('') || '<div class="skx-faint">（无匹配内容）</div>'}
                ${s.stderr ? `<details class="skx-section warn" open><summary>stderr 错误输出</summary><pre class="skx-pre">${esc(s.stderr)}</pre></details>` : ''}`;
        }

        function detailsHtml(host, analysis) {
            const s = host && host.script;
            const [cls, label] = scriptStatus(s);
            const m = (s && s.markers) || {};
            return `
                ${host.error ? `<div class="skx-note err">${esc(host.error)}</div>` : ''}
                ${s ? `<div class="skx-field"><label>执行状态</label><div class="skx-row" style="flex-wrap:wrap">
                    <span class="skx-badge ${cls}">${esc(label)}</span>
                    <span class="skx-mono skx-muted" style="font-size:12px">耗时 ${((s.duration_ms || 0) / 1000).toFixed(1)}s · 输出 ${s.stdout_chars || 0} 字符 · CRIT ${m.CRIT || 0} / WARN ${m.WARN || 0} / ERROR ${m.ERROR || 0} / TIMEOUT ${m.TIMEOUT || 0}</span>
                </div></div>` : ''}
                <div class="skx-field"><label>主机环境</label>${envHtml(host.env)}</div>
                ${analysis && analysis.input_preview ? `<div class="skx-field"><label>发给 AI 的内容预览（已脱敏${analysis.input_truncated ? '，有截断' : ''}）</label><textarea class="form-control" rows="14" readonly spellcheck="false">${esc(analysis.input_preview)}</textarea></div>` : ''}`;
        }

        function render() {
            o.setTitle(`${run.skill_name}${run.trigger === 'trial' ? '（试跑）' : ''}`);
            const merged = run.multi_host === 'merged' && run.hosts.length > 1;
            if (sel === null) sel = merged ? 'merged' : String(run.hosts[0] && run.hosts[0].host_id);
            const tabs = sel === 'merged' ? [['ai', 'AI 合并报告']] : [['ai', 'AI 报告'], ['raw', '原始输出'], ['detail', '执行详情']];
            if (!tabs.some(t => t[0] === tab)) tab = 'ai';
            const host = run.hosts.find(h => String(h.host_id) === String(sel));
            const problems = run.status === 'running' ? [] : detectScriptProblems(run);

            const scroll = o.body.querySelector('.skx-tabbody');
            const st = scroll ? scroll.scrollTop : 0;

            const hostItems = run.hosts.map((h, i) => {
                const dot = h.status === 'running' || h.status === 'pending' ? 'running' : h.status === 'failed' ? 'failed' : (h.severity || '');
                const sub = h.status === 'running'
                    ? `<span data-progress="${i}">${esc(progress[i] || '执行中')}</span>`
                    : h.status === 'failed'
                        ? esc((h.error || '失败').slice(0, 40))
                        : h.severity ? SEVERITY_LABEL[h.severity] : HOST_STATUS[h.status];
                return `<div class="skx-hostitem ${String(sel) === String(h.host_id) ? 'active' : ''}" data-host="${esc(h.host_id)}"><span class="skx-dot ${dot}"></span><div class="skx-grow"><div>${esc(h.host_name)}</div><div class="sub">${sub}</div></div></div>`;
            }).join('');

            let content = '';
            if (tab === 'ai') content = aiReportHtml(sel, host);
            if (tab === 'raw' && host) content = rawOutputHtml(host);
            if (tab === 'detail' && host) content = detailsHtml(host, pickAnalysis(merged ? 'merged' : String(host.host_id)));

            o.body.innerHTML = `<div class="skx-main">
                ${headerHtml(problems)}
                <div class="skx-result" style="flex:1;min-height:0">
                    ${run.hosts.length > 1 ? `<div class="skx-hostlist">${merged ? `<div class="skx-hostitem ${sel === 'merged' ? 'active' : ''}" data-host="merged"><span class="skx-dot ${pickAnalysis('merged')?.severity || ''}"></span><div class="skx-grow"><div><b>合并报告</b></div><div class="sub">${run.hosts.length} 台主机</div></div></div>` : ''}${hostItems}</div>` : ''}
                    <div class="skx-main">
                        <div class="skx-tabs">${tabs.map(([k, l]) => `<div class="skx-tab ${k === tab ? 'active' : ''}" data-tab="${k}">${l}</div>`).join('')}</div>
                        <div class="skx-tabbody">${content}</div>
                    </div>
                </div>
            </div>`;
            bindPendingMd();
            const sc2 = o.body.querySelector('.skx-tabbody');
            if (sc2) sc2.scrollTop = st;
        }

        async function doReanalyze(opts = {}) {
            if (!(await S.ensureAiConfigured())) return;
            try {
                run = await call('reanalyze', runId, opts);
                const key = run.multi_host === 'merged' && run.hosts.length > 1 ? 'merged' : sel;
                delete analysisGen[key];
                render();
                notify('重新分析完成', 'success');
            } catch (e) { notify(e.message, 'error'); }
        }

        function promptNoteAndReanalyze() {
            const po = overlay({ title: '补充说明并重新分析', width: '500px', footer: '<span class="skx-grow"></span><button class="btn btn-secondary" data-act="c">取消</button><button class="btn btn-primary" data-act="ok">重新分析</button>' });
            po.body.innerHTML = `<div class="skx-field"><label>补充说明（不重跑主机，复用已采集数据）</label><textarea class="form-control" rows="3" style="font-family:inherit" placeholder="例如：重点帮我看下 OOM 和数据库连接问题">${esc(run.note || '')}</textarea></div>`;
            const ta = po.body.querySelector('textarea');
            ta.focus();
            po.foot.addEventListener('click', e => {
                if (e.target.dataset.act === 'c') po.close();
                if (e.target.dataset.act === 'ok') { const note = ta.value.trim(); po.close(); doReanalyze({ useLatestPrompt: true, note }); }
            });
        }

        o.body.addEventListener('input', e => {
            if (e.target.dataset.role === 'search') {
                query = e.target.value;
                render();
                const inp = o.body.querySelector('[data-role="search"]');
                if (inp) { inp.focus(); inp.setSelectionRange(query.length, query.length); }
            }
        });

        o.body.addEventListener('change', e => {
            if (e.target.dataset.role === 'gen') {
                const key = run.multi_host === 'merged' && run.hosts.length > 1 ? 'merged' : sel;
                analysisGen[key] = Number(e.target.value);
                render();
            }
        });

        o.body.addEventListener('click', async e => {
            const hi = e.target.closest('.skx-hostitem');
            if (hi) { sel = hi.dataset.host; render(); return; }
            const tb = e.target.closest('.skx-tab');
            if (tb) { tab = tb.dataset.tab; render(); return; }
            const a = e.target.closest('[data-act]');
            if (!a) return;
            e.preventDefault();
            const act = a.dataset.act;
            if (act === 'stop') { await call('stopRun', runId); notify('正在停止…'); }
            if (act === 'sel-merged') { sel = 'merged'; tab = 'ai'; render(); }
            if (act === 'rerun') {
                openRunDialog({ skillId: run.skill_id, hostIds: run.hosts.map(h => h.host_id), initialNote: run.note || '' });
            }
            if (act === 'reanalyze-now') return doReanalyze({ useLatestPrompt: true });
            if (act === 'reanalyze') {
                return showMenu(a, [
                    { label: '使用技能最新提示词重新分析', onClick: () => doReanalyze({ useLatestPrompt: true }) },
                    { label: '修改补充说明并重新分析…', onClick: () => promptNoteAndReanalyze() },
                    { label: '使用本次原提示词重新分析', onClick: () => doReanalyze({ useLatestPrompt: false }) }
                ], { align: 'right' });
            }
            if (act === 'goto-fix') {
                const problems = detectScriptProblems(run);
                const firstEnv = (run.hosts[0] && run.hosts[0].env) || null;
                o.close();
                return S.openWorkbench({
                    id: run.skill_id,
                    fixContext: { issuesText: problems.join('\n'), envText: envText(firstEnv) }
                });
            }
            if (act === 'keep') {
                await call('setRunKeep', runId, !run.keep);
                run.keep = !run.keep;
                render();
            }
            if (act === 'copy-report') {
                const key = run.multi_host === 'merged' && run.hosts.length > 1 ? 'merged' : sel;
                const an = pickAnalysis(key);
                if (an && an.content) copyText(an.content);
            }
            if (act === 'export') {
                const parts = (run.ai && run.ai.analyses || [])
                    .filter(x => x.status === 'success')
                    .map(x => (x.host_name ? `# ${x.host_name}\n\n` : '') + x.content);
                if (!parts.length) return notify('暂无可导出的 AI 报告', 'warning');
                await call('saveTextFile', { defaultName: `${run.skill_name}-${run.id}.md`, content: parts.join('\n\n---\n\n'), ext: 'md' });
                notify('报告已导出', 'success');
            }
            if (act === 'ask') {
                const ta = o.body.querySelector('[data-role="ask"]');
                const q = ta && ta.value.trim();
                if (!q) return ta && ta.focus();
                if (!(await S.ensureAiConfigured())) return;
                a.disabled = true;
                try {
                    await call('chat', runId, a.dataset.analysis, q);
                    await load();
                } catch (err) {
                    notify(err.message, 'error');
                    a.disabled = false;
                }
            }
        });

        await load();
    }

    window.Skx = Object.assign(window.Skx, { openRunDialog, openRunView });
})();
