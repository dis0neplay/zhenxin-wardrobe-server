'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { version: PLUGIN_VERSION } = require('./package.json');
const migration = require('./migration');

const info = {
  id: 'zhenxin-wardrobe',
  name: 'Zhenxin Wardrobe Storage',
  description: 'Sharded persistence and image storage backend for the Zhenxin Wardrobe extension.',
  version: PLUGIN_VERSION,
};

const DATA_DIR = path.join(__dirname, 'data');
// 同一账号的并行首访共享初始化与写队列。不同账号永远没有共享的当前实例。
const stores = new Map();

const migrations = new Map();
function prepare(info) {
  if (!migrations.has(info.dir)) {
    migrations.set(info.dir, migration.migrate(info).then(warnings=>({warnings})).catch(err=>{
      console.error('[zhenxin-wardrobe] 用户目录迁移失败，旧库保留。',err.code || err.message);
      return {failed:true,warnings:['迁移未完成，已停止写入。请检查权限、可用空间和旧目录完整性，保留两处原件后重启。']};
    }));
  }
  return migrations.get(info.dir);
}

async function storageFor(info,lookup) {
  if (stores.has(info.dir)) return stores.get(info.dir);
  const open = async () => {
    const status = lookup ? (await migrations.get(info.dir) || {warnings:[]}) : await prepare(info);
    if (status.failed) return {status};
    await migration.ensureTree(info.root,info.parts,!lookup);
    const active = migration.instance(info);
    const archives = await migration.copies(info);
    if (!lookup) await active.init();
    return {status,active,archives};
  };
  if (lookup) return open();
  const pending = open().catch(error=>{stores.delete(info.dir);throw error;});
  stores.set(info.dir,pending);
  return pending;
}

/**
 * SillyTavern 服务端插件初始化入口，注册 `/api/plugins/zhenxin-wardrobe/*` 路由。
 * @param {import('express').Router} router SillyTavern 分配的专属 Express 路由。
 * @returns {Promise<void>}
 */
async function init(router) {
  // 与宿主 users.js 使用同一配置读取器。启用账号时 default-user 也必须走专属库。
  const { getConfigValue } = await import('../../src/util.js');
  const multi = getConfigValue('enableUserAccounts', false, 'boolean');
  const legacyPresent = multi && ['index.json', 'index.json.bak', 'shards', 'images']
    .some(file => fs.existsSync(path.join(DATA_DIR, file)));
  // 从旧插件覆盖升级时，在接收请求前处理已有账号，避免用户尚未打开衣柜就再次换包。
  const {getAllEnabledUsers,getUserDirectories} = await import('../../src/users.js');
  const users = multi ? await getAllEnabledUsers() : [{handle:'default-user'}];
  for (const profile of users) {
    if (multi && !Number.isSafeInteger(profile.created)) continue;
    const info = migration.describe(getUserDirectories(profile.handle).root,profile,multi);
    await prepare(info);
  }
  console.info(`[zhenxin-wardrobe] 已就绪 (v${PLUGIN_VERSION})，${multi ? '按酒馆账号隔离' : '单用户'}。`);
  if (legacyPresent) console.warn('[zhenxin-wardrobe] 旧公共衣柜原样保留，不会自动分配给任何账号。');

  router.use(async (req, res, next) => {
    try {
      res.set('Cache-Control', 'private, no-store');
      const user = req.user?.profile;
      if (!user || typeof user.handle !== 'string' || !user.handle || user.enabled === false
        || (multi ? !Number.isSafeInteger(user.created) : user.handle !== 'default-user')) {
        return res.status(403).json({ ok: false, error: '无法确认酒馆账号，衣柜未打开。' });
      }
      // 账号标识只取自宿主认证结果。前端请求头仅用于阻止切号前的旧标签页误操作。
      const scope = multi ? `user:${user.created}:${encodeURIComponent(user.handle)}` : 'single';
      const expected = req.get('X-Zhenxin-Account');
      const requireScope = multi && (req.method === 'POST' || /^\/history(?:\/|$)/i.test(req.path));
      if ((expected !== undefined && expected !== scope) || (requireScope && !expected)) {
        return res.status(409).json({ ok: false, error: '衣柜账号已切换或前端版本过旧，请确认账号并重新加载新版衣柜。' });
      }
      const info = migration.describe(req.user.directories.root,user,multi);
      res.locals.accountScope = scope;
      res.locals.imageScope = info.imageScope;
      res.locals.info = info;
      const lookup = (req.method === 'GET' || req.method === 'HEAD') && /^\/history(?:\/|$)/i.test(req.path);
      const {active,archives,status} = await storageFor(info,lookup);
      if (status.failed) {
        const denied = {id:'zhenxin-wardrobe',version:PLUGIN_VERSION,health:'corrupted',
          accountScope:scope,issues:status.warnings,ok:false,error:status.warnings[0]};
        return res.status(req.path==='/status' ? 200 : 503).json(denied);
      }
      res.locals.storageWarnings = status.warnings;
      res.locals.archives = archives;
      res.locals.wardrobe = active;
      return next();
    } catch (err) {
      return next(err);
    }
  });

  router.use(express.json({ limit: '64mb' }));

  /** 健康探测与版本信息 */
  router.get('/status', (_req, res) => {
    const status = res.locals.wardrobe.getStatus();
    status.location = res.locals.info.location;
    status.hasLegacySources = res.locals.archives.length > 0;
    status.warnings.push(...res.locals.storageWarnings);
    if (status.hasLegacySources && !res.locals.storageWarnings.length) {
      status.warnings.push('账号目录中另有旧插件副本，可在历史库存恢复中核对。');
    }
    if (legacyPresent && _req.user.profile.admin) {
      status.warnings.push('旧公共衣柜已隔离保留，请核实数据归属后分别导入。');
    }
    res.json({ ...status, accountScope: res.locals.accountScope });
  });

  /** 聚合读取全部衣柜分片与元数据 */
  router.get('/snapshot', async (_req, res, next) => {
    try {
      res.json(await res.locals.wardrobe.loadSnapshot());
    } catch (err) {
      next(err);
    }
  });

  /** 增量提交脏分片与元信息变更 */
  router.post('/commit', async (req, res, next) => {
    try {
      res.json(await res.locals.wardrobe.commit(req.body));
    } catch (err) {
      next(err);
    }
  });

  /** 仅展示当前账号的历史快照，原始设置及凭据不离开服务端。 */
  router.get('/history', async (_req, res, next) => {
    try {
      res.json({ snapshots: await res.locals.wardrobe.listHistory() });
    } catch (err) {
      next(err);
    }
  });

  router.get(['/history/pointers', '/history/pointers/:id'], async (req, res, next) => {
    try {
      const {info,wardrobe,archives} = res.locals;
      res.json(await (archives.length ? migration.lookup(info,wardrobe,archives,req.params.id)
        : wardrobe.lookupPointers(req.params.id)));
    } catch (err) {
      next(err);
    }
  });

  router.get('/history/:name', async (req, res, next) => {
    try {
      res.json(await res.locals.wardrobe.readHistory(req.params.name));
    } catch (err) {
      next(err);
    }
  });

  // 旧版 /commit 将传入的衣柜数组视为全量，追加恢复必须使用独立路由。
  router.post('/history/append', async (req, res, next) => {
    try {
      res.json(await res.locals.wardrobe.commit(req.body, { appendOnly: true }));
    } catch (err) {
      next(err);
    }
  });

  /** 上传单张图片（按内容 SHA-1 去重并校验魔数） */
  router.post('/images', async (req, res, next) => {
    try {
      const data = req.body?.data ?? req.body?.image ?? '';
      res.json(await res.locals.wardrobe.saveImage(data));
    } catch (err) {
      next(err);
    }
  });

  /** 账号图片单独命名，避免切号后沿用旧版公共图片缓存。 */
  router.get(['/images/:name', '/images/:scope/:name'], (req, res) => {
    if ((req.params.scope ?? '') !== res.locals.imageScope) return res.status(404).send('Image not found');
    let resolved = res.locals.wardrobe.resolveImageFile(req.params.name);
    for (const {store} of res.locals.archives) {
      if (resolved) break;
      resolved = store.resolveImageFile(req.params.name);
    }
    if (!resolved || !fs.existsSync(resolved.filePath)) {
      return res.status(404).send('Image not found');
    }
    res.setHeader('Content-Type', resolved.contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.sendFile(resolved.filePath, { cacheControl: false });
  });

  /** 删除单张未被引用图片 */
  router.post('/images/delete', async (req, res, next) => {
    try {
      res.json(await res.locals.wardrobe.deleteImage(req.body?.path ?? req.body?.name ?? ''));
    } catch (err) {
      next(err);
    }
  });

  /** 清理孤儿图片（默认跳过 60 秒内新上传文件） */
  router.post('/gc', async (req, res, next) => {
    try {
      const rawAge = req.body?.minAgeMs;
      const minAgeMs = typeof rawAge === 'number' && rawAge >= 0 ? rawAge : 60000;
      res.json(await res.locals.wardrobe.gcImages({ minAgeMs }));
    } catch (err) {
      next(err);
    }
  });

  /** 只读磁盘诊断 */
  router.get('/diagnose', async (_req, res, next) => {
    try {
      res.json(await res.locals.wardrobe.diagnose());
    } catch (err) {
      next(err);
    }
  });

  /** 创建完整快照备份（最多保留 5 份） */
  router.post('/backups', async (_req, res, next) => {
    try {
      res.json(await res.locals.wardrobe.createBackup());
    } catch (err) {
      next(err);
    }
  });

  /** 统一 JSON 错误出口，避免 Express 返回默认 HTML 页面 */
  router.use((err, _req, res, _next) => {
    const statusCode = Number.isInteger(err?.statusCode) ? err.statusCode : (err?.type === 'entity.too.large' ? 413 : 500);
    console.error('[zhenxin-wardrobe] 请求处理失败:', err?.message || err);
    res.status(statusCode).json({
      ok: false,
      error: err?.message || '服务端存储操作失败。',
    });
  });
}

/**
 * 退出钩子。所有写入已使用原子落盘与串行队列，这里仅清理引用。
 * @returns {Promise<void>}
 */
async function exit() {
  stores.clear();
  migrations.clear();
}

module.exports = { init, exit, info };
