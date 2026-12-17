/**
 * 命令输入框检查规则自检（语法错误 / 拼写提示 / 拆行）
 * 用法：node scripts/test-terminal-command-input.js
 */
const path = require('path');
const { checkCommand, splitLines, historyLine } = require(path.join(__dirname, '..', 'src', 'renderer', 'js', 'terminalCommandInput.js'));

const errs = (t) => checkCommand(t).filter(x => x.level === 'error').map(x => `${x.line}:${x.message}`);
const warns = (t) => checkCommand(t).filter(x => x.level === 'warn').map(x => `${x.line}:${x.message}`);

// [描述, 文本, 期望错误数, 期望错误片段（可选）]
const errorCases = [
    ['普通命令', 'ls -la /tmp', 0],
    ['管道与逻辑', 'ps aux | grep nginx && echo ok || echo fail', 0],
    ['单引号未闭合', "echo 'hello", 1, '单引号未闭合'],
    ['双引号未闭合', 'echo "hello', 1, '双引号未闭合'],
    ['反引号未闭合', 'echo `date', 1, '反引号未闭合'],
    ['跨行引号闭合', 'echo "a\nb"', 0],
    ['转义引号', 'echo it\\\'s', 0],
    ['双引号内转义', 'echo "say \\"hi\\""', 0],
    ['ANSI-C 引号', "echo $'a\\'b'", 0],
    ['if 完整', 'if [ -f /etc/hosts ]; then\n  echo yes\nfi', 0],
    ['if 缺 fi', 'if [ -f /etc/hosts ]; then\n  echo yes', 1, 'if 缺少 fi'],
    ['多余的 fi', 'echo a\nfi', 1, '多余的 fi'],
    ['for 完整', 'for i in 1 2 3; do echo $i; done', 0],
    ['for 缺 done', 'for i in 1 2 3; do\n echo $i', 1, 'for 缺少 done'],
    ['C 风格 for', 'for ((i=0;i<3;i++)); do echo $i; done', 0],
    ['while read', 'while read l; do echo "$l"; done < /etc/hosts', 0],
    ['case 完整', 'case "$1" in\n  start) echo s;;\n  stop|halt) echo t;;\n  *) echo u;;\nesac', 0],
    ['case 括号模式', 'case x in (a) echo a;; esac', 0],
    ['case 缺 esac', 'case "$1" in\n start) echo s;;', 1, 'case 缺少 esac'],
    ['case 嵌套 if', 'case $a in\n x) if true; then echo; fi;;\nesac', 0],
    ['echo if 不误报', 'echo if then fi done', 0],
    ['引号中的关键字不误报', 'echo "if"; grep "done" log', 0],
    ['注释中的关键字不误报', '# if this fails\nls', 0],
    ['行内注释', 'ls # for 循环', 0],
    ['$# 不是注释', 'echo $# ${#arr[@]}', 0],
    ['命令替换', 'x=$(date +%F); echo "$x"', 0],
    ['嵌套命令替换', 'echo $(basename $(pwd))', 0],
    ['命令替换未闭合', 'echo $(date', 1, '$( 未闭合'],
    ['算术展开', 'echo $((1 + 2))', 0],
    ['${ 未闭合', 'echo ${HOME', 1, '${ 未闭合'],
    ['子 shell 未闭合', '(cd /tmp && ls', 1, '( 未闭合'],
    ['花括号组', '{ echo a; echo b; } > /tmp/x', 0],
    ['花括号组未闭合', '{ echo a; echo b;', 1, '{ 未闭合'],
    ['find -exec {}', 'find . -name "*.log" -exec rm {} \\;', 0],
    ['awk 花括号', "awk '{print $1}' file", 0],
    ['函数定义', 'f() { echo hi; }\nf', 0],
    ['here-doc', 'cat <<EOF > /tmp/a\nif x\n"unclosed\nEOF\necho done_ok', 0],
    ['here-doc 带引号标记', "cat <<'END'\n$HOME\nEND", 0],
    ['here-doc <<-', 'cat <<-EOF\n\tline\n\tEOF', 0],
    ['here-doc 缺结束', 'cat <<EOF\nline1\nline2', 1, 'here-doc 缺少结束标记 EOF'],
    ['here-string', 'grep a <<< "abc"', 0],
    ['重定向', 'cmd > /tmp/out 2>&1 &', 0],
    ['进程替换', 'diff <(ls a) <(ls b)', 0],
    ['续行', 'docker run \\\n  -d nginx', 0],
    ['末尾反斜杠', 'docker run \\', 1, '以 \\ 结尾'],
    ['多行脚本', 'set -e\nfor f in *.conf; do\n  if grep -q x "$f"; then\n    echo "$f"\n  fi\ndone', 0]
];

// [描述, 文本, 期望提示片段（空数组表示没有提示）]
const warnCases = [
    ['sl', 'sl', ['可能是「ls」']],
    ['systemclt', 'systemclt restart nginx', ['可能是「systemctl」']],
    ['sudo 后拼写', 'sudo -E systemclt status sshd', ['可能是「systemctl」']],
    ['参数中的 sl 不提示', 'echo sl gerp', []],
    ['正确命令不提示', 'sudo systemctl status nginx', []],
    ['中文分号', 'cd /tmp；ls', ['中文标点「；」']],
    ['中文引号', 'echo “hello”', ['中文标点「“」']],
    ['引号里的中文标点不提示', 'echo "你好；世界（测试）"', []],
    ['行首提示符', '[root@web01 ~]# ls -l', ['行首带有提示符']],
    ['$ 提示符', '$ docker ps', ['行首带有提示符']],
    ['# 注释不当作提示符', '# 查看磁盘\ndf -h', []],
    ['Tab', 'echo\ta', ['Tab 字符']]
];

let failed = 0;
for (const [name, text, count, frag] of errorCases) {
    const got = errs(text);
    const ok = got.length === count && (!frag || got.some(g => g.includes(frag)));
    if (!ok) failed++;
    console.log(`${ok ? '✓' : '✗'} [错误] ${name}${ok ? '' : `  得到 ${JSON.stringify(got)}`}`);
}
for (const [name, text, frags] of warnCases) {
    const got = warns(text);
    const ok = frags.length === 0 ? got.length === 0 : frags.every(f => got.some(g => g.includes(f)));
    if (!ok) failed++;
    console.log(`${ok ? '✓' : '✗'} [提示] ${name}${ok ? '' : `  得到 ${JSON.stringify(got)}`}`);
}

// 拆行：去掉首尾空行，保留中间空行与注释，统一换行符
const lines = splitLines('\n\r\nls\r\n\n# c\ncat <<EOF\n\nEOF\n\n');
const linesOk = JSON.stringify(lines) === JSON.stringify(['ls', '', '# c', 'cat <<EOF', '', 'EOF']);
if (!linesOk) failed++;
console.log(`${linesOk ? '✓' : '✗'} [拆行] 首尾空行去掉、中间保留${linesOk ? '' : `  得到 ${JSON.stringify(lines)}`}`);

// 历史：不过滤敏感信息，长度与控制字符限制
const histOk = historyLine('mysql -uroot -pSecret') === 'mysql -uroot -pSecret'
    && historyLine('  ls -l ') === 'ls -l'
    && historyLine('x') === null
    && historyLine('a\tb') === null
    && historyLine('a'.repeat(501)) === null;
if (!histOk) failed++;
console.log(`${histOk ? '✓' : '✗'} [历史] 记录规则`);

// 发送引擎：用替身会话验证逐行 + 回车、间隔、停止、中途断开、进入全屏程序
const { TerminalCommandInput } = require(path.join(__dirname, '..', 'src', 'renderer', 'js', 'terminalCommandInput.js'));
const notes = [];
global.Utils = { notify: { success: m => notes.push(m), info: m => notes.push(m), warning: m => notes.push(m), error: m => notes.push(m) } };

function fakeView(label, { breakAt = -1, altAt = -1 } = {}) {
    const v = { label, state: 'ready', disposed: false, sent: [], times: [], term: { buffer: { active: { type: 'normal' } } } };
    v.sendInput = (d) => {
        v.sent.push(d);
        v.times.push(Date.now());
        if (v.sent.length === breakAt) v.state = 'closed';
        if (v.sent.length === altAt) v.term.buffer.active.type = 'alternate';
    };
    return v;
}
function makeInput(interval) {
    const ci = new TerminalCommandInput({ settings: { inputLineInterval: interval } }, null);
    ci.progressEl = { style: {}, querySelector: () => ({}) };
    return ci;
}

(async () => {
    const lines = ['echo 1', '', 'echo 3'];
    const a = fakeView('a');
    const b = fakeView('b', { breakAt: 2 });
    const c = fakeView('c', { altAt: 1 });
    const ci = makeInput(50);
    ci.mode = 'all';
    await ci._run([a, b, c], lines, []);
    const gaps = a.times.slice(1).map((t, k) => t - a.times[k]);
    const engine = [
        ['逐行发送并带回车', JSON.stringify(a.sent) === JSON.stringify(['echo 1\r', '\r', 'echo 3\r'])],
        ['行间隔生效', gaps.every(g => g >= 45)],
        ['断开的会话停止后续行', b.sent.length === 2],
        ['进入全屏程序后停止', c.sent.length === 1],
        ['结果提示包含中途停止', notes.some(m => m.includes('2 个会话中途停止'))]
    ];
    const d = fakeView('d');
    const ci2 = makeInput(80);
    const p = ci2._run([d], ['l1', 'l2', 'l3', 'l4'], []);
    setTimeout(() => ci2.stop(), 100);
    await p;
    engine.push(['停止后不再发送', d.sent.length === 2 && notes.some(m => m.includes('已停止'))]);
    for (const [name, ok] of engine) {
        if (!ok) failed++;
        console.log(`${ok ? '✓' : '✗'} [发送] ${name}`);
    }
    console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
    process.exit(failed ? 1 : 0);
})();
