// 批量文件下载（回收）服务
// 一台主机只建一条 SSH 连接：先用一次 exec 展开通配符/目录得到文件清单，再在同一连接上传输全部文件。
// 传输方式：
//   - 普通：SFTP fastGet（多路并发分块读取）
//   - sudo：exec `sudo -n cat` 流式写入本地（SFTP 无法提权）
//   - 压缩：exec `tar -czhf -` 流式传回 tar.gz，本地用系统 tar 解压
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { NodeSSH } = require('node-ssh');

const MAX_FILES_PER_HOST = 20000;     // 单机文件数上限，防止误填 /var 之类的大目录
const LIST_TIMEOUT = 120000;          // 远程列文件超时
const SFTP_CONCURRENCY = 64;          // fastGet 并发分块数（ssh2 默认值）
const SFTP_CHUNK_SIZE = 32768;

// 单引号转义，用于拼接远程 shell 命令
function shq(s) {
    return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * 校验并规范化远程路径模式。只支持绝对路径；通配符支持 * ? 和 [a-z0-9] 形式的字符类。
 * @returns {string[]} 规范化后的模式（去重、去尾部斜杠）
 */
function normalizePatterns(rawPatterns) {
    const list = (Array.isArray(rawPatterns) ? rawPatterns : String(rawPatterns || '').split('\n'))
        .map(p => String(p).trim())
        .filter(Boolean);
    const result = [];
    for (let p of list) {
        if (/[\x00-\x1f]/.test(p)) throw new Error(`路径包含控制字符: ${p}`);
        if (!p.startsWith('/')) throw new Error(`请使用绝对路径（以 / 开头）: ${p}`);
        if (p.length > 1) p = p.replace(/\/+$/, '');
        if (p === '/' || p === '') throw new Error('不允许下载根目录 /');
        if (!result.includes(p)) result.push(p);
    }
    if (result.length === 0) throw new Error('请填写至少一个远程路径');
    return result;
}

// 把模式转成 shell 单词：通配符部分保持裸露，其余部分单引号包裹，避免命令注入
function globToShellWord(pattern) {
    const parts = pattern.split(/(\*|\?|\[[A-Za-z0-9_.\-!^]+\])/);
    return parts.map((part, i) => {
        if (part === '') return '';
        return i % 2 === 1 ? part : shq(part);
    }).join('');
}

// 生成远程列文件脚本（通过 stdin 传给 sh -s，无需再做一层转义）
// 输出行格式：
//   #<TAB>idx     第 idx 个模式开始
//   D<TAB>path    匹配到目录（其后是目录内文件）
//   P<TAB>path    匹配到普通文件
//   M<TAB>path    未匹配/不存在
//   S<TAB>path    存在但不是普通文件或目录
//   f size path   文件条目
function buildListScript(patterns) {
    const lines = ['export LC_ALL=C', '{'];
    patterns.forEach((p, idx) => {
        lines.push(`printf '#\\t%s\\n' ${idx}`);
        lines.push(`for f in ${globToShellWord(p)}; do`);
        lines.push(`  if [ -d "$f" ]; then printf 'D\\t%s\\n' "$f"; find "$f" -type f -exec stat -L -c 'f %s %n' -- {} +;`);
        lines.push(`  elif [ -f "$f" ]; then printf 'P\\t%s\\n' "$f"; stat -L -c 'f %s %n' -- "$f";`);
        lines.push(`  elif [ -e "$f" ]; then printf 'S\\t%s\\n' "$f";`);
        lines.push(`  else printf 'M\\t%s\\n' "$f"; fi`);
        lines.push('done');
    });
    // 多取几行用于判断是否超上限；head 提前退出后 find 收到 SIGPIPE 结束
    lines.push(`} | head -n ${MAX_FILES_PER_HOST + patterns.length * 4 + 10}`);
    return lines.join('\n') + '\n';
}

function parseListOutput(stdout, patterns) {
    const entries = [];
    const seen = new Set();
    const missing = [];
    const special = [];
    let idx = 0;
    let base = null;
    let kind = null;
    for (const line of stdout.split('\n')) {
        if (!line) continue;
        if (line.startsWith('#\t')) { idx = parseInt(line.slice(2), 10) || 0; base = null; kind = null; continue; }
        if (line.startsWith('D\t')) { base = line.slice(2); kind = 'dir'; continue; }
        if (line.startsWith('P\t')) { base = line.slice(2); kind = 'file'; continue; }
        if (line.startsWith('M\t')) { if (!missing.includes(patterns[idx])) missing.push(patterns[idx]); continue; }
        if (line.startsWith('S\t')) { special.push(line.slice(2)); continue; }
        const m = /^f (\d+) (.+)$/.exec(line);
        if (!m || !base) continue;
        const remotePath = m[2];
        if (seen.has(remotePath)) continue;
        seen.add(remotePath);
        // 平铺布局下的相对路径：文件取文件名；目录保留目录名及其内部结构
        const flatRel = kind === 'dir'
            ? path.posix.relative(path.posix.dirname(base), remotePath)
            : path.posix.basename(remotePath);
        entries.push({ remotePath, size: parseInt(m[1], 10), flatRel });
    }
    return { entries, missing, special };
}

// 本地路径段清洗：去掉 Windows 非法字符和 . / ..
function sanitizeSegment(seg) {
    let s = String(seg).replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, m => '_'.repeat(m.length));
    if (s === '' || s === '.' || s === '..') s = '_';
    return s;
}

function sanitizeRelPath(rel) {
    return rel.split('/').filter(Boolean).map(sanitizeSegment);
}

// 重名时追加 _2、_3（按小写比较，兼容大小写不敏感的文件系统）
function uniqueRel(segments, used) {
    const dir = segments.slice(0, -1);
    const name = segments[segments.length - 1];
    const ext = path.extname(name);
    const stem = ext && ext !== name ? name.slice(0, -ext.length) : name;
    let candidate = segments.join('/');
    let n = 2;
    while (used.has(candidate.toLowerCase())) {
        candidate = [...dir, `${stem}_${n}${ext && ext !== name ? ext : ''}`].join('/');
        n++;
    }
    used.add(candidate.toLowerCase());
    return candidate.split('/');
}

function assignLocalPaths(entries, hostDir, layout) {
    const used = new Set();
    const root = path.resolve(hostDir);
    for (const e of entries) {
        const rel = layout === 'full' ? e.remotePath.replace(/^\/+/, '') : e.flatRel;
        const segs = uniqueRel(sanitizeRelPath(rel), used);
        const local = path.resolve(root, ...segs);
        if (!local.startsWith(root + path.sep)) throw new Error(`非法的本地路径: ${e.remotePath}`);
        e.localPath = local;
    }
}

// 停滞看门狗：touch() 刷新活跃时间，连续 stallTimeout 无进展则断开连接并判定失败
function withStallWatchdog(conn, stallTimeout, label, fn) {
    return new Promise((resolve, reject) => {
        let last = Date.now();
        let settled = false;
        const timer = setInterval(() => {
            if (Date.now() - last > stallTimeout) {
                settled = true;
                clearInterval(timer);
                try { conn.dispose(); } catch (_) {}
                reject(new Error(`传输停滞超过 ${Math.round(stallTimeout / 1000)} 秒: ${label}`));
            }
        }, 2000);
        fn(() => { last = Date.now(); }).then(
            v => { if (!settled) { settled = true; clearInterval(timer); resolve(v); } },
            e => { if (!settled) { settled = true; clearInterval(timer); reject(e); } }
        );
    });
}

// 在 ssh2 Client 上执行命令，stdout 写入本地文件（带背压），可选写入 stdin
function execToFile(client, command, localFile, { stdin, onData } = {}) {
    return new Promise((resolve, reject) => {
        client.exec(command, (err, stream) => {
            if (err) return reject(err);
            const out = fs.createWriteStream(localFile);
            let bytes = 0;
            let stderr = '';
            let code = null;
            let failed = false;
            out.on('error', e => { failed = true; try { stream.close(); } catch (_) {} reject(e); });
            stream.on('data', d => {
                bytes += d.length;
                if (onData) onData(bytes);
                if (!out.write(d)) { stream.pause(); out.once('drain', () => stream.resume()); }
            });
            stream.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-4096); });
            stream.on('exit', c => { code = c; });
            stream.on('close', () => {
                if (failed) return;
                out.end(() => resolve({ code, stderr: stderr.trim(), bytes }));
            });
            if (stdin != null) stream.end(stdin); else stream.end();
        });
    });
}

function runLocalTar(args) {
    return new Promise((resolve, reject) => {
        const p = spawn('tar', args, { windowsHide: true });
        let stderr = '';
        p.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-4096); });
        p.on('error', e => reject(new Error(`本地 tar 不可用: ${e.message}`)));
        p.on('close', code => code === 0 ? resolve() : reject(new Error(`本地解压失败(code ${code}): ${stderr.trim()}`)));
    });
}

function friendlyError(err, useSudo) {
    const msg = (err && err.message) || String(err);
    if (/a password is required|a terminal is required|no tty present/i.test(msg)) {
        return 'sudo 需要密码，请为该用户配置 NOPASSWD 免密 sudo';
    }
    if (!useSudo && /permission denied/i.test(msg)) return `${msg}（权限不足，可勾选「使用 sudo 读取」）`;
    return msg;
}

class FileDownloadService {
    constructor(sshService) {
        this.sshService = sshService;
    }

    async connect(host, onConnection) {
        const conn = new NodeSSH();
        await conn.connect(this.sshService.buildConnectConfig(host, { readyTimeout: 15000 }));
        if (onConnection) { try { onConnection(conn); } catch (_) {} }
        return conn;
    }

    // 在已建立的连接上列出模式匹配到的文件
    async listOnConnection(conn, patterns, useSudo) {
        const cmd = useSudo ? 'sudo -n sh -s' : 'sh -s';
        const r = await this.sshService.execCommandWithTimeout(conn, cmd, { stdin: buildListScript(patterns), timeout: LIST_TIMEOUT });
        if (useSudo && /a password is required|a terminal is required|no tty present/i.test(r.stderr || '')) {
            throw new Error('sudo 需要密码，请为该用户配置 NOPASSWD 免密 sudo');
        }
        const parsed = parseListOutput(r.stdout || '', patterns);
        if (parsed.entries.length > MAX_FILES_PER_HOST) {
            throw new Error(`匹配文件数超过上限 ${MAX_FILES_PER_HOST}，请缩小路径范围`);
        }
        const deniedCount = (r.stderr || '').split('\n').filter(l => /permission denied/i.test(l)).length;
        parsed.warnings = [];
        if (deniedCount > 0) {
            parsed.warnings.push(`${deniedCount} 个路径无读取权限已忽略${useSudo ? '' : '，可勾选「使用 sudo 读取」'}`);
        }
        if (parsed.special.length > 0) {
            parsed.warnings.push(`${parsed.special.length} 个非普通文件已忽略（如设备、管道）: ${parsed.special.slice(0, 3).join(', ')}`);
        }
        return parsed;
    }

    /**
     * 预检：只列文件不下载
     */
    async previewHost(host, { patterns, useSudo, maxFileSize }) {
        let conn = null;
        try {
            conn = await this.connect(host);
            const { entries, missing, warnings } = await this.listOnConnection(conn, patterns, useSudo);
            const oversize = maxFileSize > 0 ? entries.filter(e => e.size > maxFileSize) : [];
            const ok = entries.filter(e => !(maxFileSize > 0 && e.size > maxFileSize));
            return {
                success: true,
                count: ok.length,
                bytes: ok.reduce((s, e) => s + e.size, 0),
                oversizeCount: oversize.length,
                oversizeBytes: oversize.reduce((s, e) => s + e.size, 0),
                missing,
                warnings
            };
        } catch (e) {
            return { success: false, error: friendlyError(e, useSudo) };
        } finally {
            if (conn) { try { conn.dispose(); } catch (_) {} }
        }
    }

    /**
     * 从一台主机下载所有匹配文件到 hostDir
     * @param {Object} host 主机数据（含认证信息）
     * @param {Object} opts
     *   patterns, hostDir, useSudo, maxFileSize(字节, 0=不限), layout('flat'|'full'), compress,
     *   stallTimeout(ms), isCancelled(), onConnection(conn), onProgress({fileName, fileIndex, fileCount, transferred, total, doneBytes, totalBytes}), onLog(msg, type)
     */
    async downloadFromHost(host, opts) {
        const { patterns, hostDir, useSudo = false, maxFileSize = 0, compress = false,
            stallTimeout = 120000, isCancelled = () => false, onConnection, onProgress = () => {}, onLog = () => {} } = opts;
        const layout = compress ? 'full' : (opts.layout || 'flat');
        const result = { status: 'failed', error: null, files: [], missing: [], warnings: [],
            stats: { matched: 0, downloaded: 0, skipped: 0, failed: 0, bytes: 0 } };
        let conn = null;
        try {
            conn = await this.connect(host, onConnection);
            if (isCancelled()) { result.status = 'cancelled'; return result; }

            const listed = await this.listOnConnection(conn, patterns, useSudo);
            result.missing = listed.missing;
            result.warnings.push(...listed.warnings);
            result.stats.matched = listed.entries.length;
            if (listed.missing.length) onLog(`未匹配: ${listed.missing.join(', ')}`, 'warning');
            listed.warnings.forEach(w => onLog(w, 'warning'));

            const todo = [];
            for (const e of listed.entries) {
                if (maxFileSize > 0 && e.size > maxFileSize) {
                    result.files.push({ remotePath: e.remotePath, size: e.size, status: 'skipped', reason: '超过大小上限' });
                    result.stats.skipped++;
                    onLog(`跳过超限文件: ${e.remotePath} (${e.size} 字节)`, 'warning');
                } else {
                    todo.push(e);
                }
            }
            if (todo.length === 0) {
                result.status = 'empty';
                return result;
            }
            assignLocalPaths(todo, hostDir, layout);
            fs.mkdirSync(hostDir, { recursive: true });
            onLog(`匹配 ${todo.length} 个文件，共 ${todo.reduce((s, e) => s + e.size, 0)} 字节，开始下载`, 'info');

            if (compress) {
                await this.transferTar(conn, todo, hostDir, { useSudo, stallTimeout, onProgress, onLog, result });
            } else {
                await this.transferFiles(conn, todo, { useSudo, stallTimeout, isCancelled, onProgress, onLog, result });
            }

            if (isCancelled()) result.status = 'cancelled';
            else result.status = result.stats.failed > 0 ? 'failed' : 'success';
            if (result.status === 'failed' && !result.error) result.error = `${result.stats.failed} 个文件下载失败`;
            return result;
        } catch (e) {
            result.status = isCancelled() ? 'cancelled' : 'failed';
            result.error = isCancelled() ? '任务已取消' : friendlyError(e, useSudo);
            return result;
        } finally {
            if (conn) { try { conn.dispose(); } catch (_) {} }
        }
    }

    // 逐个文件传输（SFTP 或 sudo cat），共用同一连接
    async transferFiles(conn, todo, { useSudo, stallTimeout, isCancelled, onProgress, onLog, result }) {
        const totalBytes = todo.reduce((s, e) => s + e.size, 0);
        let doneBytes = 0;
        let sftp = null;
        if (!useSudo) sftp = await conn.requestSFTP();

        for (let i = 0; i < todo.length; i++) {
            const e = todo[i];
            const fileName = path.posix.basename(e.remotePath);
            const record = { remotePath: e.remotePath, localPath: e.localPath, size: e.size };
            if (isCancelled() || !conn.isConnected()) {
                record.status = 'failed';
                record.reason = isCancelled() ? '任务已取消' : '连接已断开';
                result.files.push(record);
                result.stats.failed++;
                continue;
            }
            const part = e.localPath + '.part';
            const report = (transferred) => onProgress({
                fileName, fileIndex: i + 1, fileCount: todo.length,
                transferred, total: e.size, doneBytes: doneBytes + transferred, totalBytes
            });
            const started = Date.now();
            try {
                fs.mkdirSync(path.dirname(e.localPath), { recursive: true });
                await withStallWatchdog(conn, stallTimeout, e.remotePath, async (touch) => {
                    if (useSudo) {
                        const r = await execToFile(conn.connection, `sudo -n cat -- ${shq(e.remotePath)}`, part, {
                            onData: (b) => { touch(); report(b); }
                        });
                        if (r.code !== 0) throw new Error(r.stderr || `sudo cat 退出码 ${r.code}`);
                    } else {
                        await this.sftpGet(sftp, e.remotePath, part, (t) => { touch(); report(t); });
                    }
                });
                fs.renameSync(part, e.localPath);
                const localSize = fs.statSync(e.localPath).size;
                record.status = 'success';
                record.size = localSize;
                record.duration = Date.now() - started;
                result.stats.downloaded++;
                result.stats.bytes += localSize;
                report(e.size);
                doneBytes += e.size;
            } catch (err) {
                try { fs.unlinkSync(part); } catch (_) {}
                record.status = 'failed';
                record.reason = friendlyError(err, useSudo);
                result.stats.failed++;
                doneBytes += e.size;
                onLog(`下载失败: ${e.remotePath}: ${record.reason}`, 'error');
            }
            result.files.push(record);
        }
    }

    // fastGet 多路并发；非“文件不存在/无权限”类错误时降为单路重试一次（兼容老旧 SFTP 服务端）
    async sftpGet(sftp, remote, local, onStep) {
        const once = (concurrency) => new Promise((resolve, reject) => {
            sftp.fastGet(remote, local, {
                concurrency, chunkSize: SFTP_CHUNK_SIZE,
                step: (transferred) => onStep(transferred)
            }, err => err ? reject(err) : resolve());
        });
        try {
            await once(SFTP_CONCURRENCY);
        } catch (err) {
            // ssh2 SFTP 状态码：2=NO_SUCH_FILE 3=PERMISSION_DENIED
            if (err && (err.code === 2 || err.code === 3)) throw err;
            if (/not connected|no response|closed/i.test(err && err.message)) throw err;
            await once(1);
        }
    }

    // 远程 tar.gz 打包流式传回，本地解压到 hostDir
    async transferTar(conn, todo, hostDir, { useSudo, stallTimeout, onProgress, onLog, result }) {
        const totalBytes = todo.reduce((s, e) => s + e.size, 0);
        const archive = path.join(hostDir, '.wx_download.tar.gz.part');
        const list = todo.map(e => e.remotePath.replace(/^\/+/, '')).join('\n') + '\n';
        const cmd = `${useSudo ? 'sudo -n ' : ''}tar -czhf - -C / -T -`;
        const markAll = (status, reason) => {
            todo.forEach(e => result.files.push({ remotePath: e.remotePath, localPath: e.localPath, size: e.size, status, reason }));
            if (status === 'failed') result.stats.failed += todo.length;
        };
        try {
            const r = await withStallWatchdog(conn, stallTimeout, 'tar 打包传输', (touch) =>
                execToFile(conn.connection, cmd, archive, {
                    stdin: list,
                    onData: (b) => {
                        touch();
                        onProgress({ fileName: '(压缩包)', fileIndex: 1, fileCount: 1, transferred: b, total: 0,
                            doneBytes: b, totalBytes, compressed: true });
                    }
                })
            );
            // GNU tar 退出码 1 表示“读取期间文件发生变化”，对日志是常见情况，视为成功；
            // 其他非 0（如个别文件读不了）仍尝试解压，再逐个核对缺失文件
            if (r.bytes === 0) throw new Error(r.stderr || `远程 tar 退出码 ${r.code}`);
            if (r.code === 1) onLog(`部分文件在打包时发生变化（日志仍在写入），已按打包时内容保存`, 'warning');
            else if (r.code !== 0) onLog(`远程 tar 报错(code ${r.code}): ${r.stderr}`, 'warning');
            onLog(`压缩包接收完成 ${r.bytes} 字节，开始本地解压`, 'info');
            await runLocalTar(['-xzf', archive, '-C', hostDir]);
        } catch (err) {
            try { fs.unlinkSync(archive); } catch (_) {}
            const reason = friendlyError(err, useSudo);
            onLog(`压缩传输失败: ${reason}`, 'error');
            result.error = reason;
            markAll('failed', reason);
            return;
        }
        // 解压成功：逐个核对文件
        try { fs.unlinkSync(archive); } catch (_) {}
        for (const e of todo) {
            if (fs.existsSync(e.localPath)) {
                const size = fs.statSync(e.localPath).size;
                result.files.push({ remotePath: e.remotePath, localPath: e.localPath, size, status: 'success' });
                result.stats.downloaded++;
                result.stats.bytes += size;
            } else {
                result.files.push({ remotePath: e.remotePath, localPath: e.localPath, size: e.size, status: 'failed', reason: '压缩包中缺少该文件（可能无读取权限）' });
                result.stats.failed++;
            }
        }
        onProgress({ fileName: '(压缩包)', fileIndex: 1, fileCount: 1, transferred: totalBytes, total: totalBytes, doneBytes: totalBytes, totalBytes });
    }
}

module.exports = {
    FileDownloadService,
    normalizePatterns,
    sanitizeSegment,
    // 以下导出供单元测试使用
    _internal: { globToShellWord, buildListScript, parseListOutput, assignLocalPaths, MAX_FILES_PER_HOST }
};
