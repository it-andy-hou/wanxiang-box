#!/usr/bin/env bash
# ==============================================================================
# AI RCA Advanced Collector v3.8 (Production Grade)
# Safe, Non-intrusive, Container-aware, Self-contained System Diagnostic Script
# ==============================================================================
#
# 来源：ops-pingtai 平台「AI 自动诊断」功能内嵌的采集脚本，独立抽出便于复用。
# 原始定义：internal/web/ai_handler.go -> getCollectScript()
# 平台运行时通过 SSH stdin 管道将该脚本喂给远端 `bash -s` 执行，不落盘。
# 注意：本文件为副本，若修改脚本逻辑请同步更新 Go 源码中的版本。
#
# 用法：
#   bash rca_collector.sh                      # 直接输出到 stdout
#   bash rca_collector.sh -o /tmp/rca.log       # 同时持久化到日志文件
#   bash rca_collector.sh -t 10                 # 设置单条命令超时为 10 秒（默认 5 秒）
#   ssh user@host 'bash -s' < rca_collector.sh  # 远程执行（与平台行为一致）
# ==============================================================================

SCRIPT_VERSION="v3.8"

# 校验 Bash 运行环境
if [ -z "$BASH_VERSION" ]; then
    echo "[ERROR] This script requires Bash. Please execute using 'bash $0'." >&2
    exit 1
fi

# 确保标准 PATH 与统一 Locale
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
export LC_ALL=C

SCRIPT_START_TIME=$(date +%s)

# ------------------------------------------------------------------------------
# 0. 全局配置与清理机制
# ------------------------------------------------------------------------------
DEFAULT_TIMEOUT=5
CMD_TIMEOUT=$DEFAULT_TIMEOUT
LOG_FILE=""
TMP_DIR=""

cleanup() {
    if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
        rm -rf "$TMP_DIR"
    fi
}
trap cleanup EXIT INT TERM

# 安全创建脚本全局临时目录
if command -v mktemp >/dev/null 2>&1; then
    TMP_DIR=$(mktemp -d -t rca_collector.XXXXXX 2>/dev/null)
fi
if [[ -z "$TMP_DIR" || ! -d "$TMP_DIR" ]]; then
    TMP_DIR="/tmp/rca_collector_$$"
    mkdir -p "$TMP_DIR" 2>/dev/null
fi

# ------------------------------------------------------------------------------
# 1. 工具函数与特性检测缓存
# ------------------------------------------------------------------------------

has_cmd() {
    command -v "$1" >/dev/null 2>&1
}

# 预检测与缓存 dmesg 权限及特性参数
DMESG_AVAILABLE=false
DMESG_HAS_T=false

if dmesg >/dev/null 2>&1; then
    DMESG_AVAILABLE=true
    if dmesg -T --level=err,warn >/dev/null 2>&1; then
        DMESG_HAS_T=true
    fi
fi

# 智能提取命令行中的主可执行程序（过滤环境变量前缀与管道）
get_first_cmd() {
    local raw_cmd="$1"
    local clean_cmd
    clean_cmd=$(echo "$raw_cmd" | sed -E 's/^([A-Za-z_][A-Za-z0-9_]*=[^ ]* +)+//')
    echo "$clean_cmd" | awk '{print $1}'
}

# 改进的超时执行引擎（含无 timeout 工具时的进程组清理兜底）
safe_exec() {
    local timeout_sec="${1:-$CMD_TIMEOUT}"
    local cmd="$2"

    local first_tool
    first_tool=$(get_first_cmd "$cmd")

    if [[ -n "$first_tool" ]] && ! has_cmd "$first_tool"; then
        echo "[SKIPPED] Command '$first_tool' not found in environment."
        return 0
    fi

    local tmp_out="$TMP_DIR/exec_${RANDOM}_$$.out"
    local exit_code=0

    if has_cmd timeout; then
        timeout "${timeout_sec}s" bash -c "$cmd" > "$tmp_out" 2>&1
        exit_code=$?
    else
        # 纯 Bash 异步进程+进程组清理，防止产生孤儿进程
        set -m 2>/dev/null
        bash -c "$cmd" > "$tmp_out" 2>&1 &
        local sub_pid=$!
        set +m 2>/dev/null

        local elapsed=0
        while kill -0 $sub_pid 2>/dev/null && [[ $elapsed -lt $timeout_sec ]]; do
            sleep 1
            elapsed=$((elapsed + 1))
        done
        if kill -0 $sub_pid 2>/dev/null; then
            kill -9 -$sub_pid 2>/dev/null || kill -9 $sub_pid 2>/dev/null
            exit_code=124
        else
            wait $sub_pid 2>/dev/null
            exit_code=$?
        fi
    fi

    if [[ $exit_code -eq 124 ]]; then
        echo "[TIMEOUT] Command timed out after ${timeout_sec}s: '$cmd'"
    elif [[ -s "$tmp_out" ]]; then
        cat "$tmp_out"
        if [[ $exit_code -ne 0 ]]; then
            echo "[WARN] Command finished with non-zero exit code: $exit_code"
        fi
    else
        if [[ $exit_code -eq 0 ]]; then
            echo "[NO DATA] Command executed successfully with empty output."
        else
            echo "[ERROR] Command failed with exit code $exit_code and no output."
        fi
    fi

    rm -f "$tmp_out"
}

# 获取宿主 IP 地址（动态匹配 src 字段与 ip addr 降级方案）
get_ip_address() {
    local ip=""
    if has_cmd hostname; then
        ip=$(hostname -I 2>/dev/null | awk '{print $1}')
    fi
    if [[ -z "$ip" ]] && has_cmd ip; then
        ip=$(ip route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") {print $(i+1); exit}}')
        if [[ -z "$ip" ]]; then
            ip=$(ip addr 2>/dev/null | grep -E 'inet ' | grep -v '127.0.0.1' | awk '{print $2}' | cut -d/ -f1 | head -n 1)
        fi
    fi
    echo "${ip:-N/A}"
}

# ------------------------------------------------------------------------------
# 2. 参数解析与日志持久化
# ------------------------------------------------------------------------------
usage() {
    local exit_code="${1:-0}"
    echo "Usage: $0 [OPTIONS]"
    echo "Options:"
    echo "  -o, --output FILE    Save output to specified log file while printing to stdout."
    echo "  -t, --timeout SEC    Set per-command execution timeout in seconds (default: ${DEFAULT_TIMEOUT}s)."
    echo "  -h, --help           Show this help message."
    exit "$exit_code"
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        -o|--output)
            if [[ -z "$2" || "$2" =~ ^- ]]; then
                echo "[ERROR] Option $1 requires a valid file path argument." >&2
                usage 1
            fi
            LOG_FILE="$2"
            shift 2
            ;;
        -t|--timeout)
            if [[ -z "$2" || ! "$2" =~ ^[0-9]+$ || "$2" -eq 0 ]]; then
                echo "[ERROR] Option $1 requires a positive integer argument." >&2
                usage 1
            fi
            CMD_TIMEOUT="$2"
            shift 2
            ;;
        -h|--help)
            usage 0
            ;;
        *)
            echo "[ERROR] Unknown option: $1" >&2
            usage 1
            ;;
    esac
done

if [[ -n "$LOG_FILE" ]]; then
    LOG_DIR=$(dirname "$LOG_FILE")
    if [[ ! -d "$LOG_DIR" ]]; then
        mkdir -p "$LOG_DIR" 2>/dev/null
    fi
    if touch "$LOG_FILE" 2>/dev/null; then
        exec > >(tee -a "$LOG_FILE") 2>&1
        echo "[INFO] Log persistence enabled: $LOG_FILE"
    else
        echo "[WARN] Cannot write to log file '$LOG_FILE'. Outputting to stdout only."
    fi
fi

# ------------------------------------------------------------------------------
# Section 0: SYSTEM IDENTIFICATION & ENVIRONMENT
# ------------------------------------------------------------------------------
echo "================================================================="
echo "=== 0. SYSTEM IDENTIFICATION & ENVIRONMENT ($SCRIPT_VERSION) ==="
echo "================================================================="
echo "Timestamp  : $(date '+%Y-%m-%d %H:%M:%S %Z')"
echo "Hostname   : $(hostname 2>/dev/null || echo 'Unknown')"
echo "OS Release : $(awk -F= '/^PRETTY_NAME/{gsub(/"/,"",$2); print $2}' /etc/os-release 2>/dev/null || echo 'N/A')"
echo "IP Address : $(get_ip_address)"
echo "Kernel     : $(uname -r 2>/dev/null || echo 'N/A')"

IS_ROOT=false
if [[ "$(id -u)" -eq 0 ]]; then
    IS_ROOT=true
    echo "User Context: root (Full Access)"
else
    echo "User Context: non-root (Attempting access; restricted resources will report errors)"
fi

IS_CONTAINER=false
if [[ -f /.dockerenv ]] || [[ -f /run/.containerenv ]] \
   || grep -qE 'docker|kubepods|containerd|lxc' /proc/1/cgroup /proc/1/mountinfo 2>/dev/null \
   || { has_cmd systemd-detect-virt && systemd-detect-virt -c >/dev/null 2>&1; }; then
    IS_CONTAINER=true
    echo "Environment : Container Runtime"
else
    echo "Environment : Baremetal / Virtual Machine"
fi

# ------------------------------------------------------------------------------
# Section 1: SYSTEM METRICS, PRESSURE & LIMITS
# ------------------------------------------------------------------------------
echo -e "\n================================================================="
echo "=== 1. SYSTEM METRICS, PRESSURE & LIMITS ==="
echo "================================================================="
CPU_CORES=$(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null || echo "1")
echo "--- CPU Core Count ---"
echo "Logical CPU Cores: $CPU_CORES"

echo "--- Uptime & Load Average ---"
uptime
if [[ -f /proc/loadavg ]]; then
    LOAD_1M=$(awk '{print $1}' /proc/loadavg)
    LOAD_RATIO=$(awk -v load="$LOAD_1M" -v cores="$CPU_CORES" 'BEGIN {if (cores > 0) printf "%.2f", load / cores; else print "N/A"}')
    echo "1-Min Load per Core Ratio: ${LOAD_RATIO}"
    if awk -v ratio="$LOAD_RATIO" 'BEGIN {exit !(ratio >= 1.0)}'; then
        echo "[WARN] System CPU is operating near or above saturation (Load Ratio >= 1.0)!"
    else
        echo "[INFO] CPU Load level is within healthy capacity."
    fi
fi

echo "--- System File Descriptors & Process Limits ---"
if [[ -f /proc/sys/file-nr ]]; then
    awk '{print "Allocated FDs:", $1, "| Unused FDs:", $2, "| Max FDs:", $3}' /proc/sys/file-nr
fi
if [[ -f /proc/sys/kernel/pid_max ]]; then
    resolve_pid=$(cat /proc/sys/kernel/pid_max 2>/dev/null)
    echo "System Max PID (pid_max): $resolve_pid"
fi
echo "Current Shell Limits (ulimit -n / -u): $(ulimit -n 2>/dev/null || echo 'N/A') / $(ulimit -u 2>/dev/null || echo 'N/A')"

echo "--- Memory & Swap Overview ---"
if has_cmd free; then
    free -m
else
    cat /proc/meminfo | grep -E 'MemTotal|MemFree|MemAvailable|Buffers|Cached|SwapTotal|SwapFree'
fi

echo "--- Memory Pressure (Dirty & Writeback) ---"
grep -E 'Dirty|Writeback' /proc/meminfo 2>/dev/null || echo "[SKIPPED] Cannot read /proc/meminfo"

echo "--- Top 5 OOM Score Candidates ---"
if [[ -d /proc ]]; then
    safe_exec 5 "find /proc -maxdepth 2 -name oom_score 2>/dev/null | xargs -r awk '{split(FILENAME, a, \"/\"); pid=a[3]; print \$1, pid}' 2>/dev/null | sort -nr | head -n 5 | while read -r score pid; do cmd=\$(cat /proc/\$pid/cmdline 2>/dev/null | tr '\\0' ' ' | cut -c1-60); echo \"Score: \$score | PID: \$pid | Cmd: \${cmd:-N/A}\"; done"
else
    echo "[SKIPPED] /proc directory unreadable."
fi

echo "--- OOM Killer History ---"
if $DMESG_AVAILABLE; then
    if $DMESG_HAS_T; then
        safe_exec 5 "dmesg -T 2>/dev/null | grep -iE 'oom[-_]killer|killed process' | tail -n 10"
    else
        safe_exec 5 "dmesg 2>/dev/null | grep -iE 'oom[-_]killer|killed process' | tail -n 10"
    fi
else
    echo "[SKIPPED] dmesg access restricted by kernel (kernel.dmesg_restrict=1) or non-root context."
fi

echo "--- Filesystem Usage (Local & Network Filesystems) ---"
df_out=$(df -hP 2>/dev/null | grep -vE '^(tmpfs|devtmpfs|squashfs|iso9660|overlay|shm|proc|sysfs|devpts|cgroup)' || df -hP /)
echo "$df_out"
echo "$df_out" | awk 'NR>1 {pct=$(NF-1); sub(/%/, "", pct); if (pct+0 >= 90) { mnt=""; for(i=6;i<=NF;i++) mnt=(i==6? $i : mnt " " $i); print "[WARN] High disk usage (>= 90%): " mnt " (" pct "%)" }}'

echo "--- Inode Usage ---"
df_i_out=$(df -iP 2>/dev/null | grep -vE '^(tmpfs|devtmpfs|squashfs|iso9660|overlay|shm|proc|sysfs|devpts|cgroup)' || df -iP /)
echo "$df_i_out"
echo "$df_i_out" | awk 'NR>1 {pct=$(NF-1); sub(/%/, "", pct); if (pct+0 >= 90) { mnt=""; for(i=6;i<=NF;i++) mnt=(i==6? $i : mnt " " $i); print "[WARN] High inode usage (>= 90%): " mnt " (" pct "%)" }}'

echo "--- Read-Only Filesystem Mounts Check ---"
if grep -E '\sro[\s,]' /proc/mounts 2>/dev/null | grep -v -E 'tmpfs|devtmpfs|squashfs|iso9660|overlay|shm|proc|sysfs|devpts|cgroup|securityfs|pstore|bpf|tracefs|hugetlbfs|mqueue'; then
    echo "[WARN] Read-only fixed mounts detected!"
else
    echo "[INFO] No abnormal read-only fixed filesystems found."
fi

echo "--- I/O Performance & CPU iowait ---"
if has_cmd iostat; then
    safe_exec 5 "iostat -xz 1 2 | awk '/avg-cpu/ {n++} n==2 {print; while(getline) print}'"
else
    echo "--- Alternative: Disk stats from /proc/diskstats ---"
    cat /proc/diskstats 2>/dev/null | awk '{if ($3 ~ /^(sd|vd|nvme|xvd|hd)/) print $3, "Reads:", $4, "Writes:", $8}' | head -n 10
fi

# ------------------------------------------------------------------------------
# Section 2: PROCESSES, THREADS & ANOMALIES
# ------------------------------------------------------------------------------
echo -e "\n================================================================="
echo "=== 2. PROCESSES, THREADS & ANOMALIES ==="
echo "================================================================="
echo "--- Top 10 CPU Users ---"
ps_cpu_out=$(ps -eo pid,user,%cpu,%mem,stat,args --sort=-%cpu 2>/dev/null)
if [[ -n "$ps_cpu_out" ]]; then
    echo "$ps_cpu_out" | head -n 11 | cut -c1-140
else
    ps aux 2>/dev/null | sort -nr -k 3 | head -n 11 | cut -c1-140
fi

echo "--- Top 10 Memory Users ---"
ps_mem_out=$(ps -eo pid,user,%mem,%cpu,stat,args --sort=-%mem 2>/dev/null)
if [[ -n "$ps_mem_out" ]]; then
    echo "$ps_mem_out" | head -n 11 | cut -c1-140
else
    ps aux 2>/dev/null | sort -nr -k 4 | head -n 11 | cut -c1-140
fi

echo "--- High Thread Count Processes (Top 5) ---"
if ps -eo nlwp,pid >/dev/null 2>&1; then
    safe_exec 5 "ps -eo nlwp,pid,user,args --sort=-nlwp 2>/dev/null | head -n 6"
else
    echo "[SKIPPED] Current 'ps' implementation does not support thread counting (nlwp)."
fi

echo "--- Uninterruptible Sleep (D-State) Processes ---"
ps -eo state,pid,ppid,cmd 2>/dev/null | awk '$1 ~ /^D/' | head -n 20

echo "--- Zombie Processes (Z-State) ---"
ps -eo state,pid,ppid,cmd 2>/dev/null | awk '$1 ~ /^Z/' | head -n 10

# ------------------------------------------------------------------------------
# Section 3: NETWORK & CONNECTION DIAGNOSTICS
# ------------------------------------------------------------------------------
echo -e "\n================================================================="
echo "=== 3. NETWORK & CONNECTION DIAGNOSTICS ==="
echo "================================================================="
echo "--- Key Kernel Network & System Parameters ---"
sysctl net.core.somaxconn net.ipv4.tcp_max_syn_backlog fs.file-max 2>/dev/null || true

echo "--- TCP Connection State Summary ---"
if has_cmd ss; then
    ss -s
elif has_cmd netstat; then
    netstat -ant 2>/dev/null | awk '/^tcp/ {print $6}' | sort | uniq -c
else
    echo "--- Alternative: Aggregating /proc/net/tcp & /proc/net/tcp6 ---"
    awk 'NR>1 {print $4}' /proc/net/tcp /proc/net/tcp6 2>/dev/null | sort | uniq -c | \
    sed -e 's/01/ESTABLISHED/' -e 's/02/SYN_SENT/' -e 's/03/SYN_RECV' \
        -e 's/04/FIN_WAIT1/'   -e 's/05/FIN_WAIT2/' -e 's/06/TIME_WAIT/' \
        -e 's/07/CLOSE/'       -e 's/08/CLOSE_WAIT/' -e 's/09/LAST_ACK/' \
        -e 's/0A/LISTEN/'      -e 's/0B/CLOSING/'
fi

echo "--- Top Remote IP Connections ---"
if has_cmd ss; then
    safe_exec 5 "ss -ntu state established | awk 'NR>1 {print \$6}' | sed -E 's/\\[?([0-9a-fA-F:.]+)\\]?:[0-9]+/\1/' | sort | uniq -c | sort -nr | head -n 10"
elif has_cmd netstat; then
    safe_exec 5 "netstat -ntu 2>/dev/null | awk 'NR>2 && \$6==\"ESTABLISHED\" {print \$5}' | sed -E 's/\\[?([0-9a-fA-F:.]+)\\]?:[0-9]+/\1/' | sort | uniq -c | sort -nr | head -n 10"
fi

echo "--- TCP Queue Overflows & Drops ---"
if [[ -f /proc/net/netstat ]]; then
    grep -E 'ListenOverflows|ListenDrops|TCPTimeWaitOverflow' /proc/net/netstat 2>/dev/null
elif has_cmd nstat; then
    safe_exec 3 "nstat -a TcpExtListenOverflows TcpExtListenDrops TcpExtTCPTimeWaitOverflow"
elif has_cmd netstat; then
    safe_exec 5 "netstat -s | grep -iE 'listen|overflow|drop|failed' | head -n 20"
fi

echo "--- Network Interface Drops & Errors ---"
if [[ -f /proc/net/dev ]]; then
    awk 'NR>2 {if ($4>0 || $5>0 || $12>0 || $13>0) {gsub(/:/, "", $1); print $1, "RxErr:", $4, "RxDrop:", $5, "TxErr:", $12, "TxDrop:", $13}}' /proc/net/dev
fi

echo "--- Time Synchronization Status ---"
if has_cmd chronyc; then
    safe_exec 5 "chronyc tracking"
elif has_cmd timedatectl; then
    safe_exec 5 "timedatectl status | grep -iE 'synchronized|service'"
elif has_cmd ntpstat; then
    safe_exec 5 "ntpstat"
fi

# ------------------------------------------------------------------------------
# Section 4: CRITICAL LOGS & SYSTEM EVENTS
# ------------------------------------------------------------------------------
echo -e "\n================================================================="
echo "=== 4. CRITICAL LOGS & SYSTEM EVENTS ==="
echo "================================================================="
if $IS_CONTAINER; then
    echo "[NOTICE] Container environment detected. Systemd/Journalctl checks bypassed."
else
    echo "--- Systemd Failed Units ---"
    if has_cmd systemctl; then
        systemctl --failed --no-pager 2>/dev/null
    fi

    echo "--- Journalctl Errors (Last 15m) ---"
    if has_cmd journalctl; then
        safe_exec 5 "journalctl -p err..warn --since '15 minutes ago' --no-pager -n 30"
    fi
fi

echo "--- Kernel Errors & Anomalies (dmesg) ---"
if $DMESG_AVAILABLE; then
    if $DMESG_HAS_T; then
        safe_exec 5 "dmesg -T --level=err,warn 2>/dev/null | grep -iE 'error|fail|warn|oom|panic|oops|bug' | tail -n 20"
    else
        safe_exec 5 "dmesg 2>/dev/null | grep -iE 'error|fail|warn|oom|panic|oops|bug' | tail -n 20"
    fi
else
    echo "[SKIPPED] dmesg access restricted by kernel (kernel.dmesg_restrict=1) or non-root context."
fi

# ------------------------------------------------------------------------------
# Section 5: RECENT AUDIT & SYSTEM CHANGES
# ------------------------------------------------------------------------------
echo -e "\n================================================================="
echo "=== 5. RECENT AUDIT & SYSTEM CHANGES ==="
echo "================================================================="
echo "--- Modified /etc Files in Last 2 Hours ---"
safe_exec 5 "find /etc -xdev -maxdepth 3 -mmin -120 -type f 2>/dev/null | head -n 20"

echo "--- Recent Logins ---"
if has_cmd last; then
    safe_exec 5 "last -n 5"
else
    echo "[SKIPPED] 'last' command not available."
fi

# ------------------------------------------------------------------------------
# 总体执行耗时与刷盘处理
# ------------------------------------------------------------------------------
SCRIPT_END_TIME=$(date +%s)
EXEC_DURATION=$((SCRIPT_END_TIME - SCRIPT_START_TIME))

echo -e "\n================================================================="
echo "=== RCA Collection Finished Successfully ($SCRIPT_VERSION) in ${EXEC_DURATION}s ==="
echo "================================================================="

sync 2>/dev/null
wait 2>/dev/null
