// 极简技能服务（v2）：技能存储、内置同步与老数据迁移、单脚本运行编排、AI 报告分析、历史保留策略。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const fmt = require('./format');
const { SkillRunner } = require('./runner');
const out = require('./output');
const { analyzeReport, MERGED_MAX_HOSTS, ANALYSIS_TIMEOUT_MS } = require('./analysis');

const T_PACKS = 'skill_packs';
const T_RUNS = 'skill_runs';

const RETENTION = {
    runsWithFiles: 30,
    maxBytes: 500 * 1024 * 1024
};
const MAX_HOSTS = 50;
const MAX_CHAT_ROUNDS = 20;

function skillHash(s) {
    return crypto.createHash('sha256')
        .update(String(s.name || ''))
        .update('\0').update(String(s.description || ''))
        .update('\0').update(String(s.script || ''))
        .update('\0').update(String(s.prompt || ''))
        .update('\0').update(String(s.timeout_sec || ''))
        .update('\0').update(String(!!s.sudo))
        .digest('hex').slice(0, 32);
}

function newId(prefix) {
    return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

function safeName(s) {
    return String(s).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80);
}

async function pool(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await fn(items[i], i);
        }
    });
    await Promise.all(workers);
    return results;
}

class SkillPackService {
    constructor(deps) {
        this.d = deps;
        this.runner = deps.runner || new SkillRunner({ sshService: deps.sshService, NodeSSH: deps.NodeSSH });
        this.active = new Map(); // runId -> { controller }
        this.builtins = new Map(); // id -> parsed builtin skill
    }

    // ------------------------------------------------------------------
    // 表操作
    // ------------------------------------------------------------------
    _packs() { return this.d.db.getTable(T_PACKS); }
    async _savePacks(list) { await this.d.db.setTable(T_PACKS, list); }
    _findPack(id) { return this._packs().find(p => p.id === id) || null; }
    async _upsertPack(rec) {
        const list = this._packs();
        const i = list.findIndex(p => p.id === rec.id);
        rec.updated_at = new Date().toISOString();
        if (i >= 0) list[i] = rec; else { rec.created_at = rec.created_at || rec.updated_at; list.push(rec); }
        await this._savePacks(list);
        return rec;
    }
    _runs() { return this.d.db.getTable(T_RUNS); }
    _findRun(id) { return this._runs().find(r => r.id === id) || null; }
    async _saveRun(run) {
        const list = this._runs();
        const i = list.findIndex(r => r.id === run.id);
        if (i >= 0) list[i] = run; else list.push(run);
        await this.d.db.setTable(T_RUNS, list);
    }
    _emit(type, payload) {
        try { this.d.emit && this.d.emit('skill:event', { type, ...payload }); } catch (e) { /* 窗口可能已关闭 */ }
    }

    // ------------------------------------------------------------------
    // 内置同步 & 老数据自动迁移
    // ------------------------------------------------------------------
    async syncBuiltins() {
        const result = { added: [], updated: [], migrated: 0, invalid: [] };
        const rawList = this._packs();
        const list = [];
        for (const rec of rawList) {
            const wasLegacy = rec && !rec.script && !!rec.files;
            const m = fmt.migrateLegacyRecord(rec);
            if (!m) continue;
            if (!m.content_hash) m.content_hash = skillHash(m);
            if (wasLegacy) result.migrated++;
            list.push(m);
        }

        const dir = this.d.builtinDir;
        this.builtins.clear();
        if (dir && fs.existsSync(dir)) {
            const files = fs.readdirSync(dir)
                .filter(n => n.endsWith('.md') || n.endsWith('.wxskill'))
                .sort();
            for (const f of files) {
                const parsed = fmt.parseSkillText(fs.readFileSync(path.join(dir, f), 'utf8'));
                if (!parsed.ok) { result.invalid.push(f); continue; }
                const fallbackId = path.basename(f, path.extname(f));
                const v = fmt.validateSkill({ ...parsed.skill, id: parsed.skill.id || fallbackId }, { syntaxCheck: false });
                if (!v.ok) {
                    result.invalid.push(f);
                    console.warn(`[skill] 内置技能 ${f} 校验失败`, v.issues.filter(i => i.level === 'error' || i.level === 'risk_high'));
                    continue;
                }
                const s = v.skill;
                const hash = skillHash(s);
                const riskAck = v.riskKeys.map(k => k.key);
                this.builtins.set(s.id, { ...s, content_hash: hash, risk_ack: riskAck });

                const idx = list.findIndex(p => p.id === s.id);
                if (idx < 0) {
                    const now = new Date().toISOString();
                    list.push({
                        ...s,
                        source: 'builtin',
                        modified: false,
                        pinned: false,
                        hidden: false,
                        last_hosts: [],
                        last_run: null,
                        risk_ack: riskAck,
                        content_hash: hash,
                        created_at: now,
                        updated_at: now
                    });
                    result.added.push(s.id);
                } else {
                    const ex = list[idx];
                    // 用户未修改过的内置技能随版本自动刷新
                    if (ex.source === 'builtin' && !ex.modified && ex.content_hash !== hash) {
                        list[idx] = {
                            ...ex,
                            ...s,
                            source: 'builtin',
                            modified: false,
                            risk_ack: riskAck,
                            content_hash: hash,
                            updated_at: new Date().toISOString()
                        };
                        result.updated.push(s.id);
                    }
                }
            }
        }
        await this._savePacks(list);
        return result;
    }

    // ------------------------------------------------------------------
    // 技能库 CRUD
    // ------------------------------------------------------------------
    _summary(p) {
        return {
            id: p.id,
            name: p.name,
            description: p.description || '',
            tags: p.tags || [],
            source: p.source || 'local',
            modified: !!p.modified,
            has_builtin_default: this.builtins.has(p.id),
            pinned: !!p.pinned,
            hidden: !!p.hidden,
            timeout_sec: fmt.clampTimeout(p.timeout_sec),
            sudo: !!p.sudo,
            last_run: p.last_run || null,
            updated_at: p.updated_at
        };
    }

    list({ includeHidden = false } = {}) {
        return this._packs()
            .filter(p => includeHidden || !p.hidden)
            .map(p => this._summary(p));
    }

    get(id) {
        const p = this._findPack(id);
        if (!p) throw new Error('技能不存在');
        return {
            ...this._summary(p),
            script: p.script || '',
            prompt: p.prompt || '',
            last_hosts: p.last_hosts || []
        };
    }

    exportText(id) {
        const p = this._findPack(id);
        if (!p) throw new Error('技能不存在');
        return fmt.serializeSkillMd(p);
    }

    validate({ text, skill } = {}) {
        let input = skill;
        let legacy = false;
        if (text !== undefined) {
            const parsed = fmt.parseSkillText(text);
            if (!parsed.ok) {
                return {
                    ok: false,
                    needsRiskAck: false,
                    skill: null,
                    issues: [{ level: 'error', file: '导入内容', line: 0, rule: 'PARSE', message: parsed.error || '无法解析内容' }],
                    riskKeys: [],
                    summary: { errors: 1, risk_high: 0, risk_medium: 0, warnings: 0 },
                    conflict: null
                };
            }
            input = parsed.skill;
            legacy = !!parsed.legacy;
        }
        const v = fmt.validateSkill(input || {});
        const existing = v.skill ? this._findPack(v.skill.id) : null;
        return {
            ...v,
            legacy,
            conflict: existing ? { id: existing.id, name: existing.name, source: existing.source } : null
        };
    }

    /** 新建或更新技能（允许直接修改内置技能，修改后标记 modified=true，可一键恢复默认） */
    async save(payload = {}) {
        const existing = payload.id ? this._findPack(payload.id) : null;
        const v = fmt.validateSkill({
            id: existing ? existing.id : payload.id,
            name: payload.name,
            description: payload.description,
            tags: payload.tags,
            script: payload.script,
            prompt: payload.prompt,
            timeout_sec: payload.timeout_sec,
            sudo: payload.sudo
        });
        if (!v.ok) {
            const err = new Error('校验未通过，请先处理错误或高危命令');
            err.issues = v.issues;
            throw err;
        }
        const acked = new Set([...(existing ? (existing.risk_ack || []) : []), ...(payload.riskAck || [])]);
        const unacked = v.riskKeys.filter(k => !acked.has(k.key));
        if (unacked.length) {
            const err = new Error('脚本包含中危操作，需要确认后才能保存');
            err.issues = unacked.map(k => k.issue);
            err.riskKeys = unacked;
            throw err;
        }

        const s = v.skill;
        const hash = skillHash(s);
        const now = new Date().toISOString();

        if (existing) {
            const builtin = this.builtins.get(existing.id);
            const rec = {
                ...existing,
                ...s,
                modified: existing.source === 'builtin' ? (builtin ? hash !== builtin.content_hash : true) : false,
                risk_ack: v.riskKeys.map(k => k.key),
                content_hash: hash,
                hidden: false,
                updated_at: now
            };
            await this._upsertPack(rec);
            return this.get(rec.id);
        }

        // 新建或导入
        let id = s.id;
        if (this._findPack(id)) {
            if (payload.conflictAction === 'overwrite') {
                return this.save({ ...payload, id });
            }
            id = fmt.generateId(s.name);
        }
        const rec = {
            ...s,
            id,
            source: payload.source || 'local',
            modified: false,
            pinned: false,
            hidden: false,
            last_hosts: [],
            last_run: null,
            risk_ack: v.riskKeys.map(k => k.key),
            content_hash: hash,
            created_at: now,
            updated_at: now
        };
        await this._upsertPack(rec);
        return this.get(rec.id);
    }

    async resetBuiltin(id) {
        const builtin = this.builtins.get(id);
        if (!builtin) throw new Error('该技能没有内置默认版本');
        const ex = this._findPack(id);
        const now = new Date().toISOString();
        const rec = {
            ...(ex || {}),
            id: builtin.id,
            name: builtin.name,
            description: builtin.description,
            tags: builtin.tags,
            script: builtin.script,
            prompt: builtin.prompt,
            timeout_sec: builtin.timeout_sec,
            sudo: builtin.sudo,
            source: 'builtin',
            modified: false,
            hidden: false,
            pinned: ex ? !!ex.pinned : false,
            last_hosts: ex ? (ex.last_hosts || []) : [],
            last_run: ex ? (ex.last_run || null) : null,
            risk_ack: builtin.risk_ack || [],
            content_hash: builtin.content_hash,
            created_at: (ex && ex.created_at) || now,
            updated_at: now
        };
        await this._upsertPack(rec);
        return this.get(rec.id);
    }

    async clone(id) {
        const src = this._findPack(id);
        if (!src) throw new Error('技能不存在');
        const now = new Date().toISOString();
        const name = `${src.name}（副本）`.slice(0, 50);
        const rec = {
            ...src,
            id: fmt.generateId(src.name),
            name,
            source: 'local',
            modified: false,
            pinned: false,
            hidden: false,
            last_hosts: [],
            last_run: null,
            created_at: now,
            updated_at: now
        };
        await this._upsertPack(rec);
        return this.get(rec.id);
    }

    async setPinned(id, pinned) {
        const p = this._findPack(id);
        if (!p) throw new Error('技能不存在');
        p.pinned = !!pinned;
        await this._upsertPack(p);
        return true;
    }

    pinnedMenu() {
        return this._packs()
            .filter(p => !p.hidden && p.pinned)
            .map(p => ({ id: p.id, name: p.name }));
    }

    async remove(id) {
        const p = this._findPack(id);
        if (!p) return false;
        if (p.source === 'builtin') {
            p.hidden = true;
            p.pinned = false;
            await this._upsertPack(p);
            return true;
        }
        await this._savePacks(this._packs().filter(x => x.id !== id));
        return true;
    }

    async restoreHidden() {
        const list = this._packs();
        let n = 0;
        for (const p of list) if (p.hidden) { p.hidden = false; n++; }
        await this._savePacks(list);
        return n;
    }

    // ------------------------------------------------------------------
    // 运行输出磁盘读写
    // ------------------------------------------------------------------
    _runDir(runId) { return path.join(this.d.dataDir, safeName(runId)); }
    _hostDir(runId, hostId) { return path.join(this._runDir(runId), safeName(hostId)); }
    _writeText(file, content) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, String(content || ''), 'utf8');
    }
    _readText(file) {
        try { return fs.readFileSync(file, 'utf8'); } catch (e) { return ''; }
    }
    _writeJson(file, obj) { this._writeText(file, JSON.stringify(obj, null, 2)); }
    _readJson(file) {
        try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
    }

    // ------------------------------------------------------------------
    // 运行编排
    // ------------------------------------------------------------------
    async startRun({ skillId, hostIds = [], note = '', aiEnabled = true, trial = false, multiHost, overrideSkill = null, riskAck = [] }) {
        let skill;
        if (overrideSkill) {
            const v = fmt.validateSkill({ ...overrideSkill, name: overrideSkill.name || '临时调试' }, { syntaxCheck: false });
            if (!v.ok) {
                const err = new Error('脚本校验未通过，无法运行');
                err.issues = v.issues;
                throw err;
            }
            const acked = new Set(riskAck);
            const unacked = v.riskKeys.filter(k => !acked.has(k.key));
            if (unacked.length) {
                const err = new Error('脚本包含中危操作，需要确认后才能运行');
                err.issues = unacked.map(k => k.issue);
                err.riskKeys = unacked;
                throw err;
            }
            skill = { ...v.skill, id: skillId || v.skill.id };
        } else {
            const p = this._findPack(skillId);
            if (!p) throw new Error('技能不存在');
            skill = p;
        }

        const uniqueHosts = [...new Set((hostIds || []).map(String).filter(Boolean))];
        if (!uniqueHosts.length) throw new Error('请至少选择一台主机');
        if (trial && uniqueHosts.length > 1) uniqueHosts.length = 1;
        if (uniqueHosts.length > MAX_HOSTS) throw new Error(`单次运行最多支持 ${MAX_HOSTS} 台主机`);

        const hosts = [];
        for (const hid of uniqueHosts) {
            const h = await this.d.loadHost(hid);
            if (!h) throw new Error(`主机 ${hid} 不存在`);
            hosts.push(h);
        }

        const scope = multiHost || (hosts.length > 1 && hosts.length <= MERGED_MAX_HOSTS ? 'merged' : 'per_host');
        const runId = newId('run');
        const now = new Date().toISOString();

        const run = {
            id: runId,
            skill_id: skill.id,
            skill_name: skill.name,
            note: String(note || '').trim(),
            skill_snapshot: {
                name: skill.name,
                description: skill.description || '',
                script: skill.script,
                prompt: skill.prompt || '',
                timeout_sec: fmt.clampTimeout(skill.timeout_sec),
                sudo: !!skill.sudo
            },
            trigger: trial ? 'trial' : 'manual',
            status: 'running',
            ai_enabled: !!aiEnabled,
            multi_host: scope,
            keep: false,
            files_purged: false,
            hosts: hosts.map(h => ({
                host_id: String(h.id),
                host_name: h.hostname || h.name || h.ip || String(h.id),
                status: 'pending',
                env: null,
                error: '',
                severity: '',
                script: null
            })),
            ai: { status: aiEnabled ? 'pending' : 'disabled', analyses: [] },
            created_at: now,
            finished_at: null
        };

        await this._saveRun(run);
        if (!trial && !overrideSkill) {
            const p = this._findPack(skill.id);
            if (p) { p.last_hosts = uniqueHosts; await this._upsertPack(p); }
        }

        const controller = new AbortController();
        this.active.set(runId, { controller });
        this._executeRun(run, hosts, skill, controller.signal)
            .catch(e => console.error('[skill] 运行异常:', e))
            .finally(() => this.active.delete(runId));

        return { runId };
    }

    stopRun(runId) {
        const act = this.active.get(runId);
        if (!act) return false;
        act.controller.abort();
        return true;
    }

    async _executeRun(run, hosts, skill, signal) {
        const concurrency = Math.max(1, Number(this.d.getConcurrency && this.d.getConcurrency()) || 10);
        const hostResults = new Array(hosts.length);

        await pool(hosts, concurrency, async (host, i) => {
            const hr = run.hosts[i];
            hr.status = 'running';
            this._emit('host', { runId: run.id, host_id: hr.host_id, status: 'running' });

            const res = await this.runner.runHost({
                host,
                skill,
                runId: run.id,
                signal,
                onEvent: ev => this._emit('host_progress', { runId: run.id, host_id: hr.host_id, index: i, event: ev })
            });

            const hdir = this._hostDir(run.id, hr.host_id);
            const sr = res.script;
            const parsed = out.parseScriptOutput(sr.stdout);
            this._writeText(path.join(hdir, 'stdout.txt'), sr.stdout);
            if (sr.stderr) this._writeText(path.join(hdir, 'stderr.txt'), sr.stderr);

            hr.env = res.env;
            hr.error = res.error || '';
            hr.status = res.stopped ? 'stopped' : res.error ? 'failed' : 'done';
            hr.script = {
                timeout_sec: sr.timeout_sec,
                sudo: sr.sudo,
                exit_code: sr.exit_code,
                timed_out: sr.timed_out,
                stopped: sr.stopped,
                error: sr.error,
                duration_ms: sr.duration_ms,
                stdout_chars: sr.stdout.length,
                stdout_truncated: sr.stdout_truncated,
                markers: parsed.markers
            };
            hostResults[i] = {
                host_id: hr.host_id,
                host_name: hr.host_name,
                env: res.env,
                error: res.error,
                script: { ...sr, parsed }
            };
            await this._saveRun(run);
            this._emit('host', { runId: run.id, host_id: hr.host_id, status: hr.status });
        });

        if (signal.aborted) {
            run.status = 'stopped';
            run.ai.status = run.ai_enabled ? 'skipped' : 'disabled';
            run.finished_at = new Date().toISOString();
            await this._saveRun(run);
            this._emit('run_done', { runId: run.id, status: run.status });
            return;
        }

        run.status = 'collected';
        await this._saveRun(run);

        if (run.ai_enabled) {
            await this._runAnalysis(run, hostResults, skill);
        }

        run.status = 'done';
        run.finished_at = new Date().toISOString();
        await this._saveRun(run);
        await this._updateLastRun(run);
        this.applyRetention();
        this._emit('run_done', { runId: run.id, status: run.status });
    }

    async _runAnalysis(run, hostResults, skill, { note } = {}) {
        run.ai.status = 'running';
        await this._saveRun(run);
        this._emit('ai', { runId: run.id, status: 'running' });

        const aliasPath = path.join(this._runDir(run.id), 'ip_alias.json');
        const aliasMap = new out.IpAliasMap(this._readJson(aliasPath));
        const gen = (run.ai.analyses.reduce((m, a) => Math.max(m, a.generation || 1), 0)) + 1;
        const effectiveNote = note !== undefined ? String(note).trim() : (run.note || '');

        try {
            const analyses = await analyzeReport({
                aiService: this.d.aiService,
                skill,
                note: effectiveNote,
                hostResults,
                scope: run.multi_host,
                aliasMap
            });
            this._writeJson(aliasPath, aliasMap.toJSON());

            for (const a of analyses) {
                const file = a.scope === 'merged'
                    ? path.join(this._runDir(run.id), `ai_${a.id}.md`)
                    : path.join(this._hostDir(run.id, a.host_id), `ai_${a.id}.md`);
                this._writeText(file, a.content);
                this._writeJson(file + '.meta.json', { messages: a.messages, chat: [] });

                run.ai.analyses.push({
                    id: a.id,
                    generation: gen,
                    scope: a.scope,
                    host_id: a.host_id || null,
                    host_name: a.host_name || null,
                    status: a.status,
                    error: a.error || '',
                    severity: a.severity || '',
                    severities: a.severities || null,
                    usage: a.usage || null,
                    log_id: a.log_id || null,
                    input_truncated: !!a.input_truncated,
                    note: effectiveNote,
                    file: path.relative(this._runDir(run.id), file),
                    created_at: a.created_at
                });

                if (a.scope === 'merged' && a.severities) {
                    for (const h of run.hosts) if (a.severities[h.host_name]) h.severity = a.severities[h.host_name];
                } else if (a.host_id && a.severity) {
                    const h = run.hosts.find(x => x.host_id === a.host_id);
                    if (h) h.severity = a.severity;
                }
            }

            const okN = analyses.filter(a => a.status === 'success').length;
            run.ai.status = !analyses.length ? 'skipped' : okN === analyses.length ? 'done' : okN > 0 ? 'partial' : 'failed';
            run.ai.error = analyses.find(a => a.error)?.error || '';
        } catch (e) {
            run.ai.status = 'failed';
            run.ai.error = e.message;
        }
        await this._saveRun(run);
        this._emit('ai', { runId: run.id, status: run.ai.status });
    }

    async _updateLastRun(run) {
        if (run.trigger === 'trial') return;
        const p = this._findPack(run.skill_id);
        if (!p) return;
        const summary = {
            hosts: run.hosts.length,
            failed: run.hosts.filter(h => h.status === 'failed').length,
            critical: run.hosts.filter(h => h.severity === 'critical').length,
            warning: run.hosts.filter(h => h.severity === 'warning').length
        };
        p.last_run = { id: run.id, at: run.finished_at || run.created_at, status: run.status, summary };
        await this._upsertPack(p);
    }

    async reanalyze(runId, { useLatestPrompt = true, note } = {}) {
        const run = this._findRun(runId);
        if (!run) throw new Error('运行记录不存在');
        if (run.files_purged) throw new Error('该次运行的原始输出已被清理，无法重新分析');

        const cur = this._findPack(run.skill_id);
        const snap = run.skill_snapshot || {};
        const skill = {
            id: run.skill_id,
            name: (cur && cur.name) || snap.name || run.skill_name,
            description: (cur && cur.description) || snap.description || '',
            prompt: useLatestPrompt && cur ? cur.prompt : (snap.prompt || (cur ? cur.prompt : ''))
        };

        const hostResults = run.hosts.map(h => {
            const sr = this._loadHostScriptOutput(run, h);
            return { host_id: h.host_id, host_name: h.host_name, env: h.env, error: h.error, script: sr };
        });

        run.ai_enabled = true;
        if (note !== undefined) run.note = String(note).trim();
        await this._runAnalysis(run, hostResults, skill, { note });
        await this._updateLastRun(run);
        return this.getRun(runId);
    }

    /** 读取单台主机的落盘输出（兼容旧版多脚本运行记录） */
    _loadHostScriptOutput(run, h) {
        const hdir = this._hostDir(run.id, h.host_id);
        if (h.script) {
            const stdout = this._readText(path.join(hdir, 'stdout.txt'));
            const stderr = this._readText(path.join(hdir, 'stderr.txt'));
            return { ...h.script, stdout, stderr, parsed: out.parseScriptOutput(stdout) };
        }
        // 兼容旧版多脚本记录
        if (Array.isArray(h.scripts) && h.scripts.length) {
            const outs = [];
            const errs = [];
            let duration = 0;
            let exitCode = 0;
            let timedOut = false;
            for (const s of h.scripts) {
                const base = safeName(String(s.file || '').replace(/^scripts\//, '').replace(/\.sh$/, ''));
                const so = this._readText(path.join(hdir, `${base}.stdout`));
                const se = this._readText(path.join(hdir, `${base}.stderr`));
                if (so) outs.push(so);
                if (se) errs.push(se);
                duration += s.duration_ms || 0;
                if (s.timed_out) timedOut = true;
                if (s.exit_code && s.exit_code > exitCode) exitCode = s.exit_code;
            }
            const stdout = outs.join('\n\n');
            const stderr = errs.join('\n');
            return {
                timeout_sec: 120,
                sudo: false,
                exit_code: exitCode,
                timed_out: timedOut,
                error: h.error || '',
                duration_ms: duration,
                stdout,
                stderr,
                stdout_chars: stdout.length,
                parsed: out.parseScriptOutput(stdout)
            };
        }
        return { exit_code: null, stdout: '', stderr: '', parsed: out.parseScriptOutput('') };
    }

    async chat(runId, analysisId, question) {
        const q = String(question || '').trim();
        if (!q) throw new Error('请输入问题');
        const run = this._findRun(runId);
        if (!run) throw new Error('运行记录不存在');
        const a = (run.ai && run.ai.analyses || []).find(x => x.id === analysisId);
        if (!a) throw new Error('分析记录不存在');
        const file = path.join(this._runDir(run.id), a.file);
        const meta = this._readJson(file + '.meta.json') || { messages: [], chat: [] };
        if (meta.chat.length >= MAX_CHAT_ROUNDS * 2) throw new Error(`单次报告最多追问 ${MAX_CHAT_ROUNDS} 轮`);

        const aliasMap = new out.IpAliasMap(this._readJson(path.join(this._runDir(run.id), 'ip_alias.json')));
        const reply = this._readText(file);
        const messages = [
            ...meta.messages,
            { role: 'assistant', content: reply },
            ...meta.chat,
            { role: 'user', content: q }
        ];
        const res = await this.d.aiService.chat(messages, { timeout: ANALYSIS_TIMEOUT_MS, purpose: 'skill_analysis', scriptName: `${run.skill_name}（追问）` });
        const answer = aliasMap.restore(res.content);
        meta.chat.push({ role: 'user', content: q, at: new Date().toISOString() }, { role: 'assistant', content: answer, at: new Date().toISOString(), usage: res.usage || null });
        this._writeJson(file + '.meta.json', meta);
        return { answer, usage: res.usage || null, chat: meta.chat };
    }

    // ------------------------------------------------------------------
    // 查询、清理
    // ------------------------------------------------------------------
    listRuns({ skillId, limit = 100 } = {}) {
        return this._runs()
            .filter(r => !skillId || r.skill_id === skillId)
            .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))
            .slice(0, limit)
            .map(r => ({
                id: r.id,
                skill_id: r.skill_id,
                skill_name: r.skill_name,
                note: r.note || '',
                trigger: r.trigger,
                status: r.status,
                ai_status: r.ai && r.ai.status,
                hosts: (r.hosts || []).length,
                failed: (r.hosts || []).filter(h => h.status === 'failed').length,
                critical: (r.hosts || []).filter(h => h.severity === 'critical').length,
                warning: (r.hosts || []).filter(h => h.severity === 'warning').length,
                keep: !!r.keep,
                files_purged: !!r.files_purged,
                created_at: r.created_at,
                finished_at: r.finished_at
            }));
    }

    getRun(runId) {
        const run = this._findRun(runId);
        if (!run) throw new Error('运行记录不存在');
        const hosts = run.hosts.map(h => {
            if (run.files_purged) return { ...h, script: h.script || null };
            const sr = this._loadHostScriptOutput(run, h);
            return {
                ...h,
                script: {
                    ...sr,
                    sections: sr.parsed.sections,
                    markers: sr.parsed.markers,
                    parsed: undefined
                }
            };
        });
        const analyses = (run.ai && run.ai.analyses || []).map(a => {
            const file = path.join(this._runDir(run.id), a.file);
            const content = run.files_purged ? '' : this._readText(file);
            const meta = run.files_purged ? null : this._readJson(file + '.meta.json');
            return {
                ...a,
                content,
                chat: (meta && meta.chat) || [],
                input_preview: meta && meta.messages && meta.messages[1] ? meta.messages[1].content : ''
            };
        });
        return {
            ...run,
            hosts,
            ai: { ...(run.ai || {}), analyses }
        };
    }

    async setRunKeep(runId, keep) {
        const run = this._findRun(runId);
        if (!run) throw new Error('运行记录不存在');
        run.keep = !!keep;
        await this._saveRun(run);
        return true;
    }

    async deleteRun(runId) {
        this.stopRun(runId);
        try { fs.rmSync(this._runDir(runId), { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
        await this.d.db.setTable(T_RUNS, this._runs().filter(r => r.id !== runId));
        return true;
    }

    _dirSize(dir) {
        let sum = 0;
        if (!fs.existsSync(dir)) return 0;
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, ent.name);
            if (ent.isDirectory()) sum += this._dirSize(p);
            else try { sum += fs.statSync(p).size; } catch (e) { /* 忽略 */ }
        }
        return sum;
    }

    applyRetention() {
        const runs = this._runs();
        let changed = false;
        const bySkill = new Map();
        for (const r of runs) {
            if (!bySkill.has(r.skill_id)) bySkill.set(r.skill_id, []);
            bySkill.get(r.skill_id).push(r);
        }
        const purgeFiles = (r) => {
            if (r.files_purged) return;
            try { fs.rmSync(this._runDir(r.id), { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
            r.files_purged = true;
            changed = true;
        };
        for (const list of bySkill.values()) {
            list.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
            let kept = 0;
            for (const r of list) {
                if (r.keep || r.status === 'running') continue;
                kept++;
                if (kept > RETENTION.runsWithFiles) purgeFiles(r);
            }
        }
        if (this.d.dataDir && fs.existsSync(this.d.dataDir)) {
            const withFiles = runs.filter(r => !r.keep && !r.files_purged && r.status !== 'running')
                .sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
            let total = this._dirSize(this.d.dataDir);
            for (const r of withFiles) {
                if (total <= RETENTION.maxBytes) break;
                total -= this._dirSize(this._runDir(r.id));
                purgeFiles(r);
            }
        }
        if (changed) this.d.db.setTable(T_RUNS, runs);
    }
}

module.exports = { SkillPackService, skillHash };
