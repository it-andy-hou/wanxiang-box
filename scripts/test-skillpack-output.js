// 输出分段、脱敏、IP 别名、按段优先级截断、多机去重与报告解析测试
const assert = require('assert');
const out = require('../src/main/skillpack/output');
const { buildReportMessages } = require('../src/main/skillpack/prompts');
const { analyzeReport } = require('../src/main/skillpack/analysis');

let passed = 0;
async function test(name, fn) {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
}

(async () => {
    await test('按 === 标题 === 分段并统计 CRIT/WARN/ERROR 标记', () => {
        const parsed = out.parseScriptOutput('=== 磁盘 ===\n[WARN] /data 88%\n=== 内存 ===\n[CRIT] 可用 3%\n[SKIPPED] 无权限\n');
        assert.strictEqual(parsed.sections.length, 2);
        assert.strictEqual(parsed.sections[0].warn, true);
        assert.strictEqual(parsed.sections[1].crit, true);
        assert.strictEqual(parsed.markers.WARN, 1);
        assert.strictEqual(parsed.markers.CRIT, 1);
        assert.strictEqual(parsed.markers.SKIPPED, 1);
    });

    await test('无分段标题的普通脚本输出也能完整保留', () => {
        const parsed = out.parseScriptOutput('hello\nworld\n');
        assert.strictEqual(parsed.sections.length, 1);
        assert.strictEqual(parsed.sections[0].text, 'hello\nworld');
    });

    await test('IP 别名映射与还原 + 敏感凭据脱敏', () => {
        const map = new out.IpAliasMap();
        const raw = 'conn 10.0.1.5 -> 10.0.1.8 and 10.0.1.5 password=abc12345 Bearer eyJxyz 127.0.0.1';
        const redacted = out.redactForAi(raw, { mode: 'alias', aliasMap: map });
        assert.ok(redacted.includes('IP_1 -> IP_2 and IP_1'));
        assert.ok(redacted.includes('127.0.0.1'));
        assert.ok(!redacted.includes('abc12345'));
        assert.ok(!redacted.includes('eyJxyz'));
        const restored = map.restore('异常流量来自 IP_1 到 IP_2');
        assert.strictEqual(restored, '异常流量来自 10.0.1.5 到 10.0.1.8');
    });

    await test('超预算时优先保留 CRIT 和 WARN 段落', () => {
        const sections = [
            { title: '普通段', text: 'A'.repeat(2000), crit: false, warn: false },
            { title: '警告段', text: '[WARN] load high', crit: false, warn: true },
            { title: '严重段', text: '[CRIT] OOM killed', crit: true, warn: false }
        ];
        const fit = out.fitSections(sections, 400);
        assert.strictEqual(fit.truncated, true);
        assert.ok(fit.text.includes('OOM killed'));
        assert.ok(fit.text.includes('load high'));
        assert.ok(fit.dropped.includes('普通段'));
    });

    await test('多机合并去重 + 补充说明注入 + IP 还原', async () => {
        const sharedText = 'X'.repeat(120);
        const aliasMap = new out.IpAliasMap();
        let capturedUserMsg = '';
        const aiService = {
            async chat(messages) {
                capturedUserMsg = messages[1].content;
                return {
                    content: '## 结论摘要\n**严重级别：警告**\n节点存在异常，源 IP_1 连接过多。\n## 主机概况\n| 主机 | 严重级别 | 主要问题 |\n|---|---|---|\n| web-1 | 警告 | 连接多 |\n| web-2 | 正常 | 无 |\n',
                    usage: { total: 200 }
                };
            }
        };
        const res = await analyzeReport({
            aiService,
            skill: { name: '网络排查', description: '排查连接', prompt: '关注 CLOSE-WAIT' },
            note: '重点看刚才发版的 order 服务',
            scope: 'merged',
            aliasMap,
            hostResults: [
                { host_id: '1', host_name: 'web-1', env: { os: 'Ubuntu', is_root: true }, script: { exit_code: 0, stdout: `=== 相同段 ===\n${sharedText}\n=== 差异 ===\nfrom 10.2.3.4\n`, stderr: '' } },
                { host_id: '2', host_name: 'web-2', env: { os: 'Ubuntu', is_root: true }, script: { exit_code: 0, stdout: `=== 相同段 ===\n${sharedText}\n=== 差异 ===\nok\n`, stderr: '' } }
            ]
        });
        assert.strictEqual(res.length, 1);
        assert.ok(capturedUserMsg.includes('重点看刚才发版的 order 服务'));
        assert.ok(capturedUserMsg.includes('共同段落 #1'));
        assert.ok(res[0].content.includes('10.2.3.4'));
        assert.strictEqual(res[0].severity, 'warning');
        assert.strictEqual(res[0].severities['web-1'], 'warning');
        assert.strictEqual(res[0].severities['web-2'], 'normal');
    });

    await test('buildReportMessages 缺失提示词时使用默认提示词', () => {
        const msgs = buildReportMessages({
            skill: { name: '空提示词技能', prompt: '' },
            note: '测试背景',
            scope: 'per_host',
            hosts: [{ name: 'h1', env: { os: 'Linux', is_root: false, user: 'ops' }, text: 'ok' }]
        });
        assert.strictEqual(msgs.length, 2);
        assert.ok(msgs[0].content.includes('只读核查命令'));
        assert.ok(msgs[1].content.includes('测试背景'));
    });

    console.log(`\n全部通过：${passed} 项`);
})().catch(e => { console.error(e); process.exit(1); });
