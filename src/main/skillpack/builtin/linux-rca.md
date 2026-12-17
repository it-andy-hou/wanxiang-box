# Linux 系统通用故障排查

> 只读采集负载、内存与 OOM、磁盘与 I/O、进程与 D 状态、网络连接与丢包、时间同步、系统日志与近期变更，快速定位主机层面常见故障。

- ID：linux-rca
- 标签：故障排查, Linux
- 超时：120

## 采集脚本

```bash
#!/usr/bin/env bash
export LC_ALL=C
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"

T=5
SINCE=15

has_cmd() { command -v "$1" >/dev/null 2>&1; }
run() { local sec="$1"; shift; if has_cmd timeout; then timeout "$sec" "$@"; else "$@"; fi; }
section() { echo; echo "=== $1 ==="; }
redact_args() {
    sed -E -e 's/((password|passwd|pwd|secret|token|apikey|api[_-]key|access[_-]?key)[^=:[:space:]]*[=:])[^[:space:]]+/\1***/Ig' \
           -e 's/(^|[[:space:]])-p[^[:space:]]+/\1-p***/g'
}
or_nodata() {
    local data
    data=$(cat)
    if [ -n "$data" ]; then echo "$data"; else echo "[INFO] ${1:-无数据}"; fi
}
is_container() {
    [ -f /.dockerenv ] || [ -f /run/.containerenv ] && return 0
    grep -qE '(docker|kubepods|containerd|lxc)' /proc/1/cgroup 2>/dev/null
}

DMESG_OK=0
DMESG_T=""
if run "$T" dmesg >/dev/null 2>&1; then
    DMESG_OK=1
    run "$T" dmesg -T >/dev/null 2>&1 && DMESG_T="-T"
fi

section "主机与环境"
echo "Time       : $(date '+%Y-%m-%d %H:%M:%S %Z')"
echo "Hostname   : $(hostname 2>/dev/null || echo unknown)"
echo "OS Release : $(awk -F= '/^PRETTY_NAME/ { gsub(/"/, "", $2); print $2 }' /etc/os-release 2>/dev/null || echo N/A)"
echo "Kernel     : $(uname -r 2>/dev/null)"
echo "Uptime     : $(uptime 2>/dev/null)"
if [ "$(id -u)" -eq 0 ]; then echo "User       : root"; else echo "User       : $(id -un)（非 root，部分数据可能不可读）"; fi
if is_container; then echo "Environment: container"; else echo "Environment: host/vm"; fi

section "CPU 与负载"
cores=$(nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo 2>/dev/null)
[ -z "$cores" ] && cores=1
echo "Logical CPU Cores: $cores"
if [ -r /proc/loadavg ]; then
    load1=$(awk '{ print $1 }' /proc/loadavg)
    ratio=$(awk -v l="$load1" -v c="$cores" 'BEGIN { printf "%.2f", l / c }')
    echo "LoadAvg: $(cut -d' ' -f1-3 /proc/loadavg)，1 分钟负载/核数：$ratio"
    if awk -v r="$ratio" 'BEGIN { exit !(r >= 2) }'; then echo "[CRIT] 1 分钟负载达到核数的 2 倍以上"
    elif awk -v r="$ratio" 'BEGIN { exit !(r >= 1) }'; then echo "[WARN] 1 分钟负载超过核数"; fi
fi
if has_cmd mpstat; then
    echo "--- mpstat 1 秒采样 ---"
    run "$T" mpstat 1 1 2>/dev/null | tail -n 3
fi

section "内存与 OOM"
if has_cmd free; then free -m; else grep -E 'MemTotal|MemFree|MemAvailable|Buffers|^Cached|SwapTotal|SwapFree' /proc/meminfo; fi
grep -E '^(Dirty|Writeback):' /proc/meminfo 2>/dev/null
avail=$(awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2 } END { if (t > 0 && a != "") printf "%d", a * 100 / t }' /proc/meminfo 2>/dev/null)
if [ -n "$avail" ]; then
    if [ "$avail" -lt 5 ]; then echo "[CRIT] 可用内存仅剩 ${avail}%"
    elif [ "$avail" -lt 15 ]; then echo "[WARN] 可用内存偏低（${avail}%）"; fi
fi
echo "--- OOM 打分最高的 5 个进程 ---"
for f in /proc/[0-9]*/oom_score; do
    s=$(cat "$f" 2>/dev/null) || continue
    p=${f#/proc/}; p=${p%/oom_score}
    echo "$s $p"
done 2>/dev/null | sort -nr | head -n 5 | while read -r score pid; do
    cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | cut -c1-100)
    echo "Score: $score | PID: $pid | Cmd: ${cmd:-N/A}"
done | redact_args
echo "--- OOM Killer 记录 ---"
if [ "$DMESG_OK" -eq 1 ]; then
    oom=$(run "$T" dmesg $DMESG_T 2>/dev/null | grep -iE 'oom[-_]killer|killed process|out of memory' | tail -n 10)
    if [ -n "$oom" ]; then echo "[CRIT] 内核日志中有 OOM Killer 记录"; echo "$oom" | cut -c1-200; else echo "[INFO] 没有 OOM 记录"; fi
else
    echo "[SKIPPED] 无权读取 dmesg（需要 root 或调整 kernel.dmesg_restrict）"
fi

section "文件系统与 I/O"
FS_EXCLUDE='^(tmpfs|devtmpfs|squashfs|iso9660|overlay|shm|proc|sysfs|devpts|cgroup|none|udev)'
df_out=$(run "$T" df -hP 2>/dev/null | grep -vE "$FS_EXCLUDE")
if [ -n "$df_out" ]; then
    echo "$df_out"
    echo "$df_out" | awk 'NR > 1 { p = $(NF - 1); sub(/%/, "", p); if (p + 0 >= 90) print "[WARN] 磁盘使用率 >= 90%：" $NF "（" p "%）" }'
else
    echo "[ERROR] df 没有输出或超时（可能有网络文件系统无响应）"
fi
echo "--- inode ---"
run "$T" df -iP 2>/dev/null | grep -vE "$FS_EXCLUDE" | awk 'NR == 1 { print; next } { p = $(NF - 1); sub(/%/, "", p); print; if (p + 0 >= 90) print "[WARN] inode 使用率 >= 90%：" $NF "（" p "%）" }'
echo "--- 只读挂载 ---"
awk '$4 ~ /(^|,)ro(,|$)/ && $3 !~ /^(tmpfs|devtmpfs|squashfs|iso9660|overlay|proc|sysfs|devpts|cgroup|cgroup2|securityfs|pstore|bpf|tracefs|debugfs|hugetlbfs|mqueue|configfs|autofs|binfmt_misc|efivarfs|nsfs|ramfs)$/ { print "[WARN] 只读挂载：" $2 "（" $3 "）" }' /proc/mounts 2>/dev/null | grep -vE '：/(sys|proc|dev)' | or_nodata "没有只读挂载的数据文件系统"
echo "--- I/O 与 iowait ---"
if has_cmd iostat; then
    run "$T" iostat -xz 1 2 2>/dev/null | awk '/avg-cpu/ { n++ } n == 2 { print }'
else
    echo "[SKIPPED] 未安装 iostat，改为显示 /proc/diskstats 累计值"
    awk '$3 ~ /^(sd|vd|nvme|xvd|hd)[a-z0-9]*$/ { print $3, "reads:", $4, "writes:", $8, "io_in_progress:", $12 }' /proc/diskstats 2>/dev/null | head -n 10
fi

section "进程与异常状态"
echo "--- 实时 CPU 占用前 10（top 第二次采样） ---"
if has_cmd top; then
    run "$T" top -b -n 2 -d 1 2>/dev/null | awk '/^top -/ { n++ } n == 2' | sed -n '7,17p' | cut -c1-160 | redact_args
else
    ps -eo pid,user,%cpu,%mem,stat,args --sort=-%cpu 2>/dev/null | head -n 11 | cut -c1-160 | redact_args
fi
echo "--- 内存占用前 10 ---"
ps -eo pid,user,%mem,%cpu,rss,stat,args --sort=-%mem 2>/dev/null | head -n 11 | cut -c1-160 | redact_args
echo "--- 线程数前 5 ---"
ps -eo nlwp,pid,user,args --sort=-nlwp 2>/dev/null | head -n 6 | cut -c1-160 | redact_args
echo "--- D 状态（不可中断睡眠）进程 ---"
dproc=$(ps -eo state,pid,ppid,wchan:20,args 2>/dev/null | awk '$1 ~ /^D/' | head -n 20 | cut -c1-160 | redact_args)
if [ -n "$dproc" ]; then echo "[WARN] 有 $(echo "$dproc" | grep -c .) 个 D 状态进程（通常在等待 I/O）"; echo "$dproc"; else echo "[INFO] 没有 D 状态进程"; fi
echo "--- 僵尸进程 ---"
ps -eo state,pid,ppid,comm 2>/dev/null | awk '$1 ~ /^Z/' | head -n 10 | or_nodata "没有僵尸进程"
echo "--- 文件句柄与进程数上限 ---"
[ -r /proc/sys/fs/file-nr ] && awk '{ print "已分配句柄:", $1, "| 最大值:", $3 }' /proc/sys/fs/file-nr
[ -r /proc/sys/kernel/pid_max ] && echo "pid_max: $(cat /proc/sys/kernel/pid_max)，当前进程数: $(ls -d /proc/[0-9]* 2>/dev/null | wc -l)"

section "网络连接与丢包"
sysctl net.core.somaxconn net.ipv4.tcp_max_syn_backlog net.ipv4.ip_local_port_range fs.file-max 2>/dev/null
echo "--- TCP 连接状态 ---"
if has_cmd ss; then
    run "$T" ss -s 2>/dev/null
    run "$T" ss -ant 2>/dev/null | awk 'NR > 1 { c[$1]++ } END { for (s in c) printf "  %-12s %d\n", s, c[s] }' | sort -k2 -nr
elif has_cmd netstat; then
    run "$T" netstat -ant 2>/dev/null | awk '/^tcp/ { c[$6]++ } END { for (s in c) printf "  %-12s %d\n", s, c[s] }' | sort -k2 -nr
else
    awk 'BEGIN { split("01 02 03 04 05 06 07 08 09 0A 0B", k, " "); split("ESTABLISHED SYN_SENT SYN_RECV FIN_WAIT1 FIN_WAIT2 TIME_WAIT CLOSE CLOSE_WAIT LAST_ACK LISTEN CLOSING", v, " "); for (i = 1; i <= 11; i++) n[k[i]] = v[i] }
         FNR > 1 { st = n[toupper($4)]; if (st == "") st = $4; c[st]++ }
         END { for (s in c) printf "  %-12s %d\n", s, c[s] }' /proc/net/tcp /proc/net/tcp6 2>/dev/null | sort -k2 -nr
fi
echo "--- 已建立连接最多的远端地址 (Top 10) ---"
if has_cmd ss; then
    run "$T" ss -nt state established 2>/dev/null | awk 'NR > 1 { n = split($NF, a, ":"); addr = substr($NF, 1, length($NF) - length(a[n]) - 1); c[addr]++ } END { for (k in c) print c[k], k }' | sort -nr | head -n 10
fi
echo "--- 监听队列溢出（累计值） ---"
if [ -r /proc/net/netstat ]; then
    awk '/^TcpExt:/ { if (!h) { for (i = 2; i <= NF; i++) name[i] = $i; h = 1 } else { for (i = 2; i <= NF; i++) if (name[i] ~ /^(ListenOverflows|ListenDrops|TCPTimeWaitOverflow|TCPBacklogDrop)$/) print name[i] ":", $i } }' /proc/net/netstat
fi
echo "--- 网卡错误与丢包（间隔 2 秒增量） ---"
if [ -r /proc/net/dev ]; then
    a=$(awk 'NR > 2 { gsub(/:/, " "); print $1, $4, $5, $12, $13 }' /proc/net/dev)
    sleep 2
    b=$(awk 'NR > 2 { gsub(/:/, " "); print $1, $4, $5, $12, $13 }' /proc/net/dev)
    printf '%s\n%s\n' "$a" "----" "$b" | awk '
        $1 == "----" { second = 1; next }
        !second { re[$1] = $2; rd[$1] = $3; te[$1] = $4; td[$1] = $5; next }
        { dre = $2 - re[$1]; drd = $3 - rd[$1]; dte = $4 - te[$1]; dtd = $5 - td[$1]
          if ($2 + $3 + $4 + $5 > 0) printf "%-10s 累计 RxErr:%s RxDrop:%s TxErr:%s TxDrop:%s | 2秒增量 RxErr:%d RxDrop:%d TxErr:%d TxDrop:%d\n", $1, $2, $3, $4, $5, dre, drd, dte, dtd
          if (dre + drd + dte + dtd > 0) print "[WARN] 网卡 " $1 " 正在出现错误或丢包" }' | or_nodata "所有网卡没有错误或丢包"
fi

section "时间同步与系统日志"
if has_cmd chronyc; then
    run "$T" chronyc tracking 2>/dev/null | or_nodata "chronyc 没有输出"
elif has_cmd timedatectl; then
    run "$T" timedatectl status 2>/dev/null | grep -iE 'synchronized|service|NTP'
elif has_cmd ntpstat; then
    run "$T" ntpstat 2>&1
else
    echo "[SKIPPED] 未找到时间同步工具"
fi
if is_container; then
    echo "[SKIPPED] 容器环境不检查 systemd 和 journal"
else
    echo "--- 失败的 systemd 服务 ---"
    if has_cmd systemctl && [ -d /run/systemd/system ]; then
        run "$T" systemctl --failed --no-pager --no-legend --plain 2>/dev/null | or_nodata "没有失败的服务"
    fi
    echo "--- journal 错误（近 ${SINCE} 分钟，最多 30 条） ---"
    if has_cmd journalctl; then
        run "$T" journalctl -p err..warning --since "${SINCE} minutes ago" --no-pager -n 30 2>/dev/null | cut -c1-200 | or_nodata "没有错误日志（或无权读取）"
    fi
fi
echo "--- 内核错误（dmesg 最近 20 条） ---"
if [ "$DMESG_OK" -eq 1 ]; then
    run "$T" dmesg $DMESG_T --level=err,warn 2>/dev/null | grep -iE 'error|fail|oom|panic|oops|bug|i/o|hung|blocked' | tail -n 20 | cut -c1-200 | or_nodata "没有内核错误"
else
    echo "[SKIPPED] 无权读取 dmesg"
fi

section "近期变更"
echo "--- 近 ${SINCE} 分钟内修改的 /etc 文件 ---"
run "$T" find /etc -xdev -maxdepth 3 -type f -mmin "-${SINCE}" 2>/dev/null | head -n 20 | or_nodata "没有"
echo "--- 最近登录 ---"
if has_cmd last; then run "$T" last -n 5 2>/dev/null | head -n 6; else echo "[SKIPPED] 没有 last 命令"; fi

exit 0
```

## 分析提示词

你是资深 Linux SRE，负责根据主机层面的只读采集数据定位故障根因。

### 各段数据的判断要点
1. **CPU 与负载**
   - 1 分钟负载/核数 ≥ 1 表示 CPU 饱和或有大量 D 状态进程，≥ 2 属于严重。负载高但 CPU 使用率不高时，优先怀疑 I/O 等待（看 iowait 和 D 状态进程）。
   - 判断当前热点优先以「实时 CPU 占用」（top 第二次采样）为准。
2. **内存与 OOM**
   - 判断内存是否紧张看 available，不要只看 free；buff/cache 可以回收。
   - 有 OOM Killer 记录时，结合 OOM 打分最高的进程判断被杀的是谁、谁占用了内存。
   - Dirty/Writeback 很大时，说明写入积压，可能与磁盘慢有关。
3. **文件系统与 I/O**
   - 磁盘或 inode 使用率 ≥ 90% 会导致写入失败。只读挂载通常是文件系统错误或存储故障，属于严重问题。
   - iostat 中 %util 接近 100、await 明显升高说明磁盘饱和或响应慢；df 超时通常是 NFS 等网络存储无响应。
4. **进程**
   - D 状态进程多说明在等待 I/O 或内核资源，结合 wchan 判断等待点；线程数异常多的进程可能存在线程泄漏；已分配句柄接近 fs.file-max 会导致 Too many open files。
5. **网络**
   - 大量 TIME_WAIT 关注短连接；大量 CLOSE_WAIT 说明本机应用没有关闭连接。
   - ListenOverflows/ListenDrops 是开机以来的累计值，不能单独说明正在发生；网卡「2 秒增量」不为 0 才说明正在丢包或出错。
6. **时间、日志与变更**
   - 时间不同步会导致证书、分布式锁、日志时间异常；journal/dmesg 中的 I/O error、hung task 通常指向存储问题；近期修改的 `/etc` 文件和登录记录有助于判断是否由变更引起。

### 多台主机合并分析时
- 先找共性：所有主机同时负载高，优先怀疑共享依赖（存储、网络、上游流量突增）；只有个别主机异常，优先怀疑单机资源或硬件问题。
- 对比各主机的内核参数、时间同步状态是否一致。

### 建议中的注意事项
- 清理磁盘、杀进程、重启服务、修改内核参数都属于变更操作，必须写明风险和回滚方式，并优先给出只读核查命令。
- 不要建议 `echo 3 > /proc/sys/vm/drop_caches` 作为解决内存问题的方法。
