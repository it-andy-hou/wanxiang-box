# Java 应用异常诊断

> 只读采集主机资源、OOM 线索、Java 进程与 JVM 参数、实时热点线程与堆栈、GC、死锁、网络连接及进程日志异常，定位 Java 应用 CPU 高、内存高、卡顿、报错根因。

- ID：java-app-troubleshoot
- 标签：故障排查, Java, JVM
- 超时：150

## 采集脚本

```bash
#!/usr/bin/env bash
export LC_ALL=C
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"

SAMPLE_SEC=2
JSTACK_COUNT=2

has_cmd() { command -v "$1" >/dev/null 2>&1; }
run() { local sec="$1"; shift; if has_cmd timeout; then timeout "$sec" "$@"; else "$@"; fi; }
section() { echo; echo "=== $1 ==="; }
redact_args() {
    sed -E 's/((password|passwd|pwd|secret|token|apikey|api[_-]key|access[_-]?key|credential)[^=:[:space:]]*[=:])[^[:space:]]+/\1***/Ig'
}
redact_log() {
    sed -E \
        -e 's/((password|passwd|pwd|secret|token|authorization|apikey|api_key)["[:space:]]*[=:][[:space:]"]*)[^[:space:]",;]+/\1***/Ig' \
        -e 's/(Bearer[[:space:]]+)[A-Za-z0-9._~+\/-]+/\1***/Ig'
}
is_container() {
    [ -f /.dockerenv ] || [ -f /run/.containerenv ] && return 0
    grep -qE '(docker|kubepods|containerd|lxc)' /proc/1/cgroup 2>/dev/null
}

TMP_DIR=$(mktemp -d 2>/dev/null || echo "/tmp/wxskill_java_$$")
mkdir -p "$TMP_DIR" 2>/dev/null
trap 'rm -rf "$TMP_DIR"' EXIT

section "主机与环境概览"
echo "Host: $(hostname 2>/dev/null || echo unknown) | Time: $(date '+%Y-%m-%d %H:%M:%S %Z')"
echo "User: $(id -un 2>/dev/null) (uid=$(id -u 2>/dev/null)) | EnvType: $(is_container && echo container || echo host/vm)"
echo "OS: $(awk -F= '/^PRETTY_NAME=/{gsub(/"/,"",$2); print $2; exit}' /etc/os-release 2>/dev/null) | Kernel: $(uname -r 2>/dev/null)"

cores=$(nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo 2>/dev/null || echo 1)
load1=$(awk '{print $1}' /proc/loadavg 2>/dev/null)
echo "CPU Cores: $cores | LoadAvg: $(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)"
if [ -n "$load1" ]; then
    lv=$(awk -v l="$load1" -v c="$cores" 'BEGIN{ if (c<=0) c=1; r=l/c; if (r>=2) print "crit"; else if (r>=1) print "warn"; else print "ok" }')
    [ "$lv" = "crit" ] && echo "[CRIT] 1 分钟负载 ($load1) 已达到 CPU 核数 ($cores) 的 2 倍以上"
    [ "$lv" = "warn" ] && echo "[WARN] 1 分钟负载 ($load1) 已超过 CPU 核数 ($cores)"
fi

if [ -r /proc/meminfo ]; then
    awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} /^SwapTotal:/{st=$2} /^SwapFree:/{sf=$2}
        END{ if (t>0) printf "Memory: Total=%.0fMB Avail=%.0fMB (%.1f%%) SwapTotal=%.0fMB SwapUsed=%.0fMB\n", t/1024, a/1024, a*100/t, st/1024, (st-sf)/1024 }' /proc/meminfo
fi
echo "--- 内核 OOM Killer 记录 ---"
if is_container; then
    echo "[SKIPPED] 容器环境不采集 dmesg"
elif has_cmd dmesg; then
    oom_out=$(run 5 dmesg -T 2>/dev/null | grep -iE 'Out of memory|Killed process|oom-killer' | tail -n 10)
    [ -z "$oom_out" ] && oom_out=$(run 5 dmesg 2>/dev/null | grep -iE 'Out of memory|Killed process|oom-killer' | tail -n 10)
    if [ -n "$oom_out" ]; then echo "[CRIT] dmesg 中有 OOM Killer 记录"; echo "$oom_out" | cut -c1-200
    else echo "[INFO] dmesg 中无 OOM 记录（或无权读取）"; fi
fi

section "Java 进程与 JVM 参数"
java_list=$(ps -eo pid=,user=,pcpu=,pmem=,etime=,comm=,args= --sort=-pcpu 2>/dev/null | awk '$6 == "java"')
java_count=$(echo "$java_list" | grep -c .)
if [ "$java_count" -eq 0 ]; then
    echo "[CRIT] 主机上没有运行中的 java 进程"
    exit 0
fi
echo "--- 所有 Java 进程（按平均 CPU 排序，最多 10 个） ---"
echo "$java_list" | head -n 10 | redact_args | cut -c1-180

# 自动定位平均 CPU 最高的 Java 进程（如需指定特定进程，可直接修改此处关键字）
TARGET_PID=$(echo "$java_list" | awk 'NR==1 { print $1 }')
if [ "$java_count" -gt 1 ]; then
    echo "[WARN] 主机上有 $java_count 个 Java 进程，本次自动选择了 CPU 最高的 PID $TARGET_PID 进行深度采样"
fi

PROC_USER=$(ps -o user= -p "$TARGET_PID" 2>/dev/null | awk '{print $1}')
JAVA_EXE=$(readlink -f "/proc/$TARGET_PID/exe" 2>/dev/null)
JDK_BIN=""
[ -n "$JAVA_EXE" ] && JDK_BIN=$(dirname "$JAVA_EXE")

resolve_jdk_tool() {
    if [ -n "$JDK_BIN" ] && [ -x "$JDK_BIN/$1" ]; then echo "$JDK_BIN/$1"
    elif has_cmd "$1"; then command -v "$1"; fi
}
run_as_proc_user() {
    local sec="$1" puser="$2"; shift 2
    if [ -z "$puser" ] || [ "$(id -un 2>/dev/null)" = "$puser" ]; then run "$sec" "$@"
    elif [ "$(id -u 2>/dev/null)" = "0" ] && has_cmd runuser; then run "$sec" runuser -u "$puser" -- "$@"
    else run "$sec" "$@"; fi
}

echo "TargetPID: $TARGET_PID | User: $PROC_USER | JavaExe: ${JAVA_EXE:-unknown}"
[ -n "$JAVA_EXE" ] && [ -x "$JAVA_EXE" ] && run 5 "$JAVA_EXE" -version 2>&1 | head -n 3
echo "--- JVM 启动参数（已脱敏） ---"
if [ -r "/proc/$TARGET_PID/cmdline" ]; then
    tr '\0' '\n' < "/proc/$TARGET_PID/cmdline" 2>/dev/null | redact_args | cut -c1-200 | head -n 80
else
    echo "[SKIPPED] 无权读取 /proc/$TARGET_PID/cmdline"
fi
echo "--- cgroup 内存限制 ---"
if [ -r "/proc/$TARGET_PID/cgroup" ]; then
    if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
        cg=$(awk -F: '$1 == "0" { print $3; exit }' "/proc/$TARGET_PID/cgroup")
        dir="/sys/fs/cgroup${cg}"
        [ -r "$dir/memory.max" ] && echo "cgroup v2 memory.max: $(cat "$dir/memory.max"), current: $(cat "$dir/memory.current" 2>/dev/null)"
        [ -r "$dir/memory.events" ] && grep -E '^(oom|oom_kill) ' "$dir/memory.events"
    else
        cg=$(awk -F: '$2 ~ /(^|,)memory(,|$)/ { print $3; exit }' "/proc/$TARGET_PID/cgroup")
        dir="/sys/fs/cgroup/memory${cg}"
        [ -r "$dir/memory.limit_in_bytes" ] && echo "cgroup v1 limit: $(cat "$dir/memory.limit_in_bytes"), usage: $(cat "$dir/memory.usage_in_bytes" 2>/dev/null)"
    fi
fi

section "进程资源与句柄"
grep -E '^(State|VmPeak|VmSize|VmRSS|VmSwap|Threads):' "/proc/$TARGET_PID/status" 2>/dev/null
if [ -r "/proc/$TARGET_PID/limits" ] && [ -r "/proc/$TARGET_PID/fd" ]; then
    fd_limit=$(awk '/Max open files/{print $4}' "/proc/$TARGET_PID/limits")
    fd_used=$(ls -1 "/proc/$TARGET_PID/fd" 2>/dev/null | wc -l | tr -d ' ')
    echo "OpenFDs: $fd_used / ${fd_limit:-unknown}"
    case "$fd_limit" in
        ''|*[!0-9]*) ;;
        *)
            fd_pct=$((fd_used * 100 / fd_limit))
            [ "$fd_pct" -ge 90 ] && echo "[CRIT] 文件句柄使用率 ${fd_pct}% ($fd_used/$fd_limit)"
            [ "$fd_pct" -ge 80 ] && [ "$fd_pct" -lt 90 ] && echo "[WARN] 文件句柄使用率偏高 ${fd_pct}% ($fd_used/$fd_limit)"
            ;;
    esac
else
    echo "[SKIPPED] 无权读取 /proc/$TARGET_PID/fd"
fi

section "热点线程（${SAMPLE_SEC} 秒实时采样）"
CLK_TCK=$(getconf CLK_TCK 2>/dev/null)
case "$CLK_TCK" in ''|*[!0-9]*) CLK_TCK=100 ;; esac
snap_threads() {
    cat /proc/"$TARGET_PID"/task/*/stat 2>/dev/null | awk '{
        line = $0; tid = $1; s = index(line, "("); rest = line
        sub(/^.*\) /, "", rest)
        name = substr(line, s + 1, length(line) - length(rest) - s - 2)
        gsub(/[ \t]/, "_", name); split(rest, f, " ")
        print tid, f[12] + f[13], name
    }'
}
snap_threads > "$TMP_DIR/t1"
sleep "$SAMPLE_SEC"
snap_threads > "$TMP_DIR/t2"

HOT_TIDS=""
if [ -s "$TMP_DIR/t1" ] && [ -s "$TMP_DIR/t2" ]; then
    awk -v hz="$CLK_TCK" -v sec="$SAMPLE_SEC" '
        NR == FNR { a[$1] = $2; next }
        ($1 in a) { d = $2 - a[$1]; if (d < 0) d = 0; printf "%s %.1f %s\n", $1, d * 100 / hz / sec, $3 }
    ' "$TMP_DIR/t1" "$TMP_DIR/t2" | sort -k2 -nr > "$TMP_DIR/hot"
    total=$(awk '{ s += $2 } END { printf "%.1f", s }' "$TMP_DIR/hot")
    echo "进程总 CPU（采样期间）: ${total}%（100% = 1 核）"
    printf "%-8s %-10s %-7s %s\n" "TID" "NID(hex)" "%CPU" "THREAD_NAME"
    while read -r tid cpu name; do
        printf "%-8s 0x%-8x %-7s %s\n" "$tid" "$tid" "$cpu" "$name"
        awk -v c="$cpu" 'BEGIN { exit !(c >= 1.0) }' && HOT_TIDS="$HOT_TIDS $tid"
    done < <(head -n 10 "$TMP_DIR/hot")
    top_cpu=$(awk 'NR == 1 { print $2 }' "$TMP_DIR/hot")
    top_name=$(awk 'NR == 1 { print $3 }' "$TMP_DIR/hot")
    [ -n "$top_cpu" ] && awk -v c="$top_cpu" 'BEGIN { exit !(c >= 80) }' && echo "[WARN] 线程 $top_name 实时占用 ${top_cpu}% CPU"
else
    echo "[SKIPPED] 无法读取 /proc/$TARGET_PID/task/*/stat"
fi

section "GC 与堆内存（jstat -gcutil）"
JSTAT_BIN=$(resolve_jdk_tool jstat)
if [ -z "$JSTAT_BIN" ]; then
    echo "[SKIPPED] 未找到 jstat（可能只安装了 JRE）"
else
    jstat_out=$(run_as_proc_user 8 "$PROC_USER" "$JSTAT_BIN" -gcutil "$TARGET_PID" 1000 3 2>&1)
    rc=$?
    if [ "$rc" -eq 124 ]; then echo "[TIMEOUT] jstat 执行超时"
    elif [ "$rc" -ne 0 ]; then echo "[ERROR] jstat 失败 (rc=$rc): $(echo "$jstat_out" | head -n 3)"
    else
        echo "$jstat_out"
        read -r old_pct fgc_first fgc_last <<< "$(echo "$jstat_out" | awk '
            NR == 1 { for (i = 1; i <= NF; i++) col[$i] = i; next }
            NR == 2 { first = $(col["FGC"]) }
            { o = $(col["O"]); last = $(col["FGC"]) }
            END { print o, first, last }')"
        if awk -v o="$old_pct" 'BEGIN { exit !(o + 0 >= 95) }'; then echo "[CRIT] 老年代使用率 ${old_pct}%"
        elif awk -v o="$old_pct" 'BEGIN { exit !(o + 0 >= 85) }'; then echo "[WARN] 老年代使用率偏高 ${old_pct}%"; fi
        case "$fgc_first$fgc_last" in *[!0-9]*|'') ;; *) [ "$fgc_last" -gt "$fgc_first" ] && echo "[CRIT] 2 秒内发生 $((fgc_last - fgc_first)) 次 Full GC";; esac
    fi
fi

section "线程堆栈与死锁（jstack）"
JSTACK_BIN=$(resolve_jdk_tool jstack)
if [ -z "$JSTACK_BIN" ]; then
    echo "[SKIPPED] 未找到 jstack（可能只安装了 JRE）"
else
    deadlock_shown=0
    i=1
    while [ "$i" -le "$JSTACK_COUNT" ]; do
        dump="$TMP_DIR/jstack_$i.txt"
        run_as_proc_user 10 "$PROC_USER" "$JSTACK_BIN" "$TARGET_PID" > "$dump" 2>&1
        rc=$?
        echo "--- 第 $i/$JSTACK_COUNT 次采样 ($(date '+%H:%M:%S')) ---"
        if [ "$rc" -eq 124 ]; then echo "[TIMEOUT] jstack 超时（JVM 可能停顿在安全点或 Full GC 中）"
        elif [ "$rc" -ne 0 ] || [ ! -s "$dump" ]; then echo "[ERROR] jstack 失败 (rc=$rc): $(head -n 3 "$dump" 2>/dev/null)"
        else
            echo "线程总数: $(grep -c ' nid=' "$dump")"
            awk '/java\.lang\.Thread\.State:/ { c[$2]++ } END { for (k in c) printf "  %-16s %d\n", k, c[k] }' "$dump" | sort -k2 -nr
            if [ "$deadlock_shown" -eq 0 ] && grep -qE 'Found one Java-level deadlock|Found [0-9]+ deadlocks?' "$dump"; then
                echo "[CRIT] jstack 检测到 Java 线程死锁"
                sed -n '/Found .*deadlock/,$p' "$dump" | head -n 80 | cut -c1-180
                deadlock_shown=1
            fi
            if [ -n "$HOT_TIDS" ]; then
                echo "热点线程堆栈（最多 3 个）:"
                shown=0
                for tid in $HOT_TIDS; do
                    [ "$shown" -ge 3 ] && break
                    hex=$(printf '%x' "$tid")
                    block=$(awk -v h="nid=0x$hex" -v d="nid=$tid" '
                        !p { if (index($0, h " ") || index($0, d " ") || $0 ~ ("(" h "|" d ")$")) { p = 1; n = 0 } }
                        p { print; n++; if ((n > 1 && $0 == "") || n >= 25) p = 0 }
                    ' "$dump")
                    if [ -n "$block" ]; then echo "$block" | cut -c1-180; shown=$((shown + 1)); fi
                done
            fi
        fi
        [ "$i" -lt "$JSTACK_COUNT" ] && sleep 3
        i=$((i + 1))
    done
fi

section "网络连接与进程日志"
if has_cmd ss; then
    echo "--- 监听端口 ---"
    run 10 ss -lntp 2>/dev/null | grep "pid=$TARGET_PID," | head -n 20 | cut -c1-180
    echo "--- TCP 连接状态 ---"
    states=$(run 10 ss -antp 2>/dev/null | grep "pid=$TARGET_PID," | awk '{ c[$1]++ } END { for (s in c) printf "  %-12s %d\n", s, c[s] }' | sort -k2 -nr)
    if [ -n "$states" ]; then
        echo "$states"
        cw=$(echo "$states" | awk '$1 == "CLOSE-WAIT" { print $2 }')
        [ -n "$cw" ] && [ "$cw" -ge 100 ] && echo "[WARN] 进程有 $cw 个 CLOSE-WAIT 连接"
    fi
fi

echo "--- 进程打开的日志文件（自动抽样首个 .log 尾部异常） ---"
if [ -r "/proc/$TARGET_PID/fd" ]; then
    logs=$(ls -l "/proc/$TARGET_PID/fd" 2>/dev/null | awk '/\.log/ && $NF !~ /\(deleted\)/ { print $NF }' | sort -u | head -n 10)
    if [ -n "$logs" ]; then
        echo "$logs"
        first_log=$(echo "$logs" | head -n 1)
        if [ -f "$first_log" ] && [ -r "$first_log" ]; then
            echo "--- 抽样日志异常：$first_log（末尾 300 行） ---"
            hits=$(run 10 tail -n 300 "$first_log" 2>/dev/null | grep -n -A 3 -E 'ERROR|FATAL|Exception|OutOfMemoryError|Timeout|deadlock|Caused by:' | tail -n 60 | redact_log | cut -c1-200)
            if [ -n "$hits" ]; then echo "[WARN] 日志末尾发现异常记录"; echo "$hits"; else echo "[INFO] 末尾 300 行未发现明显异常关键字"; fi
        fi
    else
        echo "[INFO] 未检测到进程打开的 .log 文件"
    fi
fi

exit 0
```

## 分析提示词

你是资深 Java 性能调优和 Linux SRE 专家，负责分析只读脚本采集到的 Java 应用运行数据，定位异常根因，给出安全、可执行的排查和处置建议。

### 各段数据的判断要点
1. **主机与进程选择**
   - 如果主机上有多个 Java 进程，脚本默认采集 CPU 最高的进程；请在报告中明确说明本次深度分析的是哪个进程。
   - dmesg 中出现 `Out of memory` / `Killed process` 时，核对 `-Xmx` 加堆外内存是否超过主机或 cgroup 内存上限。
2. **JVM 参数与内存**
   - 检查 `-Xms`/`-Xmx`、GC 收集器、`VmRSS` 是否明显大于 `-Xmx`（怀疑堆外内存：DirectByteBuffer、Metaspace、JNI、线程栈过多）。
   - cgroup `memory.max` 小于 `-Xmx` 加堆外内存时容易触发容器 OOM。
3. **热点线程与堆栈（jstack）**
   - 结合 2 秒实时采样得到的 TID/NID 与 jstack 堆栈，判断热点是业务代码、GC 线程还是 JIT 编译线程。
   - 出现 `Java-level deadlock` 直接判定为严重；多次采样停在同一方法怀疑死循环/正则回溯/慢计算；大量 `BLOCKED` 怀疑锁竞争；大量 `WAITING`/`TIMED_WAITING` 集中在数据库/RPC/HTTP 调用上怀疑下游变慢导致线程池耗尽。
4. **GC（jstat -gcutil）**
   - 老年代 `O` ≥ 85% 且 Full GC 持续增长，优先怀疑内存泄漏、大对象或堆配置偏小；Metaspace `M` 接近 100% 怀疑动态类加载泄漏。
5. **网络与日志**
   - 大量 `CLOSE-WAIT` 说明本端未正确关闭连接；结合日志末尾的 `Exception` / `OutOfMemoryError` / `Timeout` 印证指标。

### 多台主机合并分析时
- 区分个别节点问题（流量倾斜、单机内存泄漏）和集群共性问题（同一发版缺陷、共享下游数据库变慢）；对比各节点 Java 版本、`-Xmx` 和 GC 参数是否一致。

### 建议中的注意事项
- 不要建议直接 `kill -9`，不要建议在高峰期执行 `jmap -dump` 或 `jmap -histo:live`（会引发长时间 STW），需要堆转储时先摘除流量。
