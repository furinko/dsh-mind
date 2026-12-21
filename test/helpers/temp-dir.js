/**
 * 测试专用临时目录的共享生命周期 helper。
 *
 * 约束（见 test/temp-dir-lifecycle.test.js 的回归守护）：
 * - 测试文件只通过 createTempDir / withTempRoot 取临时目录，不再直接调用 mkdtempSync/mkdtemp；
 * - 保留调用方传入的前缀（如 mind-preflight-、mind-pin-、mind-art-），排障时一眼能认出归属；
 * - 只记录并清理**本 helper 自己创建**的确定路径，绝不按通配符扫 %TEMP% 下的 mind-*；
 * - 测试文件进程退出时（无论全部通过、断言失败还是抛错）统一递归删除，重复清理安全；
 * - 清理失败写出可读诊断，且不把原本的失败改成通过；若只是 Windows 上 sqlite 句柄尚未释放，
 *   会另起一个只携带这些确定路径的等待进程，等本进程真正退出、句柄释放后再删一次。
 *
 * 为什么清理放在进程 exit 事件：node --test 每个测试文件独立进程，exit 一定在文件里全部用例
 * （含失败/抛错）结束后触发；这比让每个用例手写 t.after / try-finally 更不容易漏、也不会在
 * 用例断言失败时被跳过，或用清理的异常盖住原始断言错误。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 10, retryDelay: 25 };
const defaultRemove = (dir) => { rmSync(dir, REMOVE_OPTIONS); };

/** 已创建但尚未确认删除的目录 → 该目录的删除实现。Map 的插入顺序即清理的逆序依据。 */
const tracked = new Map();
let exitHookInstalled = false;

function assertPrefix(prefix) {
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new TypeError('createTempDir: prefix 必须是非空字符串');
  }
  if (prefix !== basename(prefix) || prefix.includes('/') || prefix.includes('\\')
    || /[*?[\]{}]/.test(prefix) || /[\r\n\0]/.test(prefix)) {
    throw new TypeError(`createTempDir: prefix 不能含路径分隔符、通配符或控制字符：${JSON.stringify(prefix)}`);
  }
}

/** 等本进程退出后再删的回退路径：只带本次记录的具体路径，且只供默认删除器使用。 */
function scheduleDeferredCleanup(paths) {
  const script = [
    "const { rmSync } = require('node:fs');",
    'const [pid, ...dirs] = process.argv.slice(1);',
    'const alive = () => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };',
    'const deadline = Date.now() + 20000;',
    'const step = () => {',
    '  if (!alive() || Date.now() > deadline) {',
    '    let failed = 0;',
    '    for (let round = 0; round < 10; round++) {',
    '      failed = 0;',
    '      for (const dir of dirs) {',
    '        try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); }',
    '        catch { failed += 1; }',
    '      }',
    '      if (!failed) break;',
    '    }',
    '    process.exit(failed ? 1 : 0);',
    '  }',
    '  setTimeout(step, 15);',
    '};',
    'step();',
  ].join('\n');
  try {
    const child = spawn(process.execPath, ['-e', script, String(process.pid), ...paths], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
  } catch {
    /* 主进程已经在 stderr 报告同步清理失败；回退进程起不来也不掩盖它。 */
  }
}

function onProcessExit() {
  const { failed } = cleanupTempDirs();
  if (!failed.length) return;
  const retry = failed.filter((entry) => entry.deferred).map((entry) => entry.path);
  // 先登记退出后重试：后面的 stderr 诊断即使写失败（fd 2 已关闭/写抛错），也不能跳过延迟清理。
  if (retry.length) scheduleDeferredCleanup(retry);
  try {
    const details = failed.map(({ path, error }) => `  - ${path}: ${error?.message ?? String(error)}`).join('\n');
    const note = retry.length
      ? `\n[temp-dir] 其中 ${retry.length} 个可能只是句柄尚未释放，已交给退出后清理进程按确定路径重试。`
      : '';
    writeSync(2, `[temp-dir] 自动清理失败 ${failed.length} 个临时目录：\n${details}${note}\n`);
  } catch {
    /* stderr 不可写或写入抛错时不从 exit handler 抛出，也不覆盖原始失败；退出码照旧保留。 */
  } finally {
    // 主流程已经失败（exitCode 非 0）时保持原退出码；主流程通过时清理失败也不能算通过。
    if (!process.exitCode) process.exitCode = 1;
  }
}

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', onProcessExit);
}

/**
 * 创建本次测试文件专属的临时目录，并登记到共享生命周期。
 * @param {string} [prefix] 目录名前缀，保留原测试的 mind-* 前缀
 * @param {{ remove?: (dir: string) => void }} [options] remove 仅供生命周期/失败路径测试注入，默认递归强制删除
 * @returns {string} 新建目录的绝对路径
 */
export function createTempDir(prefix = 'mind-test-', options = {}) {
  assertPrefix(prefix);
  const { remove = defaultRemove } = options ?? {};
  if (typeof remove !== 'function') throw new TypeError('createTempDir: remove 必须是函数');
  installExitHook();
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tracked.set(dir, remove);
  return dir;
}

/**
 * 在 helper 管理的临时根目录里执行回调，期间把 TEMP/TMP/TMPDIR 指向这个根。
 * 用于必须经过生产代码（其内部会调 os.tmpdir() 建目录）的测试：
 * 生产代码创建的目录落在根里，随根在文件结束时一起递归删除，不污染真正的 %TEMP%。
 * 同步返回、同步抛错、异步 resolve/reject 都会恢复原环境变量。
 * @template T
 * @param {string} prefix
 * @param {(root: string) => T} fn
 * @returns {T}
 */
export function withTempRoot(prefix, fn) {
  if (typeof fn !== 'function') throw new TypeError('withTempRoot: fn 必须是函数');
  const root = createTempDir(prefix);
  const keys = ['TEMP', 'TMP', 'TMPDIR'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) process.env[key] = root;
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  let result;
  try {
    result = fn(root);
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof result.then === 'function') {
    return Promise.resolve(result).finally(restore);
  }
  restore();
  return result;
}

/**
 * 立即清理所有已记录、尚未确认删除的临时目录（逆创建顺序；已删或重复调用安全）。
 * 单个目录清理抛错只记录到 failed，不抛出、不中断其余目录的清理。
 * @returns {{ removed: string[], failed: Array<{ path: string, error: unknown, deferred: boolean }> }}
 */
export function cleanupTempDirs() {
  const removed = [];
  const failed = [];
  for (const [dir, remove] of [...tracked.entries()].reverse()) {
    try {
      remove(dir);
      tracked.delete(dir);
      removed.push(dir);
    } catch (error) {
      failed.push({ path: dir, error, deferred: remove === defaultRemove });
    }
  }
  return { removed, failed };
}

/** 当前尚未确认删除的已记录路径（只读快照，供守护测试核对 helper 记录范围）。 */
export function trackedTempDirs() {
  return [...tracked.keys()];
}
