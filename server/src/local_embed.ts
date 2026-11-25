/**
 * Node 侧本机向量模型管理器：
 * - 懒启动 server/scripts/local_embed_worker.py（基于本机 sentence-transformers）；
 * - 首次调用加载权重并常驻内存复用，后续请求零加载开销；
 * - 队列化收发 JSON Lines，支持超时保护、崩溃后自动拉起与退出清理。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { LocalEmbedOptions, LocalEmbedPort } from '../../functions/_shared/llm_router.ts';
import type {
  LocalFolderFileEntry,
  LocalFolderPickResult,
  LocalFolderResolveInput,
  PickLocalFolderPort,
} from '../../functions/services.ts';

interface PendingCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const WORKER_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../scripts/local_embed_worker.py');

export function createLocalEmbedPort(): LocalEmbedPort {
  let child: ChildProcessWithoutNullStreams | null = null;
  const pending = new Map<string, PendingCall>();

  const failAll = (reason: string) => {
    for (const [id, item] of pending.entries()) {
      clearTimeout(item.timer);
      item.reject(new Error(reason));
      pending.delete(id);
    }
  };

  const shutdown = () => {
    if (child && !child.killed) {
      child.kill();
    }
    child = null;
  };

  process.once('exit', shutdown);

  const ensureWorker = (): ChildProcessWithoutNullStreams => {
    if (child && !child.killed && child.exitCode === null) return child;

    const pyBin = (process.env.LOCAL_PYTHON_BIN ?? '').trim() || 'python';
    const proc = spawn(pyBin, ['-u', WORKER_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = proc;

    const rl = createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        const id = String(msg.id ?? '');
        const entry = pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        pending.delete(id);
        if (msg.ok === true) {
          entry.resolve(msg);
        } else {
          entry.reject(new Error(String(msg.error ?? '本机向量推理失败')));
        }
      } catch {
        // 忽略非 JSON 杂讯行
      }
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) console.error(`[local-embed] ${text.slice(0, 400)}`);
    });

    proc.on('error', (err) => {
      child = null;
      failAll(`无法启动本机 Python 向量推理进程（${pyBin}）：${err.message}`);
    });

    proc.on('exit', (code) => {
      if (child === proc) child = null;
      failAll(`本机向量推理进程已退出（code=${code ?? 'unknown'}）`);
    });

    return proc;
  };

  const rpc = (payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> =>
    new Promise((resolvePromise, rejectPromise) => {
      const id = randomUUID().slice(0, 12);
      const proc = ensureWorker();
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectPromise(new Error(`本机向量模型调用超时（>${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs);
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      try {
        proc.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, 'utf8');
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });

  return {
    async test(model: string, opts?: LocalEmbedOptions) {
      const started = Date.now();
      const payload: Record<string, unknown> = { op: 'test', model };
      if (opts?.dim && Number.isInteger(opts.dim) && opts.dim > 0) payload.dim = opts.dim;
      if (typeof opts?.normalize === 'boolean') payload.normalize = opts.normalize;
      const res = await rpc(payload, 180_000);
      return {
        dim: Number(res.dim ?? 0),
        device: String(res.device ?? 'cpu'),
        latencyMs: Date.now() - started,
      };
    },
    async embed(model: string, inputs: string[], opts?: LocalEmbedOptions) {
      const payload: Record<string, unknown> = { op: 'embed', model, inputs };
      if (opts?.dim && Number.isInteger(opts.dim) && opts.dim > 0) payload.dim = opts.dim;
      if (typeof opts?.normalize === 'boolean') payload.normalize = opts.normalize;
      const res = await rpc(payload, 180_000);
      const vectors = Array.isArray(res.vectors) ? (res.vectors as number[][]) : [];
      const dim = Number(res.dim ?? vectors[0]?.length ?? 0);
      if (vectors.length !== inputs.length || dim <= 0) {
        throw new Error('本机向量模型返回维度或条数不合法');
      }
      return { vectors, dim, device: String(res.device ?? 'cpu') };
    },
  };
}

const MODEL_MARKER_FILES = new Set([
  'config.json',
  'modules.json',
  'sentence_bert_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'pytorch_model.bin',
  'model.safetensors',
  'model.onnx',
]);

function isMarkerFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    MODEL_MARKER_FILES.has(lower) ||
    lower.endsWith('.safetensors') ||
    lower.endsWith('.onnx') ||
    lower.endsWith('.gguf')
  );
}

async function inspectModelDirectory(dirPath: string): Promise<{ hasModelFiles: boolean; detectedFiles: string[] }> {
  try {
    const entries = await readdir(dirPath);
    const detected = entries.filter(isMarkerFileName);
    return { hasModelFiles: detected.length > 0, detectedFiles: detected.slice(0, 8) };
  } catch {
    return { hasModelFiles: false, detectedFiles: [] };
  }
}

const SKIP_DIRS = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  '$recycle.bin',
  'system volume information',
  'recovery',
  'perflogs',
  'msocache',
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '__pycache__',
  '.venv',
  'venv',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'target',
  '.gradle',
  '.m2',
  '.npm',
  '.pnpm-store',
  '.yarn',
  '.cargo',
  '.rustup',
]);

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function matchesFileFingerprint(dirPath: string, sampleFiles: LocalFolderFileEntry[]): Promise<boolean> {
  if (!(await isExistingDirectory(dirPath))) return false;
  if (sampleFiles.length === 0) return true;
  for (const item of sampleFiles) {
    try {
      const target = resolve(dirPath, item.relativePath);
      const st = await stat(target);
      if (!st.isFile()) return false;
      if (item.size >= 0 && st.size !== item.size) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function inferNestedModelSubDir(files: LocalFolderFileEntry[]): string {
  const hasRootMarker = files.some((f) => !f.relativePath.includes('/') && isMarkerFileName(f.relativePath));
  if (hasRootMarker) return '';
  const nestedConfig = files.find((f) => {
    const base = f.relativePath.split('/').pop() ?? '';
    return base.toLowerCase() === 'config.json' || base.toLowerCase() === 'modules.json';
  });
  if (nestedConfig && nestedConfig.relativePath.includes('/')) {
    return nestedConfig.relativePath.slice(0, nestedConfig.relativePath.lastIndexOf('/'));
  }
  const nestedWeight = files.find((f) => {
    const base = f.relativePath.split('/').pop() ?? '';
    return isMarkerFileName(base);
  });
  if (nestedWeight && nestedWeight.relativePath.includes('/')) {
    return nestedWeight.relativePath.slice(0, nestedWeight.relativePath.lastIndexOf('/'));
  }
  return '';
}

async function collectSearchRoots(): Promise<string[]> {
  const home = homedir();
  const candidates: string[] = [
    process.cwd(),
    resolve(process.cwd(), '..'),
    resolve( process.cwd(), '../..'),
    resolve(home, '.cache', 'huggingface', 'hub'),
    resolve(home, '.cache', 'modelscope', 'hub'),
    resolve(home, '.cache', 'torch', 'sentence_transformers'),
    resolve(home, 'Desktop'),
    resolve(home, 'Downloads'),
    resolve(home, 'Documents'),
    resolve(home, 'models'),
    resolve(home, 'Models'),
    resolve(home, 'ai'),
    resolve(home, 'AI'),
    home,
  ];

  if (process.platform === 'win32') {
    const driveLetters = 'DEFGCABHIJKLMNOPQRSTUVWXYZ'.split('');
    const driveChecks = await Promise.all(
      driveLetters.map(async (letter) => {
        const root = `${letter}:\\`;
        return (await isExistingDirectory(root)) ? root : null;
      }),
    );
    const drives = driveChecks.filter((d): d is string => Boolean(d));
    for (const d of drives) {
      candidates.push(
        resolve(d, 'models'),
        resolve(d, 'Models'),
        resolve(d, 'ai'),
        resolve(d, 'AI'),
        resolve(d, 'llm'),
        resolve(d, 'huggingface'),
        resolve(d, 'modelscope'),
        resolve(d, 'Work'),
        resolve(d, 'Project'),
        resolve(d, 'Projects'),
        resolve(d, 'Data'),
      );
    }
    candidates.push(...drives);
  } else {
    candidates.push('/models', '/data', '/opt', '/tmp');
  }

  const seen = new Set<string>();
  const validRoots: string[] = [];
  for (const c of candidates) {
    const norm = c.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    if (await isExistingDirectory(c)) {
      validRoots.push(c);
    }
  }
  return validRoots;
}

/**
 * ponytail: 通过浏览器 webkitdirectory 选中的「文件夹名 + 内部文件相对路径与字节大小指纹」，
 * 在本机常见模型目录与磁盘盘符中做带时间预算的 BFS 定位，彻底规避后端跨桌面弹窗不可见问题。
 */
async function resolveLocalFolderByFingerprint(hint: LocalFolderResolveInput): Promise<LocalFolderPickResult> {
  const rawName = hint.folderName.trim().replace(/[\\/]+$/, '');
  const files = hint.files ?? [];
  const sampleFiles = [...files]
    .sort((a, b) => {
      const aMarker = isMarkerFileName(a.relativePath.split('/').pop() ?? '') ? 1 : 0;
      const bMarker = isMarkerFileName(b.relativePath.split('/').pop() ?? '') ? 1 : 0;
      if (aMarker !== bMarker) return bMarker - aMarker;
      return b.size - a.size;
    })
    .slice(0, 5);

  const detectedFromBrowser = files
    .map((f) => f.relativePath.split('/').pop() ?? f.relativePath)
    .filter(isMarkerFileName);
  const uniqueBrowserDetected = Array.from(new Set(detectedFromBrowser)).slice(0, 8);
  const nestedSubDir = inferNestedModelSubDir(files);

  const finalizeResolvedPath = async (matchedDir: string): Promise<LocalFolderPickResult> => {
    let targetDir = matchedDir;
    if (nestedSubDir) {
      const subCandidate = resolve(matchedDir, nestedSubDir);
      if (await isExistingDirectory(subCandidate)) {
        targetDir = subCandidate;
      }
    }
    const { hasModelFiles, detectedFiles } = await inspectModelDirectory(targetDir);
    return {
      cancelled: false,
      path: targetDir,
      name: basename(matchedDir) || rawName,
      hasModelFiles: hasModelFiles || uniqueBrowserDetected.length > 0,
      detectedFiles: detectedFiles.length > 0 ? detectedFiles : uniqueBrowserDetected,
      resolvedOnDisk: true,
    };
  };

  if (/^([a-zA-Z]:[\\/]|\/)/.test(rawName) && (await matchesFileFingerprint(rawName, sampleFiles))) {
    return finalizeResolvedPath(rawName);
  }

  const targetLower = basename(rawName).toLowerCase();
  const roots = await collectSearchRoots();

  // 1. 直接探测各高优根目录下的同名子目录
  for (const root of roots) {
    if (basename(root).toLowerCase() === targetLower && (await matchesFileFingerprint(root, sampleFiles))) {
      return finalizeResolvedPath(root);
    }
    const direct = resolve(root, rawName);
    if (await matchesFileFingerprint(direct, sampleFiles)) {
      return finalizeResolvedPath(direct);
    }
  }

  // 2. 层序 BFS 扫描（排除系统与构建噪音目录，限时 3.5s，最大深度 6）
  const deadline = Date.now() + 3500;
  const maxDepth = 6;
  const visited = new Set<string>();
  let queue: Array<{ dir: string; depth: number }> = roots.map((dir) => ({ dir, depth: 0 }));

  while (queue.length > 0 && Date.now() < deadline) {
    const batch = queue.slice(0, 32);
    queue = queue.slice(32);

    const nextLevel: Array<{ dir: string; depth: number }> = [];
    const results = await Promise.all(
      batch.map(async ({ dir, depth }): Promise<string | null> => {
        const norm = dir.toLowerCase();
        if (visited.has(norm)) return null;
        visited.add(norm);

        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          return null;
        }

        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const entryNameLower = entry.name.toLowerCase();
          const childFull = resolve(dir, entry.name);

          if (entryNameLower === targetLower) {
            if (await matchesFileFingerprint(childFull, sampleFiles)) {
              return childFull;
            }
          }

          if (depth + 1 < maxDepth) {
            if (SKIP_DIRS.has(entryNameLower)) continue;
            if (entryNameLower.startsWith('.') && entryNameLower !== '.cache') continue;
            if (entryNameLower.startsWith('$')) continue;
            nextLevel.push({ dir: childFull, depth: depth + 1 });
          }
        }
        return null;
      }),
    );

    const hit = results.find((r): r is string => Boolean(r));
    if (hit) {
      return finalizeResolvedPath(hit);
    }
    queue.push(...nextLevel);
  }

  return {
    cancelled: false,
    path: nestedSubDir ? `${rawName}/${nestedSubDir}` : rawName,
    name: rawName,
    hasModelFiles: uniqueBrowserDetected.length > 0,
    detectedFiles: uniqueBrowserDetected,
    resolvedOnDisk: false,
  };
}

function runNativeFolderDialog(): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const platform = process.platform;
    let cmd = '';
    let args: string[] = [];
    let isBase64Utf8 = false;

    if (platform === 'win32') {
      // 使用 UTF-8 Base64 输出，彻底规避 Windows PowerShell 默认 CP936/GBK 中文路径乱码；
      // 透明居中 TopMost Form 先 Show/Activate 消耗启动隐藏标志并置顶，确保系统文件夹选择框必现于浏览器最前。
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        '[System.Windows.Forms.Application]::EnableVisualStyles();',
        '$owner = New-Object System.Windows.Forms.Form;',
        '$owner.TopMost = $true;',
        '$owner.FormBorderStyle = "None";',
        '$owner.Opacity = 0;',
        '$owner.StartPosition = "CenterScreen";',
        '$owner.ShowInTaskbar = $true;',
        '$owner.Size = New-Object System.Drawing.Size(1, 1);',
        '$owner.Show();',
        '$owner.Activate();',
        '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog;',
        '$dialog.Description = "选择本机向量模型文件夹（含 config.json / 权重文件）";',
        '$dialog.UseDescriptionForTitle = $true;',
        '$dialog.ShowNewFolderButton = $false;',
        '$res = $dialog.ShowDialog($owner);',
        '$owner.Close();',
        '$owner.Dispose();',
        'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {',
        '  [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dialog.SelectedPath)));',
        '}',
      ].join(' ');
      cmd = 'powershell.exe';
      args = ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript];
      isBase64Utf8 = true;
    } else if (platform === 'darwin') {
      cmd = 'osascript';
      args = ['-e', 'POSIX path of (choose folder with prompt "选择本机模型文件夹")'];
    } else {
      cmd = 'zenity';
      args = ['--file-selection', '--directory', '--title=选择本机模型文件夹'];
    }

    const child = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      rejectPromise(new Error('文件夹选择已超时'));
    }, 5 * 60_000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(new Error(`无法打开系统文件夹选择器：${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const raw = stdout.trim();
      if (!raw) {
        // 用户点击取消时正常返回空串
        if (code === 0 || code === 1) {
          resolvePromise('');
          return;
        }
        rejectPromise(new Error(stderr.trim() || `文件夹选择器异常退出（code=${code}）`));
        return;
      }
      if (isBase64Utf8) {
        try {
          resolvePromise(Buffer.from(raw, 'base64').toString('utf8').trim());
        } catch {
          resolvePromise(raw);
        }
      } else {
        resolvePromise(raw.replace(/\/+$/, ''));
      }
    });
  });
}

/** Node 侧文件夹选择与本机路径解析端口：优先按浏览器选定的文件夹指纹定位真实绝对路径 */
export function createLocalFolderPicker(): PickLocalFolderPort {
  return async (hint?: LocalFolderResolveInput): Promise<LocalFolderPickResult> => {
    if (hint && hint.folderName.trim()) {
      return resolveLocalFolderByFingerprint(hint);
    }
    const pickedPath = await runNativeFolderDialog();
    if (!pickedPath) {
      return { cancelled: true, path: '', name: '', hasModelFiles: false, detectedFiles: [] };
    }
    const { hasModelFiles, detectedFiles } = await inspectModelDirectory(pickedPath);
    const cleanPath = pickedPath.replace(/[\\/]+$/, '') || pickedPath;
    return {
      cancelled: false,
      path: cleanPath,
      name: basename(cleanPath) || cleanPath,
      hasModelFiles,
      detectedFiles,
      resolvedOnDisk: true,
    };
  };
}
