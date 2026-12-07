// AI 技能包：运行弹窗、运行结果（报告模式 / 检查模式）、试运行校验
(function () {
    'use strict';
    const S = window.Skx;
    const { call, esc, notify, overlay, showMenu, renderMd, bindMdCodes, onEvent, copyText, fmtTime, loadHosts, hostName, MODE_LABEL, SEVERITY_LABEL, STATUS_LABEL } = S;

    // ------------------------------------------------------------------
    // 运行弹窗
    // ------------------------------------------------------------------
    async function openRunDialog({ skillId, hostIds, trial = false, presetId, genSessionId } = {}) {
        const packs = S.state.packs.length ? S.state.packs : await call('list').catch(() => []);
        const o = overlay({ title: trial ? '试运行技能' : '运行技能', width: '760px' });
        let p = null;
        let hosts = [];
        let selected = (hostIds || []).map(String);
        let scope = null;
        let preflightTimer = null;
        let lastPre = null;

        const allHosts = await loadHosts(true);
        const byId = new Map(allHosts.map(h => [String(h.id), h]));

        async function loadSkill(id) {
            p = await call('get', id);
            if (!selected.length && p.last_hosts && p.last_hosts.length) selected = p.last_hosts.map(String).filter(x => byId.has(x));
            if (trial && selected.length > 1) selected = selected.slice(0, 1);
            scope = p.manifest.ai.multi_host;
            render();
        }

        function paramField(x, values) {
            const v = values[x.key] !== undefined ? values[x.key] : x.default;
            const id = `skxp_${x.key}`;
            let input;
            if (x.type === 'enum') input = `<select class="form-control" id="${id}" data-key="${esc(x.key)}">${(x.options || []).map(op => `<option ${op === v ? 'selected' : ''}>${esc(op)}</option>`).join('')}</select>`;
            else if (x.type === 'bool') input = `<select class="form-control" id="${id}" data-key="${esc(x.key)}"><option value="true" ${v === 'true' ? 'selected' : ''}>是</option><option value="false" ${v !== 'true' ? 'selected' : ''}>否</option></select>`;
            else if (x.type === 'secret') input = `<input class="form-control" type="password" id="${id}" data-key="${esc(x.key)}" autocomplete="new-password" placeholder="${v === '__SAVED__' ? '已保存在预设中（留空则使用）' : '运行时输入，不会保存在运行记录中'}" ${v === '__SAVED__' ? 'data-saved="1"' : ''}>`;
            else input = `<input class="form-control" id="${id}" data-key="${esc(x.key)}" value="${esc(v)}" ${x.type === 'int' ? 'inputmode="numeric"' : ''}>`;
            return `<div class="skx-field"><label for="${id}">${esc(x.label)}${x.required ? ' <span style="color:var(--status-critical-fg)">*</span>' : ''} <span class="skx-faint skx-mono" style="font-weight:400">${esc(x.key)}</span></label>${input}${x.help ? `<div class="help">${esc(x.help)}</div>` : ''}</div>`;
        }

        function presetValues(sel) {
            if (sel === '__last') return p.last_params || {};
            if (sel === '__default') return {};
            const pre = (p.presets || []).find(x => x.id === sel);
            return pre ? pre.values : {};
        }

        function render() {
            const m = p ? p.manifest : null;
            const skillSel = `<div class="skx-field"><label>技能</label><select class="form-control" data-role="skill">${!p ? '<option value="">请选择技能</option>' : ''}${packs.map(x => `<option value="${esc(x.id)}" ${p && x.id === p.id ? 'selected' : ''}>${esc(x.name)}（${MODE_LABEL[x.mode]}）</option>`).join('')}</select></div>`;
            if (!p) { o.body.innerHTML = skillSel; o.foot.innerHTML = ''; bindSkillSel(); return; }
            const defaultPreset = (p.presets || []).find(x => x.is_default);
            const presetSel = presetId || (defaultPreset ? defaultPreset.id : '__last');
            const values = presetValues(presetSel);
            const hostChips = selected.map(id => `<span class="skx-chip">${esc(hostName(byId.get(id)) || id)}<button data-rm="${esc(id)}" title="移除">&times;</button></span>`).join('');
            o.setTitle(`${trial ? '试运行' : '运行'}：${p.name}`);
            o.body.innerHTML = `
                ${skillId ? '' : skillSel}
                ${trial ? '<div class="skx-note">试运行只在一台主机上执行，结果页会额外显示校验信息（超时、输出量、解析问题、主机环境），方便发现问题后一键交给 AI 修复。</div>' : ''}
                <div class="skx-field"><label>主机${trial ? '（1 台）' : `（${selected.length} 台）`}</label>
                    <div class="skx-row" style="flex-wrap:wrap"><div class="skx-chips">${hostChips || '<span class="skx-faint">未选择</span>'}</div><button class="btn btn-secondary btn-sm" data-act="hosts">选择主机…</button></div></div>
                ${(m.params || []).length ? `
                <div class="skx-field"><label>参数</label>
                    <div class="skx-row"><select class="form-control" data-role="preset" style="max-width:260px">
                        <option value="__last" ${presetSel === '__last' ? 'selected' : ''}>上次使用的值</option>
                        ${(p.presets || []).map(x => `<option value="${esc(x.id)}" ${presetSel === x.id ? 'selected' : ''}>预设：${esc(x.name)}${x.is_default ? '（默认）' : ''}</option>`).join('')}
                        <option value="__default" ${presetSel === '__default' ? 'selected' : ''}>默认值</option>
                    </select><button class="btn btn-secondary btn-sm" data-act="save-preset">保存为预设…</button></div></div>
                <div class="skx-two" data-role="params">${m.params.map(x => paramField(x, values)).join('')}</div>` : ''}
                <div class="skx-field skx-row" style="gap:18px;flex-wrap:wrap">
                    <label class="skx-row" style="margin:0;font-weight:400;cursor:pointer"><input type="checkbox" data-role="ai" ${m.ai.send === 'never' ? 'disabled' : 'checked'}> 采集完成后进行 AI 分析</label>
                    <span data-role="scope-wrap" class="${m.mode === 'report' && selected.length > 1 ? '' : 'skx-hidden'}">
                        <span class="skx-seg" data-role="scope"><button data-v="merged" class="${scope === 'merged' ? 'active' : ''}">合并分析</button><button data-v="per_host" class="${scope === 'per_host' ? 'active' : ''}">逐台分析</button></span>
                    </span>
                </div>
                <div data-role="pre"></div>`;
            o.foot.innerHTML = '<span class="skx-grow" data-role="est"></span><button class="btn btn-secondary" data-act="cancel">取消</button><button class="btn btn-primary" data-act="start">开始运行</button>';
            bindSkillSel();
            doPreflight();
        }

        function bindSkillSel() {
            const sel = o.body.querySelector('[data-role="skill"]');
            if (sel) sel.addEventListener('change', () => { if (sel.value) loadSkill(sel.value); });
        }

        function collect() {
            const values = {};
            o.body.querySelectorAll('[data-role="params"] [data-key]').forEach(el => {
                if (el.type === 'password') { values[el.dataset.key] = el.value ? el.value : (el.dataset.saved ? '__SAVED__' : ''); }
                else values[el.dataset.key] = el.value;
            });
            const presetEl = o.body.querySelector('[data-role="preset"]');
            const pid = presetEl && !presetEl.value.startsWith('__') ? presetEl.value : undefined;
            const aiEl = o.body.querySelector('[data-role="ai"]');
            return { skillId: p.id, hostIds: selected, values, presetId: pid, multiHost: scope, aiEnabled: !!(aiEl && aiEl.checked), trial, genSessionId };
        }

        function doPreflight() {
            clearTimeout(preflightTimer);
            preflightTimer = setTimeout(async () => {
                if (!p) return;
                try {
                    lastPre = await call('preflight', collect());
                    const box = o.body.querySelector('[data-role="pre"]');
                    const est = o.foot.querySelector('[data-role="est"]');
                    box.innerHTML = (lastPre.errors.length ? `<div class="skx-note err">${lastPre.errors.map(esc).join('<br>')}</div>` : '')
                        + (lastPre.warnings.length ? `<div class="skx-note warn">${lastPre.warnings.map(esc).join('<br>')}</div>` : '')
                        + (lastPre.confirmMany ? `<div class="skx-note warn">将对 ${selected.length} 台主机分别进行 AI 分析，共 ${lastPre.aiCalls} 次调用。</div>` : '');
                    est.textContent = lastPre.aiCalls ? `预计 AI 调用 ${lastPre.aiCalls} 次，输入上限约 ${Math.round(lastPre.estTokens / 1000)}k Token` : '不进行 AI 分析';
                    const sw = o.body.querySelector('[data-role="scope-wrap"]');
                    if (sw) sw.classList.toggle('skx-hidden', !(p.manifest.mode === 'report' && selected.length > 1));
                    const mergedBtn = o.body.querySelector('[data-role="scope"] [data-v="merged"]');
                    if (mergedBtn) mergedBtn.disabled = selected.length > 10;
                    if (selected.length > 10 && scope === 'merged') { scope = 'per_host'; o.body.querySelectorAll('[data-role="scope"] button').forEach(b => b.classList.toggle('active', b.dataset.v === scope)); doPreflight(); }
                } catch (e) { /* 预检失败不阻塞输入 */ }
            }, 200);
        }

        o.body.addEventListener('input', doPreflight);
        o.body.addEventListener('change', e => {
            if (e.target.dataset.role === 'preset') {
                const values = presetValues(e.target.value);
                o.body.querySelector('[data-role="params"]').innerHTML = p.manifest.params.map(x => paramField(x, values)).join('');
            }
            doPreflight();
        });
        o.body.addEventListener('click', e => {
            const rm = e.target.closest('[data-rm]');
            if (rm) { selected = selected.filter(x => x !== rm.dataset.rm); render(); return; }
            const seg = e.target.closest('[data-role="scope"] button');
            if (seg && !seg.disabled) { scope = seg.dataset.v; seg.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('active', b === seg)); doPreflight(); return; }
            const act = e.target.closest('[data-act]');
            if (!act) return;
            if (act.dataset.act === 'hosts') {
                window.HostSelectorDialog.open(selected, ids => {
                    selected = (ids || []).map(String);
                    if (trial && selected.length > 1) { notify('试运行只使用第一台主机', 'info'); selected = selected.slice(0, 1); }
                    render();
                });
            }
            if (act.dataset.act === 'save-preset') savePreset();
        });

        async function savePreset() {
            const c = collect();
            const presetEl = o.body.querySelector('[data-role="preset"]');
            const cur = (p.presets || []).find(x => x.id === (presetEl && presetEl.value));
            const po = overlay({ title: '保存为预设', width: '420px', footer: '<span class="skx-grow"></span><button class="btn btn-secondary" data-act="c">取消</button><button class="btn btn-primary" data-act="ok">保存</button>' });
            po.body.innerHTML = `<div class="skx-field"><label>预设名称</label><input class="form-control" value="${esc(cur ? cur.name : '')}" placeholder="例如：订单服务"></div>
                <label class="skx-row" style="font-size:13px;cursor:pointer"><input type="checkbox" data-def ${cur && cur.is_default ? 'checked' : ''}> 设为默认（运行时自动选中）</label>
                ${cur ? `<div class="help skx-muted" style="font-size:12px;margin-top:8px">名称与「${esc(cur.name)}」相同时会覆盖该预设。</div>` : ''}
                <div class="help skx-muted" style="font-size:12px;margin-top:8px">口令类参数会加密保存。</div>`;
            const inp = po.body.querySelector('input');
            inp.focus();
            po.foot.addEventListener('click', async e => {
                if (e.target.dataset.act === 'c') po.close();
                if (e.target.dataset.act !== 'ok') return;
                const name = inp.value.trim();
                if (!name) return inp.focus();
                const same = (p.presets || []).find(x => x.name === name);
                try {
                    const saved = await call('savePreset', p.id, { presetId: same && same.id, name, values: c.values, is_default: po.body.querySelector('[data-def]').checked });
                    po.close();
                    p = await call('get', p.id);
                    presetId = saved.id;
                    render();
                    notify('预设已保存', 'success');
                } catch (err) { notify(err.message, 'error'); }
            });
        }

        o.foot.addEventListener('click', async e => {
            const btn = e.target;
            const act = btn.dataset.act;
            if (act === 'cancel') return o.close();
            if (act !== 'start') return;
            const c = collect();
            if (!c.hostIds.length) return notify('请选择主机', 'warning');
            if (c.aiEnabled && !(await S.ensureAiConfigured())) return;
            try {
                const pre = await call('preflight', c);
                if (!pre.ok) return notify(pre.errors.join('；'), 'error');
                if (pre.confirmMany && !(await S.confirmBox(`将对 ${c.hostIds.length} 台主机分别进行 AI 分析，共 ${pre.aiCalls} 次调用，确定继续？`, '确认'))) return;
                btn.disabled = true;
                const { runId } = await call('startRun', c);
                o.close();
                openRunView(runId, { trial, genSessionId });
            } catch (err) {
                btn.disabled = false;
                notify(err.message, 'error');
            }
        });

        if (skillId) await loadSkill(skillId); else render();
    }

    /** 从置顶菜单直接按预设运行：参数齐全且无需确认时不弹表单 */
    async function quickStart({ skillId, hostIds, presetId }) {
        try {
            const c = { skillId, hostIds, presetId, values: {}, aiEnabled: true };
            const pre = await call('preflight', c);
            if (!pre.ok || pre.confirmMany) return openRunDialog({ skillId, hostIds, presetId });
            if (!(await S.ensureAiConfigured())) return;
            const { runId } = await call('startRun', c);
            openRunView(runId);
        } catch (e) {
            openRunDialog({ skillId, hostIds, presetId });
        }
    }

    // ------------------------------------------------------------------
    // 运行结果
    // ------------------------------------------------------------------
    const HOST_STATUS = { pending: '等待', running: '执行中', done: '完成', failed: '失败', stopped: '已停止' };

    function scriptStatus(s) {
        if (s.error && !s.stopped) return ['fail', s.error];
        if (s.stopped) return ['', '已停止'];
        if (s.timed_out) return ['warn', `超时（${s.timeout_sec || ''}s）`];
        if (s.exit_code === 0) return ['ok', '退出码 0'];
        if (s.exit_code === 1) return ['warn', '退出码 1（有警告）'];
        if (s.exit_code === 2) return ['fail', '退出码 2（有严重问题）'];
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

    function rawOutputHtml(host, query = '') {
        if (!host.scripts || !host.scripts.length) return `<div class="skx-muted">${host.error ? `采集失败：${esc(host.error)}` : '还没有输出'}</div>`;
        return host.scripts.map(s => {
            const [cls, label] = scriptStatus(s);
            const sections = s.sections || [];
            const visible = query ? sections.filter(x => `${x.title}\n${x.text}`.toLowerCase().includes(query.toLowerCase())) : sections;
            return `<div class="skx-field"><div class="skx-row" style="margin-bottom:6px"><b>${esc(s.title)}</b><span class="skx-badge ${cls}">${esc(label)}</span>
                <span class="skx-faint skx-mono" style="font-size:12px">${((s.duration_ms || 0) / 1000).toFixed(1)}s · ${s.stdout_chars || 0} 字符${s.stdout_truncated ? ' · 已截断' : ''}</span></div>
                ${visible.map(x => `<details class="skx-section ${x.crit ? 'crit' : x.warn ? 'warn' : ''}" ${x.crit || x.warn || query ? 'open' : ''}>
                    <summary>${x.crit ? '<span class="skx-dot fail"></span>' : x.warn ? '<span class="skx-dot warn"></span>' : ''}${esc(x.title || '（开头）')}</summary>
                    <pre class="skx-pre">${highlight(x.text, query)}</pre></details>`).join('') || '<div class="skx-faint">（无匹配内容）</div>'}
                ${s.stderr ? `<details class="skx-section warn"><summary>stderr</summary><pre class="skx-pre">${esc(s.stderr)}</pre></details>` : ''}</div>`;
        }).join('');
    }

    function envHtml(env) {
        if (!env) return '<span class="skx-faint">未采集</span>';
        return `<div class="skx-kv"><div>系统</div><div>${esc(env.os || '未知')}（${esc(env.arch || '')}）</div><div>内核</div><div class="skx-mono">${esc(env.kernel || '')}</div>
            <div>Bash</div><div class="skx-mono">${esc(env.bash || '未知')}</div><div>账号</div><div>${env.is_root ? 'root' : esc(env.user || '')}${env.is_root ? '' : '（非 root）'}</div>
            <div>容器</div><div>${env.container ? '是' : '否'}</div><div>timeout 命令</div><div>${env.has_timeout ? '有' : '没有（脚本中的 timeout 不生效）'}</div>
            <div>缺少命令</div><div>${(env.missing_commands || []).length ? esc(env.missing_commands.join(', ')) : '无'}</div>
            ${env.sudo_ok !== undefined ? `<div>免密 sudo</div><div>${env.sudo_ok ? '可用' : '不可用'}</div>` : ''}</div>`;
    }

    function detailsHtml(run, host, analysis) {
        const rows = (host.scripts || []).map(s => {
            const [cls, label] = scriptStatus(s);
            const m = s.markers || {};
            return `<tr><td>${esc(s.title)}<div class="skx-faint skx-mono">${esc(s.file)}</div></td><td><span class="skx-badge ${cls}">${esc(label)}</span></td>
                <td class="skx-mono">${((s.duration_ms || 0) / 1000).toFixed(1)}s</td><td class="skx-mono">${s.stdout_chars || 0}${s.stdout_truncated ? '（截断）' : ''}</td>
                <td class="skx-mono" style="font-size:11.5px">CRIT ${m.CRIT || 0} · WARN ${m.WARN || 0} · SKIPPED ${m.SKIPPED || 0} · ERROR ${m.ERROR || 0} · TIMEOUT ${m.TIMEOUT || 0}</td></tr>`;
        }).join('');
        const exportsHtml = host.exports && Object.keys(host.exports).length ? `<div class="skx-field"><label>脚本间传值（##EXPORT）</label><div class="skx-mono" style="font-size:12px">${Object.entries(host.exports).map(([k, v]) => `${esc(k)}=${esc(v)}`).join('<br>')}</div></div>` : '';
        return `<div class="skx-field"><label>脚本执行</label><table class="skx-table"><thead><tr><th>脚本</th><th>状态</th><th>耗时</th><th>输出字符</th><th>标记</th></tr></thead><tbody>${rows}</tbody></table></div>
            ${host.error ? `<div class="skx-note err">${esc(host.error)}</div>` : ''}
            <div class="skx-field"><label>主机环境</label>${envHtml(host.env)}</div>${exportsHtml}
            <div class="skx-field"><label>参数</label><div class="skx-mono" style="font-size:12px">${Object.entries(run.params || {}).map(([k, v]) => `${esc(k)}=${esc(v)}`).join('<br>') || '无'}</div></div>
            ${analysis && analysis.input_preview ? `<div class="skx-field"><label>发送给 AI 的实际内容（已脱敏${analysis.input_truncated ? '，有截断' : ''}）</label><textarea class="form-control" rows="14" readonly spellcheck="false">${esc(analysis.input_preview)}</textarea></div>` : ''}`;
    }

    /** 试运行校验：发现的问题列表（用于展示和交给 AI 修复） */
    function trialIssues(run) {
        const m = run.manifest || { ai: {} };
        const out = [];
        for (const h of run.hosts) {
            if (h.error) out.push({ level: 'fail', text: `[试运行 ${h.host_name}] 采集失败：${h.error}` });
            let total = 0;
            for (const s of h.scripts || []) {
                total += s.stdout_chars || 0;
                if (s.timed_out) {
                    const last = (s.sections || []).filter(x => x.title).slice(-1)[0];
                    out.push({ level: 'fail', text: `[试运行 ${h.host_name}] ${s.file} 超时（${s.timeout_sec || ''} 秒）${last ? `，最后输出的段落是「=== ${last.title} ===」` : ''}` });
                }
                if (s.error && !s.stopped) out.push({ level: 'fail', text: `[试运行 ${h.host_name}] ${s.file} 执行失败：${s.error}` });
                if (s.exit_code !== null && s.exit_code > 2) out.push({ level: 'fail', text: `[试运行 ${h.host_name}] ${s.file} 退出码 ${s.exit_code}（脚本自身出错）` });
                const mk = s.markers || {};
                if (mk.ERROR) {
                    const lines = (s.stdout || '').split('\n').filter(l => /^\s*\[ERROR\]/.test(l)).slice(0, 5);
                    out.push({ level: 'warn', text: `[试运行 ${h.host_name}] ${s.file} 有 ${mk.ERROR} 个 [ERROR]：${lines.join('；').slice(0, 400)}` });
                }
                // 脚本整体超时时平台会追加一行 [TIMEOUT]，不重复计入
                const cmdTimeouts = (mk.TIMEOUT || 0) - (s.timed_out ? 1 : 0);
                if (cmdTimeouts > 0) out.push({ level: 'warn', text: `[试运行 ${h.host_name}] ${s.file} 有 ${cmdTimeouts} 条命令超时` });
                for (const pe of s.parse_errors || []) out.push({ level: 'fail', text: `[试运行 ${h.host_name}] ${s.file} 第 ${pe.line} 行 ${pe.message}` });
                const stderr = String(s.stderr || '').trim();
                if (/syntax error|command not found|unbound variable|bad substitution|integer expression expected|unary operator expected/i.test(stderr)) {
                    out.push({ level: 'fail', text: `[试运行 ${h.host_name}] ${s.file} stderr 中有脚本错误：${stderr.split('\n').filter(l => /error|not found|unbound|bad substitution|expected/i.test(l)).slice(0, 5).join('；').slice(0, 500)}` });
                }
            }
            const limit = m.ai && m.ai.max_input_chars;
            if (limit && total > limit) {
                const titles = (h.scripts || []).flatMap(s => (s.sections || []).map(x => x.title).filter(Boolean));
                out.push({ level: 'warn', text: `[试运行 ${h.host_name}] 输出 ${total} 字符，超过上限 ${limit}，发送给 AI 时会按段落截断（共 ${titles.length} 段）` });
            }
            for (const pr of h.problems || []) out.push({ level: 'fail', text: `[试运行 ${h.host_name}] ${pr}` });
            if (h.env && (h.env.missing_commands || []).length) out.push({ level: 'info', text: `[试运行 ${h.host_name}] 主机缺少命令：${h.env.missing_commands.join(', ')}` });
        }
        return out;
    }

    function envText(env) {
        if (!env) return '';
        return `${env.os || '未知系统'}，内核 ${env.kernel || ''}，Bash ${env.bash || ''}，${env.is_root ? 'root' : `非 root（${env.user || ''}）`}，${env.container ? '容器' : '非容器'}，${env.has_timeout ? '有' : '没有'} timeout 命令${(env.missing_commands || []).length ? `，缺少命令：${env.missing_commands.join(', ')}` : ''}`;
    }

    function trialHtml(run) {
        const list = trialIssues(run);
        const h = run.hosts[0] || {};
        return `${list.filter(x => x.level !== 'info').length ? `<div class="skx-note warn">试运行发现 ${list.filter(x => x.level !== 'info').length} 个问题，可以一键交给 AI 修复。</div>` : '<div class="skx-note">试运行没有发现脚本层面的问题。请再看一下 AI 报告是否符合预期，不符合时可以在技能详情中修改「分析重点」，然后用「重新分析」验证。</div>'}
            <div class="skx-issues">${list.map(x => `<div class="skx-issue"><span class="skx-badge ${x.level === 'fail' ? 'fail' : x.level === 'warn' ? 'warn' : ''}">${x.level === 'fail' ? '问题' : x.level === 'warn' ? '注意' : '信息'}</span><span>${esc(x.text)}</span></div>`).join('')}</div>
            <div class="skx-field" style="margin-top:14px"><label>主机环境</label>${envHtml(h.env)}</div>
            <div class="skx-row" style="margin-top:12px">${list.some(x => x.level !== 'info') ? '<button class="btn btn-primary" data-act="trial-fix">按试运行结果修复</button>' : ''}<button class="btn btn-secondary" data-act="trial-copy">复制给外部 AI 修复</button></div>`;
    }

    async function openRunView(runId, { trial, genSessionId } = {}) {
        const o = overlay({ title: '运行结果', width: '1320px', full: true, flush: true });
        o.body.classList.add('flush');
        o.foot.classList.add('skx-hidden');
        let run = null;
        let sel = null;        // 报告模式选中的主机 id 或 'merged'
        let tab = null;
        let query = '';
        let onlyAbnormal = true;
        let compare = null;
        let compareOn = false;
        let analysisGen = {};  // scope/host -> 选择的第几次分析
        let userPickedTab = false; // 用户手动切换过标签后不再自动跳到「校验」
        // 试运行采集完成且发现问题时，自动打开「校验」标签
        const trialHasIssues = () => run.trigger === 'trial' && run.status !== 'running' && trialIssues(run).some(x => x.level !== 'info');
        const progress = {};   // host index -> 最后一行输出
        let reloadTimer = null;

        const unsub = onEvent(ev => {
            if (ev.runId !== runId) return;
            if (ev.type === 'host_progress') {
                const e = ev.event || {};
                if (e.type === 'script_start') progress[ev.index] = `执行 ${e.title}`;
                if (e.type === 'script_output') progress[ev.index] = (e.tail || '').trim().split('\n').pop();
                if (e.type === 'connect') progress[ev.index] = '连接中';
                if (e.type === 'probe') progress[ev.index] = '已连接';
                const el = o.body.querySelector(`[data-progress="${ev.index}"]`);
                if (el) el.textContent = progress[ev.index] || '';
                return;
            }
            clearTimeout(reloadTimer);
            reloadTimer = setTimeout(load, ev.type === 'host' ? 300 : 50);
        });
        const origClose = o.close;
        o.close = () => { unsub(); origClose(); };

        async function load() {
            try { run = await call('getRun', runId); } catch (e) { o.body.innerHTML = `<div class="skx-note err" style="margin:20px">${esc(e.message)}</div>`; return; }
            if (run.mode === 'check' && compareOn && !compare && run.status === 'done') {
                try { compare = await call('compareRuns', runId); } catch (e) { compare = { base: null, items: [] }; }
            }
            render();
        }

        function headerHtml() {
            const done = run.hosts.filter(h => ['done', 'failed', 'stopped'].includes(h.status)).length;
            const total = run.hosts.length;
            const ai = run.ai || {};
            const aiText = { pending: '等待采集完成', running: 'AI 分析中', done: 'AI 分析完成', partial: 'AI 分析部分失败', failed: 'AI 分析失败', skipped: '无需 AI 分析', disabled: '未进行 AI 分析' }[ai.status] || '';
            const statusText = run.status === 'running' ? `采集中 ${done}/${total}` : run.status === 'collected' ? '采集完成' : run.status === 'stopped' ? '已停止' : '完成';
            return `<div class="skx-progress">
                <span class="skx-dot ${run.status === 'done' ? 'done' : run.status === 'stopped' ? '' : 'running'}"></span>
                <span>${statusText}</span><div class="skx-bar"><i style="width:${total ? Math.round(done * 100 / total) : 0}%"></i></div>
                <span>${ai.status === 'running' ? '<span class="skx-spinner"></span> ' : ''}${esc(aiText)}${ai.error && ai.status !== 'done' ? `：${esc(ai.error.slice(0, 120))}` : ''}</span>
                <span class="skx-grow"></span>
                <span class="skx-faint">${fmtTime(run.created_at)} · v${esc(run.skill_version)}${run.trigger === 'trial' ? ' · 试运行' : ''}</span>
                ${run.status === 'running' || ai.status === 'running' ? '<button class="btn btn-secondary btn-sm" data-act="stop">停止</button>' : `
                    <button class="btn btn-secondary btn-sm" data-act="rerun">再次运行</button>
                    ${run.ai_enabled !== false || true ? '<button class="btn btn-secondary btn-sm" data-act="reanalyze">重新分析 ▾</button>' : ''}
                    <button class="btn btn-secondary btn-sm" data-act="export">导出 ▾</button>
                    <button class="btn btn-secondary btn-sm" data-act="keep" title="标记保留后不会被自动清理（例如变更前的基线）">${run.keep ? '★ 已保留' : '☆ 保留'}</button>`}
            </div>`;
        }

        function render() {
            o.setTitle(`${run.skill_name}${run.trigger === 'trial' ? '（试运行）' : ''}`);
            o.head.innerHTML = `<span class="skx-badge ${run.mode}">${MODE_LABEL[run.mode]}</span>`;
            const scroll = o.body.querySelector('.skx-tabbody');
            const st = scroll ? scroll.scrollTop : 0;
            if (run.mode === 'check') renderCheck(); else renderReport();
            const sc2 = o.body.querySelector('.skx-tabbody');
            if (sc2) sc2.scrollTop = st;
        }

        // markdown 渲染：先收集代码块原文，写入 DOM 后再绑定「复制」按钮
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

        // ---------------- 报告模式 ----------------
        function analysesFor(scopeKey) {
            return (run.ai.analyses || []).filter(a => (scopeKey === 'merged' ? a.scope === 'merged' : a.host_id === scopeKey || String(a.host_id) === String(scopeKey)));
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
            return `${row ? `| 主机 | 严重级别 | 主要问题 |\n|---|---|---|\n${row}\n\n` : ''}${sub || '合并报告中没有该主机的单独小节，主要问题见上表或完整合并报告。'}`;
        }

        function aiReportHtml(scopeKey, host) {
            const ai = run.ai || {};
            const merged = run.multi_host === 'merged' && run.hosts.length > 1;
            const key = merged ? 'merged' : scopeKey;
            const list = analysesFor(key);
            const a = pickAnalysis(key);
            if (ai.status === 'running' && (!a || a.generation <= list.length)) {
                if (!a) return '<div class="skx-muted"><span class="skx-spinner"></span> AI 分析中…</div>';
            }
            if (!a) {
                if (run.status === 'running' || ai.status === 'pending') return '<div class="skx-muted">采集完成后自动进行 AI 分析。</div>';
                if (!run.ai_enabled) return '<div class="skx-muted">本次运行没有进行 AI 分析。<button class="btn btn-secondary btn-sm" data-act="reanalyze-now">现在分析</button></div>';
                if (host && host.error) return `<div class="skx-note err">该主机采集失败：${esc(host.error)}</div>`;
                return `<div class="skx-note err">没有分析结果。${esc(ai.error || '')} <button class="btn btn-secondary btn-sm" data-act="reanalyze-now">重新分析</button></div>`;
            }
            const genSel = list.length > 1 ? `<select class="form-control" data-role="gen" style="width:auto;display:inline-block;height:26px;padding:0 6px;font-size:12px">${list.map((x, i) => `<option value="${i}" ${x === a ? 'selected' : ''}>第 ${i + 1} 次分析 · ${fmtTime(x.created_at)}</option>`).join('')}</select>` : '';
            if (a.status !== 'success') return `${genSel}<div class="skx-note err">AI 分析失败：${esc(a.error)} <button class="btn btn-secondary btn-sm" data-act="reanalyze-now">重新分析</button></div>`;
            const content = merged && scopeKey !== 'merged' && host ? mergedExcerpt(a.content, host.host_name) : a.content;
            const chat = (a.chat || []).map(t => t.role === 'user' ? `<div class="skx-chat-q">问：${esc(t.content)}</div>` : md(t.content)).join('');
            return `<div class="skx-row" style="margin-bottom:8px">${genSel}<span class="skx-faint" style="font-size:12px">${a.usage ? `Token ${a.usage.total || 0}` : ''}${a.input_truncated ? ' · 输入有截断' : ''}</span><span class="skx-grow"></span>
                    ${merged && scopeKey !== 'merged' ? '<a href="#" data-act="sel-merged">查看完整合并报告</a>' : ''}
                    <button class="btn btn-secondary btn-sm" data-act="copy-report">复制报告</button></div>
                ${md(content)}
                ${!merged || scopeKey === 'merged' ? `<div class="skx-chat">${chat}<div class="skx-chat-input"><textarea class="form-control" rows="2" placeholder="追问，例如：这个结论的依据是什么？下一步该看什么？" data-role="ask"></textarea><button class="btn btn-primary" data-act="ask" data-analysis="${esc(a.id)}">追问</button></div></div>` : ''}`;
        }

        function renderReport() {
            const merged = run.multi_host === 'merged' && run.hosts.length > 1;
            if (sel === null) sel = merged ? 'merged' : String(run.hosts[0] && run.hosts[0].host_id);
            const tabs = sel === 'merged' ? [['ai', 'AI 合并报告']] : [['ai', 'AI 报告'], ['raw', '原始输出'], ['detail', '执行详情']];
            if (run.trigger === 'trial') tabs.push(['trial', '校验']);
            if (!tab || !tabs.some(t => t[0] === tab)) tab = 'ai';
            if (!userPickedTab && trialHasIssues()) tab = 'trial';
            const host = run.hosts.find(h => String(h.host_id) === String(sel));
            const hostItems = run.hosts.map((h, i) => {
                const dot = h.status === 'running' || h.status === 'pending' ? 'running' : h.status === 'failed' ? 'failed' : (h.severity || '');
                const sub = h.status === 'running' ? `<span data-progress="${i}">${esc(progress[i] || '执行中')}</span>` : h.status === 'failed' ? esc((h.error || '失败').slice(0, 40)) : h.severity ? SEVERITY_LABEL[h.severity] : HOST_STATUS[h.status];
                return `<div class="skx-hostitem ${String(sel) === String(h.host_id) ? 'active' : ''}" data-host="${esc(h.host_id)}"><span class="skx-dot ${dot}"></span><div class="skx-grow"><div>${esc(h.host_name)}</div><div class="sub">${sub}</div></div></div>`;
            }).join('');
            let content = '';
            if (tab === 'ai') content = aiReportHtml(sel, host);
            if (tab === 'raw' && host) content = `<div class="skx-row" style="margin-bottom:10px"><input class="form-control" data-role="search" placeholder="搜索原始输出" value="${esc(query)}" style="max-width:300px"></div><div data-role="raw">${rawOutputHtml(host, query)}</div>`;
            if (tab === 'detail' && host) content = detailsHtml(run, host, pickAnalysis(merged ? 'merged' : String(host.host_id)));
            if (tab === 'trial') content = trialHtml(run);
            o.body.innerHTML = `<div class="skx-main">${headerHtml()}<div class="skx-result" style="flex:1;min-height:0">
                <div class="skx-hostlist">${merged ? `<div class="skx-hostitem ${sel === 'merged' ? 'active' : ''}" data-host="merged"><span class="skx-dot ${pickAnalysis('merged') ? (pickAnalysis('merged').severity || '') : ''}"></span><div class="skx-grow"><div><b>合并报告</b></div><div class="sub">${run.hosts.length} 台主机</div></div></div>` : ''}${hostItems}</div>
                <div class="skx-main"><div class="skx-tabs">${tabs.map(([k, l]) => `<div class="skx-tab ${k === tab ? 'active' : ''}" data-tab="${k}">${l}</div>`).join('')}</div><div class="skx-tabbody">${content}</div></div>
            </div></div>`;
            bindPendingMd();
        }

        // ---------------- 检查模式 ----------------
        function checkDefs() {
            const m = run.manifest || { checks: [] };
            const defs = (m.checks || []).map(c => ({ ...c }));
            const known = new Set(defs.map(c => c.id));
            for (const h of run.hosts) for (const c of h.checks || []) if (!known.has(c[0])) { known.add(c[0]); defs.push({ id: c[0], name: c[0], category: '未声明', unit: c[3] }); }
            return defs;
        }

        function hostCheck(h, id) {
            const c = (h.checks || []).find(x => x[0] === id);
            return c ? { id: c[0], status: c[1], value: c[2], unit: c[3], threshold: c[4], detail: c[5], missing: !!c[6] } : null;
        }

        function cmpFor(hostId, checkId) {
            if (!compare || !compareOn) return null;
            return compare.items.find(i => String(i.host_id) === String(hostId) && i.check_id === checkId) || null;
        }

        const CHG = { new_abnormal: '新增异常', recovered: '已恢复', persistent: '持续', changed: '变化' };

        function matrixHtml() {
            const defs = checkDefs();
            const rank = { fail: 4, warn: 3, unknown: 2, ok: 1, skip: 0 };
            let hosts = run.hosts.slice();
            const abnormal = h => h.status === 'failed' || h.check_status === 'fail' || h.check_status === 'warn' || (h.checks || []).some(c => c[1] === 'fail' || c[1] === 'warn');
            const shownAll = !onlyAbnormal;
            if (onlyAbnormal) hosts = hosts.filter(h => abnormal(h) || h.status === 'running' || h.status === 'pending');
            hosts.sort((a, b) => (rank[b.check_status] || 0) - (rank[a.check_status] || 0) || (b.checks || []).filter(c => c[1] === 'fail').length - (a.checks || []).filter(c => c[1] === 'fail').length);
            const cats = [];
            for (const d of defs) { const c = d.category || '其他'; if (!cats.length || cats[cats.length - 1].name !== c) cats.push({ name: c, n: 0 }); cats[cats.length - 1].n++; }
            const totals = { fail: 0, warn: 0 };
            run.hosts.forEach(h => { if (h.check_status === 'fail') totals.fail++; else if (h.check_status === 'warn') totals.warn++; });
            const toolbar = `<div class="skx-row" style="margin-bottom:10px;flex-wrap:wrap">
                <span class="skx-badge fail">${totals.fail} 台不通过</span><span class="skx-badge warn">${totals.warn} 台警告</span><span class="skx-badge">${run.hosts.length} 台主机</span>
                <span class="skx-grow"></span>
                <label class="skx-row" style="margin:0;font-size:12.5px;cursor:pointer"><input type="checkbox" data-role="only" ${onlyAbnormal ? 'checked' : ''}> 只看有异常的主机</label>
                <label class="skx-row" style="margin:0;font-size:12.5px;cursor:pointer"><input type="checkbox" data-role="cmp" ${compareOn ? 'checked' : ''}> 与上次运行对比</label>
                <button class="btn btn-secondary btn-sm" data-act="cmp-pick">与指定运行对比…</button>
            </div>${compareOn ? `<div class="skx-note">${compare && compare.base ? `对比基准：${fmtTime(compare.base.created_at)}（v${esc(compare.base.skill_version)}）。新增异常 ${compare.items.filter(i => i.change === 'new_abnormal').length} 项，已恢复 ${compare.items.filter(i => i.change === 'recovered').length} 项，持续异常 ${compare.items.filter(i => i.change === 'persistent' || i.change === 'changed').length} 项。` : '没有可对比的历史运行。'}</div>` : ''}`;
            if (!hosts.length) return `${toolbar}<div class="skx-empty" style="padding:28px">${run.status === 'running' ? '采集中…' : `所有主机的检查项都正常。${shownAll ? '' : '<a href="#" data-act="show-all">显示全部主机</a>'}`}</div>`;
            const head1 = `<tr class="cat"><th class="host" rowspan="2">主机</th>${cats.map(c => `<th colspan="${c.n}">${esc(c.name)}</th>`).join('')}</tr>`;
            const head2 = `<tr>${defs.map(d => `<th title="${esc(d.name)}（${esc(d.id)}）">${esc(d.name)}${d.unit ? `<div class="skx-faint" style="font-weight:400">${esc(d.unit)}</div>` : ''}</th>`).join('')}</tr>`;
            const rows = hosts.map(h => {
                const i = run.hosts.indexOf(h);
                if (h.status === 'running' || h.status === 'pending') return `<tr><td class="host"><span class="skx-dot running"></span> ${esc(h.host_name)}<div class="skx-faint" data-progress="${i}" style="font-size:11px">${esc(progress[i] || HOST_STATUS[h.status])}</div></td><td colspan="${defs.length}" class="skx-faint">…</td></tr>`;
                if (h.status === 'failed' && !(h.checks || []).length) return `<tr><td class="host"><span class="skx-dot failed"></span> ${esc(h.host_name)}</td><td colspan="${defs.length}" class="skx-cell fail" style="text-align:left">${esc(h.error || '采集失败')}</td></tr>`;
                return `<tr><td class="host"><span class="skx-dot ${h.check_status || ''}"></span> ${esc(h.host_name)}</td>${defs.map(d => {
                    const c = hostCheck(h, d.id);
                    if (!c) return '<td class="skx-cell unknown">-</td>';
                    const cm = cmpFor(h.host_id, d.id);
                    const val = c.value !== '' && c.value !== undefined ? `${esc(c.value)}` : esc(STATUS_LABEL[c.status] || c.status);
                    const chg = cm && cm.change !== 'same' && cm.change !== 'new' ? `<span class="chg ${cm.change}">${CHG[cm.change] || ''}${cm.prev_value !== null && cm.prev_value !== undefined && cm.prev_value !== c.value ? ` ${esc(cm.prev_value)}→` : ''}</span>` : '';
                    return `<td class="skx-cell ${c.status}" data-cell="${esc(h.host_id)}|${esc(d.id)}" title="${esc(`${d.name}：${STATUS_LABEL[c.status] || c.status}${c.threshold ? `，阈值 ${c.threshold}` : ''}\n${c.detail || ''}`)}">${val}${chg}</td>`;
                }).join('')}</tr>`;
            }).join('');
            return `${toolbar}<div class="skx-matrix-wrap"><table class="skx-matrix"><thead>${head1}${head2}</thead><tbody>${rows}</tbody></table></div>`;
        }

        function summaryHtml() {
            const defs = checkDefs();
            return `<table class="skx-table"><thead><tr><th>检查项</th><th>分类</th><th>不通过</th><th>警告</th><th>未知</th><th>正常</th><th>不适用</th></tr></thead><tbody>${defs.map(d => {
                const n = { fail: 0, warn: 0, unknown: 0, ok: 0, skip: 0 };
                run.hosts.forEach(h => { const c = hostCheck(h, d.id); if (c) n[c.status] = (n[c.status] || 0) + 1; });
                return `<tr><td>${esc(d.name)} <span class="skx-faint skx-mono">${esc(d.id)}</span></td><td>${esc(d.category || '')}</td><td>${n.fail ? `<span class="skx-badge fail">${n.fail}</span>` : 0}</td><td>${n.warn ? `<span class="skx-badge warn">${n.warn}</span>` : 0}</td><td>${n.unknown}</td><td>${n.ok}</td><td>${n.skip}</td></tr>`;
            }).join('')}</tbody></table>`;
        }

        function checkAiHtml() {
            const ai = run.ai || {};
            const list = (ai.analyses || []).filter(a => a.kind === 'check');
            if (ai.status === 'running') return '<div class="skx-muted"><span class="skx-spinner"></span> AI 分析中…</div>';
            if (!list.length) {
                if (ai.status === 'skipped') return '<div class="skx-note">没有异常主机，不需要 AI 解读。</div>';
                if (!run.ai_enabled) return '<div class="skx-muted">本次运行没有进行 AI 分析。<button class="btn btn-secondary btn-sm" data-act="reanalyze-now">现在分析</button></div>';
                return `<div class="skx-muted">${run.status === 'running' ? '采集完成后自动分析异常主机。' : esc(ai.error || '没有分析结果')}</div>`;
            }
            // 只显示最近一轮分析（同一时间生成的批次）
            const lastAt = list[list.length - 1].created_at.slice(0, 16);
            const latest = list.filter(a => a.created_at.slice(0, 16) === lastAt);
            return latest.map(a => {
                if (a.status !== 'success') return `<div class="skx-note err">${a.batches > 1 ? `第 ${a.batch} 批：` : ''}${esc(a.error)}${a.status === 'parse_error' ? `<details><summary>原文</summary><pre class="skx-pre">${esc(a.content)}</pre></details>` : ''}</div>`;
                const d = a.data;
                return `${d.summary ? `<div class="skx-note"><b>总体结论：</b>${esc(d.summary)}</div>` : ''}
                    ${(d.common_issues || []).map(c => `<div class="skx-ai-card"><h4>共性问题：${esc(c.title)}<span class="skx-faint" style="font-weight:400;font-size:12px">${esc((c.hosts || []).join('、'))}</span></h4><div>${esc(c.analysis)}</div>${c.recommendations.length ? `<ul>${c.recommendations.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}</div>`).join('')}
                    ${(d.hosts || []).map(h => `<div class="skx-ai-card"><h4><span class="skx-badge ${h.priority === 'high' ? 'fail' : h.priority === 'medium' ? 'warn' : ''}">${{ high: '高', medium: '中', low: '低' }[h.priority]}</span>${esc(h.host)}</h4><div>${esc(h.analysis)}</div>${h.recommendations.length ? `<ul>${h.recommendations.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}</div>`).join('')}`;
            }).join('');
        }

        function factsHtml() {
            const keys = [...new Set(run.hosts.flatMap(h => (h.facts || []).map(f => f.key)))];
            if (!keys.length) return '<div class="skx-muted">该技能没有上报主机事实（##FACT）。</div>';
            return `<div class="skx-matrix-wrap"><table class="skx-matrix"><thead><tr><th class="host">主机</th>${keys.map(k => `<th>${esc(k)}</th>`).join('')}</tr></thead><tbody>${run.hosts.map(h => `<tr><td class="host">${esc(h.host_name)}</td>${keys.map(k => { const f = (h.facts || []).find(x => x.key === k); return `<td class="skx-mono">${esc(f ? f.value : '')}</td>`; }).join('')}</tr>`).join('')}</tbody></table></div>`;
        }

        let rawHostId = null;
        function renderCheck() {
            const tabs = [['matrix', '检查矩阵'], ['summary', '按检查项汇总'], ['ai', 'AI 解读']];
            if (run.hosts.some(h => (h.facts || []).length)) tabs.push(['facts', '主机事实']);
            tabs.push(['raw', '原始输出']);
            if (run.trigger === 'trial') tabs.push(['trial', '校验']);
            if (!tab || !tabs.some(t => t[0] === tab)) tab = 'matrix';
            if (!userPickedTab && trialHasIssues()) tab = 'trial';
            if (!rawHostId && run.hosts[0]) rawHostId = String(run.hosts[0].host_id);
            let content = '';
            if (tab === 'matrix') content = matrixHtml();
            if (tab === 'summary') content = summaryHtml();
            if (tab === 'ai') content = checkAiHtml();
            if (tab === 'facts') content = factsHtml();
            if (tab === 'trial') content = trialHtml(run);
            if (tab === 'raw') {
                const h = run.hosts.find(x => String(x.host_id) === rawHostId) || run.hosts[0];
                content = `<div class="skx-row" style="margin-bottom:10px"><select class="form-control" data-role="raw-host" style="max-width:260px">${run.hosts.map(x => `<option value="${esc(x.host_id)}" ${String(x.host_id) === rawHostId ? 'selected' : ''}>${esc(x.host_name)}</option>`).join('')}</select>
                    <input class="form-control" data-role="search" placeholder="搜索原始输出" value="${esc(query)}" style="max-width:300px"></div>
                    <div data-role="raw">${h ? rawOutputHtml(h, query) : ''}</div>${h ? detailsHtml(run, h, null) : ''}`;
            }
            o.body.innerHTML = `<div class="skx-main">${headerHtml()}<div class="skx-tabs">${tabs.map(([k, l]) => `<div class="skx-tab ${k === tab ? 'active' : ''}" data-tab="${k}">${l}</div>`).join('')}</div><div class="skx-tabbody">${content}</div></div>`;
        }

        function cellDetail(hostId, checkId) {
            const h = run.hosts.find(x => String(x.host_id) === String(hostId));
            const c = hostCheck(h, checkId);
            const d = checkDefs().find(x => x.id === checkId) || {};
            let raw = '';
            for (const s of h.scripts || []) for (const sec of s.sections || []) if (sec.text.includes(`##CHECK id=${checkId} `) || sec.text.includes(`##CHECK id=${checkId}\n`)) raw = sec;
            const cm = cmpFor(hostId, checkId);
            const po = overlay({ title: `${h.host_name} · ${d.name || checkId}`, width: '760px', footer: false });
            po.body.innerHTML = `<div class="skx-kv"><div>结论</div><div><span class="skx-badge ${c.status}">${STATUS_LABEL[c.status] || c.status}</span></div>
                <div>实测值</div><div class="skx-mono">${esc(c.value || '-')} ${esc(c.unit || d.unit || '')}</div><div>阈值</div><div class="skx-mono">${esc(c.threshold || '-')}</div>
                <div>说明</div><div>${esc(c.detail || '')}</div>${cm && cm.prev_status ? `<div>上次</div><div>${esc(STATUS_LABEL[cm.prev_status] || cm.prev_status)} ${esc(cm.prev_value || '')}（${CHG[cm.change] || '无变化'}）</div>` : ''}
                <div>检查项 id</div><div class="skx-mono">${esc(checkId)}</div></div>
                ${raw ? `<div class="skx-field" style="margin-top:14px"><label>对应的原始输出段落：${esc(raw.title || '')}</label><pre class="skx-pre" style="border:1px solid var(--border-subtle);border-radius:6px">${highlight(raw.text, `##CHECK id=${checkId}`)}</pre></div>` : ''}`;
        }

        // ---------------- 交互 ----------------
        o.body.addEventListener('click', async e => {
            const t = e.target.closest('.skx-tab');
            if (t) { tab = t.dataset.tab; userPickedTab = true; render(); return; }
            const hi = e.target.closest('.skx-hostitem');
            if (hi) { sel = hi.dataset.host; if (sel === 'merged') tab = 'ai'; render(); return; }
            const cell = e.target.closest('[data-cell]');
            if (cell) { const [hid, cid] = cell.dataset.cell.split('|'); cellDetail(hid, cid); return; }
            const a = e.target.closest('[data-act]');
            if (!a) return;
            e.preventDefault();
            const act = a.dataset.act;
            if (act === 'stop') { await call('stopRun', runId).catch(() => {}); notify('正在停止…', 'info'); }
            if (act === 'rerun') openRunDialog({ skillId: run.skill_id, hostIds: run.hosts.map(h => String(h.host_id)), trial: run.trigger === 'trial', presetId: run.preset_id || undefined, genSessionId: run.gen_session_id || genSessionId });
            if (act === 'reanalyze') showMenu(a, [
                { label: '用运行时的提示词重新分析', onClick: () => reanalyze(false) },
                { label: '用技能当前版本的提示词重新分析（调试提示词）', onClick: () => reanalyze(true) }
            ], { align: 'right' });
            if (act === 'reanalyze-now') reanalyze(false);
            if (act === 'export') showMenu(a, exportMenu(), { align: 'right' });
            if (act === 'keep') { await call('setRunKeep', runId, !run.keep); load(); }
            if (act === 'sel-merged') { sel = 'merged'; tab = 'ai'; render(); }
            if (act === 'copy-report') { const an = pickAnalysis(run.multi_host === 'merged' && run.hosts.length > 1 ? 'merged' : sel); if (an) copyText(an.content); }
            if (act === 'ask') {
                const ta = o.body.querySelector('[data-role="ask"]');
                const q = ta.value.trim();
                if (!q) return ta.focus();
                a.disabled = true;
                a.innerHTML = '<span class="skx-spinner"></span>';
                try { await call('chat', runId, a.dataset.analysis, q); await load(); }
                catch (err) { notify(err.message, 'error'); a.disabled = false; a.textContent = '追问'; }
            }
            if (act === 'show-all') { onlyAbnormal = false; render(); }
            if (act === 'cmp-pick') pickCompare();
            if (act === 'trial-fix') trialFix();
            if (act === 'trial-copy') {
                const issues = trialIssues(run).map(x => `- ${x.text}`).join('\n');
                const text = await call('exportText', run.skill_id).catch(() => '');
                copyText(await call('externalFixPrompt', { issues, env: envText((run.hosts[0] || {}).env), text }));
            }
        });
        o.body.addEventListener('change', async e => {
            const r = e.target.dataset.role;
            if (r === 'gen') { analysisGen[run.multi_host === 'merged' && run.hosts.length > 1 ? 'merged' : sel] = Number(e.target.value); render(); }
            if (r === 'only') { onlyAbnormal = e.target.checked; render(); }
            if (r === 'cmp') { compareOn = e.target.checked; if (compareOn && !compare) { compare = await call('compareRuns', runId).catch(() => ({ base: null, items: [] })); } render(); }
            if (r === 'raw-host') { rawHostId = e.target.value; render(); }
        });
        o.body.addEventListener('input', e => {
            if (e.target.dataset.role !== 'search') return;
            query = e.target.value;
            const box = o.body.querySelector('[data-role="raw"]');
            const h = run.mode === 'check' ? run.hosts.find(x => String(x.host_id) === rawHostId) : run.hosts.find(x => String(x.host_id) === String(sel));
            if (box && h) box.innerHTML = rawOutputHtml(h, query);
        });

        async function reanalyze(useCurrent) {
            if (!(await S.ensureAiConfigured())) return;
            try {
                await call('reanalyze', runId, { useCurrent });
                analysisGen = {};
                tab = run.mode === 'check' ? 'ai' : 'ai';
                notify('已开始重新分析', 'info');
                setTimeout(load, 300);
            } catch (e) { notify(e.message, 'error'); }
        }

        async function pickCompare() {
            const runs = (await call('listRuns', { skillId: run.skill_id, limit: 100 })).filter(r => r.id !== runId && r.mode === 'check' && r.status === 'done');
            if (!runs.length) return notify('没有可对比的运行', 'info');
            const po = overlay({ title: '选择对比基准', width: '640px', footer: false });
            po.body.innerHTML = runs.map(r => `<div class="skx-hostitem" data-base="${esc(r.id)}"><div class="skx-grow"><div>${fmtTime(r.created_at)} · ${r.hosts} 台 ${r.keep ? '<span class="skx-badge ok">保留</span>' : ''}</div><div class="sub">v${esc(r.skill_version)} · ${r.fail} 不通过 · ${r.warn} 警告${r.trigger === 'trial' ? ' · 试运行' : ''}</div></div></div>`).join('');
            po.body.addEventListener('click', async e => {
                const it = e.target.closest('[data-base]');
                if (!it) return;
                compare = await call('compareRuns', runId, it.dataset.base);
                compareOn = true;
                po.close();
                render();
            });
        }

        function exportMenu() {
            const items = [];
            if (run.mode === 'report') {
                items.push({ label: '导出当前报告（Markdown）', onClick: () => exportReport(false) });
                items.push({ label: '导出全部主机报告（Markdown）', onClick: () => exportReport(true) });
            } else {
                items.push({ label: '导出检查结果（CSV）', onClick: exportCsv });
                items.push({ label: '导出完整结果（JSON）', onClick: exportJson });
            }
            return items;
        }

        async function save(name, content, ext) {
            const r = await call('saveTextFile', { defaultName: name, content, ext });
            if (!r.canceled) notify('已导出', 'success');
        }
        function stamp() { return fmtTime(run.created_at).replace(/[-: ]/g, '').slice(0, 12); }

        function exportReport(all) {
            const merged = run.multi_host === 'merged' && run.hosts.length > 1;
            let md = `# ${run.skill_name} 诊断报告\n\n- 时间：${fmtTime(run.created_at)}\n- 技能版本：${run.skill_version}\n- 主机：${run.hosts.map(h => h.host_name).join('、')}\n\n`;
            if (merged) md += (pickAnalysis('merged') || {}).content || '（没有分析结果）';
            else if (all) md += run.hosts.map(h => `# ${h.host_name}\n\n${(pickAnalysis(String(h.host_id)) || {}).content || '（没有分析结果）'}`).join('\n\n---\n\n');
            else md += (pickAnalysis(String(sel)) || {}).content || '（没有分析结果）';
            save(`${run.skill_id}_${stamp()}.md`, md, 'md');
        }

        function exportCsv() {
            const defs = checkDefs();
            const q = v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
            const lines = [['主机', 'IP', '检查项 id', '检查项', '分类', '状态', '值', '单位', '阈值', '说明'].map(q).join(',')];
            for (const h of run.hosts) for (const d of defs) {
                const c = hostCheck(h, d.id);
                if (c) lines.push([h.host_name, h.ip, d.id, d.name, d.category, c.status, c.value, c.unit || d.unit, c.threshold, c.detail].map(q).join(','));
            }
            save(`${run.skill_id}_${stamp()}.csv`, '\ufeff' + lines.join('\n'), 'csv');
        }

        function exportJson() {
            const data = {
                skill: { id: run.skill_id, name: run.skill_name, version: run.skill_version }, created_at: run.created_at, params: run.params,
                hosts: run.hosts.map(h => ({ host: h.host_name, ip: h.ip, status: h.check_status, error: h.error, checks: checkDefs().map(d => ({ ...hostCheck(h, d.id), name: d.name, category: d.category })).filter(c => c.status), facts: h.facts || [] })),
                ai: (run.ai.analyses || []).filter(a => a.kind === 'check' && a.status === 'success').map(a => a.data)
            };
            save(`${run.skill_id}_${stamp()}.json`, JSON.stringify(data, null, 2), 'json');
        }

        async function trialFix() {
            const issues = trialIssues(run).filter(x => x.level !== 'info').map(x => `- ${x.text}`).join('\n');
            const env = envText((run.hosts[0] || {}).env);
            if (!(await S.ensureAiConfigured())) return;
            try {
                const sid = run.gen_session_id || genSessionId;
                if (sid) {
                    await call('gen:fixFromTrial', sid, { issues, env });
                    o.close();
                    window.Skx.openGen({ sessionId: sid });
                } else {
                    o.close();
                    window.Skx.openGen({ kind: 'modify', skillId: run.skill_id, requirement: `按以下试运行问题修复技能（试运行环境：${env}）`, context: issues });
                }
            } catch (e) { notify(e.message, 'error'); }
        }

        o.body.innerHTML = '<div style="padding:20px" class="skx-muted">加载中…</div>';
        await load();
    }

    window.Skx = Object.assign(window.Skx, { openRunDialog, openRunView, quickStart, trialIssues });
})();
