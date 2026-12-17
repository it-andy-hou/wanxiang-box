// 远程终端增强功能的主进程部分：历史命令存储、快捷命令与高亮规则校验
// 设计说明见 docs/requirements/远程终端模块.md 第 12 节

const fs = require('fs');
const path = require('path');

// ============================================================
// 历史命令（全局共享）
// 单独存放在 userData/terminal/history.json：每次回车都可能写入，
// 不放进 database.json，避免频繁重写主数据文件
// ============================================================
const HISTORY_MAX_ENTRIES = 5000;
const HISTORY_MAX_COMMAND_LENGTH = 500;
const HISTORY_SAVE_DELAY_MS = 2000;
const HISTORY_HOSTS_PER_ENTRY = 20;
const DAY = 86400000;

function historyScore(e, now) {
    const ageDays = Math.max(0, (now - (e.t || 0)) / DAY);
    return Math.log2((e.n || 1) + 1) * 2 + 3 / (1 + ageDays / 3);
}

class CommandHistoryStore {
    constructor(filePath) {
        this.filePath = filePath;
        this.map = new Map();
        this.timer = null;
        this._load();
    }

    _load() {
        try {
            const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
            const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.entries) ? raw.entries : []);
            for (const e of list) {
                if (!e || typeof e.c !== 'string' || !e.c || e.c.length > HISTORY_MAX_COMMAND_LENGTH) continue;
                this.map.set(e.c, {
                    c: e.c,
                    n: Number.isFinite(e.n) && e.n > 0 ? Math.floor(e.n) : 1,
                    t: Number.isFinite(e.t) ? e.t : 0,
                    h: Array.isArray(e.h) ? e.h.slice(0, HISTORY_HOSTS_PER_ENTRY) : []
                });
            }
        } catch (e) {
            if (e.code !== 'ENOENT') console.warn('[终端] 读取历史命令失败:', e.message);
        }
    }

    list() {
        return Array.from(this.map.values());
    }

    get size() {
        return this.map.size;
    }

    add(command, hostId) {
        if (typeof command !== 'string') return false;
        const cmd = command.trim();
        // eslint-disable-next-line no-control-regex
        if (!cmd || cmd.length > HISTORY_MAX_COMMAND_LENGTH || /[\x00-\x1f\x7f]/.test(cmd)) return false;
        const now = Date.now();
        let e = this.map.get(cmd);
        if (!e) {
            e = { c: cmd, n: 0, t: now, h: [] };
            this.map.set(cmd, e);
        }
        e.n += 1;
        e.t = now;
        if (hostId !== undefined && hostId !== null && (typeof hostId === 'number' || typeof hostId === 'string')) {
            e.h = [hostId, ...e.h.filter(x => x !== hostId)].slice(0, HISTORY_HOSTS_PER_ENTRY);
        }
        this._prune(now);
        this._scheduleSave();
        return true;
    }

    remove(command) {
        const ok = this.map.delete(command);
        if (ok) this._scheduleSave();
        return ok;
    }

    clear() {
        this.map.clear();
        this._scheduleSave();
    }

    _prune(now) {
        if (this.map.size <= HISTORY_MAX_ENTRIES) return;
        // 超出上限时一次淘汰 10%，避免每条新命令都排序
        const keep = Math.floor(HISTORY_MAX_ENTRIES * 0.9);
        const sorted = this.list().sort((a, b) => historyScore(b, now) - historyScore(a, now));
        this.map = new Map(sorted.slice(0, keep).map(e => [e.c, e]));
    }

    _scheduleSave() {
        if (this.timer) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            this.flush();
        }, HISTORY_SAVE_DELAY_MS);
    }

    /** 立即写盘（退出时调用） */
    flush() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        try {
            fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
            const tmp = this.filePath + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: this.list() }), 'utf8');
            fs.renameSync(tmp, this.filePath);
        } catch (e) {
            console.warn('[终端] 保存历史命令失败:', e.message);
        }
    }
}

// ============================================================
// 关键词高亮配置
// ============================================================
const HIGHLIGHT_COLORS = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'gray'];
const HIGHLIGHT_BUILTIN_IDS = [
    'url', 'prompt', 'ipv4', 'ipv6', 'mac', 'datetime', 'percent', 'error', 'warn', 'success', 'info',
    'string', 'keyvalue', 'path', 'number'
];
const HIGHLIGHT_MAX_CUSTOM = 50;
// 配置版本：2 起"绝对路径""数字"默认开启，旧配置里保存的这两项关闭状态不再沿用
const HIGHLIGHT_CONFIG_VERSION = 2;
const HIGHLIGHT_V2_RESET_IDS = ['path', 'number'];

function normalizeHighlightConfig(input) {
    const src = input && typeof input === 'object' ? input : {};
    const builtin = {};
    const b = src.builtin && typeof src.builtin === 'object' ? src.builtin : {};
    const legacy = !(src.version >= HIGHLIGHT_CONFIG_VERSION);
    for (const id of HIGHLIGHT_BUILTIN_IDS) {
        if (legacy && HIGHLIGHT_V2_RESET_IDS.includes(id)) continue;
        if (typeof b[id] === 'boolean') builtin[id] = b[id];
    }
    const custom = [];
    const errors = [];
    const list = Array.isArray(src.custom) ? src.custom.slice(0, HIGHLIGHT_MAX_CUSTOM) : [];
    list.forEach((r, i) => {
        if (!r || typeof r !== 'object') return;
        const name = String(r.name || '').trim().slice(0, 40) || `规则 ${i + 1}`;
        const pattern = typeof r.pattern === 'string' ? r.pattern : '';
        const caseSensitive = !!r.caseSensitive;
        let err = null;
        if (!pattern.trim()) err = '正则不能为空';
        else if (pattern.length > 500) err = '正则长度不能超过 500';
        else {
            try {
                if (new RegExp(pattern, caseSensitive ? 'g' : 'gi').test('')) err = '正则不能匹配空字符串';
            } catch (e) {
                err = `正则无效：${e.message}`;
            }
        }
        if (err) {
            errors.push(`「${name}」${err}`);
            return;
        }
        custom.push({
            id: String(r.id || `r${Date.now().toString(36)}${i}`).slice(0, 40),
            name,
            pattern,
            caseSensitive,
            color: HIGHLIGHT_COLORS.includes(r.color) ? r.color : 'yellow',
            enabled: r.enabled !== false
        });
    });
    return { config: { version: HIGHLIGHT_CONFIG_VERSION, enabled: src.enabled !== false, builtin, custom }, errors };
}

// ============================================================
// 快捷命令（存主数据库，随全量备份）
// ============================================================
const QC_MAX_GROUPS = 50;
const QC_MAX_COMMANDS = 1000;
const QC_NAME_MAX = 50;
const QC_CONTENT_MAX = 10000;
const QC_DESC_MAX = 200;
const QC_EXPORT_TYPE = 'wxbox-terminal-quick-commands';

// 首次使用时写入的内置预设。约定：
// - 只放查看、排查类命令，不放 rm -rf、reboot、iptables -F 等破坏性命令
// - 不加 sudo，需要 root 的在说明里注明
// - 老系统可能缺少的命令（ss、ip、journalctl 等）尽量写兜底，依赖额外软件包的在说明里注明
// - {{参数名}} / {{参数名:默认值}} 为参数占位符，点击时由渲染端弹框填写
const QC_SEED = [
    {
        name: '常用',
        commands: [
            { name: '系统概况', content: 'uptime; free -h; df -h -x tmpfs -x devtmpfs', description: '负载、内存、磁盘一次看完' },
            { name: '磁盘', content: 'df -h' },
            { name: '内存', content: 'free -h' },
            { name: '负载', content: 'uptime' },
            { name: '进程', content: 'top -c', description: '按 q 退出，P 按 CPU 排序，M 按内存排序' },
            { name: '监听端口', content: 'ss -lntup 2>/dev/null || netstat -lntup', description: '看进程名需 root' },
            { name: '系统版本', content: 'cat /etc/os-release' }
        ]
    },
    {
        name: '系统信息',
        commands: [
            { name: '内核版本', content: 'uname -a' },
            { name: '主机名与IP', content: 'hostname; hostname -I 2>/dev/null || ip -4 -o addr show' },
            { name: 'CPU 信息', content: 'lscpu' },
            { name: '时间与时区', content: 'date; timedatectl 2>/dev/null', description: '含 NTP 同步状态' },
            { name: '在线用户', content: 'w' },
            { name: '最近重启', content: "last -x -n 20 | grep -E 'reboot|shutdown'" },
            { name: '环境变量', content: 'env | sort' },
            { name: '资源限制', content: 'ulimit -a' }
        ]
    },
    {
        name: '资源监控',
        commands: [
            { name: 'htop', content: 'htop', description: '需安装 htop；F10 或 q 退出' },
            { name: 'CPU 前10进程', content: 'ps aux --sort=-%cpu | head -n 11' },
            { name: '内存前10进程', content: 'ps aux --sort=-%mem | head -n 11' },
            { name: '系统整体', content: 'vmstat 1 5', description: '每秒采样一次，共 5 次；看 r、b、si/so、wa 列' },
            { name: '每核 CPU', content: 'mpstat -P ALL 1 3', description: '需安装 sysstat' },
            { name: '磁盘 IO', content: 'iostat -x 1 3', description: '需安装 sysstat；看 %util 和 await' },
            { name: '网卡流量', content: 'sar -n DEV 1 3', description: '需安装 sysstat' },
            { name: '进程 IO', content: 'iotop -o', description: '需安装 iotop 和 root；q 退出' }
        ]
    },
    {
        name: '磁盘文件',
        commands: [
            { name: 'inode 使用', content: 'df -i', description: '磁盘有空间却写不进文件时检查' },
            { name: '当前目录大小', content: 'du -sh * .[!.]* 2>/dev/null | sort -h' },
            { name: '查找大文件', content: 'find {{目录:/}} -xdev -type f -size +{{大小:500M}} -exec ls -lh {} + 2>/dev/null | sort -k5 -rh | head -n 20' },
            { name: '最近修改的文件', content: 'find {{目录:.}} -xdev -type f -mmin -{{分钟:60}} 2>/dev/null | head -n 50' },
            { name: '块设备', content: 'lsblk' },
            { name: '挂载信息', content: 'mount | column -t' },
            { name: '大日志文件', content: 'find /var/log -type f -size +100M -exec ls -lh {} + 2>/dev/null' }
        ]
    },
    {
        name: '网络',
        commands: [
            { name: '连接状态统计', content: "ss -ant 2>/dev/null | awk 'NR>1 {print $1}' | sort | uniq -c | sort -rn", description: '大量 TIME_WAIT / CLOSE_WAIT 时排查' },
            { name: 'IP 地址', content: 'ip addr 2>/dev/null || ifconfig' },
            { name: '路由', content: 'ip route 2>/dev/null || route -n' },
            { name: 'DNS 配置', content: 'cat /etc/resolv.conf' },
            { name: 'Ping', content: 'ping -c 4 {{目标地址}}' },
            { name: '端口连通', content: "timeout 3 bash -c '</dev/tcp/{{地址}}/{{端口}}' && echo '端口可达' || echo '端口不可达'", description: '不依赖 telnet' },
            { name: 'HTTP 检查', content: "curl -sS -o /dev/null -w 'HTTP %{http_code}  耗时 %{time_total}s\\n' {{URL}}" },
            { name: 'DNS 解析', content: 'nslookup {{域名}} 2>/dev/null || getent hosts {{域名}}' },
            { name: '路由追踪', content: 'traceroute {{目标地址}} 2>/dev/null || tracepath {{目标地址}}' },
            { name: '防火墙规则', content: 'firewall-cmd --list-all 2>/dev/null || iptables -L -n --line-numbers', description: '需 root' }
        ]
    },
    {
        name: '进程服务',
        commands: [
            { name: '查找进程', content: "ps -ef | grep -v grep | grep -i '{{关键词}}'" },
            { name: '进程树', content: 'ps -ef --forest' },
            { name: '端口占用进程', content: "ss -lntup 'sport = :{{端口}}' 2>/dev/null || netstat -lntup | grep ':{{端口}} '", description: '看进程名需 root' },
            { name: '进程详情', content: "ls -l /proc/{{PID}}/cwd /proc/{{PID}}/exe; tr '\\0' ' ' < /proc/{{PID}}/cmdline; echo", description: '工作目录、程序路径、启动命令' },
            { name: '结束进程', content: 'kill {{PID}}', description: '正常结束（SIGTERM），不响应时再考虑 kill -9' },
            { name: '服务状态', content: 'systemctl status {{服务名}} --no-pager -l' },
            { name: '重启服务', content: 'systemctl restart {{服务名}}', description: '需 root' },
            { name: '失败的服务', content: 'systemctl --failed --no-pager' },
            { name: '运行中的服务', content: 'systemctl list-units --type=service --state=running --no-pager' },
            { name: '开机自启服务', content: 'systemctl list-unit-files --type=service --state=enabled --no-pager' }
        ]
    },
    {
        name: '日志',
        commands: [
            { name: '系统日志', content: 'tail -n 200 -f /var/log/messages 2>/dev/null || tail -n 200 -f /var/log/syslog', description: 'Ctrl+C 退出' },
            { name: '服务日志', content: 'journalctl -u {{服务名}} -n 200 -f --no-pager', description: 'Ctrl+C 退出' },
            { name: '本次启动错误', content: 'journalctl -p err -b --no-pager | tail -n 100' },
            { name: '内核日志', content: '(dmesg -T 2>/dev/null || dmesg) | tail -n 100', description: '部分系统需 root' },
            { name: '跟踪日志文件', content: 'tail -n {{行数:200}} -f {{日志文件}}', description: 'Ctrl+C 退出' },
            { name: '搜索日志', content: "grep -n -i --color=auto '{{关键词}}' {{日志文件}} | tail -n 100" },
            { name: '登录记录', content: 'last -n 20' }
        ]
    },
    {
        name: '问题排查',
        commands: [
            { name: 'OOM 记录', content: "(dmesg -T 2>/dev/null || dmesg) | grep -i -E 'out of memory|killed process' | tail -n 20", description: '进程无故消失时检查' },
            { name: '已删除未释放', content: "find /proc/[0-9]*/fd -ls 2>/dev/null | grep '(deleted)' | head -n 50", description: 'df 显示磁盘满但 du 统计不到时使用，需 root' },
            { name: '僵尸进程', content: "ps -eo stat,pid,ppid,user,cmd | awk '$1 ~ /^Z/'" },
            { name: 'IO 阻塞进程', content: "ps -eo stat,pid,user,wchan:20,cmd | awk '$1 ~ /^D/'", description: 'D 状态进程多时负载会很高' },
            { name: '句柄数前10', content: 'for p in /proc/[0-9]*; do echo "$(ls $p/fd 2>/dev/null | wc -l) ${p#/proc/} $(cat $p/comm 2>/dev/null)"; done | sort -rn | head -n 10', description: '列：句柄数 PID 进程名；看全部进程需 root' },
            { name: '系统句柄', content: 'cat /proc/sys/fs/file-nr; ulimit -n', description: '已分配、空闲、上限；当前 shell 上限' },
            { name: '定时任务', content: 'crontab -l 2>/dev/null; ls -l /etc/crontab /etc/cron.d 2>/dev/null' },
            { name: '最近登录失败', content: 'lastb -n 20 2>/dev/null', description: '需 root' }
        ]
    },
    {
        name: '安全用户',
        commands: [
            { name: '当前用户', content: 'id' },
            { name: 'sudo 权限', content: 'sudo -l' },
            { name: '可登录用户', content: "awk -F: '$7 !~ /(nologin|false)$/ {print $1, $7}' /etc/passwd" },
            { name: 'SSH 失败来源', content: "grep -h 'Failed password' /var/log/secure /var/log/auth.log 2>/dev/null | awk '{print $(NF-3)}' | sort | uniq -c | sort -rn | head -n 10", description: '按 IP 统计 SSH 密码失败次数，需 root' },
            { name: 'SSH 配置', content: "grep -E -v '^[[:space:]]*(#|$)' /etc/ssh/sshd_config" }
        ]
    },
    {
        name: '容器',
        commands: [
            { name: '容器列表', content: 'docker ps -a' },
            { name: '容器日志', content: 'docker logs -f --tail {{行数:200}} {{容器名}}', description: 'Ctrl+C 退出' },
            { name: '容器资源', content: 'docker stats --no-stream' },
            { name: '进入容器', content: 'docker exec -it {{容器名}} sh' },
            { name: '镜像列表', content: 'docker images' },
            { name: 'Docker 磁盘', content: 'docker system df' },
            { name: 'Pod 列表', content: 'kubectl get pods -A -o wide' },
            { name: 'Pod 日志', content: 'kubectl logs -f --tail={{行数:200}} -n {{命名空间:default}} {{Pod名}}', description: 'Ctrl+C 退出' },
            { name: 'Pod 详情', content: 'kubectl describe pod -n {{命名空间:default}} {{Pod名}}' },
            { name: '节点列表', content: 'kubectl get nodes -o wide' },
            { name: '集群事件', content: 'kubectl get events -A --sort-by=.lastTimestamp | tail -n 30' }
        ]
    }
];

function genId(prefix) {
    return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 校验并规范化渲染端提交的完整快捷命令数据。
 * 返回 { groups, commands }；校验失败抛出 Error（消息直接展示给用户）。
 */
function normalizeQuickCommands(payload) {
    const src = payload && typeof payload === 'object' ? payload : {};
    const rawGroups = Array.isArray(src.groups) ? src.groups : [];
    const rawCommands = Array.isArray(src.commands) ? src.commands : [];
    if (rawGroups.length > QC_MAX_GROUPS) throw new Error(`分组最多 ${QC_MAX_GROUPS} 个`);
    if (rawCommands.length > QC_MAX_COMMANDS) throw new Error(`快捷命令最多 ${QC_MAX_COMMANDS} 条`);

    const groups = [];
    const ids = new Set();
    rawGroups.forEach((g, i) => {
        const name = String((g && g.name) || '').trim();
        if (!name) throw new Error('分组名称不能为空');
        if (name.length > QC_NAME_MAX) throw new Error(`分组名称不能超过 ${QC_NAME_MAX} 个字符`);
        let id = String((g && g.id) || '').slice(0, 40) || genId('g');
        if (ids.has(id)) id = genId('g');
        ids.add(id);
        groups.push({ id, name, sort_order: i });
    });

    const groupIds = new Set(groups.map(g => g.id));
    const commands = [];
    const cmdIds = new Set();
    const order = {};
    rawCommands.forEach((c) => {
        if (!c || !groupIds.has(String(c.group_id))) return;   // 所属分组已删除
        const name = String(c.name || '').trim();
        const content = typeof c.content === 'string' ? c.content : '';
        if (!name) throw new Error('命令名称不能为空');
        if (name.length > QC_NAME_MAX) throw new Error(`命令名称不能超过 ${QC_NAME_MAX} 个字符`);
        if (!content.trim()) throw new Error(`「${name}」的命令内容不能为空`);
        if (content.length > QC_CONTENT_MAX) throw new Error(`「${name}」的命令内容不能超过 ${QC_CONTENT_MAX} 个字符`);
        let id = String(c.id || '').slice(0, 40) || genId('c');
        if (cmdIds.has(id)) id = genId('c');
        cmdIds.add(id);
        const gid = String(c.group_id);
        order[gid] = (order[gid] || 0) + 1;
        commands.push({
            id,
            group_id: gid,
            name,
            content,
            description: String(c.description || '').trim().slice(0, QC_DESC_MAX),
            sort_order: order[gid] - 1
        });
    });
    return { groups, commands };
}

function seedQuickCommands() {
    const groups = [];
    const commands = [];
    QC_SEED.forEach((g) => {
        const gid = genId('g');
        groups.push({ id: gid, name: g.name });
        g.commands.forEach(c => commands.push({ id: genId('c'), group_id: gid, name: c.name, content: c.content, description: c.description || '' }));
    });
    return normalizeQuickCommands({ groups, commands });
}

/** 导出为按分组嵌套的 JSON，便于阅读和手工编辑 */
function exportQuickCommands({ groups, commands }) {
    return {
        type: QC_EXPORT_TYPE,
        version: 1,
        exported_at: new Date().toISOString(),
        groups: groups.map(g => ({
            name: g.name,
            commands: commands
                .filter(c => c.group_id === g.id)
                .sort((a, b) => a.sort_order - b.sort_order)
                .map(c => ({ name: c.name, content: c.content, description: c.description || '' }))
        }))
    };
}

/**
 * 把导入文件合并进现有数据：按分组名合并，同组内同名命令覆盖内容。
 * 返回 { data: { groups, commands }, stats: { groups, added, updated } }
 */
function mergeQuickCommandsImport(current, imported) {
    if (!imported || typeof imported !== 'object' || imported.type !== QC_EXPORT_TYPE || !Array.isArray(imported.groups)) {
        throw new Error('文件格式不正确，请选择由万象匣导出的快捷命令文件');
    }
    const groups = current.groups.map(g => ({ ...g }));
    const commands = current.commands.map(c => ({ ...c }));
    const stats = { groups: 0, added: 0, updated: 0 };
    for (const ig of imported.groups) {
        const gname = String((ig && ig.name) || '').trim();
        if (!gname) continue;
        let g = groups.find(x => x.name === gname);
        if (!g) {
            g = { id: genId('g'), name: gname };
            groups.push(g);
            stats.groups++;
        }
        for (const ic of (Array.isArray(ig.commands) ? ig.commands : [])) {
            const name = String((ic && ic.name) || '').trim();
            const content = ic && typeof ic.content === 'string' ? ic.content : '';
            if (!name || !content.trim()) continue;
            const exist = commands.find(c => c.group_id === g.id && c.name === name);
            if (exist) {
                exist.content = content;
                exist.description = String(ic.description || '');
                stats.updated++;
            } else {
                commands.push({ id: genId('c'), group_id: g.id, name, content, description: String(ic.description || ''), sort_order: 1e9 });
                stats.added++;
            }
        }
    }
    // 维持原有顺序，新增的排在组内末尾
    commands.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
    return { data: normalizeQuickCommands({ groups, commands }), stats };
}

module.exports = {
    CommandHistoryStore,
    normalizeHighlightConfig,
    normalizeQuickCommands,
    seedQuickCommands,
    exportQuickCommands,
    mergeQuickCommandsImport,
    QC_EXPORT_TYPE
};
