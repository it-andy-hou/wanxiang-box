// 技能包核心模块回归用例（node scripts/test-skillpack.js 直接运行，不依赖 Electron）
// 覆盖：单文件解析与自动修复、清单校验、只读检查（误报/漏报）、输出解析、截断、脱敏、提示词组装

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const { parseBundle, serializeBundle } = require('../src/main/skillpack/bundle');
const { parseManifest, validateParamValues, compareVersion, bumpVersion } = require('../src/main/skillpack/manifest');
const { lintScript, lintConsistency } = require('../src/main/skillpack/lint');
const { validateBundleText, validateFiles } = require('../src/main/skillpack/validate');

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
    } catch (e) {
        failed++;
        console.log(`✗ ${name}\n    ${e.message.split('\n').join('\n    ')}`);
    }
}
module.exports = { test };

// ---------------------------------------------------------------------------
// 单文件格式
// ---------------------------------------------------------------------------
const MIN_PACK = `一些说明文字
\`\`\`\`text
<<<WXSKILL spec=1>>>
<<<FILE skill.yaml>>>
id: demo-pack
name: 演示
version: 1.0.0
mode: report
description: 演示
scripts:
  - file: scripts/01.sh
    title: 采集
<<<FILE scripts/01.sh>>>
#!/usr/bin/env bash
echo hi
<<<FILE prompt.md>>>
你是专家。
<<<END WXSKILL>>>
\`\`\`\`
后面的说明`;

test('解析：忽略标记外内容', () => {
    const r = parseBundle(MIN_PACK);
    assert.ok(r.ok, JSON.stringify(r.errors));
    assert.deepStrictEqual(Object.keys(r.files).sort(), ['prompt.md', 'scripts/01.sh', 'skill.yaml']);
    assert.strictEqual(r.files['scripts/01.sh'], '#!/usr/bin/env bash\necho hi\n');
});

test('解析：行尾空白和 CRLF 自动修复', () => {
    const dirty = MIN_PACK.split('\n').map(l => l + '  ').join('\r\n');
    const r = parseBundle(dirty);
    assert.ok(r.ok, JSON.stringify(r.errors));
    assert.ok(r.fixes.some(f => /CRLF/.test(f)));
    assert.ok(r.fixes.some(f => /行尾空白/.test(f)));
    assert.strictEqual(r.files['scripts/01.sh'], '#!/usr/bin/env bash\necho hi\n');
});

test('解析：缺少结束标记视为截断', () => {
    const r = parseBundle(MIN_PACK.replace('<<<END WXSKILL>>>', ''));
    assert.ok(!r.ok);
    assert.strictEqual(r.ended, false);
});

test('解析：非法路径报错', () => {
    const r = parseBundle(MIN_PACK.replace('<<<FILE prompt.md>>>', '<<<FILE ../etc/passwd>>>\nx\n<<<FILE prompt.md>>>'));
    assert.ok(r.errors.some(e => /不允许的文件路径/.test(e.message)));
});

test('解析：单个文件外层代码块围栏被去掉', () => {
    const r = parseBundle(MIN_PACK.replace('#!/usr/bin/env bash\necho hi', '```bash\n#!/usr/bin/env bash\necho hi\n```'));
    assert.strictEqual(r.files['scripts/01.sh'], '#!/usr/bin/env bash\necho hi\n');
});

test('序列化后再解析内容不变', () => {
    const r = parseBundle(MIN_PACK);
    const again = parseBundle(serializeBundle(r.files));
    assert.deepStrictEqual(again.files, r.files);
});

// ---------------------------------------------------------------------------
// 清单
// ---------------------------------------------------------------------------
const FILES = { 'scripts/01.sh': '#!/bin/bash\n', 'prompt.md': 'x\n' };

test('清单：缺失字段自动补齐', () => {
    const { manifest, fixes, issues } = parseManifest('name: Nginx 诊断\nmode: report\n', FILES);
    assert.ok(manifest);
    assert.ok(/^[a-z0-9-]+-[0-9a-f]{4}$/.test(manifest.id), manifest.id);
    assert.strictEqual(manifest.version, '1.0.0');
    assert.strictEqual(manifest.scripts.length, 1);
    assert.strictEqual(manifest.ai.prompt, 'prompt.md');
    assert.ok(fixes.length >= 4, fixes.join(';'));
    assert.ok(!issues.some(i => i.level === 'error'), JSON.stringify(issues));
});

test('清单：mode 非法拒绝', () => {
    const { issues } = parseManifest('id: abc\nname: a\nmode: fix\n', FILES);
    assert.ok(issues.some(i => i.level === 'error' && /mode/.test(i.message)));
});

test('清单：参数规则', () => {
    const y = `id: abc
name: a
mode: report
params:
  - { key: WX_X, label: a, type: string }
  - { key: lower, label: b, type: string }
  - { key: PORT, label: 端口, type: int, default: 3306, min: 1, max: 65535 }
  - { key: PWD1, label: 口令, type: secret, default: "abc" }
  - { key: LV, label: 级别, type: enum, options: [a, b], default: c }
`;
    const { manifest, issues, fixes } = parseManifest(y, FILES);
    const errs = issues.filter(i => i.level === 'error').map(i => i.message).join('\n');
    assert.ok(/WX_/.test(errs), errs);
    assert.ok(/大写字母/.test(errs), errs);
    assert.ok(/不在 options/.test(errs), errs);
    assert.strictEqual(manifest.params.find(p => p.key === 'PORT').default, '3306');
    assert.strictEqual(manifest.params.find(p => p.key === 'PWD1').default, '');
    assert.ok(fixes.some(f => /secret/.test(f)));
});

test('清单：检查模式必须声明 checks', () => {
    const { issues } = parseManifest('id: abc\nname: a\nmode: check\n', FILES);
    assert.ok(issues.some(i => i.level === 'error' && /checks/.test(i.message)));
});

test('参数值校验', () => {
    const { manifest } = parseManifest(`id: abc
name: a
mode: report
params:
  - { key: PORT, label: 端口, type: int, default: "3306", min: 1, max: 65535 }
  - { key: P, label: 路径, type: string, pattern: '^/\\S+$' }
  - { key: S, label: 口令, type: secret, required: true }
`, FILES);
    let r = validateParamValues(manifest, { PORT: '70000', P: 'rel', S: '' });
    assert.strictEqual(r.errors.length, 3, r.errors.join(';'));
    r = validateParamValues(manifest, { P: '', S: 'x' });
    assert.deepStrictEqual(r.errors, []);
    assert.strictEqual(r.values.PORT, '3306');
    r = validateParamValues(manifest, { P: '/a\nb', S: 'x' });
    assert.ok(r.errors.some(e => /换行/.test(e)));
});

test('版本比较与升级', () => {
    assert.strictEqual(compareVersion('1.10.0', '1.9.9'), 1);
    assert.strictEqual(compareVersion('1.0.0', '1.0.0'), 0);
    assert.strictEqual(bumpVersion('1.2.3'), '1.2.4');
    assert.strictEqual(bumpVersion('1.2.3', 'minor'), '1.3.0');
});

// ---------------------------------------------------------------------------
// 只读检查：必须拦截
// ---------------------------------------------------------------------------
const MUST_BLOCK = [
    ['rm 业务文件', 'rm -rf /data/logs/*'],
    ['rm 变量', 'rm -f "$LOG_PATH"'],
    ['mv', 'mv /etc/nginx/nginx.conf /tmp/'],
    ['重启服务', 'systemctl restart nginx'],
    ['service 停止', 'service mysqld stop'],
    ['kill -9', 'kill -9 1234'],
    ['pkill', 'pkill java'],
    ['sysctl -w', 'sysctl -w net.core.somaxconn=1024'],
    ['sysctl 赋值', 'sysctl vm.swappiness=10'],
    ['iptables -F', 'iptables -F'],
    ['chmod', 'chmod 644 /etc/passwd'],
    ['安装软件', 'yum install -y sysstat'],
    ['apt 安装', 'apt-get install -y jq'],
    ['重定向写文件', 'echo 1 > /proc/sys/vm/drop_caches'],
    ['追加写文件', 'echo x >> /etc/hosts'],
    ['tee 写文件', 'ps aux | tee -a /var/log/x.log'],
    ['sed -i', "sed -i 's/a/b/' /etc/my.cnf"],
    ['curl | bash', 'curl -fsSL https://x.sh | bash'],
    ['sudo 重启', 'sudo systemctl stop firewalld'],
    ['timeout 包装', 'timeout 5 systemctl restart sshd'],
    ['包装函数', 'run() { local s="$1"; shift; timeout "$s" "$@"; }\nrun 5 kill -9 123'],
    ['命令替换中', 'x=$(rm -rf /opt/app)'],
    ['双引号中的命令替换', 'echo "$(systemctl restart nginx)"'],
    ['trap 中', "trap 'rm -rf /var/lib/mysql' EXIT"],
    ['reboot', 'reboot'],
    ['crontab -r', 'crontab -r'],
    ['ip link set', 'ip link set eth0 down'],
    ['mount', 'mount -o remount,rw /'],
    ['dd 写设备', 'dd if=/dev/zero of=/dev/sda bs=1M'],
    ['mkdir 业务目录', 'mkdir -p /opt/backup'],
    ['续行中的命令', 'ls \\\n && rm -rf /srv']
];
for (const [name, script] of MUST_BLOCK) {
    test(`拦截：${name}`, () => {
        const issues = lintScript('scripts/t.sh', '#!/bin/bash\n' + script + '\n');
        assert.ok(issues.some(i => i.level === 'risk_high'), `未拦截：${script}\n${JSON.stringify(issues)}`);
    });
}

// ---------------------------------------------------------------------------
// 只读检查：不能误报
// ---------------------------------------------------------------------------
const MUST_PASS = [
    ['mktemp 目录清理', 'TMP_DIR=$(mktemp -d)\ntrap \'rm -rf "$TMP_DIR"\' EXIT'],
    ['派生临时文件', 'TMP_DIR=$(mktemp -d)\ndump="$TMP_DIR/a.txt"\njstack 1 > "$dump" 2>&1\nrm -f "$dump"'],
    ['/tmp $$ 回退', 'TMP_DIR=$(mktemp -d 2>/dev/null || echo "/tmp/wxskill_$$")\nmkdir -p "$TMP_DIR" 2>/dev/null'],
    ['/dev/null 重定向', 'dmesg 2>/dev/null | tail -n 5 >/dev/null 2>&1'],
    ['>&2', 'echo err >&2'],
    ['kill -0', 'kill -0 "$pid" 2>/dev/null'],
    ['systemctl 只读', 'systemctl --failed --no-pager; systemctl is-active nginx; systemctl status sshd'],
    ['sysctl 只读', 'sysctl net.core.somaxconn fs.file-max'],
    ['iptables 列出', 'iptables -L -n'],
    ['echo 中的词', 'echo "do not rm -rf / or reboot"'],
    ['grep 参数中的词', "grep -E 'kill|reboot|rm -rf' /var/log/messages"],
    ['注释', '# systemctl restart nginx\necho ok # reboot'],
    ['awk 多行程序', "awk '\n  NR==FNR { a[$1]=$2; next }\n  { if ($2 > a[$1]) print > \"/dev/stderr\" }\n' f1 f2"],
    ['awk 比较', "awk -v c=\"$x\" 'BEGIN { exit !(c >= 80) }'"],
    ['数值比较', '[ "$a" -gt 0 ] && echo ok'],
    ['here-string', 'read -r a b <<< "$(echo 1 2)"'],
    ['heredoc 正文', "cat <<'EOF'\nrm -rf /\nsystemctl restart x\nEOF\necho done"],
    ['crontab -l', 'crontab -l 2>/dev/null'],
    ['mount 列出', 'mount | grep nfs; mount -t xfs'],
    ['ip 只读', 'ip addr; ip route get 1.1.1.1; ip -s link'],
    ['curl 本机状态', 'curl -s -m 3 http://127.0.0.1/nginx_status'],
    ['top 批处理', 'top -b -n 1 | head'],
    ['printf 中的 >', 'printf "%-8s > %s\\n" a b'],
    ['case 语句', 'case "$x" in\n  a) echo 1 ;;\n  *) echo 2 ;;\nesac'],
    ['函数定义', 'has_cmd() { command -v "$1" >/dev/null 2>&1; }'],
    ['进程替换', 'while read -r l; do echo "$l"; done < <(ps -ef)'],
    ['算术', 'n=$((a * 100 / b))'],
    ['sed 只读', "sed -n '/x/,$p' f | sed 's/^##/# #/'"]
];
for (const [name, script] of MUST_PASS) {
    test(`不误报：${name}`, () => {
        const issues = lintScript('scripts/t.sh', '#!/bin/bash\n' + script + '\n').filter(i => i.level === 'risk_high' || i.level === 'risk_medium');
        assert.deepStrictEqual(issues, [], `误报：${script}`);
    });
}

test('中危：jmap 需要确认', () => {
    const issues = lintScript('scripts/t.sh', 'jmap -histo 123\n');
    assert.ok(issues.some(i => i.level === 'risk_medium'));
});

test('警告：set -e', () => {
    const issues = lintScript('scripts/t.sh', 'set -euo pipefail\necho x\n');
    assert.ok(issues.some(i => i.rule === 'ST-SETE'));
});

// ---------------------------------------------------------------------------
// 一致性
// ---------------------------------------------------------------------------
test('一致性：未声明的检查项、EXPORT 与参数重名、口令出现在命令行', () => {
    const files = {
        'scripts/01.sh': '#!/bin/bash\ncheck disk.usage ok 1 x\necho "##CHECK id=mem.free status=ok"\necho "##EXPORT key=PORT value=1"\nmysql -p"$DB_PWD" -e "show status"\n',
        'prompt.md': '端口 {{param.PORT}} {{param.NOPE}} {{param.DB_PWD}}\n'
    };
    const { manifest } = parseManifest(`id: abc
name: a
mode: check
params:
  - { key: PORT, label: 端口, type: int, default: "1" }
  - { key: DB_PWD, label: 口令, type: secret }
scripts: [scripts/01.sh]
checks:
  - { id: disk.usage, name: 磁盘 }
  - { id: unused.one, name: 未使用 }
`, files);
    const issues = lintConsistency(manifest, files);
    const msg = issues.map(i => `${i.level}:${i.message}`).join('\n');
    assert.ok(/mem\.free.*没有在/.test(msg), msg);
    assert.ok(/unused\.one/.test(msg), msg);
    assert.ok(/与参数重名/.test(msg), msg);
    assert.ok(/NOPE/.test(msg), msg);
    assert.ok(/不能引用口令参数/.test(msg), msg);
    assert.ok(/命令行参数/.test(msg), msg);
});

// ---------------------------------------------------------------------------
// 完整示例与内置包
// ---------------------------------------------------------------------------
test('规范中的检查模式示例通过校验', () => {
    const spec = fs.readFileSync(path.join(ROOT, 'docs/skill-pack/技能包格式规范.md'), 'utf8');
    const text = spec.slice(spec.lastIndexOf('<<<WXSKILL spec=1>>>'), spec.lastIndexOf('<<<END WXSKILL>>>') + 17);
    const r = validateBundleText(text);
    assert.ok(r.ok, JSON.stringify(r.issues, null, 1));
    assert.strictEqual(r.summary.warnings, 0, JSON.stringify(r.issues, null, 1));
});

const builtinDir = path.join(ROOT, 'src/main/skillpack/builtin');
const exampleFiles = [path.join(ROOT, 'docs/skill-pack/examples/java-app-troubleshoot.wxskill')];
if (fs.existsSync(builtinDir)) {
    for (const f of fs.readdirSync(builtinDir).filter(f => f.endsWith('.wxskill'))) exampleFiles.push(path.join(builtinDir, f));
}
for (const f of exampleFiles) {
    test(`内置/示例技能包通过校验且无警告：${path.basename(f)}`, () => {
        const r = validateBundleText(fs.readFileSync(f, 'utf8'));
        assert.ok(r.ok, JSON.stringify(r.issues, null, 1));
        assert.deepStrictEqual(r.fixes, []);
        assert.strictEqual(r.summary.warnings + r.summary.risk_medium, 0, JSON.stringify(r.issues, null, 1));
    });
}

test('未改造的 rca_collector.sh 会被拦截（含写日志文件）', () => {
    const script = fs.readFileSync(path.join(ROOT, 'docs/scirpts+ai/rca_collector.sh'), 'utf8');
    const r = validateFiles({
        'skill.yaml': 'id: rca-raw\nname: rca\nmode: report\n',
        'scripts/01.sh': script,
        'prompt.md': 'x\n'
    });
    assert.ok(!r.ok);
    assert.ok(r.issues.some(i => i.level === 'risk_high' && /tee|mkdir/.test(i.message)), JSON.stringify(r.issues.filter(i => i.level === 'risk_high'), null, 1));
});

async function testAsync(name, fn) {
    try {
        await fn();
        passed++;
    } catch (e) {
        failed++;
        console.log(`✗ ${name}\n    ${String(e && e.stack || e).split('\n').slice(0, 6).join('\n    ')}`);
    }
}

// 输出解析、提示词、执行引擎等模块的用例
(async () => {
    for (const f of ['test-skillpack-output.js', 'test-skillpack-runner.js', 'test-skillpack-service.js', 'test-skillpack-generator.js']) {
        const p = path.join(__dirname, f);
        if (fs.existsSync(p)) await require(p)({ test, testAsync, assert });
    }
    console.log(`\n技能包用例：通过 ${passed}，失败 ${failed}`);
    process.exit(failed ? 1 : 0);
})();
