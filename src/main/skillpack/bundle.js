// 技能包单文件格式（.wxskill）的解析与序列化，见 docs/skill-pack/技能包格式规范.md 第 2 节。
// 纯函数，不依赖 Electron，可在 node 下直接测试。

const HEADER_RE = /^<<<WXSKILL spec=(\d+)>>>$/;
const FILE_RE = /^<<<FILE (.+)>>>$/;
const END_RE = /^<<<END WXSKILL>>>$/;

const MAX_SCRIPT_BYTES = 200 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;
const SUPPORTED_SPEC = 1;

const ALLOWED_PATH_RES = [
    /^skill\.yaml$/,
    /^prompt\.md$/,
    /^README\.md$/,
    /^scripts\/[a-z0-9_.-]+\.sh$/,
    /^examples\/[a-z0-9_.-]+\.txt$/
];

function isAllowedPath(p) {
    return ALLOWED_PATH_RES.some(re => re.test(p));
}

function byteLength(s) {
    return Buffer.byteLength(String(s || ''), 'utf8');
}

/**
 * 归一化文本：去 BOM、CRLF→LF、去掉每行行尾空白。返回 { text, fixes }。
 * 行尾空白在聊天界面复制时常被加上，会让 heredoc 结束标记失效，因此统一去掉。
 */
function normalizeText(raw) {
    const fixes = [];
    let text = String(raw == null ? '' : raw);
    if (text.charCodeAt(0) === 0xFEFF) {
        text = text.slice(1);
        fixes.push('去掉了文件开头的 BOM');
    }
    if (/\r/.test(text)) {
        text = text.replace(/\r\n?/g, '\n');
        fixes.push('CRLF 换行已转为 LF');
    }
    const lines = text.split('\n');
    let trimmed = 0;
    for (let i = 0; i < lines.length; i++) {
        const t = lines[i].replace(/[ \t]+$/, '');
        if (t !== lines[i]) { lines[i] = t; trimmed++; }
    }
    if (trimmed > 0) fixes.push(`去掉了 ${trimmed} 行的行尾空白`);
    return { text: lines.join('\n'), fixes };
}

/** 去掉文件内容首尾的 ``` 围栏（AI 有时会给每个文件单独包代码块） */
function stripFence(lines) {
    let start = 0;
    let end = lines.length;
    while (start < end && lines[start].trim() === '') start++;
    while (end > start && lines[end - 1].trim() === '') end--;
    if (end - start >= 2 && /^```/.test(lines[start].trim()) && lines[end - 1].trim() === '```') {
        return { lines: lines.slice(start + 1, end - 1), stripped: true };
    }
    return { lines, stripped: false };
}

/**
 * 解析单文件技能包文本。
 * 返回 { ok, spec, files: {path: content}, fixes: [string], errors: [{file, message}] }
 * errors 非空时 ok=false。标记之外的内容（AI 的说明文字、外层围栏）忽略。
 */
function parseBundle(raw) {
    const errors = [];
    const { text, fixes } = normalizeText(raw);
    const lines = text.split('\n');

    let headerIdx = -1;
    let spec = null;
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(HEADER_RE);
        if (m) { headerIdx = i; spec = Number(m[1]); break; }
    }
    if (headerIdx < 0) {
        errors.push({ file: '', message: '没有找到技能包开始标记 <<<WXSKILL spec=1>>>' });
        return { ok: false, spec: null, files: {}, fixes, errors };
    }
    if (spec !== SUPPORTED_SPEC) {
        errors.push({ file: '', message: `不支持的规范版本 spec=${spec}，当前软件支持 spec=${SUPPORTED_SPEC}` });
        return { ok: false, spec, files: {}, fixes, errors };
    }

    const files = {};
    const order = [];
    let current = null;
    let buf = [];
    let ended = false;

    const flush = () => {
        if (current === null) return;
        const { lines: body, stripped } = stripFence(buf);
        if (stripped) fixes.push(`${current}：去掉了文件内容外层的代码块围栏`);
        let content = body.join('\n');
        if (content && !content.endsWith('\n')) content += '\n';
        if (Object.prototype.hasOwnProperty.call(files, current)) {
            errors.push({ file: current, message: '文件重复出现' });
        } else {
            files[current] = content;
            order.push(current);
        }
        current = null;
        buf = [];
    };

    for (let i = headerIdx + 1; i < lines.length; i++) {
        const line = lines[i];
        if (END_RE.test(line)) { flush(); ended = true; break; }
        const fm = line.match(FILE_RE);
        if (fm) {
            flush();
            const p = fm[1].trim();
            if (!isAllowedPath(p)) {
                errors.push({ file: p, message: '不允许的文件路径（只允许 skill.yaml、prompt.md、README.md、scripts/*.sh、examples/*.txt，文件名只能用小写字母、数字和 _-.）' });
                current = '\u0000ignored';
                continue;
            }
            current = p;
            continue;
        }
        if (current !== null) buf.push(line);
    }
    if (!ended) {
        flush();
        errors.push({ file: '', message: '没有找到结束标记 <<<END WXSKILL>>>，内容可能不完整（模型输出被截断）' });
    }
    delete files['\u0000ignored'];

    if (!files['skill.yaml']) errors.push({ file: 'skill.yaml', message: '缺少必需文件 skill.yaml' });
    if (!files['prompt.md']) errors.push({ file: 'prompt.md', message: '缺少必需文件 prompt.md' });
    if (!Object.keys(files).some(p => p.startsWith('scripts/'))) {
        errors.push({ file: 'scripts/', message: '至少需要一个采集脚本 scripts/*.sh' });
    }

    let total = 0;
    for (const [p, c] of Object.entries(files)) {
        const n = byteLength(c);
        total += n;
        if (p.startsWith('scripts/') && n > MAX_SCRIPT_BYTES) {
            errors.push({ file: p, message: `脚本超过 ${MAX_SCRIPT_BYTES / 1024} KB` });
        }
    }
    if (total > MAX_TOTAL_BYTES) errors.push({ file: '', message: '技能包总大小超过 1 MB' });

    return { ok: errors.length === 0, spec, files, order, fixes, errors, ended };
}

/** 序列化为单文件文本。文件顺序：skill.yaml、scripts（按名称）、prompt.md、README.md、examples */
function serializeBundle(files) {
    const rank = p => p === 'skill.yaml' ? 0 : p.startsWith('scripts/') ? 1 : p === 'prompt.md' ? 2 : p === 'README.md' ? 3 : 4;
    const paths = Object.keys(files).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const out = [`<<<WXSKILL spec=${SUPPORTED_SPEC}>>>`];
    for (const p of paths) {
        out.push(`<<<FILE ${p}>>>`);
        let c = String(files[p] || '');
        if (c.endsWith('\n')) c = c.slice(0, -1);
        out.push(c);
    }
    out.push('<<<END WXSKILL>>>');
    return out.join('\n') + '\n';
}

module.exports = {
    parseBundle,
    serializeBundle,
    normalizeText,
    isAllowedPath,
    SUPPORTED_SPEC,
    MAX_SCRIPT_BYTES,
    MAX_TOTAL_BYTES
};
