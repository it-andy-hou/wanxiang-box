// 技能包服务：技能库存储、内置包同步、运行编排、AI 分析持久化、保留策略（需求文档第 5、6 节）。
// 依赖全部注入，便于在 node 下用内存数据库测试。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { validateFiles, validateBundleText, riskKey, serializeBundle } = require('./validate');
const { compareVersion, bumpVersion, validateParamValues } = require('./manifest');
const { SkillRunner } = require('./runner');
const out = require('./output');
const { analyzeReport, analyzeChecks, MERGED_MAX_HOSTS } = require('./analysis');

const T_PACKS = 'skill_packs';
const T_RUNS = 'skill_runs';
const T_SNAPSHOTS = 'skill_snapshots';

const RETENTION = {
    runsWithFiles: 30,               // 每个技能保留原始输出的运行次数
    maxBytes: 500 * 1024 * 1024,     // 原始输出总大小上限
    checkDays: 180                   // 检查项结果保留天数
};
const MAX_CHECK_HOSTS = 500;
const MAX_REPORT_HOSTS = 50;
const MAX_CHAT_ROUNDS = 20;

function contentHash(files) {
    const h = crypto.createHash('sha256');
    for (const p of Object.keys(files).sort()) h.update(p).update('\0').update(String(files[p])).update('\0');
    return h.digest('hex').slice(0, 32);
}

function newId(prefix) {
    return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

function safeName(s) {
    return String(s).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80);
}

class SkillPackService {
    /**
     * @param {object} deps
     *   db: { getTable, setTable }
     *   dataDir: 运行输出目录（<userData>/skill-runs）
     *   builtinDir: 内置技能目录
     *   sshService, NodeSSH, aiService
     *   loadHost(id) → 含凭据的主机记录
     *   encryptSecret(plain) / decryptSecret(stored) → { ok, value }
     *   emit(channel, payload)
     *   getConcurrency() → 并发数
     */
    constructor(deps) {
        this.d = deps;
        this.runner = deps.runner || new SkillRunner({ sshService: deps.sshService, NodeSSH: deps.NodeSSH });
        this.active = new Map(); // runId -> { controller }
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
    async _snapshot(files) {
        const hash = contentHash(files);
        const list = this.d.db.getTable(T_SNAPSHOTS);
        if (!list.some(s => s.id === hash)) {
            list.push({ id: hash, files, created_at: new Date().toISOString() });
            await this.d.db.setTable(T_SNAPSHOTS, list);
        }
        return hash;
    }
    _loadSnapshot(hash) {
        const s = this.d.db.getTable(T_SNAPSHOTS).find(x => x.id === hash);
        return s ? s.files : null;
    }
    _emit(type, payload) {
        try { this.d.emit && this.d.emit('skill:event', { type, ...payload }); } catch (e) { /* 窗口可能已关闭 */ }
    }

    // ------------------------------------------------------------------
    // 内置技能
    // ------------------------------------------------------------------
    /** 启动时同步内置技能：新增、未修改的直接升级；返回 { added, updated } */
    async syncBuiltins() {
        const dir = this.d.builtinDir;
        const result = { added: [], updated: [], invalid: [] };
        if (!dir || !fs.existsSync(dir)) return result;
        const list = this._packs();
        for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.wxskill')).sort()) {
            const v = validateBundleText(fs.readFileSync(path.join(dir, f), 'utf8'), { syntaxCheck: false });
            if (!v.ok) { result.invalid.push(f); console.warn(`[skillpack] 内置技能 ${f} 校验失败`, v.issues.filter(i => i.level === 'error' || i.level === 'risk_high')); continue; }
            const m = v.manifest;
            const existing = list.find(p => p.id === m.id);
            const hash = contentHash(v.files);
            if (!existing) {
                list.push(this._record(v, { source: 'builtin', origin: { type: 'builtin' } }));
                result.added.push(m.id);
            } else if (existing.source === 'builtin' && (compareVersion(m.version, existing.version) > 0 || (compareVersion(m.version, existing.version) === 0 && existing.content_hash !== hash))) {
                const rec = this._record(v, { source: 'builtin', origin: { type: 'builtin' } });
                Object.assign(rec, { pinned: existing.pinned, hidden: existing.hidden, last_params: existing.last_params, presets: existing.presets, created_at: existing.created_at, last_run: existing.last_run });
                list[list.indexOf(existing)] = rec;
                result.updated.push(m.id);
            }
        }
        await this._savePacks(list);
        return result;
    }

    _builtinLatest(id) {
        const p = this._findPack(id);
        return p && p.source === 'builtin' ? p : null;
    }

    _record(v, extra = {}) {
        const m = v.manifest;
        return {
            id: m.id,
            name: m.name,
            version: m.version,
            mode: m.mode,
            description: m.description,
            tags: m.tags,
            source: 'local',
            status: 'active',
            origin: null,
            based_on: null,
            files: v.files,
            manifest: m,
            pinned: false,
            hidden: false,
            last_params: {},
            presets: [],
            risk_ack: v.issues.filter(i => i.level === 'risk_medium').map(i => riskKey(i, v.files)),
            review: null,
            content_hash: contentHash(v.files),
            created_at: new Date().toISOString(),
            ...extra
        };
    }

    // ------------------------------------------------------------------
    // 技能库
    // ------------------------------------------------------------------
    _summary(p) {
        const update = this._updateInfo(p);
        return {
            id: p.id, name: p.name, version: p.version, mode: p.mode, description: p.description, tags: p.tags || [],
            source: p.source, status: p.status, origin: p.origin, pinned: !!p.pinned, hidden: !!p.hidden,
            params: (p.manifest.params || []).length, scripts: p.manifest.scripts.length,
            presets: (p.presets || []).map(x => ({ id: x.id, name: x.name, is_default: !!x.is_default })),
            last_run: p.last_run || null,
            review: p.review ? { verdict: p.review.verdict, issues: (p.review.issues || []).length, stale: p.review.content_hash !== p.content_hash } : null,
            builtin_update: update,
            updated_at: p.updated_at
        };
    }

    _updateInfo(p) {
        if (!p.based_on || !p.based_on.id) return null;
        const b = this._builtinLatest(p.based_on.id);
        if (!b || compareVersion(b.version, p.based_on.version) <= 0) return null;
        if (p.ignored_builtin_version && compareVersion(b.version, p.ignored_builtin_version) <= 0) return null;
        return { builtin_id: b.id, from: p.based_on.version, to: b.version };
    }

    list({ includeHidden = false, includeDrafts = false } = {}) {
        return this._packs()
            .filter(p => (includeHidden || !p.hidden) && (includeDrafts || p.status !== 'draft'))
            .map(p => this._summary(p));
    }

    get(id) {
        const p = this._findPack(id);
        if (!p) throw new Error('技能不存在');
        return {
            ...this._summary(p),
            files: p.files,
            manifest: p.manifest,
            based_on: p.based_on,
            review_full: p.review,
            presets: (p.presets || []).map(x => ({ id: x.id, name: x.name, is_default: !!x.is_default, values: this._maskPresetValues(p, x.values) })),
            last_params: p.last_params || {},
            last_hosts: p.last_hosts || []
        };
    }

    _maskPresetValues(p, values = {}) {
        const out2 = { ...values };
        for (const prm of p.manifest.params || []) {
            if (prm.type === 'secret') out2[prm.key] = values[prm.key] ? '__SAVED__' : '';
        }
        return out2;
    }

    exportText(id) {
        const p = this._findPack(id);
        if (!p) throw new Error('技能不存在');
        return serializeBundle(p.files);
    }

    async setPinned(id, pinned) {
        const p = this._findPack(id);
        if (!p) throw new Error('技能不存在');
        p.pinned = !!pinned;
        await this._upsertPack(p);
        return true;
    }

    async remove(id) {
        const p = this._findPack(id);
        if (!p) return false;
        if (p.source === 'builtin') { p.hidden = true; p.pinned = false; await this._upsertPack(p); return true; }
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
    // 校验与入库（导入、生成、编辑共用）
    // ------------------------------------------------------------------
    /** 校验文本或文件，附带 id 冲突信息；不入库 */
    validate({ text, files }) {
        const v = text !== undefined ? validateBundleText(text) : validateFiles(files);
        let conflict = null;
        if (v.manifest) {
            const ex = this._findPack(v.manifest.id);
            if (ex) conflict = { id: ex.id, name: ex.name, version: ex.version, source: ex.source, cmp: compareVersion(v.manifest.version, ex.version) };
        }
        return {
            ok: v.ok, needsRiskAck: v.needsRiskAck, truncated: !!v.truncated,
            manifest: v.manifest, files: v.files, fixes: v.fixes, issues: v.issues, summary: v.summary,
            riskKeys: v.issues.filter(i => i.level === 'risk_medium').map(i => ({ key: riskKey(i, v.files), issue: i })),
            conflict
        };
    }

    /**
     * 入库。服务端重新校验，不信任渲染进程传来的结论。
     * opts: { files, action: 'new' | 'overwrite' | 'copy' | 'upgrade', riskAck: [key], source, origin, status, keepPresetsFrom }
     */
    async save(opts) {
        const v = validateFiles(opts.files);
        if (!v.ok) {
            const err = new Error('技能校验未通过');
            err.issues = v.issues;
            throw err;
        }
        const needKeys = v.issues.filter(i => i.level === 'risk_medium').map(i => riskKey(i, v.files));
        const acked = new Set(opts.riskAck || []);
        const missing = needKeys.filter(k => !acked.has(k));
        if (missing.length) {
            const err = new Error(`有 ${missing.length} 个中危项需要确认`);
            err.riskKeys = missing;
            throw err;
        }
        let files = v.files;
        let manifest = v.manifest;
        const existing = this._findPack(manifest.id);
        const action = opts.action || (existing ? 'overwrite' : 'new');

        if (existing && action === 'copy') {
            const newIdStr = this._uniqueId(manifest.id);
            const rv = validateFiles({ ...files, 'skill.yaml': files['skill.yaml'].replace(/^id:.*$/m, `id: ${newIdStr}`) });
            files = rv.files;
            manifest = rv.manifest;
            if (manifest.id !== newIdStr) throw new Error('另存为副本失败：无法改写 id');
        } else if (existing && existing.source === 'builtin' && opts.source !== 'builtin') {
            throw new Error('内置技能不能直接覆盖，请先复制');
        }

        const rec = this._record({ manifest, files, issues: v.issues }, {
            source: opts.source || (existing && action !== 'copy' ? existing.source : 'local'),
            origin: opts.origin || (existing && action !== 'copy' ? existing.origin : null),
            status: opts.status || 'active',
            risk_ack: needKeys
        });
        if (existing && action !== 'copy') {
            Object.assign(rec, {
                pinned: existing.pinned, hidden: false, last_params: existing.last_params, presets: existing.presets,
                based_on: existing.based_on, ignored_builtin_version: existing.ignored_builtin_version,
                created_at: existing.created_at, last_run: existing.last_run,
                review: existing.review && existing.review.content_hash === rec.content_hash ? existing.review : (opts.review || null)
            });
        }
        if (opts.based_on) rec.based_on = opts.based_on;
        if (opts.review) rec.review = opts.review;
        await this._upsertPack(rec);
        return this._summary(rec);
    }

    _uniqueId(base) {
        const stem = String(base).replace(/-my(-[0-9a-f]{3,})?$/, '').slice(0, 54);
        for (let i = 0; i < 20; i++) {
            const id = `${stem}-my${i ? '-' + crypto.randomBytes(2).toString('hex') : ''}`;
            if (!this._findPack(id)) return id;
        }
        return `${stem}-${crypto.randomBytes(4).toString('hex')}`;
    }

    /** 复制技能（内置技能编辑前必须复制） */
    async clone(id) {
        const p = this._findPack(id);
        if (!p) throw new Error('技能不存在');
        const newIdStr = this._uniqueId(p.id);
        const yamlText = p.files['skill.yaml']
            .replace(/^id:.*$/m, `id: ${newIdStr}`)
            .replace(/^name:\s*(.*)$/m, (m0, n) => `name: ${String(n).replace(/^["']|["']$/g, '').replace(/（我的）$/, '')}（我的）`);
        const v = validateFiles({ ...p.files, 'skill.yaml': yamlText });
        if (!v.ok) throw new Error('复制失败：' + v.issues.filter(i => i.level === 'error').map(i => i.message).join('；'));
        const rec = this._record(v, {
            source: 'local',
            origin: { type: 'clone', from: p.id, from_version: p.version },
            based_on: p.source === 'builtin' ? { id: p.id, version: p.version, content_hash: p.content_hash } : (p.based_on || null),
            risk_ack: p.risk_ack
        });
        rec.presets = (p.presets || []).map(x => ({ ...x, id: newId('pre') }));
        await this._upsertPack(rec);
        return this._summary(rec);
    }

    /**
     * 表单式编辑：只修改名称、说明、标签、参数默认值/标签/说明、提示词、脚本标题和超时。
     * 内容有变化时自动升级 PATCH 版本号。
     */
    async updateForm(id, form) {
        const p = this._findPack(id);
        if (!p) throw new Error('技能不存在');
        if (p.source === 'builtin') throw new Error('内置技能不能直接修改，请先复制');
        const yaml = require('js-yaml');
        const raw = yaml.load(p.files['skill.yaml'], { schema: yaml.JSON_SCHEMA }) || {};
        if (form.name !== undefined) raw.name = String(form.name).trim();
        if (form.description !== undefined) raw.description = String(form.description).trim();
        if (form.tags !== undefined) raw.tags = (form.tags || []).map(String).filter(Boolean);
        if (Array.isArray(form.params)) {
            for (const fp of form.params) {
                const rp = (raw.params || []).find(x => x && x.key === fp.key);
                if (!rp) continue;
                if (fp.label !== undefined) rp.label = String(fp.label);
                if (fp.help !== undefined) rp.help = String(fp.help);
                if (fp.default !== undefined && rp.type !== 'secret') rp.default = String(fp.default);
            }
        }
        if (Array.isArray(form.scripts)) {
            for (const fs2 of form.scripts) {
                const rs = (raw.scripts || []).find(x => x && (x.file === fs2.file || x === fs2.file));
                if (!rs || typeof rs !== 'object') continue;
                if (fs2.title !== undefined) rs.title = String(fs2.title);
                if (fs2.timeout_sec !== undefined) rs.timeout_sec = Number(fs2.timeout_sec);
            }
        }
        if (Array.isArray(form.checks)) {
            for (const fc of form.checks) {
                const rc = (raw.checks || []).find(x => x && x.id === fc.id);
                if (!rc) continue;
                if (fc.name !== undefined) rc.name = String(fc.name);
                if (fc.category !== undefined) rc.category = String(fc.category);
            }
        }
        const files = { ...p.files };
        if (form.prompt !== undefined) files[p.manifest.ai.prompt] = String(form.prompt).replace(/\r\n?/g, '\n');
        files['skill.yaml'] = yaml.dump(raw, { lineWidth: 120, noRefs: true, quotingType: '"' });
        if (contentHash(files) === p.content_hash) return this._summary(p);
        raw.version = bumpVersion(p.version, 'patch');
        files['skill.yaml'] = yaml.dump(raw, { lineWidth: 120, noRefs: true, quotingType: '"' });
        return this.save({ files, action: 'overwrite', riskAck: p.risk_ack });
    }

    /** 高级编辑：直接保存全部文件；内容变化而版本号未变时自动升级 PATCH */
    async updateFiles(id, files, riskAck) {
        const p = this._findPack(id);
        if (!p) throw new Error('技能不存在');
        if (p.source === 'builtin') throw new Error('内置技能不能直接修改，请先复制');
        const v = validateFiles(files);
        if (!v.manifest) { const e = new Error('技能校验未通过'); e.issues = v.issues; throw e; }
        if (v.manifest.id !== id) throw new Error('高级编辑中不能修改 id');
        let next = v.files;
        if (contentHash(next) !== p.content_hash && compareVersion(v.manifest.version, p.version) <= 0) {
            next = { ...next, 'skill.yaml': next['skill.yaml'].replace(/^version:.*$/m, `version: ${bumpVersion(p.version, 'patch')}`) };
        }
        return this.save({ files: next, action: 'overwrite', riskAck: riskAck || p.risk_ack });
    }

    // ---- 内置升级 ----
    builtinDiff(id) {
        const p = this._findPack(id);
        if (!p || !p.based_on) throw new Error('该技能不是由内置技能复制而来');
        const b = this._builtinLatest(p.based_on.id);
        const oldFiles = this._loadSnapshot(p.based_on.content_hash) || null;
        return { local: p.files, builtin_new: b ? b.files : null, builtin_old: oldFiles, from: p.based_on.version, to: b ? b.version : null };
    }

    async adoptBuiltin(id) {
        const p = this._findPack(id);
        const info = p && this._updateInfo(p);
        if (!info) throw new Error('没有可用的内置更新');
        const b = this._builtinLatest(info.builtin_id);
        // 本地修改版另存为副本，当前记录替换为内置新版的副本
        const backupId = this._uniqueId(`${p.id}-backup`);
        const backup = { ...JSON.parse(JSON.stringify(p)), id: backupId, name: `${p.name}（旧版）`, pinned: false, based_on: null };
        backup.files['skill.yaml'] = backup.files['skill.yaml'].replace(/^id:.*$/m, `id: ${backupId}`).replace(/^name:.*$/m, `name: ${backup.name}`);
        const bv = validateFiles(backup.files);
        if (bv.manifest) { backup.files = bv.files; backup.manifest = bv.manifest; backup.content_hash = contentHash(bv.files); }
        await this._upsertPack(backup);
        const files = { ...b.files, 'skill.yaml': b.files['skill.yaml'].replace(/^id:.*$/m, `id: ${p.id}`).replace(/^name:.*$/m, `name: ${p.name}`) };
        await this._snapshot(b.files);
        const res = await this.save({ files, action: 'overwrite', riskAck: b.risk_ack, based_on: { id: b.id, version: b.version, content_hash: b.content_hash } });
        return { ...res, backup_id: backupId };
    }

    async ignoreBuiltinUpdate(id) {
        const p = this._findPack(id);
        const info = p && this._updateInfo(p);
        if (!info) return false;
        p.ignored_builtin_version = info.to;
        await this._upsertPack(p);
        return true;
    }

    // ---- 参数预设 ----
    async savePreset(id, { presetId, name, values, is_default }) {
        const p = this._findPack(id);
        if (!p) throw new Error('技能不存在');
        const nm = String(name || '').trim();
        if (!nm) throw new Error('请填写预设名称');
        p.presets = p.presets || [];
        let pre = presetId ? p.presets.find(x => x.id === presetId) : null;
        const prev = pre ? pre.values : {};
        const stored = {};
        for (const prm of p.manifest.params || []) {
            const v = values ? values[prm.key] : undefined;
            if (prm.type === 'secret') {
                if (v === '__SAVED__' || v === undefined) { if (prev[prm.key]) stored[prm.key] = prev[prm.key]; }
                else if (v) stored[prm.key] = this.d.encryptSecret ? this.d.encryptSecret(String(v)) : String(v);
            } else if (v !== undefined) stored[prm.key] = String(v);
        }
        const { errors } = validateParamValues(p.manifest, this._decryptValues(p, stored));
        const hard = errors.filter(e => !/必填/.test(e));
        if (hard.length) throw new Error(hard.join('；'));
        if (!pre) { pre = { id: newId('pre') }; p.presets.push(pre); }
        Object.assign(pre, { name: nm, values: stored, is_default: !!is_default });
        if (pre.is_default) p.presets.forEach(x => { if (x !== pre) x.is_default = false; });
        await this._upsertPack(p);
        return { id: pre.id, name: pre.name, is_default: pre.is_default };
    }

    async deletePreset(id, presetId) {
        const p = this._findPack(id);
        if (!p) throw new Error('技能不存在');
        p.presets = (p.presets || []).filter(x => x.id !== presetId);
        await this._upsertPack(p);
        return true;
    }

    _decryptValues(p, values = {}) {
        const res = { ...values };
        for (const prm of p.manifest.params || []) {
            if (prm.type === 'secret' && res[prm.key]) {
                const d = this.d.decryptSecret ? this.d.decryptSecret(res[prm.key]) : { ok: true, value: res[prm.key] };
                res[prm.key] = d.ok ? d.value : '';
            }
        }
        return res;
    }

    /** 置顶菜单：置顶技能及其预设 */
    pinnedMenu() {
        return this._packs().filter(p => p.pinned && !p.hidden && p.status !== 'draft').map(p => ({
            id: p.id, name: p.name, mode: p.mode,
            needs_params: (p.manifest.params || []).some(x => x.required && !x.default),
            presets: (p.presets || []).map(x => ({ id: x.id, name: x.name }))
        }));
    }

    // ------------------------------------------------------------------
    // 运行
    // ------------------------------------------------------------------
    /**
     * 预检：参数校验、主机数量限制、sudo 提示、AI 调用估算。不启动运行。
     */
    preflight({ skillId, hostIds = [], values = {}, presetId, multiHost, aiEnabled = true }) {
        const p = this._findPack(skillId);
        if (!p) throw new Error('技能不存在');
        const m = p.manifest;
        const resolved = this._resolveValues(p, values, presetId);
        const { errors } = validateParamValues(m, resolved);
        const warnings = [];
        const scope = m.mode === 'report' && hostIds.length > 1 ? (multiHost || m.ai.multi_host) : 'per_host';
        let aiCalls = 0;
        if (aiEnabled && m.ai.send !== 'never') {
            if (m.mode === 'report') aiCalls = scope === 'merged' ? 1 : hostIds.length;
            else aiCalls = Math.max(1, Math.ceil(hostIds.length * m.ai.max_input_chars / 4 / m.ai.merged_max_input_chars));
        }
        if (m.mode === 'report' && scope === 'merged' && hostIds.length > MERGED_MAX_HOSTS) errors.push(`合并分析最多 ${MERGED_MAX_HOSTS} 台主机，请切换为逐台分析或减少主机`);
        if (m.mode === 'report' && hostIds.length > MAX_REPORT_HOSTS) errors.push(`报告模式一次最多 ${MAX_REPORT_HOSTS} 台主机`);
        if (m.mode === 'check' && hostIds.length > MAX_CHECK_HOSTS) errors.push(`检查模式一次最多 ${MAX_CHECK_HOSTS} 台主机`);
        if (!hostIds.length) errors.push('请选择主机');
        if (m.applies_to.requires_root) warnings.push('该技能需要 root 权限才能采集完整数据，非 root 账号的主机部分采集项会被跳过');
        const sudoScripts = m.scripts.filter(s => s.sudo).map(s => s.title);
        if (sudoScripts.length) warnings.push(`以下脚本会以 sudo -n 执行（需要免密 sudo）：${sudoScripts.join('、')}`);
        const confirmMany = m.mode === 'report' && scope === 'per_host' && aiEnabled && hostIds.length > 5;
        const estTokens = aiCalls ? Math.round(aiCalls * (scope === 'merged' ? m.ai.merged_max_input_chars : m.ai.max_input_chars) / 1.6) : 0;
        return { ok: errors.length === 0, errors, warnings, scope, aiCalls, estTokens, confirmMany, mode: m.mode };
    }

    _resolveValues(p, values = {}, presetId) {
        const base = {};
        const pre = presetId ? (p.presets || []).find(x => x.id === presetId) : null;
        if (pre) Object.assign(base, this._decryptValues(p, pre.values));
        for (const [k, v] of Object.entries(values || {})) {
            if (v === '__SAVED__') continue; // 使用预设中保存的口令
            if (v === undefined || v === null) continue;
            base[k] = v;
        }
        return base;
    }

    /**
     * 启动运行，立即返回 runId；进度通过 emit('skill:event') 推送。
     * opts: { skillId, hostIds, values, presetId, multiHost, aiEnabled, trial, trigger, genSessionId }
     *   草稿（生成会话的产出）同样以技能记录保存，status=draft，可直接试运行
     */
    async startRun(opts) {
        const p = this._findPack(opts.skillId);
        if (!p) throw new Error('技能不存在');
        const pre = this.preflight(opts);
        if (!pre.ok) throw new Error(pre.errors.join('；'));
        const values = this._resolveValues(p, opts.values, opts.presetId);
        const { values: finalValues, errors } = validateParamValues(p.manifest, values);
        if (errors.length) throw new Error(errors.join('；'));

        const hosts = [];
        for (const hid of opts.hostIds) {
            const h = await this.d.loadHost(hid);
            if (!h) throw new Error(`主机 ${hid} 不存在`);
            hosts.push(h);
        }
        const snapshotHash = await this._snapshot(p.files);
        const secretKeys = (p.manifest.params || []).filter(x => x.type === 'secret').map(x => x.key);
        const shownParams = {};
        for (const [k, v] of Object.entries(finalValues)) shownParams[k] = secretKeys.includes(k) ? (v ? '（已填写）' : '（未填写）') : v;

        const run = {
            id: newId('run'),
            skill_id: p.id, skill_name: p.name, skill_version: p.version, mode: p.mode,
            snapshot_hash: snapshotHash,
            params: shownParams,
            preset_id: opts.presetId || null,
            multi_host: pre.scope,
            ai_enabled: opts.aiEnabled !== false && p.manifest.ai.send !== 'never',
            trigger: opts.trial ? 'trial' : (opts.trigger || 'manual'),
            gen_session_id: opts.genSessionId || null,
            status: 'running',
            hosts: hosts.map(h => ({ host_id: h.id, host_name: h.hostname || h.name || h.ip, ip: h.ip, status: 'pending', scripts: [] })),
            ai: { status: 'pending', analyses: [] },
            keep: false,
            created_at: new Date().toISOString()
        };
        await this._saveRun(run);

        // 记住上次参数（不含口令）
        const last = {};
        for (const [k, v] of Object.entries(finalValues)) if (!secretKeys.includes(k)) last[k] = v;
        p.last_params = last;
        p.last_hosts = opts.hostIds.slice(0, 50);
        await this._upsertPack(p);

        const controller = new AbortController();
        this.active.set(run.id, { controller });
        this._execute(run, p, hosts, finalValues, controller.signal).catch(e => {
            console.error('[skillpack] 运行异常:', e);
        }).finally(() => this.active.delete(run.id));
        return { runId: run.id };
    }

    stopRun(runId) {
        const a = this.active.get(runId);
        if (!a) return false;
        a.controller.abort();
        return true;
    }

    _runDir(runId) {
        return path.join(this.d.dataDir, safeName(runId));
    }

    _writeFile(runId, rel, content) {
        const file = path.join(this._runDir(runId), rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 1), 'utf8');
    }

    _readFile(runId, rel, json = false) {
        const file = path.join(this._runDir(runId), rel);
        if (!fs.existsSync(file)) return null;
        const t = fs.readFileSync(file, 'utf8');
        if (!json) return t;
        try { return JSON.parse(t); } catch (e) { return null; }
    }

    async _execute(run, pack, hosts, values, signal) {
        const m = pack.manifest;
        const concurrency = Math.max(1, Math.min(hosts.length, Number(this.d.getConcurrency ? this.d.getConcurrency() : 10) || 10));
        const hostResults = new Array(hosts.length);
        const hostChecks = {};
        let next = 0;
        this._emit('run_start', { runId: run.id, skillId: pack.id });

        const worker = async () => {
            while (next < hosts.length) {
                const i = next++;
                const h = hosts[i];
                const rh = run.hosts[i];
                if (signal.aborted) { rh.status = 'stopped'; rh.error = '已停止'; continue; }
                rh.status = 'running';
                this._emit('host', { runId: run.id, index: i, host: rh });
                const res = await this.runner.runHost({
                    host: h, manifest: m, files: pack.files, values, runId: run.id, signal,
                    onEvent: e => this._emit('host_progress', { runId: run.id, index: i, event: e })
                });
                const hostDir = safeName(String(h.id));
                res.scripts.forEach((s, si) => {
                    this._writeFile(run.id, `${hostDir}/${si + 1}.stdout`, s.stdout || '');
                    if (s.stderr) this._writeFile(run.id, `${hostDir}/${si + 1}.stderr`, s.stderr);
                });
                const scripts = res.scripts.map(s => {
                    const parsed = out.parseScriptOutput(s.stdout);
                    return { ...s, parsed };
                });
                hostResults[i] = { host_id: h.id, host_name: rh.host_name, env: res.env, error: res.error, scripts };
                rh.env = res.env;
                rh.error = res.error;
                rh.exports = res.exports;
                rh.scripts = scripts.map(s => ({
                    file: s.file, title: s.title, timeout_sec: s.timeout_sec, exit_code: s.exit_code, timed_out: s.timed_out, stopped: s.stopped, sudo: s.sudo,
                    error: s.error, duration_ms: s.duration_ms, stdout_chars: (s.stdout || '').length, stdout_truncated: s.stdout_truncated,
                    stderr_chars: (s.stderr || '').length, markers: s.parsed.markers, parse_errors: s.parsed.parseErrors.slice(0, 50)
                }));
                if (m.mode === 'check') {
                    const hc = out.collectHostChecks(m, scripts);
                    hostChecks[h.id] = hc;
                    rh.checks = hc.checks.map(c => [c.id, c.status, c.value, c.unit, c.threshold, c.detail, c.missing ? 1 : 0, c.undeclared ? 1 : 0]);
                    rh.check_status = res.error ? 'unknown' : hc.status;
                    rh.problems = hc.problems.slice(0, 50);
                    rh.facts = scripts.flatMap(s => s.parsed.facts).slice(0, 200);
                }
                rh.status = res.stopped ? 'stopped' : res.error ? 'failed' : 'done';
                await this._saveRun(run);
                this._emit('host', { runId: run.id, index: i, host: rh });
            }
        };
        await Promise.all(Array.from({ length: concurrency }, worker));

        run.status = signal.aborted ? 'stopped' : 'collected';
        run.collected_at = new Date().toISOString();
        await this._saveRun(run);
        this._emit('collected', { runId: run.id });

        if (run.ai_enabled && !signal.aborted) {
            await this._analyze(run, pack, hostResults.filter(Boolean), hostChecks);
        } else {
            run.ai.status = run.ai_enabled ? 'skipped' : 'disabled';
        }
        run.status = signal.aborted ? 'stopped' : 'done';
        run.finished_at = new Date().toISOString();
        await this._saveRun(run);
        await this._updateLastRun(pack.id, run);
        this._emit('run_done', { runId: run.id, status: run.status });
        try { this.applyRetention(); } catch (e) { console.warn('[skillpack] 清理运行记录失败:', e.message); }
    }

    async _updateLastRun(skillId, run) {
        const p = this._findPack(skillId);
        if (!p) return;
        const summary = { hosts: run.hosts.length, failed: run.hosts.filter(h => h.status === 'failed').length };
        if (run.mode === 'check') {
            summary.fail = run.hosts.filter(h => h.check_status === 'fail').length;
            summary.warn = run.hosts.filter(h => h.check_status === 'warn').length;
        } else {
            summary.critical = run.hosts.filter(h => h.severity === 'critical').length;
            summary.warning = run.hosts.filter(h => h.severity === 'warning').length;
        }
        if (run.trigger !== 'trial') {
            p.last_run = { id: run.id, at: run.finished_at, status: run.status, summary };
            await this._upsertPack(p);
        }
    }

    _loadHostResults(run) {
        return run.hosts.map(rh => ({
            host_id: rh.host_id, host_name: rh.host_name, env: rh.env, error: rh.error,
            scripts: (rh.scripts || []).map((s, si) => ({
                ...s,
                stdout: this._readFile(run.id, `${safeName(String(rh.host_id))}/${si + 1}.stdout`) || '',
                stderr: this._readFile(run.id, `${safeName(String(rh.host_id))}/${si + 1}.stderr`) || ''
            }))
        }));
    }

    _hostChecksFromRun(run) {
        const res = {};
        for (const rh of run.hosts) {
            if (!rh.checks) continue;
            res[rh.host_id] = {
                status: rh.check_status,
                checks: rh.checks.map(([id, status, value, unit, threshold, detail]) => {
                    const def = (this._manifestForRun(run).checks || []).find(c => c.id === id) || {};
                    return { id, name: def.name || id, status, value, unit, threshold, detail };
                })
            };
        }
        return res;
    }

    _manifestForRun(run) {
        if (run._manifest) return run._manifest;
        const files = this._loadSnapshot(run.snapshot_hash);
        const v = files ? validateFiles(files, { syntaxCheck: false }) : null;
        Object.defineProperty(run, '_manifest', { value: v && v.manifest, enumerable: false, configurable: true });
        return run._manifest;
    }

    async _analyze(run, pack, hostResults, hostChecks, { promptOverride, filesOverride } = {}) {
        const files = filesOverride || pack.files;
        const v = filesOverride ? validateFiles(files, { syntaxCheck: false }) : { manifest: pack.manifest };
        const m = v.manifest;
        const promptMd = promptOverride !== undefined ? promptOverride : files[m.ai.prompt];
        const aliasData = this._readFile(run.id, 'ip_alias.json', true);
        const aliasMap = new out.IpAliasMap(aliasData);
        run.ai.status = 'running';
        await this._saveRun(run);
        this._emit('ai_start', { runId: run.id });
        let analyses = [];
        try {
            const params = run.params;
            if (m.mode === 'report') {
                analyses = await analyzeReport({ aiService: this.d.aiService, manifest: m, promptMd, params, hostResults, scope: run.multi_host, aliasMap });
            } else {
                analyses = await analyzeChecks({ aiService: this.d.aiService, manifest: m, promptMd, params, hostResults, hostChecks, aliasMap });
            }
        } catch (e) {
            run.ai.status = 'failed';
            run.ai.error = e.message;
            await this._saveRun(run);
            this._emit('ai_done', { runId: run.id, status: 'failed', error: e.message });
            return;
        }
        this._writeFile(run.id, 'ip_alias.json', aliasMap.toJSON());
        const prompt_hash = contentHash({ p: promptMd || '' });
        const metas = [];
        for (const a of analyses) {
            this._writeFile(run.id, `ai/${a.id}.json`, {
                messages: a.messages,
                content: a.content,
                data: a.data || null,
                chat: []
            });
            metas.push({
                id: a.id, kind: a.kind, scope: a.scope, host_id: a.host_id, host_name: a.host_name, host_names: a.host_names,
                status: a.status, error: a.error || '', severity: a.severity, severities: a.severities,
                usage: a.usage, input_truncated: !!a.input_truncated, prompt_hash, created_at: a.created_at,
                generation: (run.ai.analyses.filter(x => x.scope === a.scope && x.host_id === a.host_id).length) + 1
            });
        }
        run.ai.analyses.push(...metas);
        // 严重级别回填到主机
        if (m.mode === 'report') {
            for (const rh of run.hosts) {
                const latest = [...run.ai.analyses].reverse().find(x => x.status === 'success' && (x.host_id === rh.host_id || x.scope === 'merged'));
                if (!latest) continue;
                rh.severity = latest.scope === 'merged' ? ((latest.severities || {})[rh.host_name] || 'unknown') : latest.severity;
            }
        }
        const ok = metas.filter(x => x.status === 'success').length;
        run.ai.status = !metas.length ? 'skipped' : ok === metas.length ? 'done' : ok ? 'partial' : 'failed';
        run.ai.error = metas.filter(x => x.error).map(x => x.error).slice(0, 3).join('；');
        await this._saveRun(run);
        this._emit('ai_done', { runId: run.id, status: run.ai.status });
    }

    /** 用已保存的原始输出重新分析；useCurrent=true 时使用技能当前版本的提示词 */
    async reanalyze(runId, { useCurrent = false } = {}) {
        const run = this._findRun(runId);
        if (!run) throw new Error('运行记录不存在');
        if (run.files_purged) throw new Error('该运行的原始输出已按保留策略清理，无法重新分析');
        if (run.ai && run.ai.status === 'running') throw new Error('正在分析中');
        const snapshot = this._loadSnapshot(run.snapshot_hash);
        if (!snapshot) throw new Error('找不到运行时的技能快照');
        const pack = this._findPack(run.skill_id);
        const snapV = validateFiles(snapshot, { syntaxCheck: false });
        const packForRun = { id: run.skill_id, files: snapshot, manifest: snapV.manifest };
        let promptOverride;
        if (useCurrent && pack) promptOverride = pack.files[pack.manifest.ai.prompt];
        const hostResults = this._loadHostResults(run);
        const hostChecks = this._hostChecksFromRun(run);
        this._analyze(run, packForRun, hostResults, hostChecks, { promptOverride }).catch(e => console.error('[skillpack] 重新分析失败:', e));
        return true;
    }

    getRun(runId, { withOutputs = true } = {}) {
        const run = this._findRun(runId);
        if (!run) throw new Error('运行记录不存在');
        const m = this._manifestForRun(run);
        const res = JSON.parse(JSON.stringify(run));
        res.manifest = m;
        res.alias = this._readFile(run.id, 'ip_alias.json', true);
        if (withOutputs && !run.files_purged) {
            const hr = this._loadHostResults(run);
            res.hosts.forEach((h, i) => {
                h.scripts.forEach((s, si) => {
                    s.stdout = hr[i].scripts[si].stdout;
                    s.stderr = hr[i].scripts[si].stderr;
                    const parsed = out.parseScriptOutput(s.stdout);
                    s.sections = parsed.sections.map(x => ({ title: x.title, text: x.text, crit: x.crit, warn: x.warn }));
                });
            });
        }
        for (const a of res.ai.analyses) {
            const f = this._readFile(run.id, `ai/${a.id}.json`, true);
            if (f) {
                a.content = f.content;
                a.data = f.data;
                a.chat = f.chat || [];
                a.input_preview = (f.messages || []).map(x => `【${x.role}】\n${x.content}`).join('\n\n');
            }
        }
        return res;
    }

    listRuns({ skillId, limit = 50 } = {}) {
        return this._runs()
            .filter(r => !skillId || r.skill_id === skillId)
            .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
            .slice(0, limit)
            .map(r => ({
                id: r.id, skill_id: r.skill_id, skill_name: r.skill_name, skill_version: r.skill_version, mode: r.mode,
                status: r.status, trigger: r.trigger, keep: r.keep, created_at: r.created_at, finished_at: r.finished_at,
                hosts: r.hosts.length, failed: r.hosts.filter(h => h.status === 'failed').length,
                fail: r.hosts.filter(h => h.check_status === 'fail').length, warn: r.hosts.filter(h => h.check_status === 'warn').length,
                critical: r.hosts.filter(h => h.severity === 'critical').length, warning: r.hosts.filter(h => h.severity === 'warning').length,
                ai_status: r.ai && r.ai.status, files_purged: !!r.files_purged
            }));
    }

    /** 检查模式对比：与指定运行（默认同技能上一次非试运行的运行）逐项对比 */
    compareRuns(runId, baseRunId) {
        const run = this._findRun(runId);
        if (!run || run.mode !== 'check') throw new Error('只有检查模式的运行可以对比');
        let base = baseRunId ? this._findRun(baseRunId) : null;
        if (!baseRunId) {
            base = this._runs()
                .filter(r => r.skill_id === run.skill_id && r.id !== run.id && r.mode === 'check' && r.trigger !== 'trial' && String(r.created_at) < String(run.created_at) && r.status !== 'running')
                .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0] || null;
        }
        if (!base) return { base: null, items: [] };
        const index = r => {
            const map = new Map();
            for (const h of r.hosts) for (const c of h.checks || []) map.set(`${h.host_id}|${c[0]}`, { status: c[1], value: c[2] });
            return map;
        };
        const now = index(run);
        const before = index(base);
        const bad = s => s === 'warn' || s === 'fail';
        const items = [];
        for (const [key, cur] of now) {
            const prev = before.get(key);
            const [host_id, check_id] = key.split('|');
            let change = 'same';
            if (!prev) change = bad(cur.status) ? 'new_abnormal' : 'new';
            else if (bad(cur.status) && !bad(prev.status)) change = 'new_abnormal';
            else if (!bad(cur.status) && bad(prev.status)) change = 'recovered';
            else if (bad(cur.status) && bad(prev.status)) change = cur.status !== prev.status ? 'changed' : 'persistent';
            items.push({ host_id, check_id, change, status: cur.status, prev_status: prev ? prev.status : null, value: cur.value, prev_value: prev ? prev.value : null });
        }
        return { base: { id: base.id, created_at: base.created_at, skill_version: base.skill_version }, items };
    }

    async setRunKeep(runId, keep) {
        const run = this._findRun(runId);
        if (!run) throw new Error('运行记录不存在');
        run.keep = !!keep;
        await this._saveRun(run);
        return true;
    }

    async deleteRun(runId) {
        if (this.active.has(runId)) throw new Error('运行中的记录不能删除');
        await this.d.db.setTable(T_RUNS, this._runs().filter(r => r.id !== runId));
        fs.rmSync(this._runDir(runId), { recursive: true, force: true });
        return true;
    }

    // ---- 追问 ----
    async chat(runId, analysisId, question) {
        const run = this._findRun(runId);
        if (!run) throw new Error('运行记录不存在');
        const meta = run.ai.analyses.find(a => a.id === analysisId);
        if (!meta || meta.status !== 'success') throw new Error('只能对成功的分析结果追问');
        const f = this._readFile(run.id, `ai/${analysisId}.json`, true);
        if (!f) throw new Error('分析记录文件不存在');
        const q = String(question || '').trim().slice(0, 4000);
        if (!q) throw new Error('请输入问题');
        f.chat = f.chat || [];
        if (f.chat.length / 2 >= MAX_CHAT_ROUNDS) throw new Error(`最多追问 ${MAX_CHAT_ROUNDS} 轮`);
        const aliasMap = new out.IpAliasMap(this._readFile(run.id, 'ip_alias.json', true));
        // 回复中的真实 IP 重新替换为别名，保持与输入一致
        const toAlias = t => {
            let s = String(t || '');
            for (const [ip, a] of aliasMap.forward) s = s.split(ip).join(a);
            return s;
        };
        const messages = [...f.messages, { role: 'assistant', content: toAlias(f.content).slice(0, 20000) }];
        for (const t of f.chat) messages.push({ role: t.role, content: t.role === 'assistant' ? toAlias(t.content).slice(0, 20000) : t.content });
        messages.push({ role: 'user', content: out.redactForAi(q, { mode: 'alias', aliasMap }) });
        const res = await this.d.aiService.chat(messages, { timeout: 240000, purpose: 'skill_analysis', scriptName: run.skill_name });
        const answer = aliasMap.restore(res.content);
        f.chat.push({ role: 'user', content: q, at: new Date().toISOString() }, { role: 'assistant', content: answer, at: new Date().toISOString() });
        this._writeFile(run.id, `ai/${analysisId}.json`, f);
        return { answer, chat: f.chat };
    }

    // ------------------------------------------------------------------
    // 保留策略
    // ------------------------------------------------------------------
    applyRetention(now = Date.now()) {
        const runs = this._runs();
        const bySkill = new Map();
        for (const r of runs) {
            if (!bySkill.has(r.skill_id)) bySkill.set(r.skill_id, []);
            bySkill.get(r.skill_id).push(r);
        }
        let changed = false;
        const purge = r => {
            if (r.files_purged || r.keep || this.active.has(r.id)) return;
            fs.rmSync(this._runDir(r.id), { recursive: true, force: true });
            r.files_purged = true;
            changed = true;
        };
        for (const list of bySkill.values()) {
            list.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
            list.filter(r => !r.keep).slice(RETENTION.runsWithFiles).forEach(purge);
        }
        // 总大小上限
        const sizeOf = dir => {
            let n = 0;
            if (!fs.existsSync(dir)) return 0;
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                const p = path.join(dir, e.name);
                n += e.isDirectory() ? sizeOf(p) : fs.statSync(p).size;
            }
            return n;
        };
        const withFiles = runs.filter(r => !r.files_purged).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
        let total = withFiles.reduce((n, r) => n + sizeOf(this._runDir(r.id)), 0);
        for (const r of withFiles) {
            if (total <= RETENTION.maxBytes) break;
            if (r.keep || this.active.has(r.id)) continue;
            total -= sizeOf(this._runDir(r.id));
            purge(r);
        }
        // 检查项结果保留 180 天；报告模式运行记录清理原始输出后同样在 180 天后删除
        const cutoff = new Date(now - RETENTION.checkDays * 86400000).toISOString();
        const kept = runs.filter(r => r.keep || String(r.created_at) >= cutoff || this.active.has(r.id));
        if (kept.length !== runs.length) {
            for (const r of runs) if (!kept.includes(r)) fs.rmSync(this._runDir(r.id), { recursive: true, force: true });
            changed = true;
        }
        if (changed) this.d.db.setTable(T_RUNS, kept);
        return { runs: kept.length };
    }
}

module.exports = { SkillPackService, contentHash, RETENTION };
