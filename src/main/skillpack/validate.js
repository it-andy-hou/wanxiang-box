// 技能包校验总入口：格式自动修复 → 清单校验 → 脚本检查 → 一致性检查（需求文档 5.11.2）。
// 软件内生成、保存为技能、编辑保存、导入共用这一套校验。

const { parseBundle, serializeBundle, normalizeText } = require('./bundle');
const { parseManifest, dumpManifest } = require('./manifest');
const { lintScript, lintConsistency, bashSyntaxCheck } = require('./lint');

/**
 * 校验一组文件。
 * @param {object} inputFiles {path: content}
 * @param {object} opts { syntaxCheck: boolean }
 * @returns {{
 *   ok: boolean,            // 没有拒绝级问题（error / risk_high）
 *   needsRiskAck: boolean,  // 有中危项，入库前需要用户确认
 *   manifest, files, fixes: string[], issues: object[],
 *   summary: { errors, risk_high, risk_medium, warnings }
 * }}
 */
function validateFiles(inputFiles, opts = {}) {
    const fixes = [];
    const issues = [];
    const files = {};
    for (const [p, c] of Object.entries(inputFiles || {})) {
        const n = normalizeText(c);
        n.fixes.forEach(f => fixes.push(`${p}：${f}`));
        files[p] = n.text.endsWith('\n') || !n.text ? n.text : n.text + '\n';
    }

    // 脚本补 shebang
    for (const p of Object.keys(files)) {
        if (!p.startsWith('scripts/')) continue;
        if (!/^#!/.test(files[p])) {
            files[p] = '#!/usr/bin/env bash\n' + files[p];
            fixes.push(`${p}：补充了 #!/usr/bin/env bash`);
        } else if (!/^#!\s*(\/usr\/bin\/env\s+bash|\/bin\/bash|\/usr\/bin\/bash)\b/.test(files[p])) {
            issues.push({ level: 'warning', file: p, line: 1, rule: 'ST-SHEBANG', message: '首行应为 #!/usr/bin/env bash 或 #!/bin/bash，平台始终用 bash 执行' });
        }
    }

    const { manifest, fixes: mfixes, issues: missues, changed } = parseManifest(files['skill.yaml'], files);
    mfixes.forEach(f => fixes.push(`skill.yaml：${f}`));
    issues.push(...missues);
    if (manifest && changed) {
        files['skill.yaml'] = dumpManifest(manifest);
    }

    const scriptList = manifest ? manifest.scripts.map(s => s.file) : Object.keys(files).filter(p => p.startsWith('scripts/'));
    for (const p of scriptList) {
        if (files[p] === undefined) continue;
        issues.push(...lintScript(p, files[p]));
        if (opts.syntaxCheck !== false) {
            const syn = bashSyntaxCheck(p, files[p]);
            if (syn) issues.push(...syn);
        }
    }
    issues.push(...lintConsistency(manifest, files));

    const summary = { errors: 0, risk_high: 0, risk_medium: 0, warnings: 0 };
    for (const i of issues) {
        if (i.level === 'error') summary.errors++;
        else if (i.level === 'risk_high') summary.risk_high++;
        else if (i.level === 'risk_medium') summary.risk_medium++;
        else summary.warnings++;
    }
    return {
        ok: !!manifest && summary.errors === 0 && summary.risk_high === 0,
        needsRiskAck: summary.risk_medium > 0,
        manifest,
        files,
        fixes,
        issues,
        summary
    };
}

/** 校验单文件文本（导入、生成结果） */
function validateBundleText(text, opts = {}) {
    const parsed = parseBundle(text);
    if (!parsed.ok && !Object.keys(parsed.files).length) {
        return {
            ok: false,
            needsRiskAck: false,
            manifest: null,
            files: {},
            fixes: parsed.fixes,
            issues: parsed.errors.map(e => ({ level: 'error', file: e.file, line: 0, rule: 'BUNDLE', message: e.message })),
            summary: { errors: parsed.errors.length, risk_high: 0, risk_medium: 0, warnings: 0 },
            truncated: !parsed.ended
        };
    }
    const r = validateFiles(parsed.files, opts);
    r.fixes = [...parsed.fixes, ...r.fixes];
    const bundleIssues = parsed.errors.map(e => ({ level: 'error', file: e.file, line: 0, rule: 'BUNDLE', message: e.message }));
    r.issues = [...bundleIssues, ...r.issues];
    r.summary.errors += bundleIssues.length;
    r.ok = r.ok && bundleIssues.length === 0;
    r.truncated = parsed.ended === false;
    return r;
}

/** 中危项的稳定标识，用于记录用户已确认的项（脚本内容变化后需重新确认） */
function riskKey(issue, files) {
    const line = String((files[issue.file] || '').split('\n')[issue.line - 1] || '').trim();
    return `${issue.file}|${issue.rule}|${line}`;
}

/** 按文件格式化问题列表（复制给 AI 修复时使用） */
function formatIssuesForAi(issues, prefix = '导入校验') {
    return issues
        .filter(i => i.level !== 'info')
        .map(i => {
            const where = i.file ? `${i.file}${i.line ? ` 第 ${i.line} 行` : ''}` : '技能包';
            const lvl = { error: '错误', risk_high: '高危', risk_medium: '中危', warning: '警告' }[i.level] || i.level;
            return `- [${prefix}·${lvl}] ${where}：${i.message}${i.snippet ? `（${i.snippet}）` : ''}`;
        })
        .join('\n');
}

module.exports = { validateFiles, validateBundleText, riskKey, formatIssuesForAi, serializeBundle };
