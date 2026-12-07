// skill.yaml 清单的解析、自动修复与校验，见规范第 3 节和 2.1 节。

const yaml = require('js-yaml');
const crypto = require('crypto');

const ID_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const PARAM_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const CHECK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PARAM_TYPES = ['string', 'int', 'bool', 'enum', 'secret'];
const MODES = ['report', 'check'];

const DEFAULTS = {
    timeout_sec: 120,
    max_timeout_sec: 600,
    max_input_chars: 30000,
    max_input_chars_limit: 120000,
    merged_max_input_chars: 80000,
    merged_max_input_chars_limit: 200000
};

function slugify(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
}

function randomSuffix() {
    return crypto.randomBytes(2).toString('hex');
}

/** 根据名称生成合法 id：英文部分转写，中文等无法转写时用 skill- 前缀，加随机后缀防冲突 */
function generateId(name) {
    const base = slugify(name);
    const id = `${base && base.length >= 3 ? base : 'skill'}-${randomSuffix()}`;
    return id.slice(0, 64).replace(/-+$/, '');
}

function asArray(v) {
    if (Array.isArray(v)) return v;
    if (v === undefined || v === null || v === '') return [];
    return [v];
}

function str(v) {
    return v === undefined || v === null ? '' : String(v);
}

function issue(level, message, extra = {}) {
    return { level, file: 'skill.yaml', line: 0, message, ...extra };
}

/**
 * 解析并校验清单。
 * @param {string} yamlText skill.yaml 内容
 * @param {object} files 包内全部文件 {path: content}，用于校验引用
 * @returns {{ manifest, fixes: string[], issues: object[], changed: boolean }}
 *   issues.level: error（拒绝） | warning
 *   changed=true 表示做了需要回写 skill.yaml 的自动修复
 */
function parseManifest(yamlText, files = {}) {
    const fixes = [];
    const issues = [];
    let changed = false;
    let raw;
    try {
        raw = yaml.load(yamlText || '', { schema: yaml.JSON_SCHEMA });
    } catch (e) {
        const line = e.mark && typeof e.mark.line === 'number' ? e.mark.line + 1 : 0;
        issues.push(issue('error', `skill.yaml 不是合法的 YAML：${e.reason || e.message}`, { line }));
        return { manifest: null, fixes, issues, changed };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        issues.push(issue('error', 'skill.yaml 内容为空或不是键值结构'));
        return { manifest: null, fixes, issues, changed };
    }

    const fix = (msg) => { fixes.push(msg); changed = true; };
    const m = {};

    // ---- 基本字段 ----
    if (raw.spec_version === undefined) fix('补充了 spec_version: 1');
    else if (Number(raw.spec_version) !== 1) {
        issues.push(issue('error', `spec_version=${raw.spec_version} 不受支持，当前只支持 1`));
    }
    m.spec_version = 1;

    m.name = str(raw.name).trim();
    if (!m.name) {
        m.name = str(raw.id).trim() || '未命名技能';
        fix(`缺少 name，已设为「${m.name}」`);
    }
    if (m.name.length > 40) issues.push(issue('warning', '名称超过 40 个字符，列表中可能显示不全'));

    m.id = str(raw.id).trim();
    if (!m.id) {
        m.id = generateId(m.name);
        fix(`缺少 id，已根据名称生成：${m.id}`);
    } else if (!ID_RE.test(m.id)) {
        const old = m.id;
        m.id = ID_RE.test(slugify(old)) ? slugify(old) : generateId(m.name);
        fix(`id「${old}」不合法（只能用小写字母、数字和连字符，3~64 字符），已改为 ${m.id}`);
    }

    m.version = str(raw.version).trim();
    if (!m.version) { m.version = '1.0.0'; fix('缺少 version，已设为 1.0.0'); }
    else if (!SEMVER_RE.test(m.version)) {
        const parts = m.version.replace(/^v/i, '').split('.').map(n => parseInt(n, 10)).filter(n => Number.isFinite(n));
        const fixed = [parts[0] || 1, parts[1] || 0, parts[2] || 0].join('.');
        fix(`version「${m.version}」不是 MAJOR.MINOR.PATCH 格式，已改为 ${fixed}`);
        m.version = fixed;
    }

    m.mode = str(raw.mode).trim();
    if (!MODES.includes(m.mode)) {
        issues.push(issue('error', `mode 必须是 report 或 check（当前为「${m.mode || '空'}」）`));
    }

    m.description = str(raw.description).trim();
    if (!m.description) issues.push(issue('warning', '缺少 description，建议用一两句话说明这个技能解决什么问题'));
    m.author = str(raw.author).trim();
    m.tags = asArray(raw.tags).map(t => str(t).trim()).filter(Boolean).slice(0, 10);

    // ---- applies_to ----
    const at = raw.applies_to && typeof raw.applies_to === 'object' ? raw.applies_to : null;
    if (!at) fix('缺少 applies_to，已补为 { os: [linux], requires_root: false, commands: [] }');
    m.applies_to = {
        os: at ? asArray(at.os).map(str).filter(Boolean) : ['linux'],
        requires_root: at ? !!at.requires_root : false,
        commands: at ? asArray(at.commands).map(str).filter(Boolean) : []
    };
    if (!m.applies_to.os.length) m.applies_to.os = ['linux'];

    // ---- params ----
    m.params = [];
    const seenKeys = new Set();
    asArray(raw.params).forEach((p, idx) => {
        if (!p || typeof p !== 'object') {
            issues.push(issue('error', `params 第 ${idx + 1} 项不是键值结构`));
            return;
        }
        const key = str(p.key).trim();
        const where = `参数 ${key || '#' + (idx + 1)}`;
        if (!PARAM_KEY_RE.test(key)) {
            issues.push(issue('error', `${where}：key 只能用大写字母、数字和下划线，且以字母开头`));
        } else if (key.startsWith('WX_')) {
            issues.push(issue('error', `${where}：key 不能以 WX_ 开头（平台保留）`));
        } else if (seenKeys.has(key)) {
            issues.push(issue('error', `${where}：key 重复`));
        }
        seenKeys.add(key);

        const type = str(p.type).trim() || 'string';
        if (!p.type) fix(`${where}：缺少 type，已设为 string`);
        if (!PARAM_TYPES.includes(type)) {
            issues.push(issue('error', `${where}：type 必须是 ${PARAM_TYPES.join(' / ')} 之一`));
        }
        const param = {
            key,
            label: str(p.label).trim() || key,
            type,
            required: !!p.required,
            help: str(p.help).trim()
        };
        if (!p.label) fix(`${where}：缺少 label，已使用 key 作为标签`);

        if (p.default !== undefined && p.default !== null) {
            if (typeof p.default !== 'string') fix(`${where}：default 已转为字符串`);
            param.default = typeof p.default === 'boolean' ? (p.default ? 'true' : 'false') : String(p.default);
        } else {
            param.default = '';
        }
        if (type === 'secret' && param.default) {
            param.default = '';
            fix(`${where}：secret 类型不能设置默认值，已移除`);
        }
        if (type === 'int') {
            for (const k of ['min', 'max']) {
                if (p[k] !== undefined && p[k] !== null) {
                    const n = Number(p[k]);
                    if (!Number.isInteger(n)) issues.push(issue('error', `${where}：${k} 必须是整数`));
                    else param[k] = n;
                }
            }
            if (param.default !== '' && !/^-?\d+$/.test(param.default)) {
                issues.push(issue('error', `${where}：默认值「${param.default}」不是整数`));
            }
        }
        if (type === 'bool' && param.default !== '' && !['true', 'false'].includes(param.default)) {
            issues.push(issue('error', `${where}：bool 类型的默认值只能是 true 或 false`));
        }
        if (type === 'enum') {
            param.options = asArray(p.options).map(str).filter(Boolean);
            if (!param.options.length) issues.push(issue('error', `${where}：enum 类型必须提供 options`));
            else if (param.default && !param.options.includes(param.default)) {
                issues.push(issue('error', `${where}：默认值「${param.default}」不在 options 中`));
            }
        }
        if (type === 'string' && p.pattern !== undefined && p.pattern !== null && p.pattern !== '') {
            try {
                // eslint-disable-next-line no-new
                new RegExp(String(p.pattern));
                param.pattern = String(p.pattern);
                if (param.default && !new RegExp(param.pattern).test(param.default)) {
                    issues.push(issue('warning', `${where}：默认值不符合 pattern`));
                }
            } catch (e) {
                issues.push(issue('error', `${where}：pattern 不是合法的正则表达式`));
            }
        }
        m.params.push(param);
    });

    // ---- scripts ----
    const scriptFiles = Object.keys(files).filter(f => f.startsWith('scripts/')).sort();
    let rawScripts = asArray(raw.scripts);
    if (!rawScripts.length && scriptFiles.length) {
        rawScripts = scriptFiles.map(f => ({ file: f }));
        fix(`缺少 scripts，已按文件名顺序加入 ${scriptFiles.length} 个脚本`);
    }
    m.scripts = [];
    const listed = new Set();
    rawScripts.forEach((s, idx) => {
        const entry = typeof s === 'string' ? { file: s } : (s && typeof s === 'object' ? s : {});
        const file = str(entry.file).trim();
        if (!file) { issues.push(issue('error', `scripts 第 ${idx + 1} 项缺少 file`)); return; }
        if (!Object.prototype.hasOwnProperty.call(files, file)) {
            issues.push(issue('error', `scripts 引用的文件 ${file} 不存在`));
        }
        if (listed.has(file)) issues.push(issue('error', `scripts 中 ${file} 重复`));
        listed.add(file);
        let timeout = entry.timeout_sec === undefined ? DEFAULTS.timeout_sec : Number(entry.timeout_sec);
        if (!Number.isFinite(timeout) || timeout <= 0) {
            fix(`${file}：timeout_sec 不合法，已设为 ${DEFAULTS.timeout_sec}`);
            timeout = DEFAULTS.timeout_sec;
        } else if (timeout > DEFAULTS.max_timeout_sec) {
            fix(`${file}：timeout_sec 超过上限 ${DEFAULTS.max_timeout_sec}，已改为 ${DEFAULTS.max_timeout_sec}`);
            timeout = DEFAULTS.max_timeout_sec;
        }
        m.scripts.push({
            file,
            title: str(entry.title).trim() || file.replace(/^scripts\//, ''),
            timeout_sec: Math.round(timeout),
            sudo: !!entry.sudo
        });
    });
    for (const f of scriptFiles) {
        if (!listed.has(f)) issues.push(issue('warning', `${f} 没有列在 scripts 中，不会被执行`));
    }
    if (!m.scripts.length) issues.push(issue('error', 'scripts 为空，至少需要一个采集脚本'));

    // ---- ai ----
    const ai = raw.ai && typeof raw.ai === 'object' ? raw.ai : null;
    if (!ai && files['prompt.md'] !== undefined) fix('缺少 ai，已补为 { prompt: prompt.md }');
    m.ai = {
        prompt: str(ai && ai.prompt).trim() || 'prompt.md',
        max_input_chars: DEFAULTS.max_input_chars,
        multi_host: 'merged',
        merged_max_input_chars: DEFAULTS.merged_max_input_chars,
        send: m.mode === 'check' ? 'abnormal' : 'always',
        redact_ip: 'alias'
    };
    if (ai && !ai.prompt) fix('ai 缺少 prompt，已设为 prompt.md');
    if (!Object.prototype.hasOwnProperty.call(files, m.ai.prompt)) {
        issues.push(issue('error', `ai.prompt 引用的文件 ${m.ai.prompt} 不存在`));
    }
    if (ai) {
        const clampNum = (key, def, limit) => {
            if (ai[key] === undefined) return def;
            const n = Number(ai[key]);
            if (!Number.isFinite(n) || n < 1000) { fix(`ai.${key} 不合法，已设为 ${def}`); return def; }
            if (n > limit) { fix(`ai.${key} 超过上限 ${limit}，已改为 ${limit}`); return limit; }
            return Math.round(n);
        };
        m.ai.max_input_chars = clampNum('max_input_chars', DEFAULTS.max_input_chars, DEFAULTS.max_input_chars_limit);
        m.ai.merged_max_input_chars = clampNum('merged_max_input_chars', DEFAULTS.merged_max_input_chars, DEFAULTS.merged_max_input_chars_limit);
        const pick = (key, allowed) => {
            if (ai[key] === undefined) return;
            const v = str(ai[key]).trim();
            if (allowed.includes(v)) m.ai[key] = v;
            else fix(`ai.${key}「${v}」不合法，已使用默认值 ${m.ai[key]}`);
        };
        pick('multi_host', ['merged', 'per_host']);
        pick('send', ['always', 'abnormal', 'never']);
        pick('redact_ip', ['alias', 'mask', 'keep']);
    }

    // ---- checks ----
    m.checks = [];
    const seenChecks = new Set();
    asArray(raw.checks).forEach((c, idx) => {
        if (!c || typeof c !== 'object') { issues.push(issue('error', `checks 第 ${idx + 1} 项不是键值结构`)); return; }
        const id = str(c.id).trim();
        if (!CHECK_ID_RE.test(id)) {
            issues.push(issue('error', `检查项「${id || '#' + (idx + 1)}」的 id 不合法（小写字母、数字和 ._-，≤ 64 字符）`));
        } else if (seenChecks.has(id)) {
            issues.push(issue('error', `检查项 id「${id}」重复`));
        }
        seenChecks.add(id);
        m.checks.push({
            id,
            name: str(c.name).trim() || id,
            category: str(c.category).trim(),
            unit: str(c.unit).trim()
        });
    });
    if (m.mode === 'check' && !m.checks.length) {
        issues.push(issue('error', '检查模式必须在 checks 中声明检查项'));
    }
    if (m.mode === 'report' && m.checks.length) {
        issues.push(issue('warning', '报告模式不使用 checks，将被忽略'));
    }

    return { manifest: m, fixes, issues, changed };
}

/** 把规范化后的清单输出为 YAML（自动修复后回写 skill.yaml 时使用；原有注释会丢失） */
function dumpManifest(m) {
    const out = {
        spec_version: 1,
        id: m.id,
        name: m.name,
        version: m.version,
        mode: m.mode,
        description: m.description || undefined,
        author: m.author || undefined,
        tags: m.tags && m.tags.length ? m.tags : undefined,
        applies_to: m.applies_to,
        params: m.params && m.params.length ? m.params.map(p => {
            const o = { key: p.key, label: p.label, type: p.type };
            if (p.type !== 'secret' && p.default !== '') o.default = p.default;
            if (p.required) o.required = true;
            if (p.min !== undefined) o.min = p.min;
            if (p.max !== undefined) o.max = p.max;
            if (p.pattern) o.pattern = p.pattern;
            if (p.options) o.options = p.options;
            if (p.help) o.help = p.help;
            return o;
        }) : undefined,
        scripts: m.scripts.map(s => {
            const o = { file: s.file, title: s.title, timeout_sec: s.timeout_sec };
            if (s.sudo) o.sudo = true;
            return o;
        }),
        ai: m.ai,
        checks: m.mode === 'check' ? m.checks.map(c => {
            const o = { id: c.id, name: c.name };
            if (c.category) o.category = c.category;
            if (c.unit) o.unit = c.unit;
            return o;
        }) : undefined
    };
    Object.keys(out).forEach(k => out[k] === undefined && delete out[k]);
    return yaml.dump(out, { lineWidth: 120, noRefs: true, quotingType: '"' });
}

/** 语义化版本比较：a>b 返回 1，相等 0，a<b 返回 -1 */
function compareVersion(a, b) {
    const pa = String(a || '0.0.0').split('.').map(n => parseInt(n, 10) || 0);
    const pb = String(b || '0.0.0').split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
        if ((pa[i] || 0) > (pb[i] || 0)) return 1;
        if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    }
    return 0;
}

/** 升级版本号：level = patch | minor | major */
function bumpVersion(v, level = 'patch') {
    const p = String(v || '1.0.0').split('.').map(n => parseInt(n, 10) || 0);
    while (p.length < 3) p.push(0);
    if (level === 'major') return `${p[0] + 1}.0.0`;
    if (level === 'minor') return `${p[0]}.${p[1] + 1}.0`;
    return `${p[0]}.${p[1]}.${p[2] + 1}`;
}

/**
 * 按清单校验一组参数值，返回 { values, errors }。
 * values 为注入脚本用的字符串值（未填写且无默认值时为空字符串）。
 */
function validateParamValues(manifest, input = {}) {
    const values = {};
    const errors = [];
    for (const p of manifest.params || []) {
        let v = input[p.key];
        if (v === undefined || v === null) v = p.type === 'secret' ? '' : p.default;
        v = typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v);
        if (/[\n\r\0]/.test(v)) { errors.push(`${p.label}：不能包含换行或空字符`); continue; }
        if (v === '') {
            if (p.required) errors.push(`${p.label}：必填`);
            values[p.key] = '';
            continue;
        }
        if (p.type === 'int') {
            if (!/^-?\d+$/.test(v)) { errors.push(`${p.label}：必须是整数`); continue; }
            const n = parseInt(v, 10);
            if (p.min !== undefined && n < p.min) { errors.push(`${p.label}：不能小于 ${p.min}`); continue; }
            if (p.max !== undefined && n > p.max) { errors.push(`${p.label}：不能大于 ${p.max}`); continue; }
        } else if (p.type === 'bool') {
            if (!['true', 'false'].includes(v)) { errors.push(`${p.label}：只能是 true 或 false`); continue; }
        } else if (p.type === 'enum') {
            if (!(p.options || []).includes(v)) { errors.push(`${p.label}：取值必须是 ${(p.options || []).join(' / ')} 之一`); continue; }
        } else if (p.type === 'string' && p.pattern) {
            try {
                if (!new RegExp(p.pattern).test(v)) { errors.push(`${p.label}：格式不正确`); continue; }
            } catch (e) { /* pattern 已在清单校验中检查 */ }
        }
        if (v.length > 4096) { errors.push(`${p.label}：长度不能超过 4096`); continue; }
        values[p.key] = v;
    }
    return { values, errors };
}

module.exports = {
    parseManifest,
    dumpManifest,
    compareVersion,
    bumpVersion,
    validateParamValues,
    generateId,
    DEFAULTS,
    PARAM_KEY_RE,
    CHECK_ID_RE
};
