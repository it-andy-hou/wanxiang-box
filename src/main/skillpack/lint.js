// 采集脚本的静态检查：只读保证、风险扫描、一致性与规范检查，见规范第 4、5 节。
// 只读规则针对「命令位置」的词，尽量避免把 echo/grep 参数中的词误判为命令。

const { RiskAnalyzer } = require('../../renderer/js/services/riskAnalyzer.js');

// ---------------------------------------------------------------------------
// 词法辅助
// ---------------------------------------------------------------------------

/** 去掉注释（不在引号内的 #，且位于行首或空白之后），保留行号 */
function stripComment(line) {
    let sq = false, dq = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '\\' && !sq) { i++; continue; }
        if (c === "'" && !dq) sq = !sq;
        else if (c === '"' && !sq) dq = !dq;
        else if (c === '#' && !sq && !dq && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
    }
    return line;
}

/**
 * 把一行拆成命令段：在引号外按 ; & | ( ) ` 拆分，双引号内按 $( 和 ` 拆分。
 * trap '...' 的命令串单独作为一段解析。
 */
function splitSegments(line) {
    const segs = [];
    const trapRe = /\btrap\s+(['"])(.*?)\1/g;
    let tm;
    while ((tm = trapRe.exec(line)) !== null) segs.push(...splitSegments(tm[2]));

    // 每层命令替换 $( 都是独立的命令上下文；记录进入时是否处于双引号中，遇到 ) 时恢复
    const frames = [];
    const stack = [''];
    let sq = false, dq = false;
    const cur = () => stack[stack.length - 1];
    const append = s => { stack[stack.length - 1] += s; };
    const pushSeg = () => { const t = cur().trim(); if (t) segs.push(t); stack[stack.length - 1] = ''; };
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '\\' && !sq) { append(c + (line[i + 1] || '')); i++; continue; }
        if (c === "'" && !dq) { sq = !sq; append(c); continue; }
        if (sq) { append(c); continue; }
        if (c === '$' && line[i + 1] === '(' && line[i + 2] !== '(') {
            frames.push(dq);
            dq = false;
            append('""'); // 外层段落中用空串占位
            stack.push('');
            i++;
            continue;
        }
        if (c === '"') { dq = !dq; append(c); continue; }
        if (dq) { append(c); continue; }
        if (c === ')' && frames.length) {
            pushSeg();
            stack.pop();
            dq = frames.pop();
            continue;
        }
        if (';&|()`'.includes(c)) {
            // >& 与 &> 属于重定向，不是分隔符
            if (c === '&' && (line[i - 1] === '>' || line[i + 1] === '>')) { append(c); continue; }
            pushSeg();
            continue;
        }
        append(c);
    }
    while (stack.length) { pushSeg(); stack.pop(); }
    return segs;
}

/**
 * 把脚本拆成逻辑行：跨行的引号字符串（如多行 awk 程序）和反斜杠续行合并为一行，
 * 返回 [{ lineNo, text }]，lineNo 为逻辑行起始的物理行号。heredoc 正文跳过。
 */
function logicalLines(text) {
    const lines = String(text || '').split('\n');
    const out = [];
    let buf = null;
    let startNo = 0;
    let heredoc = null;
    // 引号/命令替换上下文栈：{ t: 'code' | 'sq' | 'dq', depth }，跨行保持
    const stack = [{ t: 'code', depth: 0 }];
    const top = () => stack[stack.length - 1];
    for (let idx = 0; idx < lines.length; idx++) {
        const raw = lines[idx];
        if (heredoc && !buf) {
            if (raw.replace(/^\t+/, '') === heredoc) heredoc = null;
            continue;
        }
        let line = raw;
        for (let i = 0; i < line.length; i++) {
            const c = line[i];
            const ctx = top();
            if (ctx.t === 'sq') { if (c === "'") stack.pop(); continue; }
            if (c === '\\') { i++; continue; }
            if (ctx.t === 'dq') {
                if (c === '"') stack.pop();
                else if (c === '$' && line[i + 1] === '(') { stack.push({ t: 'code', depth: 0 }); i++; }
                continue;
            }
            // code
            if (c === "'") stack.push({ t: 'sq' });
            else if (c === '"') stack.push({ t: 'dq' });
            else if (c === '$' && line[i + 1] === '(') { stack.push({ t: 'code', depth: 0 }); i++; }
            else if (c === '(') ctx.depth++;
            else if (c === ')') {
                if (ctx.depth > 0) ctx.depth--;
                else if (stack.length > 1) stack.pop();
            } else if (c === '#' && (i === 0 || /[\s;]/.test(line[i - 1]))) { line = line.slice(0, i); break; }
        }
        if (buf === null) { buf = line; startNo = idx + 1; }
        else buf += '\n' + line;
        const inQuote = stack.some(s => s.t !== 'code');
        const continued = !inQuote && /\\$/.test(line);
        if (continued) { buf = buf.replace(/\\$/, ' '); continue; }
        if (inQuote) continue;
        const hd = buf.match(/(^|[^<])<<-?\s*(['"]?)([A-Za-z_]\w*)\2/);
        out.push({ lineNo: startNo, text: buf });
        buf = null;
        if (hd) heredoc = hd[3];
    }
    if (buf !== null) out.push({ lineNo: startNo, text: buf });
    return out;
}

/** 找出保存临时路径的变量：来自 mktemp，或由其他临时变量、/tmp/..$$ 拼出来的 */
function findTempVars(text) {
    const vars = new Set();
    const assigns = [];
    const re = /(?:^|[\s;(])(?:local\s+|readonly\s+|export\s+)?([A-Za-z_]\w*)=("[^"\n]*"|'[^'\n]*'|\$\([^)\n]*\)[^\s;]*|[^\s;]*)/g;
    let m;
    while ((m = re.exec(text)) !== null) assigns.push([m[1], m[2]]);
    for (let round = 0; round < 3; round++) {
        for (const [name, value] of assigns) {
            if (vars.has(name)) continue;
            const v = value.replace(/^"|"$/g, '');
            if (/\bmktemp\b/.test(v)) { vars.add(name); continue; }
            if (/^\/tmp\/[A-Za-z0-9._-]*\$\$/.test(v)) { vars.add(name); continue; }
            const ref = v.match(/^\$\{?([A-Za-z_]\w*)\}?(\/|$)/);
            if (ref && (vars.has(ref[1]) || /te?mp/i.test(ref[1]))) vars.add(name);
        }
    }
    return vars;
}

/** 按空白分词，保留引号（不展开） */
function tokenize(seg) {
    const out = [];
    let cur = '';
    let sq = false, dq = false;
    for (let i = 0; i < seg.length; i++) {
        const c = seg[i];
        if (c === '\\' && !sq) { cur += c + (seg[i + 1] || ''); i++; continue; }
        if (c === "'" && !dq) sq = !sq;
        else if (c === '"' && !sq) dq = !dq;
        if (/\s/.test(c) && !sq && !dq) { if (cur) out.push(cur); cur = ''; continue; }
        cur += c;
    }
    if (cur) out.push(cur);
    return out;
}

const unquote = t => t.replace(/^(['"])(.*)\1$/, '$2');

const KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}', 'time', 'fi', 'done', 'esac', 'in']);
const PREFIX_CMDS = new Set(['sudo', 'nohup', 'exec', 'command', 'builtin', 'env', 'nice', 'ionice', 'timeout', 'stdbuf', 'runuser', 'xargs']);

/** 找到「执行参数的包装函数」：函数体中直接执行 "$@" */
function findWrapperFunctions(code) {
    const names = new Set();
    const re = /(?:^|\n)\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)\s*\{([\s\S]*?)\n?\s*\}/g;
    let m;
    while ((m = re.exec(code)) !== null) {
        if (/(^|[\s;])"\$@"/.test(m[2]) || /\$\{@\}/.test(m[2])) names.add(m[1]);
    }
    return names;
}

/** 从命令段中取出真正执行的命令词和参数，跳过关键字、变量赋值、sudo/timeout 等前缀与包装函数 */
function resolveCommand(tokens, wrappers) {
    let i = 0;
    for (let guard = 0; guard < 20 && i < tokens.length; guard++) {
        const t = tokens[i];
        if (KEYWORDS.has(t)) { i++; continue; }
        if (/^[A-Za-z_]\w*=/.test(t)) { i++; continue; }
        if (PREFIX_CMDS.has(t)) {
            i++;
            // 跳过前缀命令自己的选项和参数（sudo -u user / timeout 5 / runuser -u user --）
            while (i < tokens.length) {
                const a = tokens[i];
                if (a === '--') { i++; break; }
                if (/^-/.test(a)) {
                    i++;
                    if (/^-(u|g|n|c|s|k|p|C)$/.test(a) && t !== 'xargs' && t !== 'nice') i++;
                    continue;
                }
                if ((t === 'timeout' || t === 'nice') && /^\d+[smhd]?$/.test(a)) { i++; continue; }
                if (t === 'env' && /^[A-Za-z_]\w*=/.test(a)) { i++; continue; }
                break;
            }
            continue;
        }
        if (wrappers.has(t)) {
            i++;
            // 包装函数的前置参数：数字、"$VAR"、带引号的值
            while (i < tokens.length && (/^\d+$/.test(tokens[i]) || /^"?\$\{?\w+\}?"?$/.test(tokens[i]))) i++;
            continue;
        }
        break;
    }
    return { cmd: tokens[i] ? unquote(tokens[i]).replace(/^.*\//, '') : '', args: tokens.slice(i + 1), rawCmd: tokens[i] || '' };
}

// 当前脚本中保存临时路径的变量（lintScript 开始时设置）
let currentTempVars = new Set();

/** 临时路径参数："$TMP_DIR"、"${tmp_out}/x"、"$dump"（由临时变量拼出）、/tmp/xxx_$$ 等 */
function isTempArg(arg) {
    const a = unquote(arg);
    const m = a.match(/^\$\{?([A-Za-z_]\w*)\}?(\/[^\s]*)?$/);
    if (m && (/te?mp/i.test(m[1]) || currentTempVars.has(m[1]))) return true;
    if (/^\/tmp\/[A-Za-z0-9._-]*\$\$[A-Za-z0-9._-]*$/.test(a)) return true;
    return false;
}

const SAFE_REDIRECT_TARGETS = /^(\/dev\/null|\/dev\/stderr|\/dev\/stdout|&\d|&-|-)$/;

// ---------------------------------------------------------------------------
// 只读规则
// ---------------------------------------------------------------------------

function nonOptionArgs(args) {
    return args.filter(a => !/^-/.test(unquote(a)) && !/^\d?>/.test(a) && !/^\d?</.test(a));
}

/**
 * 检查单个命令，返回 null 或 { level, rule, message }。
 * level: high（拒绝）| medium（需确认）| warning
 */
function checkCommand(cmd, args) {
    const a = args.map(unquote);
    const has = re => a.some(x => re.test(x));
    const first = nonOptionArgs(args).map(unquote)[0] || '';

    switch (cmd) {
        case 'rm': case 'rmdir': case 'unlink': case 'shred': {
            const targets = nonOptionArgs(args);
            if (targets.length && targets.every(isTempArg)) return null;
            return { level: 'high', rule: 'RO-RM', message: `删除文件（${cmd}）：技能脚本只能删除 mktemp 创建的临时文件` };
        }
        case 'mv': return { level: 'high', rule: 'RO-MV', message: '移动/重命名文件（mv）' };
        case 'cp': case 'install': case 'rsync': {
            const targets = nonOptionArgs(args);
            if (targets.length >= 2 && isTempArg(targets[targets.length - 1])) return null;
            return { level: 'high', rule: 'RO-CP', message: `复制写入文件（${cmd}）：只能写入临时目录` };
        }
        case 'truncate': case 'mkfs': case 'fdisk': case 'parted': case 'wipefs': case 'mkswap':
            return { level: 'high', rule: 'RO-DISK', message: `修改文件或磁盘（${cmd}）` };
        case 'dd':
            if (has(/^of=/) && !has(/^of=\/dev\/null$/)) return { level: 'high', rule: 'RO-DD', message: 'dd 写入文件或设备' };
            return null;
        case 'kill': case 'pkill': case 'killall': case 'skill': case 'xkill':
            if (cmd === 'kill' && has(/^-0$/)) return null;
            return { level: 'high', rule: 'RO-KILL', message: `终止进程（${cmd}）` };
        case 'systemctl': {
            const verbs = /^(start|stop|restart|reload|try-restart|reload-or-restart|enable|disable|mask|unmask|kill|isolate|daemon-reload|daemon-reexec|set-property|edit|reboot|poweroff|halt|kexec|suspend|hibernate|reset-failed|revert|preset|link)$/;
            if (a.some(x => verbs.test(x))) return { level: 'high', rule: 'RO-SVC', message: '启停或修改服务（systemctl）' };
            return null;
        }
        case 'service':
            if (has(/^(start|stop|restart|reload|force-reload|condrestart|try-restart)$/)) return { level: 'high', rule: 'RO-SVC', message: '启停服务（service）' };
            return null;
        case 'initctl': case 'rc-service': case 'supervisorctl':
            if (has(/^(start|stop|restart|reload|update|add|remove)$/)) return { level: 'high', rule: 'RO-SVC', message: `启停服务（${cmd}）` };
            return null;
        case 'shutdown': case 'reboot': case 'halt': case 'poweroff':
            return { level: 'high', rule: 'RO-POWER', message: '关机或重启' };
        case 'init': case 'telinit':
            if (/^[0-6sS]$/.test(first)) return { level: 'high', rule: 'RO-POWER', message: '切换运行级别' };
            return null;
        case 'sysctl':
            if (has(/^-(w|p|-write|-load|-system)$/) || has(/^[\w.\/-]+=/)) return { level: 'high', rule: 'RO-SYSCTL', message: '修改内核参数（sysctl -w / -p）' };
            return null;
        case 'iptables': case 'ip6tables': case 'ebtables': case 'arptables':
            if (has(/^-(A|D|I|R|F|X|P|N|Z|E)$/) || has(/^--(append|delete|insert|replace|flush|delete-chain|policy|new-chain|zero|rename-chain)$/)) {
                return { level: 'high', rule: 'RO-FW', message: `修改防火墙规则（${cmd}）` };
            }
            return null;
        case 'iptables-restore': case 'ip6tables-restore':
            return { level: 'high', rule: 'RO-FW', message: '恢复防火墙规则' };
        case 'nft':
            if (has(/^(add|delete|flush|insert|replace|create|destroy|-f)$/)) return { level: 'high', rule: 'RO-FW', message: '修改 nftables 规则' };
            return null;
        case 'firewall-cmd':
            if (has(/^--(add|remove|reload|complete-reload|set|new|delete|change|permanent|runtime-to-permanent|panic-on|lockdown-on)/)) return { level: 'high', rule: 'RO-FW', message: '修改 firewalld 配置' };
            return null;
        case 'ufw':
            if (first && !/^(status|show|version)$/.test(first)) return { level: 'high', rule: 'RO-FW', message: '修改 ufw 配置' };
            return null;
        case 'chmod': case 'chown': case 'chgrp': case 'chattr': case 'setfacl': case 'chcon': case 'restorecon': case 'setenforce':
            return { level: 'high', rule: 'RO-PERM', message: `修改权限或属性（${cmd}）` };
        case 'useradd': case 'userdel': case 'usermod': case 'groupadd': case 'groupdel': case 'groupmod':
        case 'passwd': case 'chpasswd': case 'chage': case 'visudo': case 'adduser': case 'deluser':
            return { level: 'high', rule: 'RO-USER', message: `修改用户或口令（${cmd}）` };
        case 'yum': case 'dnf': case 'apt': case 'apt-get': case 'zypper': case 'apk': case 'pacman':
            if (has(/^(install|reinstall|remove|erase|purge|update|upgrade|dist-upgrade|autoremove|downgrade|groupinstall|localinstall|add|del|-S|-R|-U)$/)) {
                return { level: 'high', rule: 'RO-PKG', message: `安装或卸载软件（${cmd}）` };
            }
            return null;
        case 'rpm':
            if (has(/^-(i|U|F|e)/) || has(/^--(install|upgrade|freshen|erase|import)/)) return { level: 'high', rule: 'RO-PKG', message: '安装或卸载软件（rpm）' };
            return null;
        case 'dpkg':
            if (has(/^-(i|r|P|-install|-remove|-purge|-configure)/)) return { level: 'high', rule: 'RO-PKG', message: '安装或卸载软件（dpkg）' };
            return null;
        case 'pip': case 'pip3': case 'npm': case 'gem':
            if (has(/^(install|uninstall|update|upgrade)$/)) return { level: 'high', rule: 'RO-PKG', message: `安装或卸载软件（${cmd}）` };
            return null;
        case 'crontab':
            if (!has(/^-(r|e|i)$/) && has(/^-l$/)) return null;
            return { level: 'high', rule: 'RO-CRON', message: '修改计划任务（crontab 只允许 -l）' };
        case 'at': case 'batch':
            return { level: 'high', rule: 'RO-CRON', message: '提交计划任务' };
        case 'ip':
            if (/^(link|l|addr|address|a|route|r|neigh|n|rule|tunnel|netns)$/.test(first) && has(/^(set|add|del|delete|change|replace|flush|append|exec)$/)) {
                return { level: 'high', rule: 'RO-NET', message: '修改网络配置（ip）' };
            }
            return null;
        case 'ifconfig':
            if (has(/^(up|down|netmask|mtu|hw|add|del|promisc|-promisc)$/) || nonOptionArgs(args).length >= 2) return { level: 'high', rule: 'RO-NET', message: '修改网卡配置（ifconfig）' };
            return null;
        case 'ifup': case 'ifdown': case 'nmcli':
            if (cmd === 'nmcli' && !has(/^(modify|up|down|delete|add|reload|connect|disconnect|on|off)$/)) return null;
            return { level: 'high', rule: 'RO-NET', message: `修改网络连接（${cmd}）` };
        case 'route':
            if (has(/^(add|del)$/)) return { level: 'high', rule: 'RO-NET', message: '修改路由（route）' };
            return null;
        case 'ethtool':
            if (has(/^-(s|K|G|L|A|C|E|-change|-features|-set-ring|-set-channels)$/)) return { level: 'high', rule: 'RO-NET', message: '修改网卡参数（ethtool）' };
            return null;
        case 'tc':
            if (has(/^(add|del|delete|change|replace|link)$/)) return { level: 'high', rule: 'RO-NET', message: '修改流量控制（tc）' };
            return null;
        case 'mount':
            // 不带路径参数的 mount / mount -l / mount -t nfs 只是列出挂载
            if (has(/^\//) || has(/remount|bind/) || has(/^-(a|o|B|M|-bind|-move|-all)$/)) return { level: 'high', rule: 'RO-MOUNT', message: '挂载或重新挂载文件系统（mount）' };
            return null;
        case 'umount': case 'swapoff': case 'losetup':
            return { level: 'high', rule: 'RO-MOUNT', message: `卸载或修改存储（${cmd}）` };
        case 'swapon':
            if (has(/^(-s|--summary|--show)$/) || !nonOptionArgs(args).length) return null;
            return { level: 'high', rule: 'RO-MOUNT', message: '启用交换分区（swapon）' };
        case 'tee': {
            const targets = nonOptionArgs(args);
            if (!targets.length || targets.every(t => isTempArg(t) || SAFE_REDIRECT_TARGETS.test(unquote(t)))) return null;
            return { level: 'high', rule: 'RO-WRITE', message: 'tee 写入文件：只能写入临时目录' };
        }
        case 'sed':
            if (has(/^-[a-zA-Z]*i/) || has(/^--in-place/)) return { level: 'high', rule: 'RO-WRITE', message: 'sed -i 修改文件' };
            return null;
        case 'perl':
            if (has(/^-[a-zA-Z]*i/)) return { level: 'high', rule: 'RO-WRITE', message: 'perl -i 修改文件' };
            return null;
        case 'ln': case 'mkdir': case 'touch': case 'mknod': case 'mkfifo': {
            const targets = nonOptionArgs(args);
            if (targets.length && targets.every(isTempArg)) return null;
            return { level: 'high', rule: 'RO-WRITE', message: `创建文件或目录（${cmd}）：只能在临时目录中创建` };
        }
        case 'wget':
            if (has(/^-(O|o)$/) || has(/^--output-document/)) {
                const idx = a.findIndex(x => /^-(O|o)$/.test(x));
                if (idx >= 0 && (a[idx + 1] === '-' || isTempArg(args[idx + 1] || ''))) return null;
                return { level: 'high', rule: 'RO-WRITE', message: 'wget 下载写入文件' };
            }
            return null;
        case 'curl':
            if (has(/^-(d|F|T)$/) || has(/^--(data|data-raw|data-binary|form|upload-file|json)/) || (has(/^-X$/) && has(/^(POST|PUT|DELETE|PATCH)$/i))) {
                return { level: 'medium', rule: 'RO-HTTP', message: 'curl 发送数据（POST/PUT/上传），请确认目标只是本机状态接口' };
            }
            if (has(/^-(o|O)$/) || has(/^--output$/)) {
                const idx = a.findIndex(x => /^-(o|O)$/.test(x) || x === '--output');
                if (idx >= 0 && (isTempArg(args[idx + 1] || '') || a[idx + 1] === '/dev/null')) return null;
                return { level: 'high', rule: 'RO-WRITE', message: 'curl 下载写入文件' };
            }
            return null;
        case 'jmap': case 'gcore': case 'gdb': case 'strace': case 'ltrace': case 'tcpdump': case 'perf': case 'bpftrace':
            return { level: 'medium', rule: 'RO-HEAVY', message: `${cmd} 会暂停或明显拖慢目标进程，请确认在故障时执行是可接受的` };
        case 'top':
            if (!has(/^-[a-zA-Z]*b/)) return { level: 'warning', rule: 'ST-INTERACTIVE', message: 'top 需要加 -b（批处理模式），否则可能没有输出' };
            return null;
        case 'less': case 'more': case 'vi': case 'vim': case 'nano': case 'watch': case 'htop': case 'iotop':
            if (cmd === 'iotop' && has(/^-[a-zA-Z]*b/)) return null;
            return { level: 'warning', rule: 'ST-INTERACTIVE', message: `${cmd} 是交互式程序，在采集脚本中会卡住或没有输出` };
        default:
            return null;
    }
}

/** 检查一个命令段中的写文件重定向 */
function checkRedirects(seg) {
    const out = [];
    // 去掉引号内容，避免把字符串里的 > 当成重定向
    const code = seg.replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, m => m.replace(/>/g, ''));
    const re = /(^|[^<>&\d-])(\d?|&)(>>?|>\|)\s*(&?[^\s;&|<>]+)?/g;
    let m;
    while ((m = re.exec(code)) !== null) {
        const target = (m[4] || '').trim();
        if (!target) continue;
        if (target.startsWith('(')) continue; // 进程替换 >(...)
        if (SAFE_REDIRECT_TARGETS.test(target) || /^&/.test(target)) continue;
        // 引号被清空后的目标需要回到原文本取值
        const original = seg.slice(Math.max(0, m.index), m.index + m[0].length + 80);
        const mm = original.match(/>>?\|?\s*("[^"]*"|'[^']*'|[^\s;&|<>]+)/);
        const realTarget = mm ? mm[1] : target;
        if (isTempArg(realTarget) || SAFE_REDIRECT_TARGETS.test(unquote(realTarget))) continue;
        out.push({ level: 'high', rule: 'RO-REDIRECT', message: `重定向写入文件 ${unquote(realTarget)}：只能写入临时目录或 /dev/null` });
    }
    return out;
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 检查单个脚本。返回 issues：{ level, file, line, rule, message, snippet }
 * level: risk_high（拒绝）| risk_medium（需确认）| warning
 */
function lintScript(file, content) {
    const issues = [];
    const text = String(content || '');
    const lines = text.split('\n');
    const wrappers = findWrapperFunctions(text);
    const seen = new Set();
    const add = (lineNo, r) => {
        const key = `${lineNo}:${r.rule}`;
        if (seen.has(key)) return;
        seen.add(key);
        issues.push({
            level: r.level === 'high' ? 'risk_high' : r.level === 'medium' ? 'risk_medium' : 'warning',
            file,
            line: lineNo,
            rule: r.rule,
            message: r.message,
            snippet: (lines[lineNo - 1] || '').trim().slice(0, 160)
        });
    };

    currentTempVars = findTempVars(text);
    const roHighLines = new Set();
    for (const { lineNo, text: line } of logicalLines(text)) {
        if (!line.trim()) continue;
        for (const seg of splitSegments(line)) {
            const tokens = tokenize(seg);
            if (!tokens.length) continue;
            // 函数定义行 name() { ... 的函数名不是命令
            if (/^[A-Za-z_][\w-]*\s*$/.test(tokens[0]) && /^\s*[A-Za-z_][\w-]*\s*$/.test(seg) && /\(\)\s*\{?\s*$/.test(line)) continue;
            const { cmd, args } = resolveCommand(tokens, wrappers);
            if (!cmd) continue;
            const r = checkCommand(cmd, args);
            if (r) { add(lineNo, r); if (r.level === 'high') roHighLines.add(lineNo); }
            for (const rr of checkRedirects(seg)) { add(lineNo, rr); roHighLines.add(lineNo); }
        }
        if (/^\s*set\s+(-[a-zA-Z]*e[a-zA-Z]*|-o\s+errexit)\b/.test(line)) {
            add(lineNo, { level: 'warning', rule: 'ST-SETE', message: '采集脚本不能使用 set -e：一条命令失败会导致后面的采集项全部没有输出' });
        }
        if (/^\s*set\s+(-[a-zA-Z]*x[a-zA-Z]*|-o\s+xtrace)\b/.test(line)) {
            add(lineNo, { level: 'warning', rule: 'ST-SETX', message: '不要使用 set -x：跟踪输出会污染采集结果，并可能暴露口令参数' });
        }
    }

    // 复用通用风险评估引擎，补充只读规则没覆盖的模式（curl|bash、eval 等）
    try {
        const { findings } = RiskAnalyzer.analyzeRisk(text);
        for (const f of findings || []) {
            // 删除、磁盘、dd、权限、杀进程、防火墙、关机、sshd 已由只读规则按命令位置更精确地判断
            // （允许删除临时目录、不误报 echo/grep 参数中的词）；读取 sudoers 在安全基线中是正常操作。
            // 这里只保留 curl|bash（H5）、eval（H6/M7）、明文凭据（M6）。
            if (!/^(H5|H6|M6|M7)$/.test(f.ruleId)) continue;
            if (roHighLines.has(f.line)) continue;
            add(f.line, { level: f.level === 'high' ? 'high' : 'medium', rule: f.ruleId, message: f.message });
        }
    } catch (e) {
        console.warn('[skillpack] 风险评估引擎执行失败:', e.message);
    }

    issues.sort((x, y) => x.line - y.line);
    return issues;
}

/** 包级一致性检查：检查项、##EXPORT、占位符 */
function lintConsistency(manifest, files) {
    const issues = [];
    if (!manifest) return issues;
    const scripts = (manifest.scripts || []).map(s => [s.file, String(files[s.file] || '')]);
    const paramKeys = new Set((manifest.params || []).map(p => p.key));

    // ##EXPORT key
    for (const [file, content] of scripts) {
        const re = /##EXPORT\s+key=([A-Za-z0-9_]+)/g;
        let m;
        while ((m = re.exec(content)) !== null) {
            const key = m[1];
            const line = content.slice(0, m.index).split('\n').length;
            if (!/^[A-Z][A-Z0-9_]*$/.test(key) || key.startsWith('WX_')) {
                issues.push({ level: 'error', file, line, rule: 'CS-EXPORT', message: `##EXPORT 的 key「${key}」不合法（大写字母、数字、下划线，不能以 WX_ 开头）` });
            } else if (paramKeys.has(key)) {
                issues.push({ level: 'error', file, line, rule: 'CS-EXPORT', message: `##EXPORT 的 key「${key}」与参数重名` });
            }
        }
    }

    // 检查项
    if (manifest.mode === 'check') {
        const declared = new Set((manifest.checks || []).map(c => c.id));
        const used = new Map();
        for (const [file, content] of scripts) {
            const patterns = [
                /##CHECK\s+id=([a-z0-9][a-z0-9._-]*)/g,
                /(?:^|\n)\s*check\s+["']?([a-z0-9][a-z0-9._-]*)["']?\s/g
            ];
            for (const re of patterns) {
                let m;
                while ((m = re.exec(content)) !== null) {
                    if (!used.has(m[1])) used.set(m[1], { file, line: content.slice(0, m.index + 1).split('\n').length });
                }
            }
        }
        for (const [id, at] of used) {
            if (!declared.has(id)) {
                issues.push({ level: 'warning', file: at.file, line: at.line, rule: 'CS-CHECK', message: `检查项「${id}」没有在 skill.yaml 的 checks 中声明，结果中会被标记为未声明` });
            }
        }
        if (used.size > 0) {
            for (const id of declared) {
                if (!used.has(id)) {
                    issues.push({ level: 'warning', file: 'skill.yaml', line: 0, rule: 'CS-CHECK', message: `检查项「${id}」在脚本中没有找到对应的输出（如果是动态生成的 id 可以忽略）` });
                }
            }
        }
    }

    // prompt.md 中的参数占位符
    const prompt = String(files[manifest.ai && manifest.ai.prompt] || '');
    const re = /\{\{\s*param\.([A-Za-z0-9_]+)\s*\}\}/g;
    let m;
    while ((m = re.exec(prompt)) !== null) {
        if (!paramKeys.has(m[1])) {
            issues.push({ level: 'warning', file: manifest.ai.prompt, line: prompt.slice(0, m.index).split('\n').length, rule: 'CS-PLACEHOLDER', message: `提示词中的 {{param.${m[1]}}} 没有对应的参数` });
        }
    }
    const secretKeys = (manifest.params || []).filter(p => p.type === 'secret').map(p => p.key);
    for (const k of secretKeys) {
        if (new RegExp(`\\{\\{\\s*param\\.${k}\\s*\\}\\}`).test(prompt)) {
            issues.push({ level: 'error', file: manifest.ai.prompt, line: 0, rule: 'CS-SECRET', message: `提示词中不能引用口令参数 {{param.${k}}}` });
        }
    }
    // 口令参数不能出现在命令行参数中
    for (const [file, content] of scripts) {
        content.split('\n').forEach((line, idx) => {
            for (const k of secretKeys) {
                const ref = new RegExp(`(-p|-a|--password[= ]|--pass[= ]|--auth[= ]|-P)\\s*["']?\\$\\{?${k}\\b`);
                if (ref.test(line)) {
                    issues.push({ level: 'error', file, line: idx + 1, rule: 'CS-SECRET', message: `口令参数 ${k} 不能放在命令行参数中，请用 MYSQL_PWD、REDISCLI_AUTH 等环境变量传递（规范 3.3）` });
                }
                if (new RegExp(`\\becho\\b.*\\$\\{?${k}\\b`).test(stripComment(line))) {
                    issues.push({ level: 'error', file, line: idx + 1, rule: 'CS-SECRET', message: `不能输出口令参数 ${k}` });
                }
            }
        });
    }
    return issues;
}

/** bash -n 语法检查；本机没有 bash 时返回 null */
function bashSyntaxCheck(file, content) {
    let spawnSync;
    try { ({ spawnSync } = require('child_process')); } catch (e) { return null; }
    let r;
    try {
        r = spawnSync('bash', ['-n'], { input: String(content || ''), encoding: 'utf8', timeout: 3000 });
    } catch (e) { return null; }
    if (r.error) return null;
    if (r.status === 0) return [];
    const issues = [];
    const text = String(r.stderr || '');
    const re = /line (\d+):\s*(.*)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
        issues.push({ level: 'warning', file, line: Number(m[1]), rule: 'ST-SYNTAX', message: `语法错误：${m[2].trim()}` });
    }
    if (!issues.length) issues.push({ level: 'warning', file, line: 0, rule: 'ST-SYNTAX', message: `语法错误：${text.trim().slice(0, 200)}` });
    return issues;
}

module.exports = {
    lintScript,
    lintConsistency,
    bashSyntaxCheck,
    // 供测试
    _internal: { splitSegments, tokenize, resolveCommand, checkCommand, checkRedirects, isTempArg, stripComment, findWrapperFunctions, logicalLines, findTempVars }
};
