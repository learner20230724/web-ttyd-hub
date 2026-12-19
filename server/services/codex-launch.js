const { THREAD_ID } = require('./codex-history');
const fs = require('node:fs');
const path = require('node:path');

// Resolve the local installation once per launch, for both the TUI and its account RPC.
// A launch agent's PATH can omit Homebrew or the standalone desktop app.
function codexExecutable() {
  if (process.platform === 'win32') return process.env.HUB_CODEX_EXE || 'codex';
  const paths = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
    .map(dir => path.resolve(dir, 'codex'));
  if (process.platform === 'darwin') {
    paths.push('/opt/homebrew/bin/codex', '/usr/local/bin/codex', '/Applications/Codex.app/Contents/Resources/codex');
  }
  const candidates = process.env.HUB_CODEX_EXE ? [process.env.HUB_CODEX_EXE] : paths;
  const exe = candidates.find(file => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  });
  if (!exe) throw new Error('Hub 找不到可执行的 Codex，请检查 HUB_CODEX_EXE 或 PATH');
  return exe;
}

function resumeId(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !THREAD_ID.test(value)) throw new Error('无效的 Codex 会话 ID');
  return value.toLowerCase();
}
function codexArgs(id) {
  const value = resumeId(id);
  const args = value ? ['resume', value] : [];
  // A new device inherits its own Codex permission policy. Only an explicit
  // setting on that device can retain the existing unrestricted launcher.
  if (process.env.HUB_CODEX_YOLO === '1') args.push('--yolo');
  return args;
}
async function launchOptions(shell, cwd, id) {
  id = resumeId(id);
  if (id && shell !== 'codex') throw new Error('只有 Codex 终端可以恢复历史会话');
  if (id && !cwd) throw new Error('恢复会话前必须选择项目');
  const directory = cwd ? await require('./codex-projects').resolveProject(cwd) : undefined;
  if (id) await require('./codex-history').history().thread(directory, id);
  return { cwd: directory, resumeThreadId: id };
}
module.exports = { resumeId, codexArgs, launchOptions, codexExecutable };
