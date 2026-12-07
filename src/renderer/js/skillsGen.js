// AI 技能包：软件内用对话生成 / 修改技能（需求文档 5.2）
(function () {
    'use strict';
    const S = window.Skx;
    const { call, esc, notify, overlay, onEvent, copyText, MODE_LABEL } = S;

    const EXAMPLES = [
        '排查 Nginx 502/504 错误',
        'MySQL 慢查询与连接数排查',
        'Redis 内存与持久化巡检',
        '排查磁盘 I/O 高、iowait 高',
        '检查 HTTPS 证书过期时间',
        'Docker 主机与容器状态巡检',
        'Kafka Broker 健康检查'
    ];

    const PIPELINE = ['生成中', '校验中', '自动修复中', '独立审查中', '保存草稿'];

    async function openGen(opts = {}) {
        if (!opts.sessionId && !(await S.ensureAiConfigured())) return;
        const o = overlay({ title: '新建技能', width: '980px', full: true, flush: true, footer: false });
        o.body.classList.add('flush');
        o.body.innerHTML = `<div class="skx-gen"><div class="skx-gen-main"><div class="skx-gen-scroll"></div>
            <div class="skx-gen-input"><textarea class="form-control" rows="2" placeholder=""></textarea><button class="btn btn-primary" data-act="send">发送</button></div></div></div>`;
        const scroll = o.body.querySelector('.skx-gen-scroll');
        const input = o.body.querySelector('textarea');
        const sendBtn = o.body.querySelector('[data-act="send"]');
        let s = null;
        let answers = {};
        let custom = {};

        const unsub = onEvent(ev => {
            if (ev.type === 'gen' && s && ev.sessionId === s.id) { s = ev.session; render(); }
        });
        const origClose = o.close;
        o.close = () => { unsub(); origClose(); };

        // ---------------- 渲染 ----------------
        function composer() {
            o.setTitle('新建技能');
            scroll.innerHTML = `
                <div style="max-width:720px;margin:24px auto">
                    <h3 style="margin:0 0 6px;font-size:18px;color:var(--text-heading)">想排查或巡检什么？</h3>
                    <div class="skx-muted" style="font-size:13px;line-height:1.7">用一句话描述，AI 会先问几个关键问题、给出设计方案，确认后在后台生成采集脚本和分析提示词，并自动完成只读检查、修复和审查。生成结果先作为草稿，试运行满意后再发布到技能库。</div>
                    <div class="skx-examples">${EXAMPLES.map(x => `<span class="skx-example" data-ex="${esc(x)}">${esc(x)}</span>`).join('')}</div>
                </div>`;
            input.placeholder = '例如：帮我建一个查 Nginx 502 的技能，Nginx 是 yum 安装的，后端是 Java 服务';
            input.focus();
        }

        function bubble(text) { return `<div class="skx-bubble user">${esc(text)}</div>`; }

        function stepsHtml(step) {
            const idx = PIPELINE.findIndex(p => step && step.startsWith(p.replace(/中$/, '')));
            return `<div class="skx-gcard"><div class="skx-gcard-head"><span class="skx-spinner"></span>${esc(step || '处理中')}</div><div class="skx-gcard-body"><div class="skx-steps">
                ${PIPELINE.map((p, i) => `<div class="skx-step ${i < idx ? 'done' : i === idx ? 'active' : ''}">${i < idx ? '✓' : i === idx ? '<span class="skx-spinner"></span>' : '○'} ${esc(p.replace(/中$/, ''))}</div>`).join('')}
                </div><div class="skx-faint" style="font-size:12px;margin-top:8px">生成内容较长，通常需要 1~3 分钟。可以关闭窗口，稍后在技能库的「未完成的草稿」中继续。</div></div>
                <div class="skx-gcard-foot"><button class="btn btn-secondary btn-sm" data-act="cancel">取消</button></div></div>`;
        }

        function questionsHtml() {
            return `<div class="skx-gcard"><div class="skx-gcard-head">先确认几个问题</div><div class="skx-gcard-body">
                ${s.questions.map(q => `<div class="skx-q" data-q="${esc(q.id)}"><div class="skx-q-title">${esc(q.question)}</div>${q.why ? `<div class="skx-q-why">${esc(q.why)}</div>` : ''}
                    <div class="skx-q-opts">${q.options.map(op => `<span class="skx-opt ${(answers[q.id] || q.default) === op && !custom[q.id] ? 'active' : ''}" data-opt="${esc(op)}">${esc(op)}</span>`).join('')}
                    <span class="skx-opt ${custom[q.id] ? 'active' : ''}" data-opt="__custom"><input placeholder="其他…" value="${esc(custom[q.id] || '')}" data-custom="${esc(q.id)}"></span></div></div>`).join('')}
                </div><div class="skx-gcard-foot"><span class="skx-grow"></span><button class="btn btn-secondary" data-act="defaults">全部按默认</button><button class="btn btn-primary" data-act="answer">确认</button></div></div>`;
        }

        function designHtml(d) {
            const params = d.params.length ? d.params.map(p => `<div><span class="skx-mono">${esc(p.key)}</span> ${esc(p.label)}${p.default ? `，默认 <span class="skx-mono">${esc(p.default)}</span>` : ''}${p.type === 'secret' ? '（口令）' : ''}</div>`).join('') : '无';
            const scripts = d.scripts.map(x => `<div><b>${esc(x.title)}</b> <span class="skx-faint skx-mono">${esc(x.file)}${x.timeout_sec ? ` · 超时 ${x.timeout_sec}s` : ''}${x.worst_case_seconds ? ` · 最坏 ${x.worst_case_seconds}s` : ''}</span><div class="skx-muted">${x.collects.map(esc).join('；')}</div></div>`).join('');
            const checks = d.mode === 'check' ? `<div>检查项</div><div>${d.checks.map(c => `<div>${esc(c.name)} <span class="skx-faint skx-mono">${esc(c.id)}</span>${c.rule ? `<div class="skx-muted">${esc(c.rule)}</div>` : ''}</div>`).join('') || '无'}</div>` : `<div>报告分段</div><div>${d.sections.map(esc).join('、') || '—'}</div>`;
            const deps = d.dependencies.length ? d.dependencies.map(x => `<div><span class="skx-mono">${esc(x.command)}</span>${x.required ? '（必需）' : ''}${x.fallback ? `：缺失时 ${esc(x.fallback)}` : ''}</div>`).join('') : '仅基础命令';
            return `<div class="skx-gcard"><div class="skx-gcard-head">设计方案 <span class="skx-badge ${d.mode}">${MODE_LABEL[d.mode]}</span></div><div class="skx-gcard-body"><div class="skx-kv">
                <div>名称</div><div>${esc(d.name)} <span class="skx-faint skx-mono">${esc(d.id)}</span></div>
                <div>说明</div><div>${esc(d.description)}</div>
                ${d.mode === 'report' ? `<div>多台主机</div><div>${d.multi_host === 'merged' ? '默认合并分析' : '默认逐台分析'}</div>` : ''}
                <div>参数</div><div>${params}</div><div>采集脚本</div><div>${scripts}</div>${checks}<div>依赖</div><div>${deps}</div>
                ${d.estimated_output_chars ? `<div>预计输出</div><div>约 ${Math.round(d.estimated_output_chars / 1000)}k 字符</div>` : ''}
                ${d.notes.length ? `<div>注意</div><div>${d.notes.map(esc).join('<br>')}</div>` : ''}</div></div>
                ${s.stage === 'designed' ? '<div class="skx-gcard-foot"><span class="skx-muted" style="font-size:12px">需要调整就在下方输入框里说明</span><span class="skx-grow"></span><button class="btn btn-primary" data-act="confirm">确认生成</button></div>' : ''}</div>`;
        }

        function cardHtml(c) {
            const rv = c.review;
            const reviewHtml = !c.review_enabled ? '<span class="skx-badge">未审查</span>' : !rv ? '' : rv.verdict === 'pass' ? '<span class="skx-badge ok">审查通过</span>' : rv.verdict === 'needs_fix' ? `<span class="skx-badge warn">审查发现 ${rv.issues.filter(i => i.severity !== 'low').length} 个问题</span>` : '<span class="skx-badge">审查未完成</span>';
            return `<div class="skx-gcard" style="border-color:var(--status-healthy-border)"><div class="skx-gcard-head">✓ 已生成：${esc(c.name)} <span class="skx-badge ${c.mode}">${MODE_LABEL[c.mode]}</span><span class="skx-faint skx-mono" style="font-weight:400">v${esc(c.version)}</span><span class="skx-grow"></span>${reviewHtml}</div>
                <div class="skx-gcard-body"><div class="skx-kv">
                    <div>说明</div><div>${esc(c.description || '')}</div>
                    <div>参数</div><div>${c.params.map(p => `${esc(p.label)}${p.default ? `=<span class="skx-mono">${esc(p.default)}</span>` : ''}`).join('，') || '无'}</div>
                    <div>采集脚本</div><div>${c.scripts.map(x => `${esc(x.title)}（${x.timeout_sec}s）`).join('，')}${c.mode === 'check' ? `；${c.checks} 个检查项` : ''}</div>
                    <div>校验</div><div>${c.self_check ? `AI 自查 ${c.self_check.passed}/${c.self_check.total}；` : ''}平台校验通过${c.auto_fix_rounds ? `（自动修复 ${c.auto_fix_rounds} 轮）` : ''}${c.fixes.length ? `，自动修正格式 ${c.fixes.length} 处` : ''}${c.warnings.length ? `，${c.warnings.length} 个警告` : ''}</div>
                </div>
                ${c.risk_medium.length ? `<div class="skx-note warn" style="margin-top:10px">包含 ${c.risk_medium.length} 个中危操作，发布前需要确认：${c.risk_medium.map(i => esc(i.message)).join('；')}</div>` : ''}
                ${rv && rv.issues && rv.issues.length ? `<details class="skx-section" style="margin-top:10px" ${rv.verdict === 'needs_fix' ? 'open' : ''}><summary>独立审查意见（${rv.issues.length}）</summary><div style="padding:6px 12px">${rv.issues.map(i => `<div class="skx-issue"><span class="skx-badge ${i.severity === 'high' ? 'fail' : i.severity === 'medium' ? 'warn' : ''}">${esc(i.severity)}</span><span>${esc(i.file)}${i.line ? `:${i.line}` : ''} ${esc(i.problem)}${i.fix ? `<br><span class="skx-muted">建议：${esc(i.fix)}</span>` : ''}</span></div>`).join('')}</div></details>` : ''}
                ${c.warnings.length ? `<details class="skx-section" style="margin-top:8px"><summary>警告（${c.warnings.length}）</summary><div style="padding:6px 12px">${S.issuesHtml(c.warnings)}</div></details>` : ''}
                </div>
                <div class="skx-gcard-foot">
                    <button class="btn btn-primary" data-act="trial">试运行</button>
                    <button class="btn btn-secondary" data-act="detail">查看详情</button>
                    ${rv && rv.verdict === 'needs_fix' ? '<button class="btn btn-secondary" data-act="fix-review">按审查意见修复</button>' : ''}
                    <span class="skx-grow"></span>
                    <button class="btn btn-secondary" data-act="discard">放弃</button>
                    <button class="btn btn-success" data-act="publish">${s.kind === 'modify' ? '发布并覆盖原技能' : '发布到技能库'}</button>
                </div></div>`;
        }

        function render() {
            if (!s) return composer();
            o.setTitle(s.title || '新建技能');
            const parts = [];
            const t = s.transcript || [];
            const first = t.find(x => x.role === 'user');
            if (first && first.text) parts.push(bubble(first.text));
            if ((s.questions || []).length && s.stage !== 'asked') {
                parts.push(`<div class="skx-gcard"><div class="skx-gcard-head">已确认</div><div class="skx-gcard-body skx-kv">${s.questions.map(q => `<div>${esc(q.question)}</div><div>${esc(s.answers[q.id] || q.default)}</div>`).join('')}</div></div>`);
            }
            (s.transcript || []).filter(x => x.role === 'user' && !x.kind && x !== first).forEach(x => parts.push(bubble(x.text)));
            if (s.stage === 'asked') parts.push(questionsHtml());
            if (s.design && s.stage !== 'asked') parts.push(designHtml(s.design));
            if (s.step) parts.push(stepsHtml(s.step));
            else if (s.stage === 'asking' || s.stage === 'designing') parts.push(stepsHtml(s.stage === 'asking' ? '正在分析需求' : '正在设计'));
            if (s.error && !s.step) {
                parts.push(`<div class="skx-note err" style="white-space:pre-wrap">${esc(s.error)}</div>
                    ${s.failure_issues && s.failure_issues.length ? `<div class="skx-gcard"><div class="skx-gcard-head">未解决的问题</div><div class="skx-gcard-body">${S.issuesHtml(s.failure_issues)}</div></div>` : ''}
                    <div class="skx-row" style="margin:8px 0"><button class="btn btn-primary btn-sm" data-act="retry">${s.stage === 'failed_validation' ? '继续修复' : '重试'}</button>${s.stage === 'failed_validation' ? '<button class="btn btn-secondary btn-sm" data-act="handoff">在外部 AI 中继续（复制）</button>' : ''}<button class="btn btn-secondary btn-sm" data-act="discard">放弃</button></div>`);
            }
            if (s.card && (s.stage === 'ready' || s.stage === 'failed_validation') && !s.step) parts.push(cardHtml(s.card));
            if (s.stage === 'published') {
                parts.push(`<div class="skx-note">✓ 已发布到技能库。</div><div class="skx-row"><button class="btn btn-primary" data-act="run-published">运行</button><button class="btn btn-secondary" data-act="close">关闭</button></div>`);
            }
            if (s.usage && s.usage.calls) parts.push(`<div class="skx-faint" style="font-size:12px;text-align:right;margin-top:10px">已调用 AI ${s.usage.calls} 次，共 ${s.usage.total} Token</div>`);
            scroll.innerHTML = parts.join('');
            scroll.scrollTop = scroll.scrollHeight;
            const canType = ['asked', 'designed', 'ready', 'failed_validation'].includes(s.stage) && !s.step;
            input.disabled = !canType;
            sendBtn.disabled = !canType;
            input.placeholder = s.stage === 'asked' ? '有其他补充可以写在这里（会和回答一起提交）'
                : s.stage === 'designed' ? '需要调整设计就在这里说明，例如：再加一个检查 upstream 健康状态的采集'
                : s.stage === 'ready' ? '还想改什么？例如：日志路径默认改成 /data/nginx/logs/error.log'
                : '';
        }

        // ---------------- 交互 ----------------
        async function start(text) {
            try {
                s = await call('gen:create', { kind: 'create', requirement: text });
                render();
            } catch (e) { notify(e.message, 'error'); }
        }

        function collectAnswers() {
            const res = {};
            for (const q of s.questions || []) res[q.id] = custom[q.id] || answers[q.id] || q.default;
            return res;
        }

        async function send() {
            const text = input.value.trim();
            if (!s) { if (!text) return input.focus(); input.value = ''; return start(text); }
            try {
                if (s.stage === 'asked') {
                    s = await call('gen:answer', s.id, { ...collectAnswers(), ...(text ? { __note: text } : {}) });
                } else {
                    if (!text) return input.focus();
                    s = await call('gen:feedback', s.id, text);
                }
                input.value = '';
                render();
            } catch (e) { notify(e.message, 'error'); }
        }

        sendBtn.addEventListener('click', send);
        input.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } });

        scroll.addEventListener('input', e => {
            const id = e.target.dataset.custom;
            if (id === undefined) return;
            custom[id] = e.target.value.trim();
            const box = e.target.closest('.skx-q-opts');
            box.querySelectorAll('.skx-opt').forEach(x => x.classList.toggle('active', custom[id] ? x.dataset.opt === '__custom' : x.dataset.opt === (answers[id] || s.questions.find(q => q.id === id).default)));
        });

        scroll.addEventListener('click', async e => {
            const ex = e.target.closest('[data-ex]');
            if (ex) { input.value = `帮我建一个${ex.dataset.ex}的技能`; input.focus(); return; }
            const opt = e.target.closest('.skx-opt');
            if (opt && opt.dataset.opt !== '__custom') {
                const qid = opt.closest('[data-q]').dataset.q;
                answers[qid] = opt.dataset.opt;
                custom[qid] = '';
                const ci = opt.parentElement.querySelector('[data-custom]');
                if (ci) ci.value = '';
                opt.parentElement.querySelectorAll('.skx-opt').forEach(x => x.classList.toggle('active', x === opt));
                return;
            }
            const a = e.target.closest('[data-act]');
            if (!a) return;
            const act = a.dataset.act;
            try {
                if (act === 'defaults') { answers = {}; custom = {}; s = await call('gen:answer', s.id, {}); render(); }
                if (act === 'answer') { s = await call('gen:answer', s.id, collectAnswers()); render(); }
                if (act === 'confirm') { s = await call('gen:confirm', s.id); render(); }
                if (act === 'cancel') { await call('gen:cancel', s.id); }
                if (act === 'retry') { s = await call('gen:retry', s.id); render(); }
                if (act === 'handoff') copyText(await call('gen:handoff', s.id));
                if (act === 'trial') S.openRunDialog({ skillId: s.draft_id, trial: true, genSessionId: s.id });
                if (act === 'detail') S.openSkill(s.draft_id);
                if (act === 'fix-review') {
                    const issues = s.card.review.issues.filter(i => i.severity !== 'low').map(i => `- [独立审查·${i.severity}] ${i.file}${i.line ? ` 第 ${i.line} 行` : ''}：${i.problem}${i.fix ? `（建议：${i.fix}）` : ''}`).join('\n');
                    s = await call('gen:fixFromTrial', s.id, { issues, env: '' });
                    render();
                }
                if (act === 'discard') {
                    if (!(await S.confirmBox('放弃这个草稿？生成的内容会被删除。'))) return;
                    await call('gen:discard', s.id);
                    S.refresh();
                    o.close();
                }
                if (act === 'publish') {
                    if (s.card.risk_medium.length) {
                        const v = await call('validate', { files: (await call('get', s.draft_id)).files });
                        if (!(await S.confirmRisks(v.riskKeys))) return;
                    }
                    if (s.card.review && s.card.review.verdict === 'needs_fix' && !(await S.confirmBox('独立审查发现的问题还没有处理，确定发布？'))) return;
                    const r = await call('gen:publish', s.id);
                    notify(`已发布「${r.name}」`, 'success');
                    s = await call('gen:get', s.id);
                    S.refresh();
                    render();
                }
                if (act === 'run-published') { o.close(); S.openRunDialog({ skillId: s.published_id }); }
                if (act === 'close') o.close();
            } catch (err) { notify(err.message, 'error'); }
        });

        // ---------------- 入口 ----------------
        if (opts.sessionId) {
            try { s = await call('gen:get', opts.sessionId); } catch (e) { notify(e.message, 'error'); o.close(); return; }
            render();
        } else if (opts.kind === 'modify' || opts.kind === 'repair' || opts.kind === 'from_execution' || opts.requirement) {
            try {
                s = await call('gen:create', { kind: opts.kind || 'create', requirement: opts.requirement, skillId: opts.skillId, context: opts.context, repair: opts.repair, execution: opts.execution });
                render();
            } catch (e) { notify(e.message, 'error'); o.close(); }
        } else {
            composer();
        }
    }

    window.Skx = Object.assign(window.Skx, { openGen });
})();
