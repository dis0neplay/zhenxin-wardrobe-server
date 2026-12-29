'use strict';

// 只从宿主验证过的账号取得目录。旧插件和用户放入的历史包始终只读。
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createWardrobeServerStorage } = require('./storage');
const { version } = require('./package.json');
const digest = value => createHash('sha256').update(value).digest('hex');
const HEX = /^[a-f0-9]{64}$/;
const receipt = 'migration-receipt.json';
const fail = message => { throw Object.assign(new Error(message), {statusCode:409}); };
const stat = file => fsp.lstat(file).catch(err => { if (err.code !== 'ENOENT') throw err; return null; });
const layout = [
  ['', /^(?:index\.json(?:\.bak)?|index\.before-append\.bak|index\.backup-state\.json)$/],
  ['shards', /^shard_[a-f0-9]{24}\.json$/],
  ['backups', /^(?:snapshot-[\dTZ.-]+-[a-f0-9]{6}|recovery-[a-f0-9]{64})\.json$/],
  ['images', /^[a-f0-9]{40}\.(?:png|jpg|webp|gif)$/i],
  ['images/archive', /^[a-f0-9]{40}\.(?:png|jpg|webp|gif)$/i],
];

async function directory(dir, create = false) {
  let entry = await stat(dir);
  if (!entry && create) {
    await fsp.mkdir(dir, { recursive:true });
    entry = await stat(dir);
  }
  if (!entry) return false;
  if (!entry.isDirectory() || entry.isSymbolicLink() || path.relative(dir,await fsp.realpath(dir))) {
    fail('衣柜目录不可用，已拒绝跟随目录链接。');
  }
  return true;
}

async function ensureTree(root, names, create = false) {
  if (!(await directory(root))) return false;
  for (const name of names) {
    root = path.join(root,name);
    if (!(await directory(root,create))) return false;
  }
  return true;
}

async function inventoryFiles(root) {
  if (!(await directory(root))) return [];
  if (await stat(path.join(root,'index.transaction'))) fail('发现未完成的旧库存事务，请先保留原件并在原版本中完成恢复。');
  const files = [];
  for (const [sub,pattern] of layout) {
    const dir = path.join(root,sub);
    if (!(await directory(dir))) continue;
    for (const name of (await fsp.readdir(dir)).sort()) {
      if (!pattern.test(name)) continue;
      const file = path.join(dir,name);
      const s = await fsp.lstat(file);
      if (!s.isFile() || s.nlink !== 1 || path.relative(file,await fsp.realpath(file))) {
        fail('旧库存含链接或特殊文件，迁移已停止。');
      }
      files.push({ rel:sub ? sub+'/'+name : name, size:s.size, time:s.mtimeMs });
    }
  }
  return files;
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function readReceipt(dir) {
  const file = path.join(dir,receipt);
  const s = await stat(file);
  if (!s) return null;
  if (!s.isFile() || s.nlink !== 1 || s.size > 4096) fail('库存迁移记录异常，请保留原件核查。');
  const value = JSON.parse(await fsp.readFile(file,'utf8'));
  if (!HEX.test(value.digest) || !HEX.test(value.stamp)) fail('库存迁移记录无法核实。');
  return value;
}

async function copyVerified(source, stage, files, stamp) {
  await fsp.mkdir(stage);
  const rows = [];
  for (const row of files) {
    const input = path.join(source,row.rel);
    const output = path.join(stage,row.rel);
    await fsp.mkdir(path.dirname(output),{recursive:true});
    await fsp.copyFile(input,output,fs.constants.COPYFILE_EXCL);
    const fd = await fsp.open(output,'r+');
    try { await fd.sync(); } finally { await fd.close(); }
    const hash = await hashFile(output);
    if (hash !== await hashFile(input)) fail('库存复制核对失败，未切换存储。');
    await fsp.utimes(output,row.time/1000,row.time/1000);
    rows.push([row.rel,hash]);
  }
  if (JSON.stringify(files) !== JSON.stringify(await inventoryFiles(source))) fail('迁移期间旧库存发生变化，未切换存储。');
  const summary = { stamp, digest:digest(JSON.stringify(rows)), files:rows.length, time:Date.now() };
  await fsp.writeFile(path.join(stage,receipt),JSON.stringify(summary),{flag:'wx',flush:true});
  return summary;
}

function describe(root, user, multi) {
  const scope = multi ? 'user:'+user.created+':'+encodeURIComponent(user.handle) : 'single';
  const imageScope = multi ? digest(scope) : '';
  const suffix = imageScope ? ['users',imageScope] : ['single'];
  const parts = ['zhenxin-wardrobe',...suffix];
  const base = path.resolve(root);
  if (!globalThis.DATA_ROOT || path.relative(path.resolve(globalThis.DATA_ROOT),base) !== user.handle) {
    fail('酒馆账号数据目录与当前用户不符。');
  }
  const location = '酒馆用户目录 '+user.handle+'/'+parts.join('/')+'/';
  return {root:base,scope,imageScope,parts,location,dir:path.join(base,...parts)};
}

function instance(info,dir=info.dir) {
  return createWardrobeServerStorage({dataDir:dir, location:info.location, imageScope:info.imageScope, version});
}

async function copies(info) {
  const archive = path.join(info.dir,'legacy');
  if (!(await directory(archive))) return [];
  const result = [];
  for (const name of (await fsp.readdir(archive)).sort()) {
    if (!HEX.test(name)) continue;
    const dir = path.join(archive,name);
    if (await directory(dir)) result.push({name,dir,store:instance(info,dir)});
  }
  return result;
}

async function migrate(info) {
  const {root,dir,parts,imageScope} = info;
  const suffix = imageScope ? ['users',imageScope] : [];
  const roots = [...new Set([__dirname,path.join(__dirname,'../zhenxin-wardrobe'),path.join(__dirname,'../zhenxin-wardrobe-server')])];
  const inputs = roots.map(base=>[base,['data',...suffix]]);
  // 手动恢复只认账号目录下约定的放置位置。多用户仍按稳定账号标识隔离。
  inputs.push([root,['zhenxin-wardrobe','import',...suffix]]);
  const warnings=[];
  if (!await directory(root)) fail('酒馆用户目录不可用。');
  await ensureTree(root,parts);
  const prev = await readReceipt(dir);
  const hashes = new Set(prev ? [prev.digest] : []);
  for (const archive of await copies(info)) {
    const saved = await readReceipt(archive.dir);
    if (!saved || saved.digest !== archive.name) fail('历史副本记录与目录不一致。');
    hashes.add(saved.digest);
  }
  for (const [base,names] of inputs) {
    if (!await ensureTree(base,names)) continue;
    const source = path.join(base,...names);
    const files = await inventoryFiles(source);
    if (!files.length) continue;
    const stamp = digest(JSON.stringify(files));
    // 文件名、长度和时间都相同的手动备份也可能包含不同的服饰。
    const rows = [];
    for (const {rel} of files) rows.push([rel,await hashFile(path.join(source,rel))]);
    const expected = digest(JSON.stringify(rows));
    if (hashes.has(expected)) continue;
    await ensureTree(root,parts.slice(0,-1),true);
    const stage = path.join(path.dirname(dir),'.migrating-'+randomUUID());
    const summary = await copyVerified(source,stage,files,stamp);
    if (summary.digest !== expected) fail('库存复制期间内容发生变化，未切换存储。');
    // 绝不替换已存在的目标库，哪怕现有库存件数更少。
    if (!await stat(dir)) {
      await fsp.rename(stage,dir);
      warnings.push('已逐文件核对并迁入酒馆账号目录，旧文件原样保留。');
    } else {
      await ensureTree(root,[...parts,'legacy'],true);
      const dest = path.join(dir,'legacy',summary.digest);
      if (await stat(dest)) fail('历史副本目标已存在，未覆盖。');
      await fsp.rename(stage,dest);
      warnings.push('两处均有数据。旧库存已单独保留，请在历史库存恢复中核对后手动追加。');
    }
    hashes.add(summary.digest);
  }
  return warnings;
}

// 历史库仅作只读候选，ID 绑定账号、来源及内容，既不接收客户端路径，也不返回设置。
async function lookup(info,active,archives,id) {
  if (id !== undefined && !HEX.test(id)) fail('候选编号无效。');
  const result = await active.lookupPointers();
  if (id && result.candidates.some(c=>c.id===id)) return active.lookupPointers(id);
  for (const archive of archives) {
    const store = archive.store;
    const prefix='旧插件 · '+archive.name.slice(0,8)+'/';
    const offer = (name, value, time, size) => {
      if (!value?.items?.length) return;
      const key = digest(JSON.stringify([info.scope,archive.name,name,value.items,value.wardrobes]));
      result.candidates.push({id:key,kind:'legacy',name:prefix+name,itemCount:value.items.length,
        wardrobeCount:value.wardrobes.length,mtime:time,size});
      if (key===id) return {items:value.items,wardrobes:value.wardrobes};
    };
    try {
      const live=await store.inspectLegacy();
      const found=offer('index.json',live,live?.updatedAt);
      if (found) return found;
    } catch { result.warnings.push('一份旧插件索引不完整，请逐片核对。'); }
    try {
      for (const snap of await store.listHistory()) {
        try {
          const found=offer(snap.name,await store.readHistory(snap.name),snap.mtime,snap.size);
          if (found) return found;
        } catch { result.warnings.push('一份旧插件快照未能核实。'); }
      }
    } catch { result.warnings.push('旧插件快照目录不可用。'); }
    try {
      const previous=await store.lookupPointers();
      result.warnings.push(...previous.warnings);
      for(const entry of previous.candidates) {
        const key=digest(JSON.stringify([info.scope,archive.name,entry.id]));
        if (id===key) return store.lookupPointers(entry.id);
        result.candidates.push({...entry,id:key,kind:'legacy',name:prefix+entry.name});
      }
    } catch { result.warnings.push('无法完整检查一处旧插件历史库存。'); }
  }
  if (id!==undefined) throw Object.assign(Error('库存已变化，请重新扫描。'),{statusCode:404});
  return result;
}

module.exports = { describe, instance, migrate, copies, lookup, ensureTree };
