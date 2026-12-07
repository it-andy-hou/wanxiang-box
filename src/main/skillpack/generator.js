// 软件内 AI 生成技能（需求文档 5.2、5.3）：生成会话、提问 → 设计 → 后台流水线（生成、校验、自动修复、独立审查）→ 草稿。
// 草稿以 status=draft 的技能记录保存，可以直接试运行；发布后变为正式技能。

const crypto = require('crypto');
const gp = require('./genPrompts');
const { validateBundleText, formatIssuesForAi, serializeBundle } = require('./validate');
const { parseJsonLoose } = require('./output');
const { compareVersion, bumpVersion } = require('./manifest');

const T_SESSIONS = 'skill_gen_sessions';
const GEN_TIMEOUT_MS = 300000;
const MAX_AUTO_FIX = 2;
const MAX_CONTINUE = 2;
const DRAFT_DAYS = 30;
const MAX_REQUIREMENT_CHARS = 4000;

function newId(prefix) {
    return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

/** 解析提问阶段的 JSON，清洗为界面可用的结构 */
function normalizeQuestions(data) {
    const qs = Array.isArray(data && data.questions) ? data.questions : [];
    return qs.slice(0, 8).map((q, i) => {
        const options = (Array.isArray(q.options) ? q.options : []).map(String).filter(Boolean).slice(0, 6);
        const def = options.includes(String(q.default)) ? String(q.default) : (options[0] || '');
        return { id: String(q.id || `q${i + 1}`), question: String(q.question || '').slice(0, 300), options, default: def, why: String(q.why || '').slice(0, 200) };
    }).filter(q => q.question);
}

function normalizeDesign(data) {
    const d = data && data.design;
    if (!d || typeof d !== 'object') return null;
    const arr = v => (Array.isArray(v) ? v : []);
    return {
        mode: d.mode === 'check' ? 'check' : 'report',
        id: String(d.id || ''), name: String(d.name || ''), description: String(d.description || ''),
        multi_host: d.multi_host === 'per_host' ? 'per_host' : 'merged',
        params: arr(d.params).slice(0, 30).map(p => ({ key: String(p.key || ''), label: String(p.label || ''), type: String(p.type || 'string'), default: p.default == null ? '' : String(p.default), help: String(p.help || '') })),
        scripts: arr(d.scripts).slice(0, 10).map(s => ({ file: String(s.file || ''), title: String(s.title || ''), collects: arr(s.collects).map(String).slice(0, 20), timeout_sec: Number(s.timeout_sec) || 0, worst_case_seconds: Number(s.worst_case_seconds) || 0 })),
        checks: arr(d.checks).slice(0, 100).map(c => ({ id: String(c.id || ''), name: String(c.name || ''), rule: String(c.rule || '') })),
        sections: arr(d.sections).map(String).slice(0, 30),
        dependencies: arr(d.dependencies).slice(0, 30).map(x => ({ command: String(x.command || ''), required: !!x.required, fallback: String(x.fallback || '') })),
        estimated_output_chars: Number(d.estimated_output_chars) || 0,
        notes: arr(d.notes).map(String).slice(0, 10)
    };
}

function selfCheckLine(text) {
    const m = String(text || '').match(/自查[：:]\s*(\d+)\s*\/\s*(\d+)\s*([^\n]*)/);
    return m ? { passed: Number(m[1]), total: Number(m[2]), note: m[3].trim().slice(0, 200) } : null;
}

class SkillGenerator {
    /**
     * deps: { db, aiService, skillService, emit, getGenSettings() → { generate: override|null, review: override|null, reviewEnabled, timeoutMs } }
     */
    constructor(deps) {
        this.d = deps;
        this.busy = new Map(); // sessionId -> AbortController
    }

    _sessions() { return this.d.db.getTable(T_SESSIONS); }
    _find(id) { return this._sessions().find(s => s.id === id) || null; }
    async _save(s) {
        s.updated_at = new Date().toISOString();
        const list = this._sessions().filter(x => !x.expires_at || x.expires_at > s.updated_at || x.id === s.id);
        const i = list.findIndex(x => x.id === s.id);
        if (i >= 0) list[i] = s; else list.push(s);
        await this.d.db.setTable(T_SESSIONS, list);
    }
    _emit(type, payload) {
        try { this.d.emit && this.d.emit('skill:event', { type, ...payload }); } catch (e) { /* 忽略 */ }
    }
    _settings() {
        const s = this.d.getGenSettings ? this.d.getGenSettings() : {};
        return { generate: s.generate || null, review: s.review || s.generate || null, reviewEnabled: s.reviewEnabled !== false, timeoutMs: s.timeoutMs || GEN_TIMEOUT_MS };
    }

    async _chat(messages, purpose, session, { review = false } = {}) {
        const st = this._settings();
        const ctrl = new AbortController();
        this.busy.set(session.id, ctrl);
        try {
            const res = await this.d.aiService.chat(messages, {
                timeout: st.timeoutMs,
                purpose,
                scriptName: session.title || '技能生成',
                settingsOverride: review ? st.review : st.generate,
                signal: ctrl.signal
            });
            session.usage = session.usage || { prompt: 0, completion: 0, total: 0, calls: 0 };
            if (res.usage) {
                session.usage.prompt += res.usage.prompt || 0;
                session.usage.completion += res.usage.completion || 0;
                session.usage.total += res.usage.total || 0;
            }
            session.usage.calls++;
            return res.content;
        } finally {
            this.busy.delete(session.id);
        }
    }

    _public(s) {
        return {
            id: s.id, kind: s.kind, title: s.title, stage: s.stage, step: s.step || '', error: s.error || '',
            requirement: s.requirement, questions: s.questions || [], answers: s.answers || {}, design: s.design || null,
            transcript: s.transcript || [], draft_id: s.draft_id || null, target_skill_id: s.target_skill_id || null,
            card: s.card || null, usage: s.usage || null, created_at: s.created_at, updated_at: s.updated_at, expires_at: s.expires_at,
            failure_issues: s.last_failure ? s.last_failure.issues : [], busy: this.busy.has(s.id), published_id: s.published_id || null
        };
    }

    /** 当前阶段失败（网络错误、超时、无法解析）后重试 */
    async retry(id) {
        const s = this._find(id);
        if (!s) throw new Error('生成会话不存在');
        if (this.busy.has(id)) throw new Error('正在处理中，请稍候');
        s.error = '';
        await this._save(s);
        if (s.kind === 'repair' && !s.draft_id) this._runStep(s, () => this._pipeline(s, { mode: 'repair' }));
        else if (s.stage === 'asking' || (s.stage === 'asked' && !(s.questions || []).length)) this._runStep(s, () => this._ask(s));
        else if (!s.design && s.kind !== 'repair') { s.stage = 'designing'; this._runStep(s, () => this._design(s)); }
        else if (!s.draft_id) this._runStep(s, () => this._pipeline(s, { mode: 'generate' }));
        else { s.stage = 'ready'; await this._save(s); }
        return this._public(s);
    }

    list() {
        const now = new Date().toISOString();
        return this._sessions().filter(s => !s.expires_at || s.expires_at > now).filter(s => s.stage !== 'published' && s.stage !== 'discarded')
            .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
            .map(s => this._public(s));
    }

    get(id) {
        const s = this._find(id);
        if (!s) throw new Error('生成会话不存在');
        return this._public(s);
    }

    cancel(id) {
        const c = this.busy.get(id);
        if (c) c.abort();
        return !!c;
    }

    /**
     * 新建会话。
     * kind: create（一句话生成）| modify（让 AI 修改）| from_execution（保存为技能）
     * opts: { requirement, skillId, execution: { script, intent, report, env, note, hostIds } }
     */
    async create({ kind = 'create', requirement = '', skillId, execution, context = '', repair } = {}) {
        const req = String(requirement || '').trim().slice(0, MAX_REQUIREMENT_CHARS);
        if (kind === 'create' && !req) throw new Error('请描述想要的技能');
        if (kind === 'modify' && (!skillId || !req)) throw new Error('请描述修改要求');
        if (kind === 'repair') return this._createRepair(repair || {});
        const now = new Date();
        const s = {
            id: newId('gen'), kind, requirement: req, stage: 'asking', step: '', transcript: [],
            title: kind === 'modify' ? '修改技能' : kind === 'from_execution' ? '保存为技能' : req.slice(0, 30),
            target_skill_id: kind === 'modify' ? skillId : null,
            execution: execution || null,
            context: String(context || '').slice(0, 120000),
            created_at: now.toISOString(),
            expires_at: new Date(now.getTime() + DRAFT_DAYS * 86400000).toISOString()
        };
        if (kind === 'modify') {
            const p = this.d.skillService.get(skillId);
            s.title = `修改：${p.name}`;
            s.base_bundle = serializeBundle(p.files);
            s.base_version = p.version;
            s.stage = 'designing';
        }
        if (kind === 'from_execution' && execution) {
            s.title = execution.name ? `保存为技能：${execution.name}` : '保存为技能';
            s.stage = 'designing';
        }
        s.transcript.push({ role: 'user', text: kind === 'from_execution' ? `从执行结果保存为技能${execution && execution.note ? `：${execution.note}` : ''}` : req, at: now.toISOString() });
        await this._save(s);
        this._runStep(s, s.stage === 'asking' ? () => this._ask(s) : () => this._design(s));
        return this._public(s);
    }

    /** 导入校验失败时交给 AI 修复：跳过提问和设计，直接进入修复流水线 */
    async _createRepair({ text, issues }) {
        const raw = String(text || '');
        if (!raw.trim()) throw new Error('没有需要修复的内容');
        const now = new Date();
        const s = {
            id: newId('gen'), kind: 'repair', requirement: '修复导入失败的技能', stage: 'generating', step: '',
            title: '修复导入的技能', transcript: [{ role: 'user', text: '修复导入校验发现的问题', at: now.toISOString() }],
            repair_text: raw.slice(0, 600000), repair_issues: String(issues || '').slice(0, 60000),
            created_at: now.toISOString(), expires_at: new Date(now.getTime() + DRAFT_DAYS * 86400000).toISOString()
        };
        await this._save(s);
        this._runStep(s, () => this._pipeline(s, { mode: 'repair' }));
        return this._public(s);
    }

    /** 后台执行一个阶段，结果通过事件推送 */
    _runStep(s, fn) {
        Promise.resolve().then(fn).catch(async e => {
            s.error = e.name === 'AbortError' || /已取消/.test(e.message) ? '已取消' : e.message;
            s.step = '';
            if (s.stage === 'generating') s.stage = s.draft_id ? 'ready' : (s.design ? 'designed' : 'failed_validation');
            await this._save(s);
            this._emit('gen', { sessionId: s.id, session: this._public(s) });
        });
    }

    _baseMessages(s) {
        const msgs = [{ role: 'system', content: gp.generateSystemPrompt() }];
        if (s.kind === 'from_execution' && s.execution) {
            msgs.push({ role: 'user', content: gp.fromExecutionPrompt(s.execution) });
        } else if (s.kind === 'modify') {
            msgs.push({ role: 'user', content: gp.modifyPrompt({ request: s.requirement, bundle: s.base_bundle }) });
        } else {
            msgs.push({ role: 'user', content: `我的需求：${s.requirement}` });
        }
        if (s.questions && s.questions.length) {
            const qa = s.questions.map(q => `- ${q.question}：${s.answers && s.answers[q.id] ? s.answers[q.id] : q.default}`).join('\n');
            msgs.push({ role: 'user', content: `我对问题的回答：\n${qa}` });
        }
        if (s.context) msgs.push({ role: 'user', content: `参考资料：\n${s.context}` });
        for (const f of s.feedback || []) msgs.push({ role: 'user', content: `补充要求：${f}` });
        return msgs;
    }

    async _ask(s) {
        s.step = '正在分析需求';
        s.error = '';
        await this._save(s);
        this._emit('gen', { sessionId: s.id, session: this._public(s) });
        const msgs = this._baseMessages(s);
        msgs[msgs.length - 1] = { role: 'user', content: `【阶段：提问】\n${msgs[msgs.length - 1].content}` };
        const content = await this._chat(msgs, 'skill_generate', s);
        const data = parseJsonLoose(content);
        s.questions = normalizeQuestions(data);
        s.answers = Object.fromEntries(s.questions.map(q => [q.id, q.default]));
        s.transcript.push({ role: 'assistant', kind: 'questions', at: new Date().toISOString() });
        if (!s.questions.length) {
            s.stage = 'designing';
            await this._save(s);
            return this._design(s);
        }
        s.stage = 'asked';
        s.step = '';
        await this._save(s);
        this._emit('gen', { sessionId: s.id, session: this._public(s) });
    }

    /** 回答问题（answers 中缺失的问题使用默认值），进入设计阶段 */
    async answer(id, answers = {}) {
        const s = this._find(id);
        if (!s) throw new Error('生成会话不存在');
        if (this.busy.has(id)) throw new Error('正在处理中，请稍候');
        s.answers = { ...(s.answers || {}) };
        for (const q of s.questions || []) {
            const v = answers[q.id];
            if (v !== undefined && String(v).trim()) s.answers[q.id] = String(v).trim().slice(0, 500);
        }
        s.transcript.push({ role: 'user', kind: 'answers', text: (s.questions || []).map(q => `${q.question}：${s.answers[q.id]}`).join('\n'), at: new Date().toISOString() });
        const note = String(answers.__note || '').trim().slice(0, MAX_REQUIREMENT_CHARS);
        if (note) {
            s.feedback = [...(s.feedback || []), note];
            s.transcript.push({ role: 'user', text: note, at: new Date().toISOString() });
        }
        s.stage = 'designing';
        await this._save(s);
        this._runStep(s, () => this._design(s));
        return this._public(s);
    }

    async _design(s) {
        s.step = '正在设计';
        s.error = '';
        await this._save(s);
        this._emit('gen', { sessionId: s.id, session: this._public(s) });
        const msgs = this._baseMessages(s);
        msgs.push({ role: 'user', content: '【阶段：设计】请给出设计概要。' });
        const content = await this._chat(msgs, 'skill_generate', s);
        if (/不适合沉淀为技能包/.test(content) && !parseJsonLoose(content)) {
            s.stage = 'failed';
            s.error = content.trim().slice(0, 1000);
            s.step = '';
            await this._save(s);
            this._emit('gen', { sessionId: s.id, session: this._public(s) });
            return;
        }
        const design = normalizeDesign(parseJsonLoose(content));
        if (!design) throw new Error('AI 没有返回可解析的设计概要，请重试或换一个模型');
        s.design = design;
        s.transcript.push({ role: 'assistant', kind: 'design', at: new Date().toISOString() });
        s.stage = 'designed';
        s.step = '';
        await this._save(s);
        this._emit('gen', { sessionId: s.id, session: this._public(s) });
    }

    /** 在设计阶段补充要求，重新设计；在成品阶段补充要求，直接修改并重新校验 */
    async feedback(id, text) {
        const s = this._find(id);
        if (!s) throw new Error('生成会话不存在');
        if (this.busy.has(id)) throw new Error('正在处理中，请稍候');
        const t = String(text || '').trim().slice(0, MAX_REQUIREMENT_CHARS);
        if (!t) throw new Error('请输入要求');
        s.feedback = [...(s.feedback || []), t];
        s.transcript.push({ role: 'user', text: t, at: new Date().toISOString() });
        await this._save(s);
        if (s.draft_id && (s.stage === 'ready' || s.stage === 'failed_validation')) {
            this._runStep(s, () => this._pipeline(s, { mode: 'adjust', request: t }));
        } else {
            s.stage = 'designing';
            await this._save(s);
            this._runStep(s, () => this._design(s));
        }
        return this._public(s);
    }

    /** 确认设计，进入后台生成流水线 */
    async confirm(id) {
        const s = this._find(id);
        if (!s) throw new Error('生成会话不存在');
        if (this.busy.has(id)) throw new Error('正在处理中，请稍候');
        if (!s.design) throw new Error('请先完成设计');
        s.transcript.push({ role: 'user', kind: 'confirm', text: '确认生成', at: new Date().toISOString() });
        await this._save(s);
        this._runStep(s, () => this._pipeline(s, { mode: 'generate' }));
        return this._public(s);
    }

    /** 根据试运行结果修复 */
    async fixFromTrial(id, { issues, env }) {
        const s = this._find(id);
        if (!s) throw new Error('生成会话不存在');
        if (this.busy.has(id)) throw new Error('正在处理中，请稍候');
        if (!s.draft_id) throw new Error('还没有生成结果');
        s.transcript.push({ role: 'user', kind: 'fix', text: '按试运行结果修复', at: new Date().toISOString() });
        await this._save(s);
        this._runStep(s, () => this._pipeline(s, { mode: 'trial_fix', issues, env }));
        return this._public(s);
    }

    async _step(s, step) {
        s.step = step;
        await this._save(s);
        this._emit('gen', { sessionId: s.id, session: this._public(s) });
    }

    /** 调用模型输出技能包；输出被截断时请求继续，最多 MAX_CONTINUE 次 */
    async _generateBundle(s, messages, purpose) {
        let content = await this._chat(messages, purpose, s);
        let v = validateBundleText(content);
        for (let i = 0; i < MAX_CONTINUE && v.truncated && /<<<WXSKILL spec=1>>>/.test(content); i++) {
            await this._step(s, '输出较长，正在继续生成');
            const more = await this._chat([...messages, { role: 'assistant', content }, { role: 'user', content: '你的输出在中途被截断了。请从中断处继续输出剩余内容，不要重复已经输出的部分，不要加任何说明，直接从下一行开始。' }], purpose, s);
            content = content.replace(/\n?`{3,4}\s*$/, '') + '\n' + more.replace(/^\s*`{3,4}(text)?\s*\n/, '');
            v = validateBundleText(content);
        }
        return { content, v };
    }

    /**
     * 流水线：生成（或修复/调整）→ 校验 → 自动修复（最多 2 轮）→ 独立审查（high 问题再修 1 轮）→ 保存草稿
     * mode: generate | adjust | trial_fix
     */
    async _pipeline(s, { mode, request, issues: trialIssues, env }) {
        s.stage = 'generating';
        s.error = '';
        const fixesLog = [];
        let current = null; // { content, v }

        if (mode === 'generate') {
            await this._step(s, '生成中');
            const msgs = this._baseMessages(s);
            msgs.push({ role: 'user', content: `设计概要（已确认）：\n${JSON.stringify(s.design, null, 1)}\n\n【阶段：生成】请输出完整技能包。` });
            current = await this._generateBundle(s, msgs, 'skill_generate');
        } else if (mode === 'repair') {
            await this._step(s, '修复中');
            current = await this._generateBundle(s, [
                { role: 'system', content: gp.generateSystemPrompt() },
                { role: 'user', content: `【阶段：修复】\n${gp.fixPrompt({ issues: s.repair_issues, bundle: s.repair_text })}` }
            ], 'skill_fix');
        } else {
            const draft = this.d.skillService.get(s.draft_id);
            const bundle = serializeBundle(draft.files);
            await this._step(s, mode === 'adjust' ? '按要求修改中' : '按试运行结果修复中');
            const content = mode === 'adjust'
                ? `【阶段：修改】\n${gp.modifyPrompt({ request, bundle })}\n\n这是软件内的直接修改，不需要先列出修改计划，直接输出完整技能包。`
                : `【阶段：修复】\n${gp.fixPrompt({ issues: trialIssues, env, bundle })}`;
            current = await this._generateBundle(s, [{ role: 'system', content: gp.generateSystemPrompt() }, { role: 'user', content }], mode === 'adjust' ? 'skill_generate' : 'skill_fix');
        }

        await this._step(s, '校验中');
        for (let round = 1; round <= MAX_AUTO_FIX && this._needsFix(current.v); round++) {
            await this._step(s, `自动修复中（第 ${round} 轮）`);
            const list = this._fixableIssues(current.v);
            fixesLog.push({ round, issues: list.length });
            const bundle = current.v.files && Object.keys(current.v.files).length ? serializeBundle(current.v.files) : current.content;
            current = await this._generateBundle(s, [
                { role: 'system', content: gp.generateSystemPrompt() },
                { role: 'user', content: `【阶段：修复】\n${gp.fixPrompt({ issues: formatIssuesForAi(list), bundle })}` }
            ], 'skill_fix');
            await this._step(s, '校验中');
        }
        if (!current.v.ok) {
            s.stage = s.draft_id ? 'ready' : 'failed_validation';
            s.step = '';
            s.last_failure = { issues: current.v.issues.filter(i => i.level === 'error' || i.level === 'risk_high').slice(0, 30), raw: current.content.slice(0, 200000) };
            s.error = `自动修复 ${MAX_AUTO_FIX} 轮后仍有 ${current.v.summary.errors + current.v.summary.risk_high} 个必须解决的问题。当前模型可能不足以生成技能包，建议在设置中换用更强的模型，或使用「在外部 AI 中继续」。`;
            await this._save(s);
            this._emit('gen', { sessionId: s.id, session: this._public(s) });
            return;
        }

        // 独立审查
        let review = null;
        const st = this._settings();
        if (st.reviewEnabled) {
            await this._step(s, '独立审查中');
            review = await this._review(s, current.v.files);
            if (review && review.issues.some(i => i.severity === 'high')) {
                await this._step(s, '按审查意见修复中');
                const list = review.issues.filter(i => i.severity !== 'low').map(i => `- [独立审查·${i.severity}] ${i.file || ''}${i.line ? ` 第 ${i.line} 行` : ''}：${i.problem}${i.fix ? `（建议：${i.fix}）` : ''}`).join('\n');
                const fixed = await this._generateBundle(s, [
                    { role: 'system', content: gp.generateSystemPrompt() },
                    { role: 'user', content: `【阶段：修复】\n${gp.fixPrompt({ issues: list, bundle: serializeBundle(current.v.files) })}` }
                ], 'skill_fix');
                if (fixed.v.ok) {
                    current = fixed;
                    await this._step(s, '复查中');
                    review = await this._review(s, current.v.files);
                }
            }
        }

        // 保存草稿：修改模式下 id 保持为原技能 id 时，草稿另用临时 id，发布时再覆盖原技能
        await this._step(s, '保存草稿');
        let files = current.v.files;
        const manifest = current.v.manifest;
        const draftId = s.draft_id || this._draftIdFor(s, manifest.id);
        if (manifest.id !== draftId) files = { ...files, 'skill.yaml': files['skill.yaml'].replace(/^id:.*$/m, `id: ${draftId}`) };
        const riskAck = current.v.issues.filter(i => i.level === 'risk_medium').length ? this.d.skillService.validate({ files }).riskKeys.map(k => k.key) : [];
        const summary = await this.d.skillService.save({
            files, action: 'overwrite', status: 'draft', riskAck,
            source: 'local',
            origin: { type: s.kind === 'from_execution' ? 'execution' : s.kind === 'modify' ? 'modify' : s.kind === 'repair' ? 'import' : 'generate', session_id: s.id, ...(s.execution ? { task_id: s.execution.taskId || null, created_from_run_at: new Date().toISOString() } : {}) },
            review: review ? { ...review, content_hash: require('./service').contentHash(this.d.skillService.validate({ files }).files) } : null
        });
        s.draft_id = draftId;
        s.intended_id = manifest.id;
        const full = this.d.skillService.get(draftId);
        s.card = {
            name: full.name, description: full.description, mode: full.mode, version: full.version,
            params: (full.manifest.params || []).map(p => ({ key: p.key, label: p.label, type: p.type, default: p.default })),
            scripts: full.manifest.scripts.map(x => ({ title: x.title, timeout_sec: x.timeout_sec })),
            checks: (full.manifest.checks || []).length,
            worst_seconds: full.manifest.scripts.reduce((n, x) => n + x.timeout_sec, 0),
            fixes: current.v.fixes,
            warnings: current.v.issues.filter(i => i.level === 'warning').slice(0, 20),
            risk_medium: current.v.issues.filter(i => i.level === 'risk_medium').slice(0, 20),
            auto_fix_rounds: fixesLog.length,
            self_check: selfCheckLine(current.content),
            review: review ? { verdict: review.verdict, issues: review.issues } : null,
            review_enabled: st.reviewEnabled
        };
        s.stage = 'ready';
        s.step = '';
        s.transcript.push({ role: 'assistant', kind: 'card', at: new Date().toISOString() });
        await this._save(s);
        this._emit('gen', { sessionId: s.id, session: this._public(s), draft: summary });
    }

    _needsFix(v) {
        return !v.ok || v.issues.some(i => i.level === 'warning' && /^(ST-SYNTAX|ST-SETE|CS-)/.test(i.rule || ''));
    }

    _fixableIssues(v) {
        return v.issues.filter(i => i.level !== 'risk_medium' && (i.level !== 'warning' || /^(ST-|CS-)/.test(i.rule || '')));
    }

    _draftIdFor(s, wanted) {
        const svc = this.d.skillService;
        const exists = id => { try { svc.get(id); return true; } catch (e) { return false; } };
        if (s.kind !== 'modify' && wanted && !exists(wanted)) return wanted;
        const stem = String(wanted || 'skill').slice(0, 50);
        for (let i = 0; i < 20; i++) {
            const id = `${stem}-draft-${crypto.randomBytes(2).toString('hex')}`;
            if (!exists(id)) return id;
        }
        return `${stem}-${crypto.randomBytes(4).toString('hex')}`;
    }

    async _review(s, files) {
        try {
            const content = await this._chat([
                { role: 'system', content: '你是资深 SRE，负责独立审查万象匣技能包。只输出要求的 JSON。' },
                { role: 'user', content: gp.reviewPrompt({ bundle: serializeBundle(files) }) }
            ], 'skill_review', s, { review: true });
            const data = parseJsonLoose(content);
            if (!data) return { verdict: 'unknown', issues: [], error: '审查结果不是有效的 JSON', at: new Date().toISOString() };
            const issues = (Array.isArray(data.issues) ? data.issues : []).slice(0, 30).map(i => ({
                severity: ['high', 'medium', 'low'].includes(i.severity) ? i.severity : 'medium',
                file: String(i.file || '').slice(0, 100), line: Number(i.line) || 0,
                problem: String(i.problem || '').slice(0, 1000), fix: String(i.fix || '').slice(0, 1000)
            })).filter(i => i.problem);
            const verdict = issues.some(i => i.severity !== 'low') ? 'needs_fix' : 'pass';
            return { verdict, issues, at: new Date().toISOString() };
        } catch (e) {
            return { verdict: 'unknown', issues: [], error: e.message, at: new Date().toISOString() };
        }
    }

    /**
     * 发布草稿。create/from_execution：草稿转为正式技能；modify：覆盖原技能（版本号不低于原版本时自动升级）。
     */
    async publish(id, { riskAck } = {}) {
        const s = this._find(id);
        if (!s || !s.draft_id) throw new Error('没有可发布的草稿');
        const svc = this.d.skillService;
        const draft = svc.get(s.draft_id);
        let result;
        if (s.kind === 'modify' && s.target_skill_id) {
            const target = svc.get(s.target_skill_id);
            let files = { ...draft.files, 'skill.yaml': draft.files['skill.yaml'].replace(/^id:.*$/m, `id: ${target.id}`) };
            if (compareVersion(draft.version, target.version) <= 0) files['skill.yaml'] = files['skill.yaml'].replace(/^version:.*$/m, `version: ${bumpVersion(target.version, 'patch')}`);
            const ack = riskAck || svc.validate({ files }).riskKeys.map(k => k.key);
            result = await svc.save({ files, action: 'overwrite', riskAck: ack, review: draft.review_full });
            await svc.remove(s.draft_id);
        } else {
            let files = draft.files;
            // 草稿 id 带 -draft- 后缀时，发布时尽量恢复为 AI 设计的 id
            const wanted = s.intended_id;
            let exists = false;
            try { svc.get(wanted); exists = wanted !== s.draft_id; } catch (e) { exists = false; }
            if (wanted && wanted !== s.draft_id && !exists) files = { ...files, 'skill.yaml': files['skill.yaml'].replace(/^id:.*$/m, `id: ${wanted}`) };
            const ack = riskAck || svc.validate({ files }).riskKeys.map(k => k.key);
            result = await svc.save({ files, action: 'overwrite', status: 'active', riskAck: ack, origin: draft.origin, review: draft.review_full, source: 'local' });
            if (result.id !== s.draft_id) await svc.remove(s.draft_id);
        }
        s.stage = 'published';
        s.published_id = result.id;
        await this._save(s);
        this._emit('gen', { sessionId: s.id, session: this._public(s) });
        return result;
    }

    async discard(id) {
        const s = this._find(id);
        if (!s) return false;
        this.cancel(id);
        if (s.draft_id) { try { await this.d.skillService.remove(s.draft_id); } catch (e) { /* 忽略 */ } }
        s.stage = 'discarded';
        await this._save(s);
        return true;
    }

    /** 生成失败时，把当前状态整理为外部 AI 可用的文本 */
    externalHandoff(id) {
        const s = this._find(id);
        if (!s) throw new Error('生成会话不存在');
        const parts = [gp.externalGeneratePrompt(), '', `我的需求：${s.requirement || ''}`];
        if (s.design) parts.push(`已确认的设计概要：\n${JSON.stringify(s.design, null, 1)}`);
        if (s.last_failure) {
            parts.push(`上一次生成的结果有以下问题，请修正后输出完整技能包：\n${formatIssuesForAi(s.last_failure.issues)}`);
            parts.push(`上一次生成的结果：\n${s.last_failure.raw}`);
        }
        return parts.join('\n\n');
    }
}

module.exports = { SkillGenerator, normalizeQuestions, normalizeDesign, selfCheckLine };
