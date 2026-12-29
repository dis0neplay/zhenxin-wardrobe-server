'use strict';

// 仅在用户显式运行 node upgrade.cjs 时执行。整个安装过程不加载旧插件、不改酒馆配置。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Script } = require('node:vm');
const join = path.join;
const names = ['zhenxin-wardrobe-server', 'zhenxin-wardrobe'];
const files = ['README.md', 'storage.js', 'migration.js', 'upgrade.cjs', 'package.json', 'index.js'];
const usage = [
  '在 plugins 以外的新解压目录运行。手动安装前请退出酒馆，Git 安装请使用原更新方式。',
  '只读检查    node upgrade.cjs --root "酒馆根目录" --check',
  '确认已停服  node upgrade.cjs --root "酒馆根目录" --stopped',
  '中断后回退  node upgrade.cjs --root "酒馆根目录" --stopped --recover',
].join('\n');

function requireSafe(ok, message) {
  if (!ok) throw new Error(message);
}
function stat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}
function inspect(file, directory = false) {
  const s = stat(file);
  const valid = directory ? s?.isDirectory() : s?.isFile() && s.nlink === 1;
  requireSafe(valid && !s.isSymbolicLink() && path.relative(file, fs.realpathSync.native(file)) === '',
    '路径缺失、类型异常或含有链接，已停止操作。' + file);
}
function openJson(file) {
  inspect(file);
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}
function makeFolder(dir) {
  if (!stat(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  inspect(dir, true);
}
function inside(base, candidate) {
  const rel = path.relative(base, candidate);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}
function digest(file) {
  inspect(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  const hash = crypto.createHash('sha256');
  try {
    const b = Buffer.allocUnsafe(256 * 1024);
    let n;
    while ((n = fs.readSync(fd, b, 0, b.length, null))) hash.update(b.subarray(0, n));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}
function inventory(dir, prefix = '', entries = []) {
  inspect(dir, true);
  for (const name of fs.readdirSync(dir).sort()) {
    const file = join(dir, name);
    const relative = join(prefix, name);
    const folder = stat(file)?.isDirectory();
    entries.push([relative, folder ? null : digest(file)]);
    if (folder) inventory(file, relative, entries);
  }
  return entries;
}
function fingerprint(entries) {
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}
function copyFile(from, dest, expected) {
  inspect(from);
  inspect(path.dirname(dest), true);
  fs.copyFileSync(from, dest, fs.constants.COPYFILE_EXCL);
  requireSafe(digest(dest) === expected, '拷贝校验失败。' + dest);
}
function note(file, data) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}
function validatePlugin(dir, source) {
  inspect(dir, true);
  const present = fs.readdirSync(dir);
  requireSafe(!present.includes('.git'), '该目录由 Git 管理，请使用原 Git 更新方式。');
  for (const name of present) {
    if (!source && name === 'data') {
      inspect(join(dir, name), true);
      continue;
    }
    const extra = /^(?:\.gitignore|\.gitattributes|LICENSE|package-lock\.json|\.DS_Store|Thumbs\.db|desktop\.ini|.+\.(?:md|txt))$/i.test(name);
    requireSafe(files.includes(name) || extra, '发现未识别的文件或嵌套目录，未覆盖。' + name);
    inspect(join(dir, name));
  }
  const pkg = openJson(join(dir, 'package.json'));
  const entry = join(dir, 'index.js');
  inspect(entry);
  inspect(join(dir, 'storage.js'));
  requireSafe(pkg.name === names[0] && pkg.main === 'index.js' && pkg.type === 'commonjs'
    && /^\d+\.\d+\.\d+$/.test(pkg.version)
    && /\bid\s*:\s*['"]zhenxin-wardrobe['"]/.test(fs.readFileSync(entry, 'utf8')),
  '该目录不是受支持的甄心甄意后端，未覆盖。');
  if (source) {
    for (const file of files) {
      const full = join(dir, file);
      inspect(full);
      if (file.endsWith('.js') || file.endsWith('.cjs')) new Script(fs.readFileSync(full, 'utf8'), { filename: file });
    }
  }
  return pkg.version;
}
function program(dir) {
  return files.map(name => stat(join(dir, name)) ? digest(join(dir, name)) : null);
}
function locate(root) {
  const plugins = join(root, 'plugins');
  if (!stat(plugins)) return null;
  inspect(plugins, true);
  const matches = fs.readdirSync(plugins).filter(n => /^zhenxin-wardrobe(?:$|[-_. ])/i.test(n));
  requireSafe(matches.length <= 1, '发现多个衣柜后端目录，请先备份并核实归属，只保留一个启用入口。');
  requireSafe(!matches.length || names.includes(matches[0]), '发现非标准衣柜插件目录，请勿在 plugins 下解压新版或保留旧程序副本。');
  return matches[0] || null;
}

// 只还原本工具确认写入的程序文件，绝不以备份数据替换当前 data。
function recover(root, lock, ownId) {
  const { id, target, pid } = openJson(lock);
  requireSafe(Number.isSafeInteger(pid) && pid > 0 && (!ownId || (id === ownId && pid === process.pid)),
    '安装进程无法确认，请保留备份并核实。');
  if (!ownId) {
    // 信号 0 仅核实进程是否还在运行，不发送结束指令。
    let exited = false;
    try { process.kill(pid, 0); } catch (err) { exited = err.code === 'ESRCH'; }
    requireSafe(exited, '安装进程可能仍在运行，禁止并发回退。');
  }
  requireSafe(/^\d{13}-[0-9a-f]{16}$/.test(id) && names.includes(target), '安装记录无法核实，请保留备份。');
  const dir = path.dirname(lock);
  const work = join(dir, id);
  const receipt = join(work, 'armed.json');
  if (stat(work)) inspect(work, true);
  if (stat(receipt)) {
    const dest = join(root, 'plugins', target);
    const original = join(work, 'original');
    const { before, after, saved, fresh } = openJson(receipt);
    requireSafe(Array.isArray(after) && Array.isArray(before) && after.length === files.length
      && before.length === files.length && after.every(h => /^[a-f0-9]{64}$/.test(h))
      && before.every(h => h === null || /^[a-f0-9]{64}$/.test(h)) && typeof fresh === 'boolean',
    '安装记录不完整，未改动目标。');
    const existing = locate(root);
    requireSafe(existing === target || (!existing && fresh), '目标目录发生变化，已保留备份。');
    if (!fresh) {
      requireSafe(fingerprint(inventory(original)) === saved && JSON.stringify(program(original)) === JSON.stringify(before),
        '原程序或备份已改变，停止自动回退。');
    }
    if (existing) {
      inspect(dest, true);
      requireSafe(!stat(join(dest, '.git')), '检测到 Git 安装，回退停止。');
      const current = program(dest);
      requireSafe(current.every((h, i) => h === before[i] || h === after[i]), '程序已有其他修改，已保留文件与备份。');
      const rollback = join(work, 'return-' + crypto.randomBytes(6).toString('hex'));
      makeFolder(rollback);
      if (fresh) {
        requireSafe(fs.readdirSync(dest).every(n => files.includes(n)), '新安装目录已有其他文件，无法安全移回。');
        fs.renameSync(dest, join(rollback, target));
      } else {
        for (const [i, file] of files.entries()) {
          if (current[i] === before[i]) continue;
          const live = join(dest, file), tmp = join(rollback, file);
          if (before[i] === null) fs.renameSync(live, tmp);
          else {
            copyFile(join(original, file), tmp, before[i]);
            fs.renameSync(tmp, live);
          }
        }
        requireSafe(JSON.stringify(program(dest)) === JSON.stringify(before), '回退校验不通过，请保留备份。');
      }
    }
  }
  fs.unlinkSync(lock);
  console.log('已撤销未完成的程序安装，保留现有库存和备份。');
}

function main(args) {
  if (args.length === 0 || args.includes('--help')) return console.log(usage);
  const check = args.includes('--check'), reset = args.includes('--recover');
  const index = args.indexOf('--root');
  const selected = args[index + 1];
  const flags = new Set(args.filter((_, i) => i !== index && i !== index + 1));
  requireSafe(index >= 0 && selected && !selected.startsWith('--') && flags.size === args.length - 2
    && ((!reset && check && flags.size === 1) || (!check && flags.has('--stopped') && flags.size === (reset ? 2 : 1))), usage);
  const root = path.resolve(selected);
  const plugins = join(root, 'plugins');
  const backups = join(root, 'zhenxin-wardrobe-backups');
  const lock = join(backups, 'pending.json');
  inspect(root, true);
  inspect(join(root, 'server.js'));
  requireSafe(openJson(join(root, 'package.json')).name === 'sillytavern', '请指定包含 server.js 的 SillyTavern 根目录。');
  requireSafe(!inside(plugins, __dirname) && !inside(backups, __dirname), '请从 plugins 和备份目录以外的新解压目录运行。');
  if (stat(backups)) inspect(backups, true);
  if (reset) return recover(root, lock);
  requireSafe(!stat(lock), '上次安装未完成。确认没有其他安装进程后，使用 --stopped --recover 回退。');
  const version = validatePlugin(__dirname, true);
  const existing = locate(root);
  const target = existing || names[0];
  const dest = join(plugins, target);
  if (existing) {
    const old = validatePlugin(dest, false);
    requireSafe(old.localeCompare(version, 'en', { numeric: true }) <= 0, '目标版本更高，禁止静默降级。');
  }
  const prior = existing ? inventory(dest) : [];
  const saved = fingerprint(prior);
  const before = existing ? program(dest) : files.map(() => null);
  const after = program(__dirname);
  console.log('程序版本', version, '目标', dest, '仅更新', files.join(', '));
  if (check) return console.log('预检通过，未写入文件。请停服后用 --stopped 安装。');
  if (JSON.stringify(before) === JSON.stringify(after)) return console.log('程序已是相同版本，未写入文件。');

  const id = Date.now() + '-' + crypto.randomBytes(8).toString('hex');
  const work = join(backups, id);
  const original = join(work, 'original');
  const staged = join(work, 'new');
  makeFolder(backups);
  note(lock, { id, target, pid: process.pid });
  try {
    makeFolder(work);
    makeFolder(staged);
    for (const [i, file] of files.entries()) copyFile(join(__dirname, file), join(staged, file), after[i]);
    if (existing) {
      makeFolder(original);
      for (const [relative, hash] of prior) {
        const output = join(original, relative);
        if (hash === null) makeFolder(output);
        else copyFile(join(dest, relative), output, hash);
      }
      requireSafe(fingerprint(inventory(original)) === saved && fingerprint(inventory(dest)) === saved,
        '备份不一致或原目录已变化，请确认酒馆确实停止。');
      console.log('原程序和完整数据已校验备份', original);
    }
    makeFolder(plugins);
    requireSafe(locate(root) === existing, '插件目录已变化。');
    note(join(work, 'ready.json'), { before, after, saved, fresh: !existing });
    fs.renameSync(join(work, 'ready.json'), join(work, 'armed.json'));
    if (!existing) fs.renameSync(staged, dest);
    else {
      for (const [i, file] of files.entries()) {
        if (before[i] === after[i]) continue;
        const live = join(dest, file);
        requireSafe((stat(live) ? digest(live) : null) === before[i], '目标文件已变化，停止安装。');
        fs.renameSync(join(staged, file), live);
      }
    }
    requireSafe(JSON.stringify(program(dest)) === JSON.stringify(after), '安装后校验不通过。');
    fs.unlinkSync(lock);
  } catch (err) {
    try { recover(root, lock, id); }
    catch (rollback) { throw new Error('安装未完成。' + err.message + '。请保留备份并检查后再恢复。' + rollback.message); }
    throw err;
  }
  console.log('安装完成。请启动酒馆并检查版本、衣柜件数与图片。');
}

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (err) { console.error('安装助手已停止。' + err.message); process.exitCode = 1; }
}
