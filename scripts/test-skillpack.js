// 极简技能格式（format.js）、只读安全扫描（lint.js）与内置技能回归测试
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const fmt = require('../src/main/skillpack/format');
const { lintScript, bashSyntaxCheck } = require('../src/main/skillpack/lint');

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
}

console.log('1. Markdown 序列化与解析 / 兼容旧格式');
test('序列化后再解析保持核心字段一致', () => {
    const src = {
        id: 'nginx-502',
        name: 'Nginx 502 排查',
        description: '定位 upstream 超时与错误日志',
        tags: ['故障排查', 'Nginx'],
        script: '#!/usr/bin/env bash\necho "=== 错误日志 ==="\ntail -n 50 /var/log/nginx/error.log\n',
        prompt: '重点看 upstream timed out 和 connection refused。',
        timeout_sec: 90,
        sudo: true
    };
    const md = fmt.serializeSkillMd(src);
    const parsed = fmt.parseSkillText(md);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.skill.id, 'nginx-502');
    assert.strictEqual(parsed.skill.name, 'Nginx 502 排查');
    assert.strictEqual(parsed.skill.description, '定位 upstream 超时与错误日志');
    assert.deepStrictEqual(parsed.skill.tags, ['故障排查', 'Nginx']);
    assert.strictEqual(parsed.skill.timeout_sec, 90);
    assert.strictEqual(parsed.skill.sudo, true);
    assert.ok(parsed.skill.script.includes('tail -n 50'));
    assert.ok(parsed.skill.prompt.includes('upstream timed out'));
});

test('兼容解析旧版 <<<WXSKILL spec=1>>> 文本并合并多脚本', () => {
    const legacy = `<<<WXSKILL spec=1>>>
<<<FILE skill.yaml>>>
spec_version: 1
id: legacy-demo
name: 旧版多脚本技能
mode: report
description: 测试迁移
tags: [Linux]
scripts:
  - file: scripts/01.sh
    title: 第一步
    timeout_sec: 30
  - file: scripts/02.sh
    title: 第二步
    timeout_sec: 45
ai:
  prompt: prompt.md
<<<FILE scripts/01.sh>>>
#!/usr/bin/env bash
echo "step 1"
exit 0
<<<FILE scripts/02.sh>>>
#!/usr/bin/env bash
echo "step 2"
<<<FILE prompt.md>>>
分析两步输出
<<<END WXSKILL>>>`;
    const parsed = fmt.parseSkillText(legacy);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.legacy, true);
    assert.strictEqual(parsed.skill.id, 'legacy-demo');
    assert.strictEqual(parsed.skill.name, '旧版多脚本技能');
    assert.strictEqual(parsed.skill.timeout_sec, 75);
    assert.ok(parsed.skill.script.includes('echo "step 1"'));
    assert.ok(parsed.skill.script.includes('echo "step 2"'));
    assert.ok(!parsed.skill.script.includes('exit 0\n\n# ----'));
    assert.strictEqual(parsed.skill.prompt, '分析两步输出');
});

test('支持直接粘贴纯 Shell 脚本导入', () => {
    const parsed = fmt.parseSkillText('#!/usr/bin/env bash\ndf -h\nfree -m\n');
    assert.strictEqual(parsed.ok, true);
    assert.ok(parsed.skill.script.includes('df -h'));
});

console.log('2. 只读安全扫描与语法检查');
test('拦截高危写操作（rm/systemctl restart/写非临时文件）', () => {
    const bad = fmt.validateSkill({
        name: '危险脚本',
        script: '#!/usr/bin/env bash\nrm -rf /var/log/app\nsystemctl restart nginx\necho x > /etc/hosts\n'
    });
    assert.strictEqual(bad.ok, false);
    assert.ok(bad.summary.risk_high >= 3);
});

test('允许 mktemp 临时目录读写清理，允许只读命令', () => {
    const ok = fmt.validateSkill({
        name: '安全采集',
        script: '#!/usr/bin/env bash\nTMP_DIR=$(mktemp -d)\ntrap \'rm -rf "$TMP_DIR"\' EXIT\nps -ef > "$TMP_DIR/p.txt"\ncat "$TMP_DIR/p.txt"\n',
        prompt: '分析进程列表'
    });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.summary.risk_high, 0);
});

test('识别中危命令（strace/jmap）需要确认', () => {
    const med = fmt.validateSkill({
        name: '含中危命令',
        script: '#!/usr/bin/env bash\nstrace -p 1234\n',
        prompt: '分析系统调用'
    });
    assert.strictEqual(med.ok, true);
    assert.strictEqual(med.needsRiskAck, true);
    assert.strictEqual(med.riskKeys.length, 1);
});

test('bash -n 语法检查能够捕获语法错误', () => {
    const issues = bashSyntaxCheck('script.sh', '#!/usr/bin/env bash\nif [ 1 -eq 1 ]; then\n  echo hi\n');
    if (issues !== null) {
        assert.ok(issues.length > 0);
    }
});

console.log('3. 所有内置技能 .md 均通过严格校验与 bash -n 语法检查');
const builtinDir = path.join(__dirname, '..', 'src', 'main', 'skillpack', 'builtin');
const builtinFiles = fs.readdirSync(builtinDir).filter(f => f.endsWith('.md')).sort();
assert.ok(builtinFiles.length >= 3, '至少应有 3 个内置 .md 技能');
for (const f of builtinFiles) {
    test(`内置技能 ${f}`, () => {
        const raw = fs.readFileSync(path.join(builtinDir, f), 'utf8');
        const parsed = fmt.parseSkillText(raw);
        assert.strictEqual(parsed.ok, true, `${f} 解析失败`);
        const v = fmt.validateSkill(parsed.skill, { syntaxCheck: true });
        assert.strictEqual(v.ok, true, `${f} 校验失败: ${JSON.stringify(v.issues)}`);
        assert.strictEqual(v.summary.risk_high, 0, `${f} 不应有高危项`);
        assert.strictEqual(v.summary.risk_medium, 0, `${f} 不应有中危项`);
        assert.ok(v.skill.prompt.length > 50, `${f} 提示词不应为空`);
        const synErrors = v.issues.filter(i => i.rule === 'ST-SYNTAX');
        assert.strictEqual(synErrors.length, 0, `${f} 存在 bash 语法错误: ${JSON.stringify(synErrors)}`);
    });
}

console.log(`\n全部通过：${passed} 项`);
