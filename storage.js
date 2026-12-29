'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA_VERSION = 1;
const IMAGE_URL_PREFIX = '/api/plugins/zhenxin-wardrobe/images/';
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_BACKUPS = 5;
const MAX_HISTORY_BYTES = 128 * 1024 * 1024;
const RETAINED_RE = /^recovery-([a-f0-9]{64})\.json$/;
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const SNAPSHOT_NAME_RE = /^snapshot-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[a-f0-9]{6}\.json$/;
const hasId = record => typeof record?.id === 'string' && record.id.trim() !== '';
const SAFE_SHARD_FILE_RE = /^shard_[a-f0-9]{24}\.json$/;
const SAFE_IMAGE_NAME_RE = /^[a-f0-9]{40}\.(png|jpg|webp|gif)$/i;
const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};
const IMAGE_SIGNATURES = [
  ['png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ['jpg', [0xff, 0xd8, 0xff]],
  ['gif', [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]],
  ['gif', [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]],
];

/**
 * 构造带 HTTP 状态码的存储错误，便于 Express 路由统一返回对应响应码。
 * @param {string} message 面向调用方的中文错误信息。
 * @param {number} [statusCode=500] HTTP 状态码。
 * @returns {Error} 携带 statusCode 字段的错误对象。
 */
function createHttpError(message, statusCode = 500) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * 将任意衣柜 ID 映射为确定性的安全分片文件名，避免路径穿越、中文编码和 Windows 保留名问题。
 * @param {string} wardrobeId 衣柜逻辑 ID。
 * @returns {string} 形如 `shard_<24hex>.json` 的文件名。
 */
function shardFileNameForId(wardrobeId) {
  if (typeof wardrobeId !== 'string' || !wardrobeId.trim()) {
    throw createHttpError('无效的衣柜分片 ID。', 400);
  }
  const digest = crypto.createHash('sha256').update(wardrobeId, 'utf8').digest('hex').slice(0, 24);
  return `shard_${digest}.json`;
}

/**
 * 根据二进制魔数检测受支持的静态/动态位图格式，严格拒绝 SVG、HTML 等可执行格式。
 * @param {Buffer} buffer 图片原始字节。
 * @returns {'png'|'jpg'|'webp'|'gif'} 识别出的扩展名。
 */
function detectImageExtension(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    throw createHttpError('图片数据无效或过短，仅支持 PNG、JPG、WEBP 或 GIF。', 400);
  }
  for (const [ext, sig] of IMAGE_SIGNATURES) {
    if (sig.every((byte, idx) => buffer[idx] === byte)) return ext;
  }
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
    && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return 'webp';
  }
  throw createHttpError('不支持的图片格式，仅允许 PNG、JPG、WEBP 或 GIF。', 400);
}

/**
 * 异步延时，用于 Windows 上原子 rename 遭遇杀软或索引短暂锁定时的退避重试。
 * @param {number} ms 等待毫秒数。
 * @returns {Promise<void>}
 */
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 原子 rename，Windows 上对短暂 EPERM/EACCES/EBUSY 最多重试 5 次。
 * @param {string} src 临时文件路径。
 * @param {string} dest 目标文件路径。
 * @returns {Promise<void>}
 */
async function renameWithRetry(src, dest) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(src, dest);
      return;
    } catch (err) {
      const retryable = err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY');
      if (!retryable || attempt >= 5) throw err;
      await delay(25 * (attempt + 1));
    }
  }
}

/**
 * 原子写入二进制文件。Windows 上对短暂 EPERM/EACCES 最多重试 5 次。
 * @param {string} filePath 目标文件路径。
 * @param {Buffer} buffer 待写入字节。
 * @returns {Promise<void>}
 */
async function writeAtomicBuffer(filePath, buffer) {
  const nonce = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${nonce}.tmp`;
  let handle;
  let created = false;
  try {
    handle = await fsp.open(tmpPath, 'wx');
    created = true;
    await handle.writeFile(buffer);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await renameWithRetry(tmpPath, filePath);
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    if (created) await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * 从 URL 路径或纯文件名中提取并严格校验图片文件名，防止路径穿越。
 * @param {string} input 图片路径或文件名。
 * @returns {string|null} 合法的 `<40hex>.<ext>` 文件名，不合法时返回 null。
 */
function extractSafeImageName(input, prefix = IMAGE_URL_PREFIX) {
  if (typeof input !== 'string') return null;
  let name = input.trim();
  if (name.startsWith(prefix)) {
    name = name.slice(prefix.length);
  }
  const clean = name.split(/[?#]/, 1)[0];
  return SAFE_IMAGE_NAME_RE.test(clean) ? clean.toLowerCase() : null;
}

/**
 * 创建空白默认索引结构。
 * @returns {object} 合法的空索引对象。
 */
function createEmptyIndex() {
  return {
    schemaVersion: SCHEMA_VERSION,
    revision: 0,
    updatedAt: 0,
    settings: null,
    wardrobes: [],
    wardrobeGroups: [],
    wearSlots: [],
    smartWardrobes: [],
    pendingImageCleanup: [],
    shardFiles: {},
  };
}

/**
 * 校验索引 JSON 结构是否满足基本契约，防止损坏或异常结构静默污染内存。
 * @param {unknown} raw 解析后的 JSON 值。
 * @returns {object} 规范化后的索引对象。
 */
function validateIndexSchema(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('索引文件根节点不是有效对象。');
  }
  if (!Number.isInteger(raw.revision) || raw.revision < 0) {
    throw new Error('索引文件缺少有效的 revision 字段。');
  }
  if (!Array.isArray(raw.wardrobes) || !Array.isArray(raw.wardrobeGroups)) {
    throw new Error('索引文件 wardrobes 或 wardrobeGroups 字段不是数组。');
  }
  if (raw.shardFiles === null || typeof raw.shardFiles !== 'object' || Array.isArray(raw.shardFiles)) {
    throw new Error('索引文件 shardFiles 字段不是对象。');
  }
  const shardFiles = {};
  for (const [wardrobeId, fileName] of Object.entries(raw.shardFiles)) {
    if (typeof fileName !== 'string' || !SAFE_SHARD_FILE_RE.test(fileName)) {
      throw new Error(`索引文件包含非法分片文件名：${String(fileName)}`);
    }
    shardFiles[wardrobeId] = fileName;
  }
  return {
    schemaVersion: Number.isInteger(raw.schemaVersion) ? raw.schemaVersion : SCHEMA_VERSION,
    revision: raw.revision,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    settings: raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings) ? raw.settings : null,
    wardrobes: raw.wardrobes,
    wardrobeGroups: raw.wardrobeGroups,
    wearSlots: Array.isArray(raw.wearSlots) ? raw.wearSlots : [],
    smartWardrobes: Array.isArray(raw.smartWardrobes) ? raw.smartWardrobes : [],
    pendingImageCleanup: Array.isArray(raw.pendingImageCleanup) ? raw.pendingImageCleanup : [],
    shardFiles,
  };
}

/**
 * 校验单个分片文件内容。
 * @param {unknown} raw 解析后的分片 JSON。
 * @param {string} expectedId 索引登记的衣柜 ID。
 * @returns {object} 规范化后的分片对象。
 */
function validateShardSchema(raw, expectedId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`分片 ${expectedId} 根节点不是对象。`);
  }
  if (!Array.isArray(raw.items)) {
    throw new Error(`分片 ${expectedId} 的 items 不是数组。`);
  }
  return {
    schemaVersion: Number.isInteger(raw.schemaVersion) ? raw.schemaVersion : SCHEMA_VERSION,
    wardrobeId: typeof raw.wardrobeId === 'string' ? raw.wardrobeId : expectedId,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    items: raw.items,
  };
}

/**
 * 只清理插件生成的带进程号和随机后缀的临时文件，保留其他来源的临时文件。
 * @param {string} dir 目标目录。
 * @returns {Promise<void>}
 */
async function cleanTempFiles(dir) {
  let entries;
  try {
    if (path.relative(dir, await fsp.realpath(dir)) || !(await fsp.lstat(dir)).isDirectory()) return;
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const target = /^(.+)\.\d+\.(?:[0-9a-f]{12}|[0-9a-f]{16})\.tmp$/.exec(entry.name)?.[1];
    if (entry.isFile() && target && (SAFE_SHARD_FILE_RE.test(target) || SAFE_IMAGE_NAME_RE.test(target)
      || SNAPSHOT_NAME_RE.test(target) || RETAINED_RE.test(target)
      || ['index.json','index.json.bak','index.before-append.bak','index.backup-state.json','index.transaction'].includes(target))) {
      await fsp.unlink(path.join(dir, entry.name)).catch(() => {});
    }
  }
}

// 所有查找文件名均由服务端枚举。拒绝链接和换包，解析错误中可能包含设置原文，调用端统一脱敏。
async function readHistoryFile(file) {
  const stat = await fsp.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_HISTORY_BYTES
    || path.relative(file, await fsp.realpath(file)) !== '') {
    throw createHttpError('历史文件不可读取。', 422);
  }
  const handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino
      || opened.size !== stat.size || opened.mtimeMs !== stat.mtimeMs) {
      throw createHttpError('历史文件已变化，请重新扫描。', 409);
    }
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (after.size !== bytes.length || after.mtimeMs !== stat.mtimeMs) {
      throw createHttpError('历史文件已变化，请重新扫描。', 409);
    }
    return { raw: JSON.parse(bytes.toString('utf8')), stat, bytes };
  } finally {
    await handle.close();
  }
}

const validRecord = row => hasId(row) && !Object.hasOwn(Object.prototype, row.id);
const validTime = time => Number.isSafeInteger(time) && time > 0;
function checkSource(ok) {
  if (!ok) throw createHttpError('库存来源不完整或字段损坏，已跳过。', 422);
}

function checkRows(rows, isWardrobe) {
  checkSource(Array.isArray(rows));
  const ids = new Set();
  for (const row of rows) {
    checkSource(validRecord(row) && !ids.has(row.id));
    ids.add(row.id);
    if (isWardrobe) {
      checkSource(typeof row.name === 'string');
    } else {
      checkSource(typeof row.title === 'string' && Array.isArray(row.tags)
        && row.tags.every(tag => typeof tag === 'string'));
    }
  }
  return ids;
}

async function readShardSource(shardsDir, name) {
  checkSource(SAFE_SHARD_FILE_RE.test(name));
  const { raw, stat } = await readHistoryFile(path.join(shardsDir, name));
  checkSource(raw.schemaVersion === SCHEMA_VERSION && validTime(raw.updatedAt)
    && !Object.hasOwn(Object.prototype, raw.wardrobeId) && shardFileNameForId(raw.wardrobeId) === name);
  checkRows(raw.items, false);
  checkSource(raw.items.every(item => item.wardrobeId === raw.wardrobeId
    || (!item.wardrobeId && raw.wardrobeId === 'default')));
  return { name, id:raw.wardrobeId, items:raw.items, updatedAt:raw.updatedAt, size:stat.size, mtime:stat.mtimeMs };
}

function checkInventory(raw) {
  checkSource(raw.schemaVersion === SCHEMA_VERSION && validTime(raw.updatedAt)
    && Number.isSafeInteger(raw.revision) && raw.revision >= 0);
  const wardrobes = checkRows(raw.wardrobes, true);
  checkRows(raw.items, false);
  checkSource(raw.items.every(item => wardrobes.has(item.wardrobeId || 'default')));
}

async function readPrevious(file, shardsDir) {
  const {raw,stat} = file;
  const index = validateIndexSchema(raw);
  checkSource(raw.schemaVersion === SCHEMA_VERSION && validTime(raw.updatedAt)
    && Object.keys(index.shardFiles).length === Object.keys(raw.shardFiles).length);
  const items = [];
  let size = stat.size;
  for (const [id,name] of Object.entries(index.shardFiles)) {
    const shard = await readShardSource(shardsDir, name);
    size += shard.size;
    checkSource(size <= MAX_HISTORY_BYTES && shard.id === id && shard.updatedAt <= index.updatedAt);
    for (const item of shard.items) items.push(item);
  }
  const snapshot = { schemaVersion:SCHEMA_VERSION, revision:index.revision, updatedAt:index.updatedAt,
    wardrobes:index.wardrobes, items };
  checkInventory(snapshot);
  checkSource(raw.itemCount == null || raw.itemCount === items.length);
  return {snapshot, size, mtime:stat.mtimeMs};
}

/**
 * 创建甄心甄意本地分片存储实例。
 * @param {{ dataDir: string, version?: string, imageScope?: string, location?: string }} options 账号独占的数据目录、图片命名空间和展示位置。
 * @returns {object} 分片存储与图片管理接口。
 */
function createWardrobeServerStorage({ dataDir, version = '1.0.5', imageScope = '', location = '' }) {
  const imagePrefix = imageScope ? IMAGE_URL_PREFIX + imageScope + '/' : IMAGE_URL_PREFIX;
  const imageName = input => extractSafeImageName(input, imagePrefix);
  const shardsDir = path.join(dataDir, 'shards');
  const imagesDir = path.join(dataDir, 'images');
  const archiveDir = path.join(imagesDir, 'archive');
  const backupsDir = path.join(dataDir, 'backups');
  const indexPath = path.join(dataDir, 'index.json');
  const indexBackupPath = path.join(dataDir, 'index.json.bak');
  const beforeAppendPath = path.join(dataDir, 'index.before-append.bak');
  const backupStatePath = path.join(dataDir, 'index.backup-state.json');
  const transactionPath = path.join(dataDir, 'index.transaction');
  const backupNames = new Set([indexBackupPath, beforeAppendPath, backupStatePath].map(file => path.basename(file)));
  let currentIndexHash = null;
  const shardHashes = new Map();

  let health = 'ok';
  let issues = [];
  let warnings = [];
  let currentIndex = createEmptyIndex();
  let itemCount = 0;
  let initialized = false;
  let writeQueue = Promise.resolve();
  let pointerSources = new Map();

  /**
   * 串行执行所有修改磁盘状态的操作，避免并发写入导致分片与索引不一致。
   * @template T
   * @param {() => Promise<T>} task 异步写任务。
   * @returns {Promise<T>}
   */
  function enqueueWrite(task) {
    const run = writeQueue.then(task);
    writeQueue = run.catch(() => {});
    return run;
  }

  /**
   * 确保健康状态正常；若处于 corrupted 状态则返回 503，严禁静默覆盖或返回空库。
   * @returns {void}
   */
  function assertHealthy() {
    if (!initialized) {
      throw createHttpError('存储尚未完成初始化。', 503);
    }
    if (health !== 'ok') {
      throw createHttpError(`存储数据异常（只读保护中）：${issues.join('；') || '索引或分片损坏'}`, 503);
    }
  }

  // 事务仅处理本账号原有三种索引备份与规范分片名。主索引的原子替换是唯一的提交点。
  function transactionFile(name) {
    if (typeof name === 'string' && SAFE_SHARD_FILE_RE.test(name)) return path.join(shardsDir, name);
    if (backupNames.has(name)) return path.join(dataDir, name);
    throw createHttpError('事务文件名无效。', 409);
  }

  async function syncDirectory(directory) {
    // Windows 不支持通过 Node 打开目录句柄做 fsync。每个实际文件仍在发布前单独同步。
    if (process.platform === 'win32') return;
    const dir = await fsp.open(directory, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  }

  async function checkDataDirs() {
    for (const directory of [dataDir, shardsDir]) {
      if (path.relative(directory, await fsp.realpath(directory))) throw createHttpError('库存目录指向其他位置。', 409);
    }
  }

  // 既有文件必须为独立普通文件。未找到与读取失败分开处理，后者不允许继续覆盖。
  async function diskFile(file) {
    let stat;
    try { stat = await fsp.lstat(file, { bigint: true }); }
    catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    checkSource(stat.isFile() && stat.nlink === 1n);
    const handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const bytes = await handle.readFile();
      const after = await handle.stat({ bigint: true });
      checkSource(after.dev === stat.dev && after.ino === stat.ino && after.nlink === 1n
        && after.size === BigInt(bytes.length) && after.mtimeNs === stat.mtimeNs);
      return { bytes, hash: digest(bytes), identity: String(stat.dev) + '-' + String(stat.ino) };
    } finally { await handle.close(); }
  }

  // 除进程内排队外还核对外部文件变化，禁止把新分片拼进缓存的旧索引。
  async function verifyGeneration() {
    await checkDataDirs();
    if (fs.existsSync(transactionPath) || ((await diskFile(indexPath))?.hash ?? null) !== currentIndexHash) {
      health = 'corrupted';
      issues.push('磁盘索引已变化，已暂停读写。请重启服务核对库存。');
      assertHealthy();
    }
  }

  function verifyShard(name, actual) {
    if (!actual || shardHashes.get(name) !== actual.hash) {
      health = 'corrupted';
      issues.push('磁盘分片已变化，已暂停读写。请重启服务核对库存。');
      assertHealthy();
    }
  }

  async function stageFile(file, bytes) {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    const handle = await fsp.open(tmp, 'wx');
    try {
      await handle.writeFile(bytes);
      await handle.sync();
      const stat = await handle.stat({ bigint: true });
      await handle.close();
      return { tmp, identity: String(stat.dev) + '-' + String(stat.ino) };
    } catch (err) {
      await handle.close().catch(() => {});
      await fsp.unlink(tmp).catch(() => {});
      throw err;
    }
  }

  async function publishExclusive(tmp, dest) {
    // 已写完的临时文件排他发布。链接和移除临时名之间若退出，启动清理只会移除临时名。
    try { await fsp.link(tmp, dest); }
    catch (err) {
      if (err.code === 'EEXIST') throw createHttpError('目标文件已存在，原文件未覆盖，请刷新后核对。', 409);
      if (!['ENOSYS', 'ENOTSUP', 'EPERM', 'EOPNOTSUPP', 'EXDEV'].includes(err.code)) throw err;
      // 部分文件系统不允许硬链接。先独占保留名称，再以已同步的整片替换自己的空占位。
      const placeholder = await fsp.open(dest, 'wx').catch(error => {
        if (error.code === 'EEXIST') throw createHttpError('目标文件已存在，已停止保存。', 409);
        throw error;
      });
      let created;
      try { created = await placeholder.stat({ bigint: true }); }
      finally { await placeholder.close(); }
      const check = await fsp.lstat(dest, { bigint: true });
      checkSource(check.isFile() && check.dev === created.dev && check.ino === created.ino && !check.size && check.nlink === 1n);
      await renameWithRetry(tmp, dest);
      return;
    }
    await fsp.unlink(tmp);
  }

  // 头部记录旧新摘要、临时文件身份，后接按顺序排列的旧文件原字节。避免转成 Base64。
  function transactionBytes(changes, nextHash) {
    const entries = changes.map(({ name, previous, after, identity }) => ({
      name, before: previous?.hash ?? null, after, identity, length: previous?.bytes.length ?? 0,
    }));
    const header = JSON.stringify({ format: 1, scope: imageScope, prior: currentIndexHash, next: nextHash, entries });
    return Buffer.concat([Buffer.from(digest(header) + '\n' + header + '\n'), ...changes.filter(c => c.previous).map(c => c.previous.bytes)]);
  }

  // 可反复执行。校验整份日志及所有待恢复目标成功后才开始回滚，任何未知内容都保留并进入只读。
  async function settleTransaction(exclusiveConflict) {
    const journal = await diskFile(transactionPath);
    if (!journal) return null;
    const { bytes } = journal;
    const end = bytes.indexOf(10, 65);
    checkSource(end > 65 && bytes[64] === 10 && digest(bytes.subarray(65, end)) === bytes.toString('ascii', 0, 64));
    const record = JSON.parse(bytes.toString('utf8', 65, end));
    const sha = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    checkSource(record.format === 1 && record.scope === imageScope && Array.isArray(record.entries)
      && (record.prior === null || sha(record.prior)) && sha(record.next) && record.prior !== record.next);
    const main = await diskFile(indexPath);
    const hash = main?.hash ?? null;
    const committed = hash === record.next;
    checkSource(committed || hash === record.prior);
    const active = main ? validateIndexSchema(JSON.parse(main.bytes.toString('utf8'))) : createEmptyIndex();
    const linked = new Set(Object.values(active.shardFiles));
    const undo = [];
    const names = new Set();
    let offset = end + 1;
    for (const { name, before, after, identity, length } of record.entries) {
      const file = transactionFile(name);
      checkSource(!names.has(name) && (before === null || sha(before)) && sha(after)
        && typeof identity === 'string' && Number.isSafeInteger(length) && length >= 0);
      names.add(name);
      if (!backupNames.has(name)) checkSource(linked.has(name) === (committed || before !== null));
      const original = bytes.subarray(offset, offset + length);
      offset += length;
      checkSource(offset <= bytes.length && (before === null ? length === 0 : digest(original) === before));
      // 仅本次进程能确认哪个排他创建已被拒绝。它从未属于本次提交，即使内容完全相同也不能删除。
      if (!committed && before === null && file === exclusiveConflict) continue;
      const actual = await diskFile(file);
      if (committed) {
        checkSource(actual?.hash === after);
      } else if ((actual?.hash ?? null) !== before) {
        // 从未发布过的新文件即使遭遇 EEXIST，也不能把别人的同名文件列入删除清单。
        checkSource(actual?.hash === after && actual.identity === identity);
        undo.push({ file, after, identity, original: before === null ? null : original });
      }
    }
    checkSource(offset === bytes.length);
    for (const { file, after, identity, original } of undo) {
      const actual = await diskFile(file);
      checkSource(actual?.hash === after && actual.identity === identity);
      if (original === null) await fsp.unlink(file);
      else await writeAtomicBuffer(file, original);
    }
    await syncDirectory(shardsDir);
    await syncDirectory(dataDir);
    await fsp.unlink(transactionPath);
    await syncDirectory(dataDir);
    return committed;
  }

  function blockTransaction() {
    health = 'corrupted';
    issues.push('无法安全核实上一次库存保存。原文件和事务日志已保留，请备份完整 data 目录后核对。');
  }

  /**
   * 初始化目录、清理临时文件并完成索引与分片完整性校验。
   * @returns {Promise<object>} 当前状态摘要。
   */
  async function init() {
    issues = [];
    warnings = [];
    health = 'ok';
    itemCount = 0;
    currentIndexHash = null;
    shardHashes.clear();

    await Promise.all([
      fsp.mkdir(dataDir, { recursive: true }),
      fsp.mkdir(shardsDir, { recursive: true }),
      fsp.mkdir(imagesDir, { recursive: true }),
      fsp.mkdir(backupsDir, { recursive: true }),
    ]);

    try {
      await checkDataDirs();
      await Promise.all([
        cleanTempFiles(dataDir),
        cleanTempFiles(shardsDir),
        cleanTempFiles(imagesDir),
        cleanTempFiles(backupsDir),
      ]);
      const committed = await settleTransaction();
      if (committed !== null) warnings.push(committed ? '已核实上次中断前完成的库存保存。' : '上次保存中断，已恢复保存前的完整库存。');
    } catch {
      blockTransaction();
      initialized = true;
      return getStatus();
    }

    const shardEntries = await fsp.readdir(shardsDir, { withFileTypes: true });
    const diskShards = new Set(
      shardEntries.filter(e => e.isFile() && SAFE_SHARD_FILE_RE.test(e.name)).map(e => e.name),
    );
    const hasIndex = fs.existsSync(indexPath);
    const hasBackup = [indexBackupPath, beforeAppendPath, backupStatePath].some(file => fs.existsSync(file));

    if (!hasIndex && !hasBackup && diskShards.size === 0) {
      currentIndex = createEmptyIndex();
      initialized = true;
      return getStatus();
    }

    let loadedIndex = null;
    if (hasIndex) {
      try {
        const file = await diskFile(indexPath);
        loadedIndex = validateIndexSchema(JSON.parse(file.bytes.toString('utf8')));
        currentIndexHash = file.hash;
      } catch {
        issues.push('主索引损坏或无法读取。');
      }
    }

    if (!loadedIndex && hasBackup) {
      // 两份备份不能按复制时间或版本号猜测先后。只认最近一次保存留下的锚点，
      // 未开启双备份的旧库仍读取原 .bak。回写前核实所有关联分片，故障时绝不降级到古早库。
      try {
        const state = fs.existsSync(backupStatePath) ? (await readHistoryFile(backupStatePath)).raw : null;
        if (state) checkSource(state.source === 'previous' || state.source === 'before-append');
        else checkSource(!fs.existsSync(beforeAppendPath) && !fs.existsSync(backupStatePath));
        const file = state?.source === 'before-append' ? beforeAppendPath : indexBackupPath;
        const backup = await readHistoryFile(file);
        if (state) checkSource(state.sha256 === digest(backup.bytes));
        const verified = await readPrevious(backup, shardsDir);
        checkSource(verified.snapshot.items.length || !diskShards.size);
        const backupIndex = validateIndexSchema(backup.raw);
        await writeAtomicBuffer(indexPath, backup.bytes);
        currentIndexHash = digest(backup.bytes);
        loadedIndex = backupIndex;
        issues = [];
        warnings.push(`主索引损坏或缺失，已从 ${path.basename(file)} 自动恢复。`);
      } catch {
        issues.push('无法核实最近的备份索引及全部分片，已停止自动恢复。');
      }
    }

    if (!loadedIndex) {
      if (diskShards.size > 0 && !issues.length) {
        issues.push(`检测到 ${diskShards.size} 个孤儿分片但缺少有效索引。`);
      }
      health = 'corrupted';
      currentIndex = createEmptyIndex();
      initialized = true;
      return getStatus();
    }

    // 校验索引登记的每个分片是否存在且结构合法，并统计真实单品数。
    const referencedFiles = new Set();
    let totalItems = 0;
    for (const [wardrobeId, fileName] of Object.entries(loadedIndex.shardFiles)) {
      referencedFiles.add(fileName);
      const shardPath = path.join(shardsDir, fileName);
      if (!fs.existsSync(shardPath)) {
        issues.push(`缺少分片文件：${wardrobeId} (${fileName})`);
        continue;
      }
      try {
        const file = await diskFile(shardPath);
        const shard = validateShardSchema(JSON.parse(file.bytes.toString('utf8')), wardrobeId);
        shardHashes.set(fileName, file.hash);
        if (shard.wardrobeId !== wardrobeId || fileName !== shardFileNameForId(wardrobeId)
          || (loadedIndex.updatedAt && shard.updatedAt > loadedIndex.updatedAt)) {
          issues.push('分片归属或更新时间与索引不符：' + wardrobeId);
        }
        totalItems += shard.items.length;
      } catch {
        issues.push(`分片无法安全读取：${wardrobeId} (${fileName})`);
      }
    }

    for (const fileName of diskShards) {
      if (!referencedFiles.has(fileName)) {
        warnings.push(`发现未在索引登记的分片文件：${fileName}（未自动删除）。`);
      }
    }

    currentIndex = loadedIndex;
    itemCount = totalItems;
    health = issues.length ? 'corrupted' : 'ok';
    initialized = true;
    return getStatus();
  }

  /**
   * 汇总所有仍在主索引或磁盘分片中引用的图片文件名集合，用于安全删除和 GC。
   * @returns {Promise<Set<string>>} 合法的 `<40hex>.<ext>` 文件名集合。
   */
  async function collectReferencedImageNames() {
    const refs = new Set();
    // 图片也可能存于隐私图、套装或旧格式的嵌套字段。只收集当前账号的本地图片引用。
    function collect(root) {
      const pending = [root];
      while (pending.length) {
        const value = pending.pop();
        if (typeof value === 'string') {
          const name = imageName(value);
          if (name) refs.add(name);
        } else if (value && typeof value === 'object') {
          for (const [key,entry] of Object.entries(value)) {
            if (key === 'frontImg' || key === 'backImg' || key === 'fabImage') {
              checkSource(entry == null || typeof entry === 'string');
            }
            pending.push(entry);
          }
        }
      }
    }
    try {
      await checkDataDirs();
      checkSource(!fs.existsSync(transactionPath) && ((await diskFile(indexPath))?.hash ?? null) === currentIndexHash);
      collect(currentIndex.settings);
      const names = await fsp.readdir(dataDir);
      for (const name of ['index.json.bak','index.before-append.bak']) {
        if (names.includes(name)) collect(validateIndexSchema((await readHistoryFile(path.join(dataDir,name))).raw).settings);
      }
      const active = new Set(Object.values(currentIndex.shardFiles));
      let activeItems = 0;
      for (const name of await fsp.readdir(shardsDir)) {
        if (!/^shard_.*\.json$/i.test(name)) continue;
        const shard = await readShardSource(shardsDir, name);
        if (active.delete(name)) {
          checkSource(currentIndex.shardFiles[shard.id] === name && shard.updatedAt <= currentIndex.updatedAt);
          activeItems += shard.items.length;
        }
        collect(shard.items);
      }
      checkSource(active.size === 0 && activeItems === itemCount);
      await checkHistoryDir();
      for (const name of await fsp.readdir(backupsDir)) {
        if (/^snapshot-.*\.json$/i.test(name)) {
          const snapshot = await readManualSnapshot(name);
          if (snapshot.items.length) checkInventory(snapshot);
          collect(snapshot);
        } else if (/^recovery-.*\.json$/i.test(name)) {
          collect((await retainedSnapshot(name)).raw);
        }
      }
      return refs;
    } catch {
      // JSON 解析失败、链接、缺片与读盘失败均不得解释为「没有引用」。
      throw createHttpError('无法核实当前库存或历史备份的图片引用，已停止清理。请检查历史库存。', 409);
    }
  }
  /**
   * 返回当前插件存储健康状态摘要。
   * @returns {object}
   */
  function getStatus() {
    return {
      ok: true,
      id: 'zhenxin-wardrobe',
      version,
      health,
      revision: currentIndex.revision,
      shardCount: Object.keys(currentIndex.shardFiles).length,
      itemCount,
      issues: [...issues],
      warnings: [...warnings],
    };
  }

  /**
   * 读取完整聚合快照（供客户端启动时一次性水合内存）。
   * @returns {Promise<object>}
   */
  async function loadSnapshot() {
    assertHealthy();
    await verifyGeneration();
    const items = [];
    for (const [wardrobeId, fileName] of Object.entries(currentIndex.shardFiles)) {
      const file = await diskFile(path.join(shardsDir, fileName));
      verifyShard(fileName, file);
      const shard = validateShardSchema(JSON.parse(file.bytes.toString('utf8')), wardrobeId);
      checkSource(shard.wardrobeId === wardrobeId && (!currentIndex.updatedAt || shard.updatedAt <= currentIndex.updatedAt));
      for (const item of shard.items) items.push(item);
    }
    await verifyGeneration();
    return {
      schemaVersion: currentIndex.schemaVersion,
      revision: currentIndex.revision,
      updatedAt: currentIndex.updatedAt,
      settings: currentIndex.settings,
      wardrobes: currentIndex.wardrobes,
      wardrobeGroups: currentIndex.wardrobeGroups,
      wearSlots: currentIndex.wearSlots,
      smartWardrobes: currentIndex.smartWardrobes,
      pendingImageCleanup: currentIndex.pendingImageCleanup,
      items,
    };
  }

  // 仅在同账号的串行写队列内调用，避免预览后另一个页面已写入相同的单品或衣柜。
  async function prepareAppend(delta) {
    const added = delta.meta?.wardrobes;
    if (!Number.isSafeInteger(delta.expectedRevision) || delta.metaChanged !== true
      || !Array.isArray(added) || !added.length || !Array.isArray(delta.changedShards)
      || added.length !== delta.changedShards.length
      || !Array.isArray(delta.deletedShardIds) || delta.deletedShardIds.length) {
      throw createHttpError('恢复只允许带原版本号追加新衣柜和对应分片。', 400);
    }
    const existing = await loadSnapshot();
    const oldIds = new Set(currentIndex.wardrobes.map(w => w.id));
    const itemIds = new Set(existing.items.map(item => item.id));
    const pending = new Set();
    for (const wardrobe of added) {
      if (!hasId(wardrobe) || Object.hasOwn(Object.prototype, wardrobe.id)) {
        throw createHttpError('恢复衣柜的编号无效。', 400);
      }
      if (oldIds.has(wardrobe.id) || Object.hasOwn(currentIndex.shardFiles, wardrobe.id) || pending.has(wardrobe.id)) {
        throw createHttpError('恢复衣柜编号冲突，已取消追加，请重新扫描。', 409);
      }
      pending.add(wardrobe.id);
    }
    for (const shard of delta.changedShards) {
      if (!pending.delete(shard?.wardrobeId) || !Array.isArray(shard.items) || !shard.items.length) {
        throw createHttpError('每个新衣柜必须且只能对应一个非空新分片。', 400);
      }
      for (const item of shard.items) {
        if (!hasId(item) || item.wardrobeId !== shard.wardrobeId) {
          throw createHttpError('恢复单品的编号或所属衣柜无效。', 400);
        }
        if (itemIds.has(item.id)) {
          throw createHttpError('恢复单品编号冲突，已取消追加，请重新扫描。', 409);
        }
        itemIds.add(item.id);
      }
    }
    // 其他元数据一律沿用服务端原值，拒绝通过恢复替换当前配置、分组或清理清单。
    return { ...delta, meta: { ...currentIndex, wardrobes: [...currentIndex.wardrobes, ...added] } };
  }

  /**
   * 增量提交变动：仅重写脏衣柜分片、删除已移除分片，并在需要时备份后更新主索引。
   * @param {object} delta 增量提交内容。
   * @param {boolean} [delta.metaChanged] 元数据是否有变化。
   * @param {object} [delta.meta] 新的元信息对象。
   * @param {{ wardrobeId: string, items: object[] }[]} [delta.changedShards] 发生变更的分片列表。
   * @param {string[]} [delta.deletedShardIds] 待移除的衣柜分片 ID。
   * @param {{appendOnly?:boolean}} [options] 仅历史恢复路由启用强制追加。
   * @returns {Promise<{ ok: true, revision: number, writtenShards: number, deletedShards: number }>}
   */
  function commit(delta, { appendOnly = false } = {}) {
    return enqueueWrite(async () => {
      assertHealthy();
      if (!delta || typeof delta !== 'object' || Array.isArray(delta)) {
        throw createHttpError('提交内容必须是对象。', 400);
      }

      if ((delta.appendOnly === true) !== appendOnly) {
        throw createHttpError('恢复提交必须通过历史库存追加入口。', 400);
      }
      const changedShards = Array.isArray(delta.changedShards) ? delta.changedShards : [];
      const deletedShardIds = Array.isArray(delta.deletedShardIds) ? delta.deletedShardIds : [];
      const metaChanged = Boolean(delta.metaChanged && delta.meta && typeof delta.meta === 'object');
      if (Number.isInteger(delta.expectedRevision) && delta.expectedRevision !== currentIndex.revision) {
        throw createHttpError('衣柜数据已被其他标签页或设备更新（版本冲突），请刷新页面后重试。', 409);
      }
      if (appendOnly) delta = await prepareAppend(delta);
      if (!metaChanged && !changedShards.length && !deletedShardIds.length) {
        return { ok: true, revision: currentIndex.revision, writtenShards: 0, deletedShards: 0 };
      }

      const now = Math.max(Date.now(), currentIndex.updatedAt + 1);
      const nextShardFiles = { ...currentIndex.shardFiles };
      const temporaries = new Set();
      const changes = [];
      const deleted = [];
      const touched = new Set();
      let nextCount = itemCount;
      let journalReady = false;
      let exclusiveConflict;
      let mainPublished = false;
      const stage = async (file, bytes) => {
        const pending = await stageFile(file, bytes);
        temporaries.add(pending.tmp);
        return pending;
      };
      const prepare = async (file, bytes, previous) => {
        const pending = await stage(file, bytes);
        changes.push({ file, name: path.basename(file), ...pending, previous, after: digest(bytes) });
      };
      const oldShard = async (wardrobeId, name) => {
        if (Object.hasOwn(Object.prototype, wardrobeId) || touched.has(name)) {
          throw createHttpError('衣柜编号重复或无效。', 400);
        }
        touched.add(name);
        const previous = await diskFile(transactionFile(name));
        if (!Object.hasOwn(currentIndex.shardFiles, wardrobeId)) {
          if (previous) throw createHttpError('目标分片已存在，原文件未覆盖，请先扫描历史库存。', 409);
          return null;
        }
        checkSource(currentIndex.shardFiles[wardrobeId] === name);
        verifyShard(name, previous);
        const shard = validateShardSchema(JSON.parse(previous.bytes.toString('utf8')), wardrobeId);
        checkSource(shard.wardrobeId === wardrobeId);
        nextCount -= shard.items.length;
        return previous;
      };

      try {
        await checkDataDirs();
        const oldIndex = await diskFile(indexPath);
        if ((oldIndex?.hash ?? null) !== currentIndexHash || fs.existsSync(transactionPath)) {
          health = 'corrupted';
          issues.push('磁盘索引已变化，已暂停写入。请重启服务核对库存。');
          throw createHttpError('磁盘库存已变动，请重新启动酒馆核对当前版本。', 409);
        }
        for (const entry of changedShards) {
          if (!entry || typeof entry.wardrobeId !== 'string' || !Array.isArray(entry.items)) {
            throw createHttpError('分片变更条目格式无效。', 400);
          }
          const { wardrobeId, items } = entry;
          const name = shardFileNameForId(wardrobeId);
          const previous = await oldShard(wardrobeId, name);
          const bytes = Buffer.from(JSON.stringify({ schemaVersion: SCHEMA_VERSION, wardrobeId, updatedAt: now, items }));
          await prepare(transactionFile(name), bytes, previous);
          nextShardFiles[wardrobeId] = name;
          nextCount += items.length;
        }
        for (const wardrobeId of deletedShardIds) {
          const name = shardFileNameForId(wardrobeId);
          if (touched.has(name)) throw createHttpError('不能同时保存和删除同一分片。', 400);
          if (!Object.hasOwn(currentIndex.shardFiles, wardrobeId)) continue;
          const old = await oldShard(wardrobeId, name);
          delete nextShardFiles[wardrobeId];
          deleted.push({ file: transactionFile(name), hash: old.hash });
        }

        const nextIndex = {
          schemaVersion: SCHEMA_VERSION,
          revision: currentIndex.revision + 1,
          updatedAt: now,
          settings: metaChanged
            ? (delta.meta.settings && typeof delta.meta.settings === 'object' ? delta.meta.settings : null)
            : currentIndex.settings,
          wardrobes: metaChanged && Array.isArray(delta.meta.wardrobes) ? delta.meta.wardrobes : currentIndex.wardrobes,
          wardrobeGroups: metaChanged && Array.isArray(delta.meta.wardrobeGroups) ? delta.meta.wardrobeGroups : currentIndex.wardrobeGroups,
          wearSlots: metaChanged && Array.isArray(delta.meta.wearSlots) ? delta.meta.wearSlots : currentIndex.wearSlots,
          smartWardrobes: metaChanged && Array.isArray(delta.meta.smartWardrobes)
            ? delta.meta.smartWardrobes
            : currentIndex.smartWardrobes,
          pendingImageCleanup: metaChanged && Array.isArray(delta.meta.pendingImageCleanup)
            ? delta.meta.pendingImageCleanup
            : currentIndex.pendingImageCleanup,
          shardFiles: nextShardFiles,
        };

        if (!appendOnly && fs.existsSync(indexBackupPath)) await retainPreviousInventory();
        if (oldIndex) {
          const keepBackup = appendOnly && fs.existsSync(indexBackupPath);
          const backup = keepBackup ? beforeAppendPath : indexBackupPath;
          await prepare(backup, oldIndex.bytes, await diskFile(backup));
          if (keepBackup || fs.existsSync(beforeAppendPath) || fs.existsSync(backupStatePath)) {
            const state = { source: keepBackup ? 'before-append' : 'previous', sha256: oldIndex.hash };
            await prepare(backupStatePath, Buffer.from(JSON.stringify(state)), await diskFile(backupStatePath));
          }
        }

        const nextBytes = Buffer.from(JSON.stringify(nextIndex));
        const nextHash = digest(nextBytes);
        const main = await stage(indexPath, nextBytes);
        const journal = await stage(transactionPath, transactionBytes(changes, nextHash));
        await publishExclusive(journal.tmp, transactionPath);
        journalReady = true;
        await syncDirectory(dataDir);

        if (((await diskFile(indexPath))?.hash ?? null) !== currentIndexHash) throw createHttpError('库存版本已变化。', 409);
        for (const { file, tmp, previous } of changes) {
          if (previous) {
            checkSource((await diskFile(file))?.hash === previous.hash);
            await renameWithRetry(tmp, file);
          } else {
            try { await publishExclusive(tmp, file); }
            catch (err) {
              if (err.statusCode === 409) exclusiveConflict = file;
              throw err;
            }
          }
        }
        await syncDirectory(shardsDir);
        await syncDirectory(dataDir);
        if (oldIndex) await renameWithRetry(main.tmp, indexPath);
        else await publishExclusive(main.tmp, indexPath);
        mainPublished = true;
        await syncDirectory(dataDir);
        currentIndex = nextIndex;
        currentIndexHash = nextHash;
        for (const change of changes) {
          if (!backupNames.has(change.name)) shardHashes.set(change.name, change.after);
        }
        for (const {file} of deleted) shardHashes.delete(path.basename(file));
        itemCount = nextCount;

        // 提交点之后中断只可能留下未登记的原片，不影响新索引。删除前仍核对字节。
        for (const { file, hash } of deleted) {
          try {
            if ((await diskFile(file))?.hash === hash) await fsp.unlink(file);
          } catch { warnings.push('原分片未移除，已保留在磁盘。'); }
        }
        await fsp.unlink(transactionPath);
        journalReady = false;
        await syncDirectory(dataDir);
      } catch (err) {
        if (mainPublished) {
          blockTransaction();
        } else if (journalReady) {
          try { checkSource((await settleTransaction(exclusiveConflict)) === false); }
          catch { blockTransaction(); }
        }
        throw err;
      } finally {
        for (const tmp of temporaries) await fsp.unlink(tmp).catch(() => {});
      }
      const writtenShards = changedShards.length, deletedShards = deleted.length;
      return { ok: true, revision: currentIndex.revision, writtenShards, deletedShards };
    });
  }

  /**
   * 按内容 SHA-1 去重保存图片到插件独立目录，防止 Data Maid 误删。
   * @param {string} base64Data 图片 Base64 字符串（可含 data URL 前缀）。
   * @returns {Promise<{ ok: true, path: string, name: string, deduplicated: boolean }>}
   */
  function saveImage(base64Data) {
    return enqueueWrite(async () => {
      assertHealthy();
      if (typeof base64Data !== 'string' || !base64Data.trim()) {
        throw createHttpError('缺少图片数据。', 400);
      }
      const commaIdx = base64Data.indexOf(',');
      const rawBase64 = base64Data.startsWith('data:') && commaIdx >= 0
        ? base64Data.slice(commaIdx + 1)
        : base64Data;
      const cleaned = rawBase64.replace(/\s+/g, '');
      const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
      if (estimatedBytes > MAX_IMAGE_BYTES) {
        throw createHttpError('图片体积超过 25 MB 上限。', 413);
      }
      const buffer = Buffer.from(cleaned, 'base64');
      if (!buffer.length) {
        throw createHttpError('图片 Base64 解码为空。', 400);
      }
      if (buffer.length > MAX_IMAGE_BYTES) {
        throw createHttpError('图片体积超过 25 MB 上限。', 413);
      }
      const ext = detectImageExtension(buffer);
      const hash = crypto.createHash('sha1').update(buffer).digest('hex');
      const name = `${hash}.${ext}`;
      const targetPath = path.join(imagesDir, name);

      checkImageDir(imagesDir);
      if (imagePathIn(imagesDir,name)) {
        if (!(await fsp.readFile(targetPath)).equals(buffer)) {
          throw createHttpError('同名图片内容不一致，原件已保留。',409);
        }
        return { ok: true, path: imagePrefix + name, name, deduplicated: true };
      }
      if (imagePathIn(archiveDir,name)) {
        if (!(await fsp.readFile(path.join(archiveDir,name))).equals(buffer)) {
          throw createHttpError('归档图片内容不一致，原件已保留。',409);
        }
        await moveImage(name,false);
        return { ok: true, path: imagePrefix + name, name, deduplicated: true, restored: true };
      }
      await writeAtomicBuffer(targetPath, buffer);
      return { ok: true, path: imagePrefix + name, name, deduplicated: false };
    });
  }

  // 图片的唯一入口始终是原 URL。归档不暴露目录，也不跟随账号目录之外的链接。
  function imagePathIn(dir, name) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file, {throwIfNoEntry:false});
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > MAX_IMAGE_BYTES
      || path.relative(file, fs.realpathSync.native(file)) !== '') {
      throw createHttpError('图片文件或目录异常，已保留原文件。', 409);
    }
    return file;
  }

  function checkImageDir(dir) {
    const stat = fs.lstatSync(dir, {throwIfNoEntry:false});
    if (!stat?.isDirectory() || path.relative(dir, fs.realpathSync.native(dir)) !== '') {
      throw createHttpError('当前账号的图片目录异常，已停止操作。', 409);
    }
  }

  async function moveImage(name, toArchive) {
    checkImageDir(imagesDir);
    const from = toArchive ? imagesDir : archiveDir;
    const to = toArchive ? archiveDir : imagesDir;
    const source = imagePathIn(from,name);
    if (!source) return false;
    const bytes = await fsp.readFile(source);
    const expected = crypto.createHash('sha1').update(bytes).digest('hex') + '.' + detectImageExtension(bytes);
    if (expected !== name) throw createHttpError('图片内容与文件名不一致，原件已保留。', 409);
    if (toArchive && !fs.existsSync(archiveDir)) await fsp.mkdir(archiveDir);
    checkImageDir(archiveDir);
    const target = path.join(to,name);
    // 先独占目标名，避免归档区同名文件被替换。只在本账号写队列中移动已校验的原件。
    const reserved = await fsp.open(target,'wx').catch(() => {
      throw createHttpError('图片目标已存在或不可写，两个目录的原件均保留。', 409);
    });
    let claim;
    try { claim = await reserved.stat(); }
    finally { await reserved.close(); }
    try {
      await renameWithRetry(source, target);
      return true;
    } catch {
      const current = await fsp.lstat(target).catch(() => null);
      if (current?.ino === claim.ino && current.dev === claim.dev && current.size === 0) {
        await fsp.unlink(target).catch(() => {});
      }
      throw createHttpError('移动图片失败，请稍后重试。', 409);
    }
  }

  /**
   * 校验并返回图片文件的绝对路径和 MIME 类型。
   * @param {string} name 图片文件名。
   * @returns {{ filePath: string, contentType: string, name: string }|null}
   */
  function resolveImageFile(name) {
    const safeName = imageName(name);
    if (!safeName) return null;
    const ext = path.extname(safeName).slice(1).toLowerCase();
    const contentType = MIME_BY_EXT[ext];
    if (!contentType) return null;
    try {
      const filePath = imagePathIn(imagesDir,safeName) ?? imagePathIn(archiveDir,safeName);
      return filePath ? { filePath, contentType, name:safeName } : null;
    } catch {
      return null;
    }
  }

  /**
   * 对未被引用的图片仅做可逆归档，原地址仍可使用。
   * @param {string} imagePathOrName 图片 URL 路径或文件名。
   * @returns {Promise<{ ok: true, deleted: boolean, archived?: boolean, reason?: string }>}
   */
  function deleteImage(imagePathOrName) {
    return enqueueWrite(async () => {
      assertHealthy();
      const safeName = imageName(imagePathOrName);
      if (!safeName) {
        throw createHttpError('无效的图片路径或文件名。', 400);
      }
      const refs = await collectReferencedImageNames();
      if (refs.has(safeName)) {
        return { ok: true, deleted: false, reason: 'still-referenced' };
      }
      if (await moveImage(safeName,true) || imagePathIn(archiveDir,safeName)) {
        return { ok:true, deleted:false, archived:true, reason:'archived' };
      }
      return { ok:true, deleted:true, reason:'missing' };
    });
  }

  /**
   * 扫描并清理孤儿图片，跳过 minAgeMs 内的近期上传文件以保护在途未提交的编辑操作。
   * @param {{ minAgeMs?: number }} [options] 保护窗口毫秒数，默认 60 秒。
   * @returns {Promise<{ ok: true, scanned: number, removed: number, archived: number, skippedRecent: number }>}
   */
  function gcImages({ minAgeMs = 60000 } = {}) {
    return enqueueWrite(async () => {
      assertHealthy();
      const refs = await collectReferencedImageNames();
      checkImageDir(imagesDir);
      const entries = await fsp.readdir(imagesDir, { withFileTypes: true });
      const now = Date.now();
      let scanned = 0;
      let archived = 0;
      let skippedRecent = 0;

      for (const entry of entries) {
        if (!entry.isFile() || !SAFE_IMAGE_NAME_RE.test(entry.name)) continue;
        scanned++;
        const normalized = entry.name.toLowerCase();
        if (refs.has(normalized)) continue;
        const stat = await fsp.lstat(imagePathIn(imagesDir,entry.name));
        if (minAgeMs > 0 && now - stat.mtimeMs < minAgeMs) {
          skippedRecent++;
          continue;
        }
        if (await moveImage(entry.name,true)) archived++;
      }
      return { ok:true, scanned, removed:0, archived, skippedRecent };
    });
  }

  /**
   * 统计分片、单品、图片与磁盘占用，供只读诊断接口和设置页展示。
   * @returns {Promise<object>}
   */
  async function diagnose() {
    let imageCount = 0;
    let totalBytes = 0;
    const sumDir = async dir => {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return 0;
      }
      let count = 0;
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const stat = await fsp.stat(path.join(dir, entry.name));
        totalBytes += stat.size;
        if (dir !== backupsDir || SNAPSHOT_NAME_RE.test(entry.name)) count++;
      }
      return count;
    };
    await sumDir(dataDir);
    await sumDir(shardsDir);
    imageCount = await sumDir(imagesDir);
    let archivedImageCount = 0;
    if (fs.existsSync(archiveDir)) {
      checkImageDir(archiveDir);
      archivedImageCount = await sumDir(archiveDir);
    }
    const backupCount = await sumDir(backupsDir);
    return {
      ok: true,
      health,
      revision: currentIndex.revision,
      shardCount: Object.keys(currentIndex.shardFiles).length,
      itemCount,
      imageCount,
      archivedImageCount,
      backupCount,
      totalBytes,
      issues: [...issues],
      warnings: [...warnings],
    };
  }

  // 目录不允许跨账号跳转。只使用插件本身产生的文件名，从不给调用方开放任意路径。
  async function checkHistoryDir() {
    const resolved = await fsp.realpath(backupsDir).catch(() => null);
    if (!resolved || path.relative(backupsDir, resolved) !== '') {
      throw createHttpError('当前账号的快照目录不可用。', 403);
    }
  }

  // 普通轮转前仅保留仍有孤片的可核实旧库，普通上一版和手动快照不参与新增轮换。
  async function retainPreviousInventory() {
    let source;
    try {
      const file = await readHistoryFile(indexBackupPath);
      const index = validateIndexSchema(file.raw);
      const active = new Set(Object.values(currentIndex.shardFiles));
      if (!Object.values(index.shardFiles).some(name => !active.has(name) && fs.existsSync(path.join(shardsDir, name)))) return;
      source = await readPrevious(file, shardsDir);
    } catch (err) {
      // 已损坏或已被新版分片替换的 .bak 不能当作完整库存。读取故障则阻止本次写入。
      if (err.code === 'ENOENT' || err instanceof SyntaxError || err.statusCode === 422) return;
      throw createHttpError('无法核实旧索引，已取消保存。', 409);
    }
    if (!source.snapshot.items.length) return;
    await checkHistoryDir();
    const bytes = Buffer.from(JSON.stringify(source.snapshot));
    const hash = digest(bytes);
    const target = path.join(backupsDir, 'recovery-' + hash + '.json');
    const {tmp} = await stageFile(target, bytes);
    try {
      await publishExclusive(tmp, target);
    } catch (err) {
      // 之前已留存完全相同的快照才可直接复用，其他同名文件一律保留。
      if (err.statusCode !== 409 || digest((await readHistoryFile(target)).bytes) !== hash) {
        throw createHttpError('无法保留旧库存，已取消保存。', 409);
      }
    } finally {
      await fsp.unlink(tmp).catch(() => {});
    }
    await syncDirectory(backupsDir);
  }

  async function retainedSnapshot(name) {
    const expected = RETAINED_RE.exec(name)?.[1];
    checkSource(expected);
    const {raw,bytes,stat} = await readHistoryFile(path.join(backupsDir,name));
    checkSource(digest(bytes) === expected);
    checkInventory(raw);
    return {raw,stat};
  }

  // 旧账户副本只核对主索引及原始分片，不能执行 init、修补索引或创建目录。
  async function inspectLegacy() {
    try {
      const stat = await fsp.lstat(indexPath).catch(err => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (!stat) return null;
      checkSource(stat.isFile() && stat.nlink === 1 && !fs.existsSync(transactionPath));
      const file = await readHistoryFile(indexPath);
      const {snapshot} = await readPrevious(file,shardsDir);
      checkSource(!fs.existsSync(transactionPath) && digest((await readHistoryFile(indexPath)).bytes) === digest(file.bytes));
      const {items,wardrobes,updatedAt,revision} = snapshot;
      return {items,wardrobes,updatedAt,revision};
    } catch {
      throw createHttpError('无法核实原库存的主索引及全部分片，请保留原目录并检查备份。',422);
    }
  }

  // 只返回摘要或指定库存。查找和重新读取共用同一校验与写队列，调用方无法传入磁盘路径。
  function lookupPointers(id) {
    if (id !== undefined && !/^[a-f0-9]{64}$/.test(id)) throw createHttpError('候选编号无效。', 400);
    return enqueueWrite(async () => {
      const result = { location, candidates:[], warnings:[] };
      // 只暂存本账号最近一次清单的文件名。校验和明细每次重读，一片的预览不应重读所有片。
      const hint = pointerSources.get(id);
      const seenInventories = [];
      // 与当前内容逐件比较，同一组记录因追加而成为当前库的子集时不再重复列出。
      const rowKey = item => digest(JSON.stringify(item, (_, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.keys(value).sort().map(key => [key,value[key]])) : value));
      let selected;
      const offer = (kind, name, snapshot, mtime, size) => {
        const { items, wardrobes, revision, updatedAt } = snapshot;
        if (!items.length) return;
        if (!id && kind === 'previous') {
          const keys = items.map(rowKey);
          if (seenInventories.some(prior => keys.every(key => prior.has(key)))) return;
          seenInventories.push(new Set(keys));
        }
        const key = digest(JSON.stringify([imageScope,kind,name,updatedAt,revision,items,wardrobes]));
        if (id === key) selected = {items, wardrobes};
        result.candidates.push({id:key,kind,name,mtime,size,itemCount:items.length,wardrobeCount:wardrobes.length,
          revision,updatedAt});
      };
      const finish = () => {
        if (id === undefined) {
          pointerSources = new Map(result.candidates.map(row => [row.id, { kind:row.kind, name:row.name }]));
          return result;
        }
        if (!selected) throw createHttpError('未找到候选库存，可能已变更，请重新扫描。',404);
        return selected;
      };
      const root = await fsp.realpath(dataDir).catch(err => {
        if (err.code === 'ENOENT') return null;
        throw createHttpError('当前账号库存目录不可用。',403);
      });
      if (!root) return finish();
      if (path.relative(dataDir, root) !== '') throw createHttpError('当前账号库存目录不可用。',403);
      const names = await fsp.readdir(dataDir);
      const pending = fs.existsSync(transactionPath);
      if (pending) result.warnings.push('库存提交尚未完成核对，仅展示独立备份。');
      const active = new Set();
      let currentKnown = false;
      if (!pending && names.includes('index.json')) {
        try {
          const file = await readHistoryFile(indexPath);
          const current = validateIndexSchema(file.raw);
          if (!id || health !== 'ok' || !initialized) {
            const currentData = await readPrevious(file,shardsDir);
            if (!id) seenInventories.push(new Set(currentData.snapshot.items.map(rowKey)));
          }
          checkSource(health === 'ok');
          for (const name of Object.values(current.shardFiles)) active.add(name);
          currentKnown = true;
        } catch {
          result.warnings.push('主索引或分片无法核实，以下分片可能包含当前库存，仅供逐片核对。');
        }
      }
      for (const file of [indexBackupPath,beforeAppendPath]) {
        const name = path.basename(file);
        if (pending || (hint && hint.name !== name) || !names.includes(name)) continue;
        try {
          const prior = await readPrevious(await readHistoryFile(file), shardsDir);
          offer('previous',name,prior.snapshot,prior.mtime,prior.size);
        } catch {
          result.warnings.push(name+' 损坏、缺片或分片已更新，无法核实完整库存。');
        }
      }
      if ((!hint || hint.name.startsWith('backups/')) && names.includes('backups')) {
        await checkHistoryDir();
        for (const name of (await fsp.readdir(backupsDir)).sort()) {
          if (!RETAINED_RE.test(name) || (hint && hint.name !== 'backups/'+name)) continue;
          try {
            const {raw,stat} = await retainedSnapshot(name);
            offer('previous','backups/'+name,raw,stat.mtimeMs,stat.size);
          } catch {
            result.warnings.push('一份自动保留的历史库存已损坏，已跳过。');
          }
        }
      }
      if (pending || hint?.kind === 'previous' || !names.includes('shards')) return finish();
      const resolved = await fsp.realpath(shardsDir).catch(() => null);
      if (!resolved || path.relative(shardsDir, resolved) !== '') throw createHttpError('分片目录不可用。',403);
      const parts = [];
      const files = hint?.kind === 'shard' ? [path.basename(hint.name)] : (await fsp.readdir(shardsDir)).sort();
      for (const name of files) {
        if (!SAFE_SHARD_FILE_RE.test(name) || active.has(name)) continue;
        try {
          const shard = await readShardSource(shardsDir, name);
          if (shard.items.length) parts.push(shard);
        } catch {
          result.warnings.push(name+' 无法核实，已跳过。');
        }
      }
      const offerParts = group => {
        const items = group.flatMap(row => row.items);
        const size = group.reduce((total,row) => total + row.size, 0);
        checkSource(size <= MAX_HISTORY_BYTES && new Set(items.map(row => row.id)).size === items.length);
        const wardrobes = group.map(row => ({id:row.id, name:'旧衣柜'}));
        const updatedAt = Math.max(...group.map(row => row.updatedAt));
        const mtime = Math.max(...group.map(row => row.mtime));
        const single = group.length === 1;
        offer(single ? 'shard' : 'orphans',single ? 'shards/'+group[0].name : 'shards/shard_*.json',
          {items,wardrobes,updatedAt},mtime,size);
      };
      if (currentKnown && parts.length > 1) {
        try {
          offerParts(parts);
        } catch {
          result.warnings.push('历史分片有重复编号或合并后过大，请逐片核对。');
        }
      }
      if (!currentKnown && parts.length && !names.includes('index.json')) {
        result.warnings.push('主索引缺失，分片可能包含当前库存，仅供逐片核对。');
      }
      if (hint?.kind !== 'orphans') for (const part of parts) offerParts([part]);
      return finish();
    }).catch(err => {
      if (err.statusCode) throw err;
      throw createHttpError('历史库存查找失败，请检查当前账号的库存目录。', 422);
    });
  }

  async function listHistory() {
    const stat = await fsp.lstat(backupsDir).catch(err => {
      if (err.code === 'ENOENT') return null;
      throw createHttpError('当前账号的快照目录不可用。',403);
    });
    if (!stat) return [];
    await checkHistoryDir();
    const snapshots = [];
    const names = await fsp.readdir(backupsDir);
    for (const name of names) {
      if (!SNAPSHOT_NAME_RE.test(name)) continue;
      const stat = await fsp.lstat(path.join(backupsDir, name)).catch(() => null);
      if (stat?.isFile() && stat.nlink === 1) {
        snapshots.push({ name, mtime: stat.mtimeMs, size: stat.size });
      }
    }
    return snapshots.sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));
  }

  async function readManualSnapshot(name) {
    if (typeof name !== 'string' || !SNAPSHOT_NAME_RE.test(name)) {
      throw createHttpError('历史快照名称无效。', 400);
    }
    try {
      const { raw } = await readHistoryFile(path.join(backupsDir, name));
      const { items, wardrobes } = raw;
      checkSource(raw.schemaVersion === SCHEMA_VERSION && validTime(raw.backedUpAt)
        && Array.isArray(items) && items.every(validRecord) && Array.isArray(wardrobes) && wardrobes.every(validRecord)
        && new Set(items.map(item => item.id)).size === items.length
        && new Set(wardrobes.map(w => w.id)).size === wardrobes.length);
      return raw;
    } catch (err) {
      if (err.code === 'ENOENT') throw createHttpError('找不到指定的历史快照，请重新扫描。', 404);
      if (err.statusCode) throw err;
      throw createHttpError('历史快照无法读取或已损坏，请检查原始备份。', 422);
    }
  }

  async function readHistory(name) {
    await checkHistoryDir();
    const {items, wardrobes} = await readManualSnapshot(name);
    return {items, wardrobes};
  }
  /**
   * 将当前完整快照保存至 backups/ 目录，按时间倒序最多保留 5 份。
   * @returns {Promise<{ ok: true, fileName: string, kept: number }>}
   */
  function createBackup() {
    return enqueueWrite(async () => {
      await checkHistoryDir();
      const snapshot = await loadSnapshot();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const nonce = crypto.randomBytes(3).toString('hex');
      const fileName = `snapshot-${stamp}-${nonce}.json`;
      const target = path.join(backupsDir,fileName);
      const bytes = Buffer.from(JSON.stringify({backedUpAt:Date.now(),...snapshot}));
      if (bytes.length > MAX_HISTORY_BYTES) throw createHttpError('快照超过可回读大小，未轮换原备份。', 413);
      const {tmp} = await stageFile(target,bytes);
      try {
        await publishExclusive(tmp,target);
        await syncDirectory(backupsDir);
      } finally {
        await fsp.unlink(tmp).catch(() => {});
      }

      // 先回读新快照，时钟回拨、同毫秒并发、备份来自未来时均不可误删本次文件。
      const written = await readManualSnapshot(fileName);
      if (!Buffer.from(JSON.stringify(written)).equals(bytes)) {
        throw createHttpError('快照写入后校验失败，未轮换原备份。', 409);
      }
      const previous = (await listHistory()).filter(row => row.name !== fileName);
      let kept = previous.length + 1;
      for (const old of previous.slice(MAX_BACKUPS - 1)) {
        try {
          await fsp.unlink(path.join(backupsDir, old.name));
          kept--;
        } catch {
          // 如实报告仍在磁盘的份数，后续备份再尝试轮换。
        }
      }
      return { ok: true, fileName, kept };
    });
  }

  return {
    init,
    getStatus,
    // 仅对外入口排队。追加校验、备份已经在同一个队列内，直接调用内部读取以免互等。
    loadSnapshot: () => enqueueWrite(loadSnapshot),
    commit,
    saveImage,
    resolveImageFile,
    deleteImage,
    gcImages,
    diagnose: () => enqueueWrite(diagnose),
    listHistory,
    readHistory,
    inspectLegacy,
    lookupPointers,
    createBackup,
    IMAGE_URL_PREFIX: imagePrefix,
  };
}

module.exports = {
  createWardrobeServerStorage,
  shardFileNameForId,
  detectImageExtension,
  extractSafeImageName,
  IMAGE_URL_PREFIX,
  SAFE_SHARD_FILE_RE,
  SAFE_IMAGE_NAME_RE,
};
