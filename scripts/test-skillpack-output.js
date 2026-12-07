// 技能包输出解析、脱敏、截断、提示词组装用例（由 test-skillpack.js 调用）
const out = require('../src/main/skillpack/output');
const { parseManifest } = require('../src/main/skillpack/manifest');
const { buildReportMessages, buildCheckMessages, fillPlaceholders } = require('../src/main/skillpack/prompts');

module.exports = async function ({ test, assert }) {
    test('输出：分段、标记计数、EXPORT 不进入正文', () => {
        const r = out.parseScriptOutput([
            'preamble',
            '=== 磁盘 ===',
            '[WARN] 根分区 88%',
            '##EXPORT key=TARGET_PID value=123',
            '=== 内存 ===',
            '[CRIT] 可用内存 2%',
            '[SKIPPED] 无权限',
            ''
        ].join('\n'));
        assert.deepStrictEqual(r.sections.map(s => s.title), ['', '磁盘', '内存']);
        assert.strictEqual(r.sections[1].warn, true);
        assert.strictEqual(r.sections[2].crit, true);
        assert.strictEqual(r.markers.WARN, 1);
        assert.strictEqual(r.markers.SKIPPED, 1);
        assert.deepStrictEqual(r.exports, { TARGET_PID: '123' });
        assert.ok(!/##EXPORT/.test(r.text));
    });

    test('输出：##CHECK 解析与转义', () => {
        const r = out.parseScriptOutput([
            '##CHECK id=disk.root status=warn value=88 unit=% threshold=85 detail="/ 已使用 \\"88%\\""',
            '##CHECK id=bad status=error',
            '##CHECK status=ok',
            '##FACT key=mysql.version value=8.0.36'
        ].join('\n'));
        assert.strictEqual(r.checks[0].detail, '/ 已使用 "88%"');
        assert.strictEqual(r.checks[0].value, '88');
        assert.strictEqual(r.checks[1].status, 'unknown');
        assert.strictEqual(r.parseErrors.length, 2);
        assert.deepStrictEqual(r.facts, [{ key: 'mysql.version', value: '8.0.36' }]);
    });

    test('检查项汇总：未上报、重复、未声明', () => {
        const { manifest } = parseManifest('id: abc\nname: a\nmode: check\nscripts: [scripts/1.sh]\nchecks:\n  - { id: a, name: A }\n  - { id: b, name: B }\n', { 'scripts/1.sh': '', 'prompt.md': '' });
        const sr = [{ file: 'scripts/1.sh', parsed: out.parseScriptOutput('##CHECK id=a status=fail\n##CHECK id=a status=ok\n##CHECK id=z status=warn') }];
        const r = out.collectHostChecks(manifest, sr);
        assert.strictEqual(r.status, 'fail');
        assert.strictEqual(r.checks.find(c => c.id === 'b').detail, '未上报');
        assert.ok(r.checks.find(c => c.id === 'z').undeclared);
        assert.strictEqual(r.problems.length, 3, r.problems.join(';'));
    });

    test('同一份输出重复解析结果一致', () => {
        const text = '##CHECK id=a status=ok value=1\n=== x ===\n[WARN] y';
        assert.deepStrictEqual(out.parseScriptOutput(text), out.parseScriptOutput(text));
    });

    test('脱敏：口令原文替换', () => {
        assert.strictEqual(out.redactSecrets('pwd is s3cret! and s3cret!', ['s3cret!', 'ab']), 'pwd is *** and ***');
    });

    test('脱敏：IP 别名一致、可还原，私钥与键值脱敏', () => {
        const map = new out.IpAliasMap();
        const t = out.redactForAi('from 10.1.2.3 to 10.1.2.4, again 10.1.2.3; local 127.0.0.1 ver 1.8.0.292 password=abc Bearer xyz.abc', { mode: 'alias', aliasMap: map });
        assert.ok(/from IP_1 to IP_2, again IP_1/.test(t), t);
        assert.ok(/127\.0\.0\.1/.test(t));
        assert.ok(/1\.8\.0\.292/.test(t));
        assert.ok(/password=\[REDACTED\]/.test(t));
        assert.ok(/Bearer \[REDACTED\]/.test(t));
        assert.ok(!/10\.1\.2/.test(t));
        const restored = new out.IpAliasMap(map.toJSON()).restore('连接集中在 IP_1，其次 IP_2，IP_10 未知');
        assert.strictEqual(restored, '连接集中在 10.1.2.3，其次 10.1.2.4，IP_10 未知');
        assert.ok(/\[IP\]/.test(out.redactForAi('8.8.8.8', { mode: 'mask' })));
    });

    test('截断：60KB 输出、30KB 预算，CRIT 段与 ##CHECK 行完整保留', () => {
        const filler = 'x'.repeat(200) + '\n';
        const sections = [];
        for (let i = 0; i < 25; i++) sections.push({ title: `普通段 ${i}`, text: filler.repeat(12), crit: false, warn: false });
        sections.splice(20, 0, { title: '关键段', text: '[CRIT] 发现 OOM\n' + filler.repeat(10), crit: true, warn: false });
        sections.push({ title: '检查', text: '##CHECK id=a status=fail value=1\n##CHECK id=b status=ok', crit: true, warn: false });
        const total = sections.reduce((n, s) => n + s.text.length, 0);
        assert.ok(total > 60000, String(total));
        const r = out.fitSections(sections, 30000);
        assert.ok(r.truncated);
        assert.ok(r.text.length <= 30000, String(r.text.length));
        assert.ok(r.text.includes('[CRIT] 发现 OOM\n' + filler.repeat(10).trimEnd()), '关键段被截断');
        assert.ok(r.text.includes('##CHECK id=a status=fail value=1') && r.text.includes('##CHECK id=b status=ok'));
        assert.ok(/=== 普通段 24 ===\n\[已截断/.test(r.text));
    });

    test('合并分析：相同段落只出现一次', () => {
        const same = { title: '内核参数', text: 'net.core.somaxconn = 4096\n'.repeat(10), crit: false, warn: false };
        const hosts = ['a', 'b', 'c'].map(n => ({ name: n, sections: [same, { title: '负载', text: `load ${n}`, crit: false, warn: false }] }));
        const { shared, perHost } = out.dedupeSections(hosts);
        assert.strictEqual(shared.length, 1);
        assert.deepStrictEqual(shared[0].hosts, ['a', 'b', 'c']);
        assert.ok(perHost.every(h => h.sections[0].text === '（与共同段落 #1 相同）'));
    });

    test('严重级别提取：逐台与主机概况表', () => {
        assert.strictEqual(out.extractSeverity('## 结论摘要\n**严重级别：警告**\n内存偏高'), 'warning');
        assert.strictEqual(out.extractSeverity('## 结论摘要\n整体正常'), 'normal');
        assert.strictEqual(out.extractSeverity('随便写'), 'unknown');
        const report = '## 主机概况\n| 主机 | 严重级别 | 主要问题 |\n|---|---|---|\n| web-01 | **严重** | OOM |\n| web-02 | 正常 | 无 |\n| `web-03` | 警告 | 负载 |';
        assert.deepStrictEqual(out.extractHostSeverities(report, ['web-01', 'web-02', 'web-03', 'web-04']), { 'web-01': 'critical', 'web-02': 'normal', 'web-03': 'warning' });
    });

    test('检查模式 AI 解读清洗', () => {
        const d = out.normalizeCheckAnalysis(out.parseJsonLoose('```json\n{"summary":"s","hosts":[{"host":"a","priority":"x","analysis":"y","recommendations":["r"]}],"common_issues":[]}\n```'), ['a']);
        assert.strictEqual(d.hosts[0].priority, 'medium');
        assert.ok(d.hosts[0].known);
    });

    test('提示词：占位符替换，口令不出现', () => {
        const { manifest } = parseManifest('id: abc\nname: 演示\nmode: report\nscripts: [scripts/1.sh]\nparams:\n  - { key: KW, label: 关键字, type: string }\n  - { key: PW, label: 口令, type: secret }\n', { 'scripts/1.sh': '', 'prompt.md': '' });
        const t = fillPlaceholders('关键字 {{param.KW}} 口令 {{param.PW}} 主机 {{host.name}} / {{host.names}} 范围 {{analysis.scope}}', { manifest, params: { KW: 'order', PW: 'topsecret' }, hostNames: ['h1', 'h2'], scope: 'merged' });
        assert.strictEqual(t, '关键字 order 口令 *** 主机 多台主机 / h1、h2 范围 merged');
        const msgs = buildReportMessages({ manifest, promptMd: '领域 {{param.PW}}', params: { KW: 'order', PW: 'topsecret' }, scope: 'merged', hosts: [{ name: 'h1', env: { os: 'Rocky 9', is_root: true }, text: 'x' }, { name: 'h2', failed: '连接超时' }], shared: [] });
        const all = msgs.map(m => m.content).join('\n');
        assert.ok(!all.includes('topsecret'));
        assert.ok(all.includes('| 主机 | 严重级别 | 主要问题 |'));
        assert.ok(all.includes('采集失败：连接超时'));
        const cm = buildCheckMessages({ manifest, promptMd: 'p', params: {}, groups: [{ names: ['h1', 'h2'], env: {}, abnormal: [{ id: 'a', name: 'A', status: 'fail', value: '95', unit: '%', threshold: '90', detail: 'd' }], text: '' }] });
        assert.ok(cm[1].content.includes('[fail] A（a）：值 95 %，阈值 90，d'));
    });
};
