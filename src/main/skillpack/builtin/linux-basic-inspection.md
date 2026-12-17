# Linux 基础巡检

> 日常健康巡检：一键检查磁盘与 inode、只读挂载、可用内存与 Swap、近期 OOM、CPU 负载、僵尸进程、失败的 systemd 服务和时间同步。

- ID：linux-basic-inspection
- 标签：巡检, Linux
- 超时：60

## 采集脚本

```bash
#!/usr/bin/env bash
export LC_ALL=C
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"

has_cmd() { command -v "$1" >/dev/null 2>&1; }
run() { local sec="$1"; shift; if has_cmd timeout; then timeout "$sec" "$@"; else "$@"; fi; }
section() { echo; echo "=== $1 ==="; }
is_container() {
    [ -f /.dockerenv ] || [ -f /run/.containerenv ] && return 0
    grep -qE '(docker|kubepods|containerd|lxc)' /proc/1/cgroup 2>/dev/null
}

FS_EXCLUDE='^(tmpfs|devtmpfs|overlay|shm|squashfs|none|udev|cgroup)'

section "主机概览"
echo "Host: $(hostname 2>/dev/null || echo unknown) | Time: $(date '+%Y-%m-%d %H:%M:%S %Z')"
echo "OS: $(awk -F= '/^PRETTY_NAME=/{gsub(/"/,"",$2); print $2; exit}' /etc/os-release 2>/dev/null || echo unknown) | Kernel: $(uname -r 2>/dev/null)"
echo "Uptime: $(uptime 2>/dev/null)"

section "磁盘与 inode"
df_out=$(run 10 df -hP 2>/dev/null | grep -vE "$FS_EXCLUDE")
if [ -n "$df_out" ]; then
    echo "$df_out"
    echo "$df_out" | awk 'NR > 1 { p = $(NF - 1); sub(/%/, "", p); if (p + 0 >= 95) print "[CRIT] 分区使用率 >= 95%：" $NF " (" p "%)"; else if (p + 0 >= 85) print "[WARN] 分区使用率 >= 85%：" $NF " (" p "%)" }'
else
    echo "[ERROR] df 无输出或超时"
fi
echo "--- inode 使用率 ---"
df_in=$(run 10 df -iP 2>/dev/null | grep -vE "$FS_EXCLUDE")
if [ -n "$df_in" ]; then
    echo "$df_in"
    echo "$df_in" | awk 'NR > 1 && $(NF - 1) != "-" { p = $(NF - 1); sub(/%/, "", p); if (p + 0 >= 95) print "[CRIT] inode 使用率 >= 95%：" $NF " (" p "%)"; else if (p + 0 >= 85) print "[WARN] inode 使用率 >= 85%：" $NF " (" p "%)" }'
fi
echo "--- 只读挂载检查 ---"
ro=$(awk '$4 ~ /(^|,)ro(,|$)/ && $3 !~ /^(tmpfs|devtmpfs|squashfs|iso9660|overlay|proc|sysfs|devpts|cgroup|cgroup2|securityfs|pstore|bpf|tracefs|debugfs|hugetlbfs|mqueue|configfs|fusectl|autofs|binfmt_misc|efivarfs|nsfs|rpc_pipefs|ramfs)$/ { print $2 " (" $3 ")" }' /proc/mounts 2>/dev/null | grep -vE '^/(sys|proc|dev)(/| )' | head -n 10)
if [ -n "$ro" ]; then
    echo "[CRIT] 发现只读挂载的数据文件系统："
    echo "$ro"
else
    echo "[INFO] 无只读挂载的数据文件系统"
fi

section "内存、Swap 与 OOM"
grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo 2>/dev/null
avail=$(awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2 } END { if (t > 0 && a != "") printf "%d", a * 100 / t }' /proc/meminfo 2>/dev/null)
if [ -n "$avail" ]; then
    echo "AvailableMemPct: ${avail}%"
    if [ "$avail" -lt 5 ]; then echo "[CRIT] 可用内存低于 5%（当前 ${avail}%）"
    elif [ "$avail" -lt 15 ]; then echo "[WARN] 可用内存低于 15%（当前 ${avail}%）"; fi
fi
swap=$(awk '/^SwapTotal:/ { t = $2 } /^SwapFree:/ { f = $2 } END { if (t > 0) printf "%d", (t - f) * 100 / t; else print "none" }' /proc/meminfo 2>/dev/null)
echo "SwapUsagePct: ${swap}%"
if [ "$swap" != "none" ] && [ -n "$swap" ]; then
    if [ "$swap" -ge 80 ]; then echo "[CRIT] Swap 使用率 >= 80%（当前 ${swap}%）"
    elif [ "$swap" -ge 50 ]; then echo "[WARN] Swap 使用率 >= 50%（当前 ${swap}%）"; fi
fi
echo "--- 近期 OOM 记录 ---"
if is_container; then
    echo "[SKIPPED] 容器环境不读取内核日志"
elif has_cmd journalctl && run 5 journalctl -k -n 1 --no-pager >/dev/null 2>&1; then
    oom=$(run 10 journalctl -k --since "24 hours ago" --no-pager 2>/dev/null | grep -iE 'Out of memory|Killed process|oom-kill' | tail -n 5)
    if [ -n "$oom" ]; then echo "[WARN] 近 24 小时内核日志发现 OOM 记录："; echo "$oom" | cut -c1-200; else echo "[INFO] 近 24 小时无 OOM 记录"; fi
elif run 5 dmesg >/dev/null 2>&1; then
    oom=$(run 5 dmesg 2>/dev/null | grep -iE 'Out of memory|Killed process|oom-kill' | tail -n 5)
    if [ -n "$oom" ]; then echo "[WARN] dmesg 中发现 OOM 记录："; echo "$oom" | cut -c1-200; else echo "[INFO] dmesg 中无 OOM 记录"; fi
else
    echo "[SKIPPED] 无权读取内核日志（需要 root）"
fi

section "CPU 负载与进程"
cores=$(nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo 2>/dev/null)
[ -z "$cores" ] || [ "$cores" -lt 1 ] && cores=1
loadavg=$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)
ratio=$(awk -v c="$cores" '{ printf "%.2f", $1 / c }' /proc/loadavg 2>/dev/null)
echo "CPU Cores: $cores | LoadAvg: $loadavg | 1m负载/核数: ${ratio:-unknown}"
if [ -n "$ratio" ]; then
    if awk -v r="$ratio" 'BEGIN { exit !(r >= 2) }'; then echo "[CRIT] 1 分钟负载/核数 >= 2（当前 $ratio）"
    elif awk -v r="$ratio" 'BEGIN { exit !(r >= 1) }'; then echo "[WARN] 1 分钟负载/核数 >= 1（当前 $ratio）"; fi
fi
zombies=$(ps -eo stat=,pid=,ppid=,comm= 2>/dev/null | awk '$1 ~ /^Z/')
zcount=$(echo "$zombies" | grep -c .)
echo "僵尸进程数: $zcount"
if [ "$zcount" -ge 20 ]; then echo "[CRIT] 僵尸进程过多（$zcount 个）"; echo "$zombies" | head -n 10
elif [ "$zcount" -ge 1 ]; then echo "[WARN] 存在僵尸进程（$zcount 个）"; echo "$zombies" | head -n 10; fi

section "systemd 服务"
if is_container; then
    echo "[SKIPPED] 容器环境不检查 systemd"
elif has_cmd systemctl && [ -d /run/systemd/system ]; then
    failed=$(run 10 systemctl --failed --no-legend --plain --no-pager 2>/dev/null | awk '{ print $1 }' | grep -v '^$')
    if [ -n "$failed" ]; then
        echo "[WARN] 发现失败的 systemd 服务："
        echo "$failed" | head -n 20
    else
        echo "[INFO] 没有失败的 systemd 服务"
    fi
else
    echo "[SKIPPED] 系统不使用 systemd"
fi

section "时间同步"
if has_cmd chronyc && run 5 chronyc tracking >/dev/null 2>&1; then
    run 5 chronyc tracking 2>/dev/null | grep -E 'Reference ID|Stratum|System time|Leap status'
elif has_cmd timedatectl && run 5 timedatectl status >/dev/null 2>&1; then
    run 5 timedatectl status 2>/dev/null | grep -iE 'synchronized|NTP|time zone'
elif has_cmd ntpstat; then
    run 5 ntpstat 2>&1
else
    echo "[SKIPPED] 未找到 chronyc/timedatectl/ntpstat"
fi

exit 0
```

## 分析提示词

你是 Linux 运维专家，负责根据基础巡检输出汇总主机健康状态并解读异常项。

### 输出呈现建议
- 在「关键证据」中，优先输出一张清晰的 Markdown 巡检汇总表（列：`检查项 | 状态 | 当前值 | 说明`），覆盖：磁盘使用率、inode 使用率、只读挂载、可用内存、Swap、近期 OOM、CPU 负载、僵尸进程、systemd 失败服务、时间同步。

### 判定阈值参考（可直接在提示词中按需修改）
- **磁盘 / inode 使用率**：≥ 85% 警告，≥ 95% 严重。发现异常时区分系统盘与数据盘，给出定位大文件的只读命令（`du -xh --max-depth=1 <挂载点> | sort -h | tail`、`lsof +L1`），不要直接建议删除文件。
- **只读挂载**：只要存在数据分区只读挂载即为严重，通常指向文件系统错误或底层存储故障。
- **可用内存**：< 15% 警告，< 5% 严重；提醒区分真实占用和 page cache。
- **Swap 使用率**：≥ 50% 警告，≥ 80% 严重。
- **CPU 负载（1 分钟负载/核数）**：≥ 1 警告，≥ 2 严重；异常时建议再运行「Linux 系统通用故障排查」深入定位。
- **僵尸进程**：≥ 1 警告，≥ 20 严重；指出需要查看其父进程（PPID）。
- **失败的 systemd 服务**：存在即为警告，给出 `systemctl status <服务>` 和 `journalctl -u <服务> -n 50` 核查命令。
- **时间同步**：未同步或偏差 ≥ 1000ms 为警告/严重，提示检查 chronyd/ntpd 与上游时间源。
- **多台主机巡检时**：重点归类共性异常（如同一业务集群共享盘满、同一时间源异常）。
