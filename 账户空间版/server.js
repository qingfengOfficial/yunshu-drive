#!/usr/bin/env node
/* ============================================================
   云枢 · 开箱即用后端（Node ≥ 18，零依赖）
   用法：node server.js
     - 首次运行自动生成 config.json（含随机访问令牌）并打印即用地址
     - 自动托管前端页面（同目录 index.html），打开即连，无需手工配置
     - 可选：YUNSHU_CONFIG=/path/config.json 指定配置；环境变量可覆盖 config
   环境变量覆盖：PORT / HOST / YUNSHU_TOKEN / QUOTA_GB / MAX_FILE_GB / ORIGIN / DATA_DIR
   接口契约（前端 E10/E12 依赖）：
     GET    /health                      → 健康检查（公开；含 features / uptime / rev）
     GET    /me                          → { quota, used, maxFile, version }
     GET    /files                       → 条目数组
     POST   /files                       → 新增/幂等写入（客户端生成 id）
     PATCH  /files/:id                   → 更新
     DELETE /files/:id                   → 永久删除
     GET    /files/:id/content[?download=1] → 内容（Range 支持）
     GET    /files/:id/download          → 文件直下 / 文件夹打包 ZIP
     POST   /files/:id/uploads           → { uploadId }
     PUT    /uploads/:uploadId/parts/:n  → 分片
     POST   /uploads/:uploadId/complete  → 合并
     POST   /zip { ids }                 → { zipId } 打包任务
     GET    /zip/:zipId                  → 流式输出 ZIP
     POST   /shares                      → 创建/更新分享 { ids, slug?, code, perm, expiryDays }
     GET    /shares                      → 我的分享列表
     DELETE /shares/:slug                → 取消分享
     GET    /s/:slug[?code=]             → 分享内容（公开）
     GET    /s/:slug/content/:id[?code=&download=1] → 分享文件内容（公开）
   认证：Authorization: Bearer <token>，或 ?token=（供 <img>/<video>/<a> 使用）
   ============================================================ */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const os = require('os');
const { AsyncLocalStorage } = require('async_hooks');

/* ── 配置 ─────────────────────────────────────────────── */
const CONFIG_FILE = process.env.YUNSHU_CONFIG || path.join(__dirname, 'config.json');
const DEFAULTS = {
  port: 8787,                 // 监听端口
  host: '0.0.0.0',            // 监听地址（只本机用可设 127.0.0.1）
  token: '',                  // 访问令牌；留空则自动生成（后台登录密码）
  adminUser: 'admin',         // 后台管理员兼容登录名
  adminEmail: '',              // 管理员邮箱；配置后管理员必须使用邮箱 + 访问令牌登录
  allowLegacyUsernameLogin: false, // 仅迁移期间临时启用旧用户名登录
  sessionHours: 168,          // 登录会话有效期（小时，默认 7 天）
  maxSessionsPerAccount: 25,  // 每个账户最多保留的有效设备会话数
  accessMode: 'account',      // account = 必须登录；public = 免登录公共空间
  publicName: '公共空间',      // 公共模式顶部显示的名称
  publicOwner: 'public',      // 公共模式的数据归属（与账号空间隔离）
  indexFile: 'index.html',    // 托管的前端入口文件
  dataDir: './data',          // 数据目录（相对本文件）
  quotaGB: 10,                // 总空间（GB）
  maxFileGB: 2,               // 单文件上限（GB）
  origin: '*',                // CORS 来源；公开部署请设为页面域名
  injectToken: true,          // 托管页面时注入令牌（开箱即用；公开部署请设 false）
  serveStatic: true,          // 是否托管 index.html
  trashRetentionDays: 30,     // 回收站保留天数（0 = 不自动清理）
  zipLimitGB: 4,              // 单次打包上限（GB，ZIP 格式 4GB 限制）
  downloadCacheGB: 8,          // 持久化下载快照总缓存上限（GB）
  textPreviewMaxBytes: 512 * 1024, // 文本在线预览读取上限
  versionMaxCount: 5,       // 每个文件保留的历史版本数（0 = 关闭）
  registrationEnabled: false, // 邮箱注册；配置邮件与 Turnstile 后再开启
  emailProvider: 'resend',   // 当前支持 Resend HTTP API
  emailApiKey: '',           // 邮件服务 API Key
  emailFrom: '',              // 已验证发件人，例如 Yunshu <noreply@example.com>
  turnstileSiteKey: '',       // Cloudflare Turnstile Site Key
  turnstileSecretKey: '',     // Cloudflare Turnstile Secret Key
  turnstileVerifyUrl: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
};
function loadConfig(){
  let c = {}, fromFile = false;
  try{ c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); fromFile = true; }catch (e) { /* 首次运行 */ }
  const cfg = { ...DEFAULTS, ...c };
  let dirty = !fromFile;
  if (!cfg.token){ cfg.token = crypto.randomBytes(12).toString('base64url'); dirty = true; }
  if (dirty){                                  // 只持久化文件级配置；环境变量仅本次运行生效，不写回
    try{ fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n'); }catch (e) {
      console.warn('! 无法写入配置文件（只读运行）：' + e.message);
    }
  }
  if (process.env.PORT) cfg.port = +process.env.PORT;
  if (process.env.HOST) cfg.host = process.env.HOST;
  if (process.env.YUNSHU_TOKEN !== undefined) cfg.token = String(process.env.YUNSHU_TOKEN);
  if (!String(cfg.token || '').trim()){
    cfg.token = crypto.randomBytes(24).toString('base64url');
    console.warn('! 检测到空访问令牌，已为本次运行生成新的随机令牌；不会以无认证模式启动。');
  }
  if (process.env.QUOTA_GB) cfg.quotaGB = +process.env.QUOTA_GB;
  if (process.env.MAX_FILE_GB) cfg.maxFileGB = +process.env.MAX_FILE_GB;
  if (process.env.ORIGIN) cfg.origin = process.env.ORIGIN;
  if (process.env.DATA_DIR) cfg.dataDir = process.env.DATA_DIR;
  if (process.env.YUNSHU_ADMIN_USER) cfg.adminUser = process.env.YUNSHU_ADMIN_USER;
  if (process.env.YUNSHU_ADMIN_EMAIL) cfg.adminEmail = process.env.YUNSHU_ADMIN_EMAIL;
  if (process.env.YUNSHU_ALLOW_LEGACY_USERNAME_LOGIN !== undefined) cfg.allowLegacyUsernameLogin = String(process.env.YUNSHU_ALLOW_LEGACY_USERNAME_LOGIN).toLowerCase() === 'true';
  if (process.env.YUNSHU_SESSION_HOURS) cfg.sessionHours = +process.env.YUNSHU_SESSION_HOURS;
  if (process.env.YUNSHU_MAX_SESSIONS) cfg.maxSessionsPerAccount = +process.env.YUNSHU_MAX_SESSIONS;
  if (process.env.YUNSHU_ACCESS_MODE) cfg.accessMode = String(process.env.YUNSHU_ACCESS_MODE).toLowerCase();
  if (process.env.YUNSHU_PUBLIC_NAME) cfg.publicName = String(process.env.YUNSHU_PUBLIC_NAME);
  if (process.env.YUNSHU_INDEX_FILE) cfg.indexFile = String(process.env.YUNSHU_INDEX_FILE);
  return cfg;
}
const CFG = loadConfig();
const PORT = CFG.port, TOKEN = CFG.token;
const ADMIN_USER = String(CFG.adminUser || 'admin');
const ACCESS_MODE = String(CFG.accessMode || 'account').toLowerCase() === 'public' ? 'public' : 'account';
const PUBLIC_MODE = ACCESS_MODE === 'public';
const PUBLIC_OWNER = String(CFG.publicOwner || 'public');
const PUBLIC_NAME = String(CFG.publicName || '公共空间').slice(0, 80);
const SESSION_TTL = Math.max(1, +CFG.sessionHours || 168) * 3600 * 1000;
const MAX_SESSIONS_PER_ACCOUNT = Math.max(1, Math.min(100, Math.floor(Number(CFG.maxSessionsPerAccount) || 25)));
const TEXT_PREVIEW_MAX = Math.max(4096, +CFG.textPreviewMaxBytes || 512 * 1024);
const QUOTA = (+CFG.quotaGB || 10) * 1024 ** 3;
const MAX_FILE = (+CFG.maxFileGB || 2) * 1024 ** 3;
const ZIP_LIMIT = (+CFG.zipLimitGB || 4) * 1024 ** 3;
const DOWNLOAD_CACHE_LIMIT = Math.max(1, Number(CFG.downloadCacheGB) || 8) * 1024 ** 3;
const VERSION_MAX = Math.max(0, Math.min(50, Number.isFinite(+CFG.versionMaxCount) ? Math.floor(+CFG.versionMaxCount) : 5));
const ORIGIN = CFG.origin || '*';

const DIR = path.resolve(__dirname, CFG.dataDir || './data');
const BLOBS = path.join(DIR, 'blobs');
const VERSIONS = path.join(DIR, 'versions');
const TMP = path.join(DIR, 'tmp');
const DBF = path.join(DIR, 'db.json');
const DB_LOCK_FILE = path.join(DIR, 'db-write.lock');
const DB_TXN_FILE = path.join(DIR, 'db-transaction.json');
const AUDITF = path.join(DIR, 'audit.log');
const DAV_LOCKS_FILE = path.join(DIR, 'dav-locks.json');
fs.mkdirSync(BLOBS, { recursive: true });
fs.mkdirSync(VERSIONS, { recursive: true });
fs.mkdirSync(TMP, { recursive: true });

/* 轻量审计日志：只记录元数据，不记录请求正文、令牌、Cookie 或文件内容。 */
function auditRecord(entry){
  try{
    const line = JSON.stringify({ at:new Date().toISOString(), ...entry }) + '\n';
    try{ if (fs.existsSync(AUDITF) && fs.statSync(AUDITF).size > 4 * 1024 * 1024){
      for (let i=2;i>=1;i--){ const from = AUDITF + '.' + i, to = AUDITF + '.' + (i+1); if (fs.existsSync(from)) fs.renameSync(from,to); }
      fs.renameSync(AUDITF, AUDITF + '.1');
    } }catch(e){}
    fs.appendFileSync(AUDITF, line, { encoding:'utf8', mode:0o600 });
  }catch(e){ console.warn('! 审计日志写入失败：' + String(e.message || e)); }
}
function readAudit(limit=50){
  try{
    if (!fs.existsSync(AUDITF)) return [];
    const raw = fs.readFileSync(AUDITF, 'utf8').split('\n').filter(Boolean);
    return raw.slice(-Math.max(1,Math.min(200,limit))).reverse().map(line=>{ try{ return JSON.parse(line); }catch(e){ return null; } }).filter(Boolean);
  }catch(e){ return []; }
}

/* E36：启动迁移与事务恢复也必须先取得共享锁，避免第二进程以旧快照覆盖在线写入。 */
function acquireStartupDbLockSync(timeoutMs=120000){
  const host=os.hostname(),nonce=crypto.randomBytes(16).toString('hex'),started=Date.now();
  const sleeper=new Int32Array(new SharedArrayBuffer(4));
  while(Date.now()-started<timeoutMs){
    let fd;
    try{
      fd=fs.openSync(DB_LOCK_FILE,'wx',0o600);
      fs.writeFileSync(fd,JSON.stringify({pid:process.pid,host,nonce,created:Date.now()}));fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
      return ()=>{try{const x=JSON.parse(fs.readFileSync(DB_LOCK_FILE,'utf8'));if(x.nonce===nonce&&x.pid===process.pid&&x.host===host)fs.unlinkSync(DB_LOCK_FILE);}catch(e){}};
    }catch(e){
      if(fd!==undefined)try{fs.closeSync(fd);}catch(e2){}
      if(e.code!=='EEXIST')throw e;
      try{const x=JSON.parse(fs.readFileSync(DB_LOCK_FILE,'utf8'));if(x.host===host){let alive=true;try{process.kill(Number(x.pid),0);}catch(pe){alive=pe.code==='EPERM';}if(!alive&&Date.now()-fs.statSync(DB_LOCK_FILE).mtimeMs>250){try{fs.unlinkSync(DB_LOCK_FILE);}catch(e2){};continue;}}}catch(e2){}
      Atomics.wait(sleeper,0,0,15);
    }
  }
  throw new Error('等待共享数据目录启动锁超时；请确认没有卡死的网盘进程');
}
const releaseStartupDbLock=acquireStartupDbLockSync();
/* E36：上传文件与 db.json 的两阶段提交恢复日志。只接受服务端生成的固定文件名。 */
function hashFileSync(abs){
  const fd=fs.openSync(abs,'r'), buf=Buffer.allocUnsafe(1024*1024), h=crypto.createHash('sha256');
  try{let n;while((n=fs.readSync(fd,buf,0,buf.length,null))>0)h.update(buf.subarray(0,n));return h.digest('hex');}
  finally{fs.closeSync(fd);}
}
function recoverPendingDbTransaction(){
  if(!fs.existsSync(DB_TXN_FILE))return;
  let journal=null;
  try{journal=JSON.parse(fs.readFileSync(DB_TXN_FILE,'utf8'));}catch(e){
    // A torn journal must not cause a database reset. Keep it for operator inspection.
    throw new Error('发现无法解析的 db-transaction.json；为保护数据已停止启动：'+String(e.message||e));
  }
  const pendingName=String(journal.pending||'');
  if(!/^db\.json\.pending-[a-f0-9]{16,64}$/.test(pendingName) || !validRecoveryId(journal.id) || !/^[a-f0-9]{64}$/.test(String(journal.sha256||'')) || !Number.isSafeInteger(Number(journal.size)) || Number(journal.size)<0){
    throw new Error('db-transaction.json 格式无效；为保护数据已停止启动');
  }
  const pendingPath=path.join(DIR,pendingName), blobPath=path.join(BLOBS,journal.id);
  if(fs.existsSync(pendingPath)){
    let verified=false;
    try{const st=fs.statSync(blobPath);verified=st.isFile()&&st.size===Number(journal.size)&&hashFileSync(blobPath)===journal.sha256;}catch(e){}
    if(verified){
      // The blob rename completed before the crash; finish the metadata side of the commit.
      fs.renameSync(pendingPath,DBF); fsyncDirectorySync(DIR);
      console.warn('· E36 已恢复一次中断的文件提交事务：'+journal.id);
    }else{
      // The blob never reached its commit point. Keep the previous db.json and discard pending metadata.
      try{fs.unlinkSync(pendingPath);}catch(e){}
      console.warn('! E36 丢弃未提交的数据库暂存快照：'+journal.id);
    }
  }
  try{fs.unlinkSync(DB_TXN_FILE);}catch(e){}
  fsyncDirectorySync(DIR);
}
function validRecoveryId(id){return typeof id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(id)&&!['__proto__','prototype','constructor','toString','toLocaleString','valueOf','hasOwnProperty','isPrototypeOf','propertyIsEnumerable','__defineGetter__','__defineSetter__','__lookupGetter__','__lookupSetter__'].includes(id);}
/* ── 数据库装载：缺失表示新库；已有库损坏时必须停止，绝不静默覆盖为空库 ── */
function normalizeDatabase(raw){
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('db.json 顶层结构无效');
  let value;
  if (raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items)) value = { shares:{}, users:{}, ...raw };
  else value = { items:raw, shares:{}, users:{} }; // 旧版平铺 → 迁移
  if (!value.items || typeof value.items !== 'object' || Array.isArray(value.items)) throw new Error('db.json items 结构无效');
  if (!value.shares || typeof value.shares !== 'object' || Array.isArray(value.shares)) value.shares = {};
  if (!value.users || typeof value.users !== 'object' || Array.isArray(value.users)) value.users = {};
  if (!value.tomb || typeof value.tomb !== 'object' || Array.isArray(value.tomb)) value.tomb = {};
  if (!value.hashIndex || typeof value.hashIndex !== 'object' || Array.isArray(value.hashIndex)) value.hashIndex = {};
  if (!value.tombOwners || typeof value.tombOwners !== 'object' || Array.isArray(value.tombOwners)) value.tombOwners = {};
  if (!value.spaceRev || typeof value.spaceRev !== 'object' || Array.isArray(value.spaceRev)) value.spaceRev = {};
  if (!value.spaceFloorRev || typeof value.spaceFloorRev !== 'object' || Array.isArray(value.spaceFloorRev)) value.spaceFloorRev = {};
  if (typeof value.rev !== 'number' || !Number.isFinite(value.rev)) value.rev = 0;
  return value;
}
function readDatabaseFromDisk(){
  try{ return normalizeDatabase(JSON.parse(fs.readFileSync(DBF, 'utf8'))); }
  catch(e){ if (e && e.code === 'ENOENT') return normalizeDatabase({items:{},shares:{},users:{}}); throw new Error('数据库文件无法安全读取，已停止启动以保护数据：' + String(e.message || e)); }
}
function dbFileSignature(){
  try{ const st=fs.statSync(DBF); return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`; }
  catch(e){ if(e.code==='ENOENT') return 'missing'; throw e; }
}
recoverPendingDbTransaction();
let db = readDatabaseFromDisk();
let dbDiskSignature = dbFileSignature();
/* ── 修订号 / 墓碑（供增量拉取） ── */
if (typeof db.rev !== 'number') db.rev = 0;
if (!db.tomb || typeof db.tomb !== 'object') db.tomb = {};
if (!db.users || typeof db.users !== 'object' || Array.isArray(db.users)) db.users = {};
/* ── 内容哈希索引（秒传/去重） ── */
if (!db.hashIndex || typeof db.hashIndex !== 'object' || Array.isArray(db.hashIndex)) db.hashIndex = {};
if (!db.tombOwners || typeof db.tombOwners !== 'object' || Array.isArray(db.tombOwners)) db.tombOwners = {};
if (!db.spaceRev || typeof db.spaceRev !== 'object' || Array.isArray(db.spaceRev)) db.spaceRev = {};
if (!db.spaceFloorRev || typeof db.spaceFloorRev !== 'object' || Array.isArray(db.spaceFloorRev)) db.spaceFloorRev = {};
// E24: migrate the former shared workspace into the administrator's personal root.
// New accounts receive isolated ownership; existing records are never reassigned to a member.
let ownershipMigrationDirty = false;
for (const it of Object.values(db.items)) {
  if (!it.ownerId) { it.ownerId = 'admin'; ownershipMigrationDirty = true; }
  if (!it.modified) { it.modified = it.created && !Number.isNaN(Date.parse(it.created)) ? it.created : new Date().toISOString(); ownershipMigrationDirty = true; }
}
for (const sh of Object.values(db.shares || {})) if (!sh.ownerId) { sh.ownerId = 'admin'; ownershipMigrationDirty = true; }
for (const id of Object.keys(db.tomb || {})) if (!db.tombOwners[id]) { db.tombOwners[id] = 'admin'; ownershipMigrationDirty = true; }
// Scope legacy global SHA-256 entries to the owning personal space.
for (const [sha, id] of Object.entries({ ...db.hashIndex })) {
  if (String(sha).includes(':')) continue;
  const it = db.items[id];
  const scoped = String((it && it.ownerId) || 'admin') + ':' + sha;
  if (!db.hashIndex[scoped]) db.hashIndex[scoped] = id;
  delete db.hashIndex[sha]; ownershipMigrationDirty = true;
}

/* ── E34：登录会话改为持久化认证状态存储；Cookie SID 只保存其 HMAC 索引 ── */
function newSid(){ return crypto.randomBytes(24).toString('base64url'); }
function passwordDigest(password, salt){ return crypto.scryptSync(String(password), salt, 64).toString('hex'); }
function verifyPassword(password, account){
  if (!account || !account.salt || !account.passwordHash) return false;
  try{ return same(passwordDigest(password, account.salt), account.passwordHash); }catch(e){ return false; }
}
function publicAccount(account){ return { id:account.id, username:account.username, email:account.email || null, role:account.role, quotaBytes:Number(account.quotaBytes || 2*1024**3), enabled:account.enabled !== false, created:account.created, lastLogin:account.lastLogin || null }; }
function normalizeEmail(value){ return String(value || '').trim().toLowerCase(); }
function validEmail(value){ const e=normalizeEmail(value); return e.length<=254 && /^[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(e); }
function validFromAddress(value){
  const raw=String(value||'').trim();
  if(!raw || raw.length>254 || /[\r\n]/.test(raw)) return false;
  const m=raw.match(/^([^<>]{1,80})\s*<([^<>]+)>$/);
  const addr=m?m[2].trim():raw;
  return validEmail(addr);
}
function emailConfigPublic(){
  const emailConfigured=!!(CFG.emailApiKey&&CFG.emailFrom);
  const captchaConfigured=!!(CFG.turnstileSiteKey&&CFG.turnstileSecretKey);
  return {
    provider:String(CFG.emailProvider||'resend'),
    emailFrom:String(CFG.emailFrom||''),
    adminEmail:normalizeEmail(CFG.adminEmail),
    emailConfigured,
    apiKeyConfigured:!!CFG.emailApiKey,
    apiKeyMasked:CFG.emailApiKey?'••••••••':'',
    captchaConfigured,
    turnstileSiteKey:String(CFG.turnstileSiteKey||''),
    turnstileSecretConfigured:!!CFG.turnstileSecretKey,
    otpLoginEnabled:emailConfigured,
    registrationEnabled:!!CFG.registrationEnabled,
    registrationReady:!!(CFG.registrationEnabled&&emailConfigured&&captchaConfigured),
  };
}
function persistConfigPatch(patch){
  let disk={};
  try{ disk=JSON.parse(fs.readFileSync(CONFIG_FILE,'utf8')); }catch(e){}
  const next={...disk,...patch};
  atomicWriteFileSync(CONFIG_FILE,JSON.stringify(next,null,2)+'\n',0o600);
  Object.assign(CFG,patch);
}
function accountByEmail(email){ const e=normalizeEmail(email); return Object.values(db.users || {}).find(a => normalizeEmail(a.email || '') === e) || null; }
function accountByName(name){
  const n = String(name || '').trim().toLowerCase();
  return Object.values(db.users || {}).find(a => String(a.username || '').toLowerCase() === n || normalizeEmail(a.email || '') === n) || null;
}
function principalFor(req){
  const s = req._session;
  return s ? { id:s.userId || 'admin', username:s.user, role:s.role || 'admin' } : { id:'admin', username:ADMIN_USER, role:'admin' };
}
function roleCanWrite(role){ return role === 'admin' || role === 'editor'; }
function validAccountName(name){ return /^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,31}$/.test(String(name || '')); }
function newAccountId(){ return 'u' + crypto.randomBytes(12).toString('hex'); }
function conflictCopyOf(rec, update){
  const stamp=new Date().toISOString().replace(/[:.]/g,'-').slice(0,19);
  const baseName=String(update.name || rec.name || '未命名文件');
  const ext=(baseName.match(/(\.[^.]+)$/)||[])[1] || '';
  const stem=ext ? baseName.slice(0,-ext.length) : baseName;
  const conflictName=(stem + '（冲突副本 ' + stamp + '）' + ext).slice(0,255);
  const sourceIds=[]; const seen=new Set(); let bytes=0;
  const ownerId = String(rec.ownerId || 'admin');
  const walk=id=>{ if(seen.has(id))return; seen.add(id); const node=db.items[id]; if(!node || !itemOwnedBy(node, ownerId))return; sourceIds.push(id); if(node.kind!=='folder')bytes+=Number(node.size)||0; if(node.kind==='folder') for(const child of Object.values(db.items)) if(child.parent===id && !child.trashed && itemOwnedBy(child, ownerId)) walk(child.id); };
  walk(rec.id);
  if(used(undefined, ownerId)+bytes>quotaFor(ownerId)) throw Object.assign(new Error('空间不足，无法自动保存冲突副本；请先释放空间'),{code:413});
  const idMap=new Map(), created=[];
  try{
    const cloneNode=(sourceId,parentId,root=false)=>{
      const source=db.items[sourceId]; if(!source)return null;
      const id=(root?'c':'d')+crypto.randomBytes(12).toString('hex'); idMap.set(sourceId,id);
      const next={...source,id,parent:parentId,name:root?conflictName:source.name,versions:[],trashed:false,modified:new Date().toISOString(),_rev:bumpRevision(ownerId)};
      delete next.thumbData; delete next.davProps; db.items[id]=next; created.push(id);
      if(source.kind!=='folder'){
        const src=path.join(BLOBS,safe(sourceId)), dst=path.join(BLOBS,safe(id));
        if(source.hasContent && fs.existsSync(src)){try{fs.linkSync(src,dst);}catch(e){fs.copyFileSync(src,dst);}}
        else if(source.hasContent){next.hasContent=false; next.size=0;}
        const thumb=path.join(BLOBS,safe(sourceId)+'.thumb');
        if(fs.existsSync(thumb)){try{fs.linkSync(thumb,path.join(BLOBS,safe(id)+'.thumb'));}catch(e){fs.copyFileSync(thumb,path.join(BLOBS,safe(id)+'.thumb'));}}
      }else{
        for(const child of Object.values(db.items).filter(x=>x.parent===sourceId && !x.trashed)) cloneNode(child.id,id,false);
      }
      return next;
    };
    const rootUpdate={...update};
    const root=cloneNode(rec.id,rootUpdate.parent===undefined?(rec.parent||'root'):rootUpdate.parent,true);
    if(root){ Object.assign(root,rootUpdate); root.id=created[0]; root.parent=rootUpdate.parent===undefined?(rec.parent||'root'):rootUpdate.parent; root.name=conflictName; root.versions=[]; root.trashed=false; root._rev=bumpRevision(ownerId); }
    return root;
  }catch(e){
    for(const id of created){ delete db.items[id]; for(const suffix of ['', '.thumb'])try{fs.unlinkSync(path.join(BLOBS,safe(id)+suffix));}catch(e2){} }
    throw e;
  }
}
function ifMatchForItem(header, rec){
  const value=String(header || '').trim();
  if(!value) return true; // legacy clients remain compatible; updated clients send the ETag.
  if(value==='*') return !!rec;
  return value.split(',').map(x=>x.trim()).includes(itemEtag(rec));
}

function sessionOf(req, u){
  const cookie = String(req.headers.cookie || '');
  const m = /(?:^|;\s*)yunshu_sid=([^;]+)/.exec(cookie);
  const sid = m ? (() => { try { return decodeURIComponent(m[1]); } catch (e) { return ''; } })() : '';
  if (!sid) return null;
  const sidKey = sessionStateKey(sid), now = Date.now();
  const result = authStateTransaction(state=>{
    const record=state.sessions[sidKey];
    if(!record)return {session:null,changed:false};
    if(!Number.isFinite(Number(record.created)) || !Number.isFinite(Number(record.expiresAt)) || now>=Number(record.expiresAt) || now-Number(record.created)>SESSION_TTL){
      delete state.sessions[sidKey];
      return {session:null,changed:true};
    }
    // 最近活动每分钟最多持久化一次，避免每个 API 请求都触发磁盘写入。
    const changed=now-Number(record.seen||record.created)>=60000;
    if(changed)record.seen=now;
    const account=record.userId&&record.userId!=='admin'?db.users[record.userId]:null;
    const displayUser=record.userId==='admin'?(normalizeEmail(CFG.adminEmail)||ADMIN_USER):(account?(account.email||account.username):'');
    return {session:{...record,user:displayUser,sid,sidKey},changed};
  },{writeIf:r=>!!(r&&r.changed)});
  return result&&result.session||null;
}
function setSessionCookie(res, sid, maxAgeSec, secure = false){
  const parts = [
    `yunshu_sid=${encodeURIComponent(sid)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    ...(secure ? ['Secure'] : []),
    `Max-Age=${maxAgeSec}`,
  ];
  const prev = res.getHeader('Set-Cookie');
  const arr = prev ? (Array.isArray(prev) ? prev : [prev]) : [];
  arr.push(parts.join('; '));
  res.setHeader('Set-Cookie', arr);
}
function clearSessionCookie(res){
  res.setHeader('Set-Cookie', 'yunshu_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}
/* 登录失败限速：per-IP 10 次 / 5 分钟，记录也放入 E33 持久化认证状态。 */
function loginBlocked(ip){
  return authStateTransaction(state=>{const key=authRateKey('password-login-fail',ip),now=Date.now(),list=(state.limits[key]||[]).filter(t=>now-t<5*60*1000);state.limits[key]=list;return list.length>=10;});
}
function loginFailed(ip){
  authStateTransaction(state=>{const key=authRateKey('password-login-fail',ip),now=Date.now(),list=(state.limits[key]||[]).filter(t=>now-t<5*60*1000);list.push(now);state.limits[key]=list;});
}

/* E33/E34 认证状态：验证码、限流与登录会话落盘，并通过本地文件锁串行化读改写。
   注意：这是同一台主机/共享可靠本地文件系统上的协调，不等同 Redis，也不构成多主机集群。 */
const AUTH_STATE_FILE = path.join(DIR, 'auth-state.json');
const AUTH_STATE_LOCK = AUTH_STATE_FILE + '.lock';
const authWaitCell = new Int32Array(new SharedArrayBuffer(4));
function authStateDefaults(){ return { version:1, secret:crypto.randomBytes(32).toString('hex'), challenges:{}, limits:{}, sessions:{} }; }
function authStateTransaction(mutator,options={}){
  let lockFd=null, acquired=false;
  const until=Date.now()+10000;
  try{
    while(!acquired){
      try{ lockFd=fs.openSync(AUTH_STATE_LOCK,'wx',0o600); acquired=true; }
      catch(e){
        if(e.code!=='EEXIST') throw e;
        try{ const st=fs.statSync(AUTH_STATE_LOCK); if(Date.now()-st.mtimeMs>30000) fs.unlinkSync(AUTH_STATE_LOCK); }catch(e2){}
        if(Date.now()>until) throw new Error('认证状态锁等待超时，请检查是否有异常进程占用');
        Atomics.wait(authWaitCell,0,0,10);
      }
    }
    let state;
    try{ state=JSON.parse(fs.readFileSync(AUTH_STATE_FILE,'utf8')); }
    catch(e){ if(e.code==='ENOENT') state=authStateDefaults(); else throw new Error('认证状态文件损坏，已拒绝修改认证状态：'+e.message); }
    if(!state || state.version!==1 || typeof state.secret!=='string' || !state.secret || typeof state.challenges!=='object' || typeof state.limits!=='object') throw new Error('认证状态文件格式无效，已拒绝修改认证状态');
    if(!state.sessions || typeof state.sessions!=='object' || Array.isArray(state.sessions)) state.sessions={}; // E34：兼容 E33 认证状态文件
    const result=mutator(state);
    if(options.writeIf && !options.writeIf(result)) return result;
    const tmp=AUTH_STATE_FILE+'.'+process.pid+'.'+crypto.randomBytes(6).toString('hex')+'.tmp';
    const tmpFd=fs.openSync(tmp,'wx',0o600);
    try{fs.writeFileSync(tmpFd,JSON.stringify(state));fs.fsyncSync(tmpFd);}finally{fs.closeSync(tmpFd);}
    try{ fs.renameSync(tmp,AUTH_STATE_FILE); }catch(e){ try{fs.unlinkSync(tmp);}catch(e2){} throw e; }
    try{ fs.chmodSync(AUTH_STATE_FILE,0o600); }catch(e){}
    return result;
  }finally{
    if(lockFd!==null)try{fs.closeSync(lockFd);}catch(e){}
    if(acquired)try{fs.unlinkSync(AUTH_STATE_LOCK);}catch(e){}
  }
}
const AUTH_SECRET = authStateTransaction(st=>st.secret);
function sessionStateKey(sid){ return crypto.createHmac('sha256',AUTH_SECRET).update('session\n'+String(sid)).digest('hex'); }
function revokeSessionByKey(sidKey){ return authStateTransaction(state=>{const existed=!!state.sessions[sidKey];delete state.sessions[sidKey];return existed;},{writeIf:Boolean}); }
function revokeSession(sid){ return revokeSessionByKey(sessionStateKey(sid)); }
function revokeAccountSessions(userId,exceptSidKey=null){
  return authStateTransaction(state=>{let count=0;for(const [key,record] of Object.entries(state.sessions)){if(record.userId===userId&&key!==exceptSidKey){delete state.sessions[key];count++;}}return count;},{writeIf:n=>n>0});
}
function listAccountSessions(userId){
  const now=Date.now();
  return authStateTransaction(state=>Object.entries(state.sessions).filter(([,record])=>record.userId===userId&&Number(record.expiresAt)>now&&now-Number(record.created)<=SESSION_TTL).map(([sidKey,record])=>({...record,sidKey})),{writeIf:()=>false});
}
function findAndRevokeAccountSession(userId,sessionId){
  return authStateTransaction(state=>{for(const [key,record] of Object.entries(state.sessions)){if(record.userId===userId&&record.sessionId===sessionId){delete state.sessions[key];return {removed:true,sidKey:key};}}return {removed:false,sidKey:null};},{writeIf:r=>!!r.removed});
}
function countActiveSessions(){
  const now=Date.now();
  return authStateTransaction(state=>Object.values(state.sessions).filter(record=>Number(record.expiresAt)>now&&now-Number(record.created)<=SESSION_TTL).length,{writeIf:()=>false});
}
function authStateKey(purpose,email){ return crypto.createHmac('sha256',AUTH_SECRET).update(String(purpose)+'\\n'+normalizeEmail(email)).digest('hex'); }
function emailCodeDigest(key,code){ return crypto.createHmac('sha256',AUTH_SECRET).update(String(key)+'\\n'+String(code)).digest('hex'); }
function authRateKey(scope,value){ return crypto.createHmac('sha256',AUTH_SECRET).update(String(scope)+'\\n'+String(value)).digest('hex'); }
function authRateExceeded(state,key,windowMs,max,now=Date.now()){
  const list=(state.limits[key]||[]).filter(t=>now-t<windowMs); state.limits[key]=list; return list.length>=max;
}
function authRateAdd(state,key,now=Date.now()){ const list=state.limits[key]||[];list.push(now);state.limits[key]=list; }
function authChallengeStart(purpose,email,ip,options={}){
  const now=Date.now(), key=authStateKey(purpose,email), ipKey=authRateKey('ip:'+purpose,ip), emailKey=authRateKey('email:'+purpose,email);
  return authStateTransaction(state=>{
    const prev=state.challenges[key];
    if(prev && now-prev.sentAt<60000) return {error:'请间隔 60 秒后再获取验证码',status:429};
    const perEmail=options.perEmail||4,perIp=options.perIp||8;
    if(authRateExceeded(state,ipKey,3600000,perIp,now)||authRateExceeded(state,emailKey,3600000,perEmail,now)) return {error:'验证码发送过于频繁，请稍后再试',status:429};
    const code=String(crypto.randomInt(0,1000000)).padStart(6,'0');
    state.challenges[key]={digest:emailCodeDigest(key,code),createdAt:now,sentAt:now,expiresAt:now+600000,attempts:0,status:'pending'};
    authRateAdd(state,ipKey,now);authRateAdd(state,emailKey,now);
    return {code,key,digest:state.challenges[key].digest};
  });
}
function authChallengeActivate(key,digest){
  return authStateTransaction(state=>{const c=state.challenges[key];if(c&&c.digest===digest)c.status='active';return !!(c&&c.digest===digest);});
}
function authChallengeRemove(key,digest){ return authStateTransaction(state=>{const c=state.challenges[key];if(c&&(!digest||c.digest===digest))delete state.challenges[key];}); }
function authChallengeCheckInState(state,purpose,email,code,now=Date.now()){
  const key=authStateKey(purpose,email), c=state.challenges[key];
  if(!c||c.status!=='active'||now>c.expiresAt){delete state.challenges[key];return {ok:false,error:'验证码已过期或不存在，请重新获取'};}
  if(c.attempts>=5){delete state.challenges[key];return {ok:false,error:'验证码错误次数过多，请重新获取'};}
  if(!same(emailCodeDigest(key,code),c.digest)){c.attempts++;if(c.attempts>=5)delete state.challenges[key];return {ok:false,error:'邮箱验证码不正确'};}
  return {ok:true,key};
}
function consumeDurableOtp(purpose,email,code){
  return authStateTransaction(state=>{const result=authChallengeCheckInState(state,purpose,email,code);if(result.ok)delete state.challenges[result.key];return result.ok?'':result.error;});
}
function consumeDurableOtpPair(purposeA,emailA,codeA,purposeB,emailB,codeB){
  return authStateTransaction(state=>{
    const a=authChallengeCheckInState(state,purposeA,emailA,codeA), b=authChallengeCheckInState(state,purposeB,emailB,codeB);
    if(!a.ok||!b.ok)return !a.ok?a.error:b.error;
    delete state.challenges[a.key];delete state.challenges[b.key];return '';
  });
}
function recordAuthLimit(scope,value,windowMs,max){
  return authStateTransaction(state=>{const key=authRateKey(scope,value);if(authRateExceeded(state,key,windowMs,max))return false;authRateAdd(state,key);return true;});
}
async function verifyHuman(token, ip){
  if (!CFG.turnstileSiteKey || !CFG.turnstileSecretKey) return { ok:false, reason:'人机验证尚未配置' };
  if (!token || String(token).length>4096) return { ok:false, reason:'请先完成人机验证' };
  try{
    const r=await fetch(String(CFG.turnstileVerifyUrl || 'https://challenges.cloudflare.com/turnstile/v0/siteverify'),{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({secret:String(CFG.turnstileSecretKey),response:String(token),remoteip:String(ip||'')}) ,signal:AbortSignal.timeout(8000)});
    if(!r.ok)return {ok:false,reason:'人机验证服务暂不可用'};
    const j=await r.json(); return {ok:!!j.success,reason:j.success?'':'人机验证未通过'};
  }catch(e){ return {ok:false,reason:'人机验证服务连接失败'}; }
}
async function sendEmailMessage(to,subject,text){
  if (String(CFG.emailProvider||'resend')!=='resend') throw new Error('当前邮件服务商暂不支持');
  if (!CFG.emailApiKey || !CFG.emailFrom) throw new Error('邮件服务尚未配置');
  if (!validEmail(to)) throw new Error('收件邮箱地址无效');
  const r=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+String(CFG.emailApiKey),'Content-Type':'application/json'},body:JSON.stringify({from:String(CFG.emailFrom),to:[to],subject:String(subject).slice(0,160),text:String(text).slice(0,4000)}),signal:AbortSignal.timeout(10000)});
  if(!r.ok){ let msg='邮件发送失败'; try{const j=await r.json();msg=j.message||j.error||msg;}catch(e){} throw new Error(msg); }
  return true;
}
async function sendEmailOtp(email, code, purpose){
  const subjects={register:'云枢网盘注册验证码',login:'云枢网盘登录验证码',reset:'云枢网盘密码重置验证码',email_change_old:'云枢网盘原邮箱确认验证码',email_change_new:'云枢网盘新邮箱验证验证码'};
  const labels={register:'注册',login:'登录',reset:'密码重置',email_change_old:'原邮箱确认',email_change_new:'新邮箱验证'};
  const label=labels[purpose]||'身份验证';
  return sendEmailMessage(email,subjects[purpose]||'云枢网盘安全验证码',`你的云枢网盘${label}验证码为：${code}\n\n验证码 10 分钟内有效，最多可尝试 5 次。请勿向他人透露；若非本人操作，请忽略此邮件。`);
}
async function sendSecurityNotice(email,subject,text){
  if(!CFG.emailApiKey||!CFG.emailFrom||!validEmail(email))return false;
  return sendEmailMessage(email,subject,text);
}
function authDeviceLabel(ua){
  const x=String(ua||'').slice(0,240), platform=/Android/i.test(x)?'Android':/(iPhone|iPad|iPod)/i.test(x)?'iOS':/Windows/i.test(x)?'Windows':/(Macintosh|Mac OS)/i.test(x)?'macOS':/Linux/i.test(x)?'Linux':'未知设备';
  const browser=/Edg\//i.test(x)?'Edge':/Firefox\//i.test(x)?'Firefox':/(Chrome|CriOS)\//i.test(x)?'Chrome':/(Safari|Version)\//i.test(x)?'Safari':'浏览器';
  return platform+' · '+browser;
}
function createAccountSession(req,principal,account,requestedDeviceId,options={}){
  const sid=newSid(), now=Date.now(), ip=req.socket.remoteAddress||'?', ua=String(req.headers['user-agent']||'').slice(0,240);
  const supplied=String(requestedDeviceId||'').trim();
  const deviceId=/^[a-zA-Z0-9_-]{16,100}$/.test(supplied)?supplied:crypto.randomBytes(18).toString('base64url');
  const fingerprint=crypto.createHmac('sha256',AUTH_SECRET).update(deviceId+'\n'+ua).digest('hex');
  const label=authDeviceLabel(ua);
  let newDevice=false;
  if(account){
    if(!Array.isArray(account.securityDevices))account.securityDevices=[];
    const known=account.securityDevices.find(d=>d.fingerprint===fingerprint);
    newDevice=!known;
    if(known){known.lastSeen=new Date(now).toISOString();known.label=label;known.deviceId=deviceId;}
    else account.securityDevices.push({fingerprint,deviceId,label,firstSeen:new Date(now).toISOString(),lastSeen:new Date(now).toISOString()});
    account.securityDevices.sort((a,b)=>Date.parse(b.lastSeen||0)-Date.parse(a.lastSeen||0));
    if(account.securityDevices.length>25)account.securityDevices=account.securityDevices.slice(0,25);
  }
  const sessionId=crypto.randomBytes(12).toString('base64url');
  const sidKey=sessionStateKey(sid);
  authStateTransaction(state=>{
    for(const [key,record] of Object.entries(state.sessions))if(!Number.isFinite(Number(record.expiresAt))||now>=Number(record.expiresAt)||now-Number(record.created)>SESSION_TTL)delete state.sessions[key];
    const existing=Object.entries(state.sessions).filter(([,record])=>record.userId===principal.id).sort((a,b)=>Number(a[1].seen||a[1].created)-Number(b[1].seen||b[1].created));
    while(existing.length>=MAX_SESSIONS_PER_ACCOUNT){const [oldest]=existing.shift();delete state.sessions[oldest];}
    state.sessions[sidKey]={userId:principal.id,role:principal.role,created:now,seen:now,expiresAt:now+SESSION_TTL,sessionId,deviceLabel:label,ip,userAgent:ua};return true;
  });
  if(account&&newDevice&&options.notify!==false){
    auditRecord({actor:principal.user,method:'NEW_DEVICE',path:'/auth/devices',status:200,ip,device:label});
    const notice=`你的云枢网盘账户刚刚在新设备登录。\n时间：${new Date(now).toISOString()}\n设备：${label}\n来源 IP：${ip}\n\n若不是本人操作，请立即在安全中心撤销其他设备会话并重置密码。`;
    sendSecurityNotice(account.email,'云枢网盘：检测到新设备登录',notice).catch(e=>auditRecord({actor:principal.user,method:'SECURITY_NOTICE_FAILED',path:'/auth/notice',status:502,reason:String(e.message||e).slice(0,160)}));
  }
  return {sid,sessionId,deviceId,label,newDevice};
}
function authCsrfAllowed(req){
  const host=String(req.headers.host||'').toLowerCase();
  const origin=String(req.headers.origin||'');
  const referer=String(req.headers.referer||'');
  try{
    if(origin&&origin!=='null')return new URL(origin).host.toLowerCase()===host;
    if(referer)return new URL(referer).host.toLowerCase()===host;
  }catch(e){return false;}
  return String(req.headers['sec-fetch-site']||'').toLowerCase()==='same-origin';
}
function currentMemberSession(req,u){
  const s=sessionOf(req,u);
  if(!s||!s.userId||s.userId==='admin')return null;
  const account=db.users[s.userId];
  if(!account||account.enabled===false)return null;
  return {session:s,account};
}
function publicDeviceSession(s,currentSidKey){
  return {id:s.sessionId||'',label:s.deviceLabel||'未知设备',ip:s.ip||'未知',userAgent:String(s.userAgent||'').slice(0,180),created:s.created,seen:s.seen,expiresAt:s.expiresAt,current:s.sidKey===currentSidKey};
}
async function sendRegistrationCode(email, code){ return sendEmailOtp(email,code,'register'); }
async function issueAuthFlowCode(purpose,email,ip){
  const reservation=authChallengeStart(purpose,email,ip,{perEmail:4,perIp:8});
  if(reservation.error)throw Object.assign(new Error(reservation.error),{status:reservation.status});
  try{ await sendEmailOtp(email,reservation.code,purpose); authChallengeActivate(reservation.key,reservation.digest); }
  catch(e){authChallengeRemove(reservation.key,reservation.digest);throw e;}
}
function consumeAuthFlowCode(purpose,email,code){return consumeDurableOtp(purpose,email,code);}
/* E34：验证码、限流和会话统一清理；状态由同机进程共享。 */
setInterval(() => {
  const now = Date.now();
  try{authStateTransaction(state=>{
    for(const [key,c] of Object.entries(state.challenges))if(now>c.expiresAt)delete state.challenges[key];
    for(const [key,list] of Object.entries(state.limits)){const kept=(list||[]).filter(t=>now-t<60*60*1000);if(kept.length)state.limits[key]=kept;else delete state.limits[key];}
    for(const [key,record] of Object.entries(state.sessions))if(!Number.isFinite(Number(record.expiresAt))||now>=Number(record.expiresAt)||now-Number(record.created)>SESSION_TTL)delete state.sessions[key];
  });}catch(e){console.warn('! 认证状态清理失败：'+e.message);}
}, 10 * 60 * 1000).unref();
/* ── 一次性迁移：旧版把缩略图 base64 存在记录里 → 拆到 blobs/<id>.thumb ── */
try{
  let migrated = false;
  const mSafe = s => String(s).replace(/[^\w.-]/g, '_');     // safe() 尚未初始化，本地实现
  for (const it of Object.values(db.items)){
    if (it._rev == null) it._rev = db.rev;
    const td = it.thumbData;
    if (typeof td === 'string' && td.startsWith('data:image')){
      const b64 = td.slice(td.indexOf(',') + 1);
      try{ fs.writeFileSync(path.join(BLOBS, mSafe(it.id) + '.thumb'), Buffer.from(b64, 'base64')); }catch (e) {}
      delete it.thumbData;
      it.hasThumb = true;
      migrated = true;
    }else if (it.thumbData !== undefined){
      delete it.thumbData;
      migrated = true;
    }
  }
  if (migrated){
    console.log('· 已把内嵌缩略图迁移到独立存储');
    try{ atomicWriteFileSync(DBF,JSON.stringify(db),0o600); dbDiskSignature=dbFileSignature(); }catch (e) {}   // 同步落盘，避免异常退出丢迁移
  }
}catch (e) { console.warn('! 缩略图迁移失败：' + e.message); }
function fsyncDirectorySync(dir){
  let fd; try{ fd=fs.openSync(dir, 'r'); fs.fsyncSync(fd); }catch(e){ /* Some filesystems do not support directory fsync. */ }
  finally{ if(fd!==undefined)try{fs.closeSync(fd);}catch(e){} }
}
function atomicWriteFileSync(target, data, mode=0o600){
  const temp = `${target}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  let fd;
  try{
    fd=fs.openSync(temp,'wx',mode);
    fs.writeFileSync(fd,data);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd=undefined;
    fs.renameSync(temp,target);
    fsyncDirectorySync(path.dirname(target));
  }catch(e){
    if(fd!==undefined)try{fs.closeSync(fd);}catch(e2){}
    try{fs.unlinkSync(temp);}catch(e2){}
    throw e;
  }
}
const dbTransactionContext = new AsyncLocalStorage();
let databaseRecoveryRequired=false;
function pidIsAlive(pid){
  if(!Number.isInteger(Number(pid)) || Number(pid)<=0) return false;
  try{ process.kill(Number(pid),0); return true; }catch(e){ return e.code==='EPERM'; }
}
async function acquireDbWriteLock(timeoutMs=30000){
  const started=Date.now(), nonce=crypto.randomBytes(16).toString('hex'), host=os.hostname();
  while(Date.now()-started<timeoutMs){
    let fd;
    try{
      fd=fs.openSync(DB_LOCK_FILE,'wx',0o600);
      const payload=JSON.stringify({pid:process.pid,host,nonce,created:Date.now()});
      fs.writeFileSync(fd,payload); fs.fsyncSync(fd); fs.closeSync(fd); fd=undefined;
      let released=false;
      return ()=>{
        if(released)return; released=true;
        try{const current=JSON.parse(fs.readFileSync(DB_LOCK_FILE,'utf8'));if(current.nonce===nonce&&current.pid===process.pid&&current.host===host)fs.unlinkSync(DB_LOCK_FILE);}catch(e){}
      };
    }catch(e){
      if(fd!==undefined)try{fs.closeSync(fd);}catch(e2){}
      if(e.code!=='EEXIST') throw e;
      // Only reclaim a demonstrably dead owner on this host. Never guess about a remote host lock.
      try{
        const record=JSON.parse(fs.readFileSync(DB_LOCK_FILE,'utf8'));
        if(record.host===host && !pidIsAlive(record.pid)){
          const st=fs.statSync(DB_LOCK_FILE);
          if(Date.now()-st.mtimeMs>250){ try{fs.unlinkSync(DB_LOCK_FILE);}catch(e2){}; continue; }
        }
      }catch(e2){
        try{const st=fs.statSync(DB_LOCK_FILE);if(Date.now()-st.mtimeMs>10*60*1000)fs.unlinkSync(DB_LOCK_FILE);}catch(e3){}
      }
      await new Promise(resolve=>setTimeout(resolve,12+Math.floor(Math.random()*12)));
    }
  }
  throw Object.assign(new Error('共享数据目录正被其他写入占用，请稍后重试'),{code:'DB_LOCK_TIMEOUT'});
}
function refreshDbFromDisk(force=false){
  const sig=dbFileSignature();
  if(!force && sig===dbDiskSignature)return false;
  if(sig==='missing' && dbDiskSignature!=='missing') throw new Error('数据库文件意外消失；拒绝以空库覆盖现有数据');
  db=readDatabaseFromDisk();
  dbDiskSignature=dbFileSignature();
  return true;
}
async function withDbWriteLock(fn){
  const inherited=dbTransactionContext.getStore();
  if(inherited && inherited.locked)return await fn();
  const release=await acquireDbWriteLock();
  try{
    refreshDbFromDisk(true);
    return await dbTransactionContext.run({locked:true},fn);
  }finally{release();}
}
const save = () => {
  if(!dbTransactionContext.getStore()?.locked && process.env.NODE_ENV !== 'test-startup'){
    // Startup migrations are the only deliberate exception; request/background writes must hold the shared lock.
    if(serverStarted) throw new Error('database write attempted without shared transaction lock');
  }
  atomicWriteFileSync(DBF,JSON.stringify(db),0o600);
  dbDiskSignature=dbFileSignature();
};
let serverStarted=false;
if (ownershipMigrationDirty) { try { save(); } catch (e) { console.warn('! E24 ownership migration not yet persisted: ' + String(e.message || e)); } }
const startupSpaceAudit=auditSpaceInvariants();
if(!startupSpaceAudit.ok) console.warn('! E42 空间完整性告警：'+JSON.stringify(startupSpaceAudit));
releaseStartupDbLock();
/* 合并写入：高频小改动（缩略图、修订号）用短延迟合并，避免同步落盘风暴 */
let saveTimer = null;
const saveSoon = () => {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; try{ save(); }catch (e) { console.warn('! 落盘失败：' + e.message); } }, 150);
  if (saveTimer.unref) saveTimer.unref();
};
const items = () => db.items;
const shares = () => db.shares;
const ownerOf = principal => String((principal && principal.id) || 'admin');
const itemOwnedBy = (it, ownerId) => !!it && String(it.ownerId || 'admin') === String(ownerId || 'admin');
const ownerItems = ownerId => Object.values(db.items).filter(it => itemOwnedBy(it, ownerId));
/* E42：存储不变量审计。只返回聚合计数，不暴露成员文件名或内容。 */
function auditSpaceInvariants(){
  const known=new Set(['admin','public',String(CFG.publicOwner||'public'),...Object.keys(db.users||{})]);
  let missingOwner=0,unknownOwner=0,orphanParent=0,crossOwnerParent=0,missingShareOwner=0,crossOwnerShare=0,bareHash=0,invalidHash=0;
  for(const it of Object.values(db.items||{})){
    const owner=String(it && it.ownerId || 'admin');
    if(!it || !it.ownerId) missingOwner++;
    if(!known.has(owner)) unknownOwner++;
    const parent=it && it.parent;
    if(parent && parent!=='root'){
      const p0=db.items[parent];
      if(!p0) orphanParent++;
      else if(String(p0.ownerId||'admin')!==owner) crossOwnerParent++;
    }
  }
  for(const sh of Object.values(db.shares||{})){
    const owner=String(sh && sh.ownerId || 'admin');
    if(!sh || !sh.ownerId) missingShareOwner++;
    if(!known.has(owner)) crossOwnerShare++;
    const target=sh && db.items[sh.id];
    if(target && String(target.ownerId||'admin')!==owner) crossOwnerShare++;
  }
  for(const key of Object.keys(db.hashIndex||{})){
    if(!String(key).includes(':')){ bareHash++; continue; }
    const [owner,sha]=String(key).split(':');
    if(!known.has(owner)||!/^[a-f0-9]{64}$/i.test(sha||'')) invalidHash++;
  }
  const issues=missingOwner+unknownOwner+orphanParent+crossOwnerParent+missingShareOwner+crossOwnerShare+bareHash+invalidHash;
  return {
    ok:issues===0, checkedAt:new Date().toISOString(), issues,
    counts:{items:Object.keys(db.items||{}).length,shares:Object.keys(db.shares||{}).length,hashKeys:Object.keys(db.hashIndex||{}).length},
    missingOwner,unknownOwner,orphanParent,crossOwnerParent,missingShareOwner,crossOwnerShare,bareHash,invalidHash,
  };
}
const currentRevision = ownerId => {
  const scope=String(ownerId || 'admin');
  let max=Number(db.spaceRev && db.spaceRev[scope]) || 0;
  for (const it of Object.values(db.items)) if(itemOwnedBy(it,scope)) max=Math.max(max,Number(it._rev)||0);
  for (const [id,r] of Object.entries(db.tomb || {})) if(String(db.tombOwners[id] || 'admin')===scope) max=Math.max(max,Number(r)||0);
  return max;
};
const bumpRevision = ownerId => {
  const scope=String(ownerId || 'admin');
  const next=currentRevision(scope)+1;
  db.rev=(Number(db.rev)||0)+1;
  if(!db.spaceRev || typeof db.spaceRev!=='object') db.spaceRev={};
  db.spaceRev[scope]=next;
  return next;
};
const folderOf = (id, ownerId='admin') => Object.values(db.items).filter(x => x.parent === id && !x.trashed && itemOwnedBy(x, ownerId));

const versionBytes = it => Array.isArray(it.versions) ? it.versions.reduce((n, v) => n + (Number(v && v.size) || 0), 0) : 0;
const used = (skip, ownerId='admin') => Object.values(db.items).reduce((s, x) => s + (itemOwnedBy(x, ownerId) && x.id !== skip ? (x.size || 0) + versionBytes(x) : 0), 0);
const hashKey = (ownerId, sha) => String(ownerId || 'admin') + ':' + String(sha || '').toLowerCase();
const hashLookup = (ownerId, sha) => db.hashIndex[hashKey(ownerId, sha)];
const quotaFor = ownerId => {
  if (PUBLIC_MODE && String(ownerId || '') === PUBLIC_OWNER) return QUOTA;
  const member = !!(ownerId && ownerId !== 'admin'); const a = member ? db.users[ownerId] : null;
  const q = Number(a && a.quotaBytes); return Number.isFinite(q) && q > 0 ? q : (member ? 2*1024**3 : QUOTA);
};
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
/* 对外条目：剔除内部字段，按磁盘实时计算缩略图标志 */
const itemEtag = it => `"${String(it.id)}-${String(it._rev || 0)}"`;
const pub = it => {
  const r = { ...it };
  r.revision = Number(it._rev || 0);
  r.etag = itemEtag(it);
  delete r._rev;
  delete r.thumbData;
  delete r.versions; // 历史清单按需通过 /files/:id/versions 获取，避免污染常规同步载荷
  delete r.davProps; // WebDAV dead properties 仅通过 PROPFIND 暴露
  if (r.kind !== 'folder') r.hasThumb = fs.existsSync(path.join(BLOBS, safe(it.id) + '.thumb'));
  return r;
};
const fails = new Map();                                   // ip → 近 60 秒内的失败时间戳
const shareFails = new Map();                              // 分享 slug → 近 10 分钟提取码失败时间戳
/* 失败表防内存膨胀：定时清除已过窗口的键 */
setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of fails){
    const kept = list.filter(t => now - t < 60000);
    if (kept.length) fails.set(ip, kept); else fails.delete(ip);
  }
  for (const [slug, list] of shareFails){
    const kept = list.filter(t => now - t < 600000);
    if (kept.length) shareFails.set(slug, kept); else shareFails.delete(slug);
  }
}, 5 * 60 * 1000).unref();
const safe = s => String(s).replace(/[^\w.-]/g, '_');                    // 文件系统 id 净化
const validId = s => typeof s === 'string' && s.length >= 1 && s.length <= 128 && /^[A-Za-z0-9_-]+$/.test(s) && !['__proto__','prototype','constructor','toString','toLocaleString','valueOf','hasOwnProperty','isPrototypeOf','propertyIsEnumerable','__defineGetter__','__defineSetter__','__lookupGetter__','__lookupSetter__'].includes(s);
const validShareSlug = s => typeof s === 'string' && /^[A-Za-z0-9_-]{4,32}$/.test(s);
const validName = s => typeof s === 'string' && s.trim().length > 0 && [...s].length <= 255 && !/[\x00-\x1f\x7f\\/]/.test(s) && s !== '.' && s !== '..';
function parentIsValid(parent, ownerId='admin'){ return parent === 'root' || (!!db.items[parent] && itemOwnedBy(db.items[parent], ownerId) && db.items[parent].kind === 'folder' && !db.items[parent].trashed); }
function isWithin(nodeId, ancestorId){
  let cur = db.items[nodeId], seen = new Set();
  while (cur && cur.parent && cur.parent !== 'root' && !seen.has(cur.id)){
    if (cur.parent === ancestorId) return true;
    seen.add(cur.id); cur = db.items[cur.parent];
  }
  return false;
}
const zipName = s => String(s).replace(/[\x00-\x1f\\/:*?"<>|]/g, '_').replace(/\.\./g, '_') || 'file';   // ZIP 内显示名：保留中文，只去掉路径/控制字符
const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(obj === undefined ? '' : JSON.stringify(obj));
};
const body = (req, max = 2 * 1024 * 1024) => new Promise((ok, no) => {
  const c = []; let n = 0;
  req.on('data', d => { n += d.length; if (n > max){ no(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); } else c.push(d); });
  req.on('end', () => ok(Buffer.concat(c)));
  req.on('error', no);
});

const MIME = {
  '.html':'text/html; charset=utf-8', '.htm':'text/html; charset=utf-8', '.css':'text/css', '.js':'text/javascript',
  '.json':'application/json', '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.gif':'image/gif',
  '.webp':'image/webp', '.svg':'image/svg+xml', '.ico':'image/x-icon', '.pdf':'application/pdf',
  '.mp4':'video/mp4', '.webm':'video/webm', '.mov':'video/quicktime', '.m4a':'audio/mp4', '.mp3':'audio/mpeg',
  '.wav':'audio/wav', '.ogg':'audio/ogg', '.txt':'text/plain; charset=utf-8', '.md':'text/plain; charset=utf-8',
  '.zip':'application/zip', '.csv':'text/csv; charset=utf-8', '.woff2':'font/woff2',
};
const mimeOf = f => MIME[path.extname(String(f)).toLowerCase()] || 'application/octet-stream';

/* ── ZIP 打包（store + 数据描述符，单遍流式，零依赖） ── */
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++){ let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
const crc32 = (buf, prev = 0) => {
  let c = ~prev >>> 0;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return ~c >>> 0;
};
const dosTime = d => ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() / 2)) & 0xFFFF;
const dosDate = d => (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF;

function zipLocalHeader(name, isDir, mtime){
  const n = Buffer.from((isDir ? name + '/' : name), 'utf8');
  const b = Buffer.alloc(30 + n.length);
  b.writeUInt32LE(0x04034b50, 0);
  b.writeUInt16LE(20, 4);            // version needed
  b.writeUInt16LE(0x0808, 6);        // flags：UTF-8 文件名 + 数据描述符
  b.writeUInt16LE(0, 8);            // method：store
  b.writeUInt16LE(dosTime(mtime), 10);
  b.writeUInt16LE(dosDate(mtime), 12);
  b.writeUInt32LE(0, 14);           // crc（数据描述符给出）
  b.writeUInt32LE(0, 18);           // comp size
  b.writeUInt32LE(0, 22);           // uncomp size
  b.writeUInt16LE(n.length, 26);
  b.writeUInt16LE(0, 28);
  n.copy(b, 30);
  return b;
}
function zipDataDesc(crc, size){
  const b = Buffer.alloc(16);
  b.writeUInt32LE(0x08074b50, 0);
  b.writeUInt32LE(crc, 4);
  b.writeUInt32LE(size, 8);
  b.writeUInt32LE(size, 12);
  return b;
}
function zipCentral(e){
  const n = Buffer.from(e.name, 'utf8');
  const b = Buffer.alloc(46 + n.length);
  b.writeUInt32LE(0x02014b50, 0);
  b.writeUInt16LE(20, 4);            // version made by
  b.writeUInt16LE(20, 6);            // version needed
  b.writeUInt16LE(e.flags == null ? 0x0808 : e.flags, 8);   // flags
  b.writeUInt16LE(0, 10);            // method
  b.writeUInt16LE(e.time, 12);
  b.writeUInt16LE(e.date, 14);
  b.writeUInt32LE(e.crc, 16);
  b.writeUInt32LE(e.size, 20);
  b.writeUInt32LE(e.size, 24);
  b.writeUInt16LE(n.length, 28);
  b.writeUInt16LE(0, 30);            // extra len
  b.writeUInt16LE(0, 32);            // comment len
  b.writeUInt16LE(0, 34);            // disk start
  b.writeUInt16LE(0, 36);            // internal attrs
  b.writeUInt32LE(e.isDir ? 0x10 : 0, 38);   // external attrs
  b.writeUInt32LE(e.offset, 42);     // local header offset
  n.copy(b, 46);
  return b;
}
function zipEnd(cdCount, cdSize, cdOffset){
  const b = Buffer.alloc(22);
  b.writeUInt32LE(0x06054b50, 0);
  b.writeUInt16LE(0, 4); b.writeUInt16LE(0, 6);
  b.writeUInt16LE(cdCount, 8); b.writeUInt16LE(cdCount, 10);
  b.writeUInt32LE(cdSize, 12); b.writeUInt32LE(cdOffset, 16);
  b.writeUInt16LE(0, 20);
  return b;
}
async function crcFile(abs){
  let crc = 0, size = 0;
  for await (const chunk of fs.createReadStream(abs)){ crc = crc32(chunk, crc); size += chunk.length; }
  return { crc: crc >>> 0, size };
}
/* entries: [{ name:'相对路径', abs:'磁盘路径', size, isDir, mtime }] → 写入 ws
   opts.plain：本地头写入真实大小、不写数据描述符（供导入解析器消费） */
async function zipWrite(ws, entries, opts = {}){
  const waitDrain = () => new Promise(ok => {
    if (ws.destroyed || ws.writableEnded) return ok();
    ws.once('drain', ok);
    ws.once('close', ok);
    ws.once('error', ok);
  });
  const out = async buf => { if (!ws.write(buf)) await waitDrain(); };
  const central = [];
  let offset = 0;
  for (const e of entries){
    const mtime = e.mtime || new Date();
    const name = e.isDir ? e.name.replace(/\/+$/, '') : e.name;
    if (!e.isDir && opts.plain){
      const { crc, size } = await crcFile(e.abs);
      const head = zipLocalHeader(name, false, mtime);
      head.writeUInt16LE(0x0800, 6);                 // 去掉数据描述符标志（导入解析需要本地头含真实大小）
      head.writeUInt32LE(crc, 14); head.writeUInt32LE(size, 18); head.writeUInt32LE(size, 22);
      central.push({ name, isDir: false, time: dosTime(mtime), date: dosDate(mtime), crc, size, offset, flags: 0x0800 });
      await out(head);
      offset += head.length;
      const rs = fs.createReadStream(e.abs);
      for await (const chunk of rs){ if (!ws.write(chunk)) await waitDrain(); }
      offset += size;
      continue;
    }
    const head = zipLocalHeader(name, e.isDir, mtime);
    central.push({ name: e.isDir ? name + '/' : name, isDir: e.isDir, time: dosTime(mtime), date: dosDate(mtime), crc: 0, size: 0, offset });
    await out(head);
    offset += head.length;
    if (!e.isDir){
      let crc = 0, size = 0;
      const rs = fs.createReadStream(e.abs);
      for await (const chunk of rs){
        crc = crc32(chunk, crc); size += chunk.length;
        if (!ws.write(chunk)) await waitDrain();
      }
      const desc = zipDataDesc(crc >>> 0, size);
      await out(desc);
      offset += size + desc.length;
      const ce = central[central.length - 1];
      ce.crc = crc >>> 0; ce.size = size;
    }
  }
  const cdStart = offset;
  for (const e of central){ const b = zipCentral(e); await out(b); offset += b.length; }
  await out(zipEnd(central.length, offset - cdStart, cdStart));
  if (!ws.writableEnded) ws.end();
}
/* 收集文件夹子树 → zip 条目（浅路径，规避路径穿越） */
function collectTree(rootId, prefix, outList, budget, ownerId='admin'){
  const walk = (pid, dir) => {
    for (const it of Object.values(db.items)){
      if (it.parent !== pid || it.trashed || !itemOwnedBy(it, ownerId)) continue;
      const name = dir + zipName(it.name);
      if (it.kind === 'folder'){
        outList.push({ name, isDir: true, mtime: new Date(it.modified || Date.now()) });
        walk(it.id, name + '/');
      }else{
        const abs = path.join(BLOBS, safe(it.id));
        if (!fs.existsSync(abs)) continue;
        const st = fs.statSync(abs);
        budget.total += st.size;
        outList.push({ name, abs, size: st.size, isDir: false, mtime: st.mtime });
      }
    }
  };
  walk(rootId, prefix);
  return budget;
}

/* ── 分享 ─────────────────────────────────────────────── */
const newSlug = () => { let slug=''; do{ slug=crypto.randomBytes(5).toString('hex'); }while(db.shares[slug]); return slug; };
function shareItems(slug){
  const sh = shares()[slug];
  if (!sh) return [];
  const ownerId = String(sh.ownerId || 'admin');
  const out = new Map();
  const addDesc = id => {
    const it = items()[id];
    if (!it || it.trashed || !itemOwnedBy(it, ownerId)) return;
    out.set(id, it);
    if (it.kind === 'folder') for (const c of Object.values(db.items)) if (c.parent === id && itemOwnedBy(c, ownerId)) addDesc(c.id);
  };
  (sh.ids || []).forEach(addDesc);
  return [...out.values()];
}
function sharePath(it, ownerId='admin'){
  const parts = [];
  let cur = it, guard = 0;
  while (cur && cur.parent && cur.parent !== 'root' && guard++ < 40){
    cur = items()[cur.parent];
    if (cur && !itemOwnedBy(cur, ownerId)) break;
    if (cur) parts.unshift(cur.name);
  }
  return parts.join('/');
}
function shareValid(sh){
  if (!sh) return null;
  if (sh.expires && Date.now() > new Date(sh.expires).getTime()) return null;
  return sh;
}
function shareAuth(u, sh){
  if (!sh.code) return true;
  return same(String(u.searchParams.get('code') || ''), String(sh.code));
}

/* ── WebDAV（挂载为本地磁盘 / rclone 同步） ── */
const davLocks = new Map();                       // 路径 → { token, expires, depth }
const uploads = new Map();                        // uploadId → resumable upload metadata
/* E42：上传配额预留。仅统计 10 分钟内仍有进展的 manifest，避免过期会话长期占额。 */
function reservedBytesFor(ownerId, excludeId=''){
  const scope=String(ownerId || 'admin');
  let total=0;
  try{
    for (const n of fs.readdirSync(TMP)){
      if (!n.endsWith('.upload.json')) continue;
      const id=n.slice(0,-'.upload.json'.length);
      if (id===excludeId || !validId(id)) continue;
      let meta; try{ meta=JSON.parse(fs.readFileSync(path.join(TMP,n),'utf8')); }catch(e){ continue; }
      if (!meta || String(meta.ownerId || 'admin')!==scope) continue;
      const touched=Number(meta.touched || meta.created || 0);
      if (!touched || Date.now()-touched > 10*60*1000) continue;
      const reserved=Number(meta.reservedBytes);
      if (Number.isFinite(reserved) && reserved>0) total+=reserved;
      else if (Number.isFinite(Number(meta.size)) && Number(meta.size)>0) total+=Number(meta.size);
    }
  }catch(e){}
  return total;
}
function persistDavLocks(){
  const rows = [...davLocks].filter(([key, lock]) => (key.startsWith('/') || key.includes('|/')) && lock && /^opaquelocktoken:[a-f0-9]{32}$/i.test(lock.token) && Number(lock.expires) > Date.now())
    .map(([key, lock]) => [key, { token:lock.token, expires:Number(lock.expires), depth:lock.depth === '0' ? '0' : 'infinity' }]);
  try{ atomicWriteFileSync(DAV_LOCKS_FILE,JSON.stringify(rows),0o600); }
  catch(e){ console.warn('! WebDAV 锁状态落盘失败：' + String(e.message || e)); }
}
function refreshDavLocksFromDisk(){
  let saved=[];
  try{ saved=JSON.parse(fs.readFileSync(DAV_LOCKS_FILE,'utf8')); }
  catch(e){ if(e.code!=='ENOENT')throw new Error('WebDAV 锁状态文件损坏，拒绝按无锁状态继续：'+String(e.message||e)); }
  if(!Array.isArray(saved))throw new Error('WebDAV 锁状态结构无效');
  const next=new Map();
  for(const row of saved){
    if(!Array.isArray(row)||row.length!==2)continue;
    const [key,lock]=row;
    if(typeof key==='string'&&(key.startsWith('/')||key.includes('|/'))&&!key.includes('\0')&&lock&&
      /^opaquelocktoken:[a-f0-9]{32}$/i.test(String(lock.token||''))&&Number(lock.expires)>Date.now()){
      const scopedKey=key.includes('|/')?key:'admin|'+key;
      next.set(scopedKey,{token:String(lock.token),expires:Number(lock.expires),depth:lock.depth==='0'?'0':'infinity'});
    }
  }
  davLocks.clear(); for(const [k,v] of next)davLocks.set(k,v);
}
try{ refreshDavLocksFromDisk(); persistDavLocks(); }
catch(e){ console.warn('! WebDAV 锁状态读取失败：'+String(e.message||e)); }
function davRequestTokens(req){
  const tokens = [];
  const lockToken = String(req.headers['lock-token'] || '').replace(/[<>]/g, '').trim();
  if (lockToken) tokens.push(lockToken); // Lock-Token 头始终作用于当前 Request-URI
  const raw = String(req.headers['if'] || '');
  let currentPath = '';
  const normalizePath = value => {
    try{
      const pathname = new URL(value, 'http://' + String(req.headers.host || 'localhost')).pathname;
      return pathname.split('/').map(part=>{ try{return decodeURIComponent(part);}catch(e){return part;} }).join('/').replace(/\/+$/,'') || '/';
    }catch(e){ return ''; }
  };
  try{ currentPath = normalizePath(new URL(req.url, 'http://x').pathname); }catch(e){}
  // Tagged If lists only authorize the resource named by their URI tag. An untagged
  // list applies to this Request-URI. This prevents reusing a lock token from a
  // different locked folder/resource to bypass an inherited lock.
  const tagged = /<([^>]+)>\s*((?:\([^)]*\)\s*)+)/g;
  let rest = raw.replace(tagged, (full, href, lists) => {
    if (normalizePath(href) === currentPath) tokens.push(...[...lists.matchAll(/<([^>]+)>/g)].map(m=>m[1]));
    return ' ';
  });
  tokens.push(...[...rest.matchAll(/<([^>]+)>/g)].map(m=>m[1]));
  return [...new Set(tokens)];
}
function davLockViolation(segs, req, ownerId='admin'){
  const target = String(ownerId) + '|/' + segs.join('/');
  const tokens = davRequestTokens(req);
  const now = Date.now();
  let changed = false;
  for (const [key, lock] of davLocks){
    if (lock.expires <= now){ davLocks.delete(key); changed = true; continue; }
    const exact = target === key;
    const inherited = lock.depth === 'infinity' && (target === key || target.startsWith(key.endsWith('|/') ? key : key + '/'));
    if ((exact || inherited) && !tokens.includes(lock.token)){ if (changed) persistDavLocks(); return true; }
  }
  if (changed) persistDavLocks();
  return false;
}
function davClearLocks(pathKey, ownerId='admin'){
  pathKey = String(ownerId) + '|' + pathKey;
  const prefix = pathKey.endsWith('/') ? pathKey : pathKey + '/';
  let changed = false;
  for (const key of davLocks.keys()) if (key === pathKey || key.startsWith(prefix)){ davLocks.delete(key); changed = true; }
  if (changed) persistDavLocks();
}
function davMoveLocks(sourceKey, destinationKey, ownerId='admin'){
  sourceKey = String(ownerId) + '|' + sourceKey; destinationKey = String(ownerId) + '|' + destinationKey;
  const prefix = sourceKey.endsWith('/') ? sourceKey : sourceKey + '/';
  const moves = [];
  for (const [key, lock] of davLocks){
    if (key === sourceKey || key.startsWith(prefix)) moves.push([key, destinationKey + key.slice(sourceKey.length), lock]);
  }
  for (const [oldKey] of moves) davLocks.delete(oldKey);
  for (const [, nextKey, lock] of moves) davLocks.set(nextKey, lock);
  if (moves.length) persistDavLocks();
}
setInterval(() => {
  withDbWriteLock(()=>{
    refreshDavLocksFromDisk();
    const now=Date.now();let changed=false;
    for(const [key,lock] of davLocks)if(!lock||Number(lock.expires)<=now){davLocks.delete(key);changed=true;}
    if(changed)persistDavLocks();
  }).catch(e=>console.warn('! WebDAV 锁清理失败：'+String(e.message||e)));
},60*1000).unref();
function davXmlDecode(value){
  const src = String(value || '');
  if (/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-f]+;)/i.test(src)) throw new Error('unsupported XML entity');
  return src.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (all, ent) => {
    const e = ent.toLowerCase();
    if (e === 'amp') return '&'; if (e === 'lt') return '<'; if (e === 'gt') return '>';
    if (e === 'quot') return '"'; if (e === 'apos') return "'";
    const cp = e.startsWith('#x') ? parseInt(e.slice(2),16) : parseInt(e.slice(1),10);
    if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) || (cp < 0x20 && ![0x09,0x0a,0x0d].includes(cp)) || (cp >= 0xfffe && cp <= 0xffff)) throw new Error('invalid XML character reference');
    return String.fromCodePoint(cp);
  });
}
function davParsePropPatch(xml){
  const src = String(xml || '');
  if (!src || src.length > 64 * 1024 || /<!\s*(?:DOCTYPE|ENTITY)/i.test(src) || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(src)) throw new Error('invalid or oversized PROPPATCH XML');
  const root = /<([A-Za-z_][\w.-]*:)?propertyupdate\b([^>]*)>([\s\S]*)<\/\1propertyupdate\s*>/i.exec(src);
  if (!root) throw new Error('invalid propertyupdate document');
  const ns = { xml:'http://www.w3.org/XML/1998/namespace' };
  const addNs = attrs => { for (const m of String(attrs || '').matchAll(/xmlns(?::([\w.-]+))?\s*=\s*(["'])(.*?)\2/gi)) ns[m[1] || ''] = m[3]; };
  for (const m of src.matchAll(/<[^!?][^>]*>/g)) addNs(m[0]);
  const out = [];
  const opRe = /<([A-Za-z_][\w.-]*:)?(set|remove)\b[^>]*>([\s\S]*?)<\/\1\2\s*>/gi;
  let op, last = 0, sawOp = false;
  while ((op = opRe.exec(root[3]))){
    if (root[3].slice(last, op.index).trim()) throw new Error('unexpected XML content');
    last = opRe.lastIndex; sawOp = true;
    const propMatch = /<(?:[A-Za-z_][\w.-]*:)?prop\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?prop\s*>/i.exec(op[3]);
    if (!propMatch) throw new Error('missing DAV:prop');
    const area = propMatch[1];
    const propRe = /<([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)([^<>]*?)\/>|<([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)([^<>]*?)>([\s\S]*?)<\/\3\s*>/g;
    let pm, pos = 0;
    while ((pm = propRe.exec(area))){
      if (area.slice(pos, pm.index).trim()) throw new Error('invalid property element');
      pos = propRe.lastIndex;
      const qname = pm[1] || pm[3], attrs = pm[2] || pm[4] || '', rawValue = pm[5] || '';
      if (rawValue.includes('<') || rawValue.includes('>')) throw new Error('nested dead property values are not supported');
      const parts = qname.split(':');
      const prefix = parts.length > 1 ? parts[0] : '';
      const local = parts.length > 1 ? parts[1] : parts[0];
      if (!/^[A-Za-z_][\w.-]{0,126}$/.test(local)) throw new Error('invalid property name');
      const propNsMap = { ...ns };
      for (const nm of String(attrs).matchAll(/xmlns(?::([\w.-]+))?\s*=\s*(["'])(.*?)\2/gi)) propNsMap[nm[1] || ''] = nm[3];
      if (prefix && !propNsMap[prefix]) throw new Error('unbound property namespace prefix');
      const namespace = prefix ? (propNsMap[prefix] || '') : (propNsMap[''] || '');
      if (!namespace) throw new Error('dead properties must use a declared namespace');
      if (namespace.length > 512) throw new Error('property namespace too long');
      const value = op[2].toLowerCase() === 'remove' ? '' : davXmlDecode(rawValue);
      if (Buffer.byteLength(value,'utf8') > 4096) throw new Error('property value too large');
      out.push({ action:op[2].toLowerCase(), namespace, name:local, value });
      if (out.length > 64) throw new Error('too many properties in PROPPATCH');
    }
    if (area.slice(pos).trim()) throw new Error('invalid property list');
  }
  if (!sawOp || root[3].slice(last).trim()) throw new Error('empty or malformed PROPPATCH');
  return out;
}
function davDeadPropsXml(it){
  const props = Array.isArray(it && it.davProps) ? it.davProps : [];
  return props.map((p, i) => {
    if (!p || !/^[A-Za-z_][\w.-]{0,126}$/.test(p.name || '') || !p.namespace || p.namespace === 'DAV:') return '';
    return `<P${i}:${p.name} xmlns:P${i}="${davX(p.namespace)}">${davX(p.value || '')}</P${i}:${p.name}>`;
  }).join('');
}
function kindOf(name){
  const e = String(name).split('.').pop().toLowerCase();
  if (['pdf'].includes(e)) return 'pdf';
  if (['doc', 'docx', 'rtf', 'md', 'txt'].includes(e)) return e === 'md' || e === 'txt' ? 'code' : 'doc';
  if (['xls', 'xlsx', 'csv', 'numbers'].includes(e)) return 'sheet';
  if (['ppt', 'pptx', 'key'].includes(e)) return 'slide';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'bmp', 'svg'].includes(e)) return 'image';
  if (['mp4', 'mov', 'mkv', 'webm', 'avi'].includes(e)) return 'video';
  if (['mp3', 'm4a', 'wav', 'flac', 'aac', 'ogg'].includes(e)) return 'audio';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(e)) return 'archive';
  if (['fig', 'sketch', 'psd', 'ai', 'xd'].includes(e)) return 'fig';
  if (['js', 'ts', 'jsx', 'tsx', 'css', 'html', 'json', 'xml', 'yml', 'yaml', 'py', 'go', 'rs', 'sh', 'sql', 'vue', 'php', 'rb', 'toml', 'ini', 'log', 'conf', 'c', 'cpp', 'java'].includes(e)) return 'code';
  return 'file';
}
function davAuth(req, u){
  const h = req.headers.authorization || '';
  if (/^Basic /i.test(h)){
    try{
      const raw = Buffer.from(h.slice(6).trim(), 'base64').toString('utf8');
      const ix = raw.indexOf(':'); const user = raw.slice(0, ix); const pass = raw.slice(ix + 1);
      const account = accountByName(user);
      if (account) return account.enabled !== false && (account.role === 'admin' || account.role === 'editor' || account.role === 'viewer') && verifyPassword(pass, account);
      return user.toLowerCase() === ADMIN_USER.toLowerCase() && !!TOKEN && same(pass || '', TOKEN);
    }catch (e){ return false; }
  }
  const bearer = h.replace(/^Bearer /i, '') || u.searchParams.get('token') || '';
  if (bearer && same(bearer, TOKEN)) return true;
  return !!sessionOf(req, u);
}
function davResolve(segs, ownerId='admin'){
  let parent = 'root', item = null;
  for (let i = 0; i < segs.length; i++){
    const dec = segs[i];
    const kids = Object.values(db.items).filter(it => it.parent === parent && !it.trashed && itemOwnedBy(it, ownerId));
    const found = kids.find(it => it.name === dec) || kids.find(it => it.name.toLowerCase() === dec.toLowerCase());
    if (!found) return { parent, item: null, name: dec, partial: i < segs.length - 1 };   // 中间段缺失 → 路径不完整
    item = found;
    parent = found.id;
  }
  // 目标已存在时，parent 必须是它的容器目录，而不是目标自身 ID。
  return { parent: item ? (item.parent || 'root') : parent, item, name: item ? item.name : '', partial: false };
}
const davX = s => String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
function davHref(segs, isDir){
  return '/dav' + (segs.length ? '/' + segs.map(encodeURIComponent).join('/') : '') + (isDir ? '/' : '');
}
function davEtag(it){ return '"' + (it ? it.id : 'root') + '-' + ((it && it._rev) || 0) + '"'; }
function etagHeaderMatches(header, etag, weakOk=false){
  const value = String(header || '').trim();
  if (!value) return false;
  if (value === '*') return true;
  return value.split(',').map(x=>{ const tag=x.trim(); return weakOk ? tag.replace(/^W\//i,'') : tag; }).includes(etag);
}
function davProp(segs, it, isDir){
  const mod = it && it.modified ? new Date(it.modified).toUTCString() : new Date().toUTCString();
  return `<D:response>
    <D:href>${davHref(segs, isDir)}</D:href>
    <D:propstat><D:prop>
      <D:displayname>${davX(it ? it.name : 'DAV')}</D:displayname>
      <D:resourcetype>${isDir ? '<D:collection/>' : ''}</D:resourcetype>
      ${isDir ? '' : `<D:getcontentlength>${(it && it.size) || 0}</D:getcontentlength>`}
      <D:getlastmodified>${mod}</D:getlastmodified>
      <D:getcontenttype>${isDir ? 'httpd/unix-directory' : (it && it.mime) || mimeOf(it ? it.name : '')}</D:getcontenttype>
      <D:getetag>${davEtag(it)}</D:getetag>
      ${davDeadPropsXml(it)}
    </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
  </D:response>`;
}
function davMultistatus(parts){
  return `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">${parts}</D:multistatus>`;
}
function davChildren(parentId, ownerId='admin'){
  return Object.values(db.items).filter(it => it.parent === parentId && !it.trashed && itemOwnedBy(it, ownerId))
    .sort((a, b) => (a.kind === 'folder' ? 0 : 1) - (b.kind === 'folder' ? 0 : 1) || String(a.name).localeCompare(String(b.name)));
}
function deleteTree(id, seen = new Set(), ownerId=null){
  if (seen.has(id)) return;
  seen.add(id);
  const it = db.items[id];
  if (!it) return;
  const scope = String(ownerId || it.ownerId || 'admin');
  if (!itemOwnedBy(it, scope)) return;
  // 删除目录时只递归本空间子项（包括回收站子项），不能触及其他账户。
  for (const kid of Object.values(db.items)) if (kid.parent === id && itemOwnedBy(kid, scope)) deleteTree(kid.id, seen, scope);
  delete db.items[id];
  db.tombOwners[id] = scope;
  db.tomb[id] = bumpRevision(scope);
  for (const [k, v] of Object.entries(db.hashIndex)) if (v === id) delete db.hashIndex[k];
  try{ fs.unlinkSync(path.join(BLOBS, safe(id))); }catch (e) {}
  try{ fs.unlinkSync(path.join(BLOBS, safe(id) + '.thumb')); }catch (e) {}
  try{ fs.unlinkSync(path.join(BLOBS, safe(id) + '.davtmp')); }catch (e) {}
  try{ fs.rmSync(path.join(VERSIONS, safe(id)), { recursive:true, force:true }); }catch (e){}
  uploads.delete(id);
  try{ fs.unlinkSync(path.join(TMP, safe(id) + '.upload.json')); }catch (e) {}
  try{ for (const n of fs.readdirSync(TMP)) if (n.startsWith(safe(id) + '.part.')) fs.unlinkSync(path.join(TMP, n)); }catch (e) {}
}
function davDelTree(id){ deleteTree(id); }
function davNewId(){
  return 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}
async function davHandle(req, res, u, rawSegs){
  let segs;
  try{ segs = rawSegs.map(s => decodeURIComponent(s)); } // 严格解码一次；拒绝畸形百分号编码
  catch(e){ return send(res, 400, { error:'invalid DAV path encoding' }); }
  if (segs.some(x => !validName(x))) return send(res, 400, { error: 'invalid DAV path' });
  const t0 = Date.now(), ip0 = req.socket.remoteAddress || '?';
  const recent = (fails.get(ip0) || []).filter(t => t0 - t < 60000);
  if (recent.length >= 8) return send(res, 429, { error: 'too many attempts' });
  if (!davAuth(req, u)){
    recent.push(t0); fails.set(ip0, recent);
    res.setHeader('WWW-Authenticate', 'Basic realm="yunshu"');
    return send(res, 401, { error: 'unauthorized' });
  }
  const basicAuth = String(req.headers.authorization || '');
  let davAccount = null;
  if (/^Basic /i.test(basicAuth)){
    try{ const raw=Buffer.from(basicAuth.slice(6).trim(),'base64').toString('utf8'); davAccount=accountByName(raw.slice(0,raw.indexOf(':'))); }catch(e){}
  }
  const davSession = sessionOf(req,u);
  const davOwnerId = davAccount ? davAccount.id : (davSession ? (davSession.userId || 'admin') : 'admin');
  const davRole = davAccount ? (davAccount.role || 'viewer') : ((davSession?.role) || 'admin');
  try{ refreshDavLocksFromDisk(); }catch(e){ return send(res,503,{error:String(e.message||e),code:'DAV_LOCK_STATE_UNAVAILABLE'}); }
  const method = req.method.toUpperCase();
  if (['PUT','DELETE','MKCOL','MOVE','COPY','PROPPATCH','LOCK','UNLOCK'].includes(method) && !roleCanWrite(davRole)) return send(res, 403, { error:'read-only account', code:'ROLE_READ_ONLY' });
  const davAuthHeader = String(req.headers.authorization || '');
  const davQueryToken = String(u.searchParams.get('token') || '');
  const davHasExplicitCredential = /^Basic\s/i.test(davAuthHeader) || /^Bearer\s/i.test(davAuthHeader) ||
    (davQueryToken && same(davQueryToken, TOKEN));
  const cookieDavSession = !davHasExplicitCredential ? davSession : null;
  if (cookieDavSession && ['PUT','DELETE','MKCOL','MOVE','COPY','PROPPATCH','LOCK','UNLOCK'].includes(method)){
    if (!authCsrfAllowed(req)) return send(res, 403, { error: 'CSRF: same-origin DAV write required' });
  }
  if (['PUT','DELETE','MKCOL','MOVE','PROPPATCH'].includes(method) && davLockViolation(segs, req, davOwnerId)){
    res.setHeader('Lock-Token', '');
    return send(res, 423, { error: 'resource is locked; a valid Lock-Token is required' });
  }
  const isRoot = segs.length === 0;
  const r = davResolve(segs, davOwnerId);   // segs 已解码
  const currentDavTag = davEtag(r.item || null);
  const ifMatch = String(req.headers['if-match'] || '').trim();
  const ifNoneMatch = String(req.headers['if-none-match'] || '').trim();
  if (ifMatch && (!r.item && !isRoot || !etagHeaderMatches(ifMatch, currentDavTag))) return send(res, 412, { error:'If-Match condition failed' });
  if (ifNoneMatch && (r.item || isRoot) && etagHeaderMatches(ifNoneMatch, currentDavTag, true)) return send(res, 412, { error:'If-None-Match condition failed' });

  if (method === 'OPTIONS'){
    res.writeHead(200, {
      'DAV': '1, 2',
      'MS-Author-Via': 'DAV',
      'Allow': 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND, PROPPATCH, COPY, MOVE, LOCK, UNLOCK',
    });
    return res.end();
  }
  if (method === 'PROPFIND'){
    let parts = '';
    const depth = String(req.headers.depth === undefined ? '1' : req.headers.depth);
    let visited = 0;
    const walk = (segs2, it, isDir, d) => {
      if (++visited > 10000) throw Object.assign(new Error('DAV listing too large'), { code: 413 });
      parts += davProp(segs2, it, isDir);
      if (isDir && d > 0){
        for (const kid of davChildren(it ? it.id : 'root', davOwnerId)){
          walk(segs2.concat(kid.name), kid, kid.kind === 'folder', d - 1);
        }
      }
    };
    const maxDepth = depth === '0' ? 0 : depth === 'infinity' ? 32 : 1;
    try{
      if (isRoot) walk([], null, true, maxDepth);
      else if (!r.item) return send(res, 404, { error: 'not found' });
      else walk(segs, r.item, r.item.kind === 'folder', maxDepth);
    }catch(e){ return send(res, e.code === 413 ? 413 : 500, { error: String(e.message || e) }); }
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', 'DAV': '1, 2' });
    return res.end(davMultistatus(parts));
  }
  if (method === 'GET' || method === 'HEAD'){
    if (isRoot || (r.item && r.item.kind === 'folder')){
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return method === 'HEAD' ? res.end() : res.end('<html><body>云枢 WebDAV</body></html>');
    }
    if (!r.item) return send(res, 404, { error: 'not found' });
    return serveBlob(req, res, r.item.id, false, undefined, davEtag(r.item));
  }
  if (method === 'MKCOL'){
    if (isRoot || r.item) return send(res, 405, { error: 'already exists' });
    if (!validName(r.name)) return send(res, 400, { error: 'invalid collection name' });
    if (r.partial) return send(res, 409, { error: 'parent missing' });
    const parentRaw = db.items[r.parent]; const parent = r.parent === 'root' ? { id:'root' } : (itemOwnedBy(parentRaw, davOwnerId) ? parentRaw : null);
    if (!parent || (parent.id !== 'root' && parent.kind !== 'folder')) return send(res, 409, { error: 'parent missing' });
    const id = davNewId();
    db.items[id] = { id, ownerId:davOwnerId, name: r.name, kind: 'folder', parent: r.parent, modified: new Date().toISOString().slice(0, 16), owner: '我', _rev: bumpRevision(davOwnerId) };
    save();
    return send(res, 201);
  }
  if (method === 'PUT'){
    if (isRoot) return send(res, 405, { error: 'cannot put root' });
    if (!validName(r.name)) return send(res, 400, { error: 'invalid file name' });
    if (r.item && r.item.kind === 'folder') return send(res, 405, { error: 'is a folder' });
    if (r.partial) return send(res, 409, { error: 'parent missing' });
    const parentRaw = db.items[r.parent]; const parent = r.parent === 'root' ? { id:'root' } : (itemOwnedBy(parentRaw, davOwnerId) ? parentRaw : null);
    if (!parent || (parent.id !== 'root' && parent.kind !== 'folder')) return send(res, 409, { error: 'parent missing' });
    const id = r.item ? r.item.id : davNewId();
    const tmp = path.join(BLOBS, safe(id) + '.davtmp');
    let size = 0, tooLarge = false;
    const fd = fs.openSync(tmp, 'w');
    try{
      for await (const chunk of req){
        size += chunk.length;
        if (size > MAX_FILE){ tooLarge = true; continue; }
        let off = 0;
        while (off < chunk.length) off += fs.writeSync(fd, chunk, off, chunk.length - off);
      }
    }catch (e){
      try{ fs.closeSync(fd); }catch(e2){}
      try{ fs.unlinkSync(tmp); }catch (e2){}
      return send(res, 500, { error: String(e.message || e) });
    }
    fs.closeSync(fd);
    if (tooLarge){ try{ fs.unlinkSync(tmp); }catch(e){} return send(res, 413, { error: 'file too large' }); }
    const rec = r.item || { id, ownerId:davOwnerId, kind: kindOf(r.name), owner: '我' };
    const snapshotBytes = VERSION_MAX && rec.hasContent && fs.existsSync(path.join(BLOBS, safe(id))) ? Number(rec.size || 0) : 0;
    if (used(id, davOwnerId) + size + snapshotBytes > quotaFor(davOwnerId)){ try{ fs.unlinkSync(tmp); }catch(e){} return send(res, 413, { error: 'quota exceeded' }); }
    try{ if (snapshotBytes) await snapshotCurrent(id, rec); }
    catch(e){ try{ fs.unlinkSync(tmp); }catch(e2){}; return send(res, 500, { error:'cannot preserve previous version: ' + String(e.message || e) }); }
    fs.renameSync(tmp, path.join(BLOBS, safe(id)));
    db.items[id] = {
      ...rec, id, name: r.name, parent: r.parent, size,
      mime: req.headers['content-type'] && req.headers['content-type'] !== 'application/x-www-form-urlencoded'
        ? String(req.headers['content-type']).split(';')[0] : (rec.mime || mimeOf(r.name)),
      kind: rec.kind || kindOf(r.name),
      hasContent: true, modified: new Date().toISOString().slice(0, 16), _rev: bumpRevision(davOwnerId),
    };
    save();
    setImmediate(() => indexHash(id));
    return send(res, r.item ? 204 : 201);
  }
  if (method === 'DELETE'){
    if (isRoot || !r.item) return send(res, 404, { error: 'not found' });
    davClearLocks('/' + segs.join('/'), davOwnerId);
    davDelTree(r.item.id);
    save();
    return send(res, 204);
  }
  if (method === 'MOVE' || method === 'COPY'){
    if (isRoot || !r.item) return send(res, 404, { error: 'not found' });
    const dest = req.headers.destination;
    if (!dest) return send(res, 400, { error: 'missing Destination' });
    let dsegs = [];
    try{
      // Node 将请求头按 latin1 解码；若客户端发送原始 UTF-8（如 curl），需转回。
      const destRaw = Buffer.from(String(req.headers.destination), 'latin1').toString('utf8');
      const requestHost = String(req.headers.host || '').toLowerCase();
      if (!requestHost) throw new Error('missing Host');
      const du = new URL(destRaw, 'http://' + requestHost);
      if (!['http:','https:'].includes(du.protocol) || du.username || du.password || du.search || du.hash || du.host.toLowerCase() !== requestHost) throw new Error('cross-authority Destination');
      const rawParts = du.pathname.split('/').filter(Boolean);
      if (!rawParts.length || decodeURIComponent(rawParts[0]) !== 'dav') throw new Error('Destination must stay inside /dav');
      dsegs = rawParts.slice(1).map(part => decodeURIComponent(part));
    }catch (e){ return send(res, 400, { error: 'bad or cross-scope DAV Destination' }); }
    if (dsegs.some(x => !validName(x))) return send(res, 400, { error: 'invalid DAV destination' });
    if (davLockViolation(dsegs, req, davOwnerId)) return send(res, 423, { error: 'destination is locked; a valid Lock-Token is required' });
    const d = davResolve(dsegs, davOwnerId);
    if (d.partial) return send(res, 409, { error: 'destination parent missing' });
    const dParentRaw = db.items[d.parent]; const dParent = d.parent === 'root' ? { id:'root' } : (itemOwnedBy(dParentRaw, davOwnerId) ? dParentRaw : null);
    const overwrite = String(req.headers.overwrite || 'T').toUpperCase() !== 'F';
    if (!dParent || (dParent.id !== 'root' && dParent.kind !== 'folder')) return send(res, 409, { error: 'parent missing' });
    if (d.item && d.item.id === r.item.id) return send(res, 204);
    if ((r.item.kind === 'folder' && (d.parent === r.item.id || isWithin(d.parent, r.item.id))) ||
        (d.item && (d.item.id === r.item.id || isWithin(r.item.id, d.item.id)))){
      return send(res, 409, { error: 'cannot move or copy a folder into itself or replace its ancestor' });
    }
    if (d.item && !overwrite) return send(res, 412, { error: 'exists' });
    const sourceKey = '/' + segs.join('/');
    const destinationKey = '/' + dsegs.join('/');
    if (method === 'MOVE'){
      if (d.item) { davClearLocks(destinationKey, davOwnerId); davDelTree(d.item.id); }
      const it = r.item;
      it.name = d.name || it.name;
      it.parent = d.parent;
      it.modified = new Date().toISOString().slice(0, 16);
      it._rev = bumpRevision(davOwnerId);
      davMoveLocks(sourceKey, destinationKey, davOwnerId);
      save();
      return send(res, d.item ? 204 : 201);
    }
    /* COPY：先核算替换后的净占用，完整复制成功后才删除旧目标。 */
    const treeBytes = (rootId, includeTrashed = false) => {
      const seen = new Set();
      const walk = id => {
        if (seen.has(id)) return 0;
        seen.add(id);
        const src = db.items[id]; if (!src || !itemOwnedBy(src, davOwnerId)) return 0;
        if (src.kind !== 'folder') return Number(src.size) || 0;
        return Object.values(db.items).filter(x => x.parent === id && itemOwnedBy(x, davOwnerId) && (includeTrashed || !x.trashed))
          .reduce((n, x) => n + walk(x.id), 0);
      };
      return walk(rootId);
    };
    const copySize = treeBytes(r.item.id, false);
    const replacedSize = d.item ? treeBytes(d.item.id, true) : 0;
    if (used(undefined, davOwnerId) - replacedSize + copySize > quotaFor(davOwnerId)) return send(res, 413, { error: 'quota exceeded' });
    const copyVisited = new Set(), createdIds = [];
    const copyTree = (srcId, destParent, name) => {
      if (copyVisited.has(srcId)) return;
      copyVisited.add(srcId);
      const src = db.items[srcId];
      if (!src || !itemOwnedBy(src, davOwnerId)) throw new Error('cross-space copy rejected');
      const nid2 = davNewId();
      createdIds.push(nid2);
      db.items[nid2] = { ...src, id: nid2, name, parent: destParent, versions:[], modified: new Date().toISOString().slice(0, 16), _rev: bumpRevision(davOwnerId) };
      if (src.kind !== 'folder'){
        const sAbs = path.join(BLOBS, safe(srcId)), dAbs = path.join(BLOBS, safe(nid2));
        if (src.hasContent){
          if (!fs.existsSync(sAbs)) throw new Error('source content missing: ' + src.name);
          try{ fs.linkSync(sAbs, dAbs); }catch (e){ fs.copyFileSync(sAbs, dAbs); }
        }
        const sThumb = path.join(BLOBS, safe(srcId) + '.thumb');
        if (fs.existsSync(sThumb)){
          try{ fs.linkSync(sThumb, path.join(BLOBS, safe(nid2) + '.thumb')); }
          catch (e){ fs.copyFileSync(sThumb, path.join(BLOBS, safe(nid2) + '.thumb')); }
        }
      }else{
        for (const kid of davChildren(srcId, davOwnerId)) copyTree(kid.id, nid2, kid.name);
      }
    };
    try{ copyTree(r.item.id, d.parent, d.name || r.item.name); }
    catch (e){
      for (const id of createdIds){
        delete db.items[id];
        try{ fs.unlinkSync(path.join(BLOBS, safe(id))); }catch(e2){}
        try{ fs.unlinkSync(path.join(BLOBS, safe(id) + '.thumb')); }catch(e2){}
      }
      return send(res, 500, { error: 'copy failed; existing destination was preserved' });
    }
    if (d.item){ davClearLocks(destinationKey, davOwnerId); davDelTree(d.item.id); }
    save();
    return send(res, d.item ? 204 : 201);
  }
  if (method === 'LOCK'){
    if (!isRoot && !r.item) return send(res, 404, { error: 'resource not found; lock-null resources are not supported' });
    if (davLockViolation(segs, req, davOwnerId)) return send(res, 423, { error: 'parent resource is locked; a valid Lock-Token is required' });
    const key = davOwnerId + '|/' + segs.join('/');
    let lock = davLocks.get(key);
    const supplied = davRequestTokens(req);
    if (lock && lock.expires > Date.now() && !supplied.includes(lock.token)) return send(res, 423, { error: 'resource is already locked' });
    const timeoutHeader = String(req.headers.timeout || 'Second-3600');
    const timeoutMatch = /Second-(\d+)/i.exec(timeoutHeader);
    const ttl = timeoutMatch ? Math.max(60, Math.min(3600, +timeoutMatch[1])) : 3600;
    const depth = String(req.headers.depth || 'infinity').toLowerCase() === '0' ? '0' : 'infinity';
    if (!lock || lock.expires <= Date.now()) lock = { token: 'opaquelocktoken:' + crypto.randomBytes(16).toString('hex'), depth };
    lock.expires = Date.now() + ttl * 1000;
    lock.depth = depth;
    davLocks.set(key, lock);
    persistDavLocks();
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': '<' + lock.token + '>', 'Timeout': 'Second-' + ttl });
    return res.end(`<?xml version="1.0" encoding="utf-8"?>
<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>
  <D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope>
  <D:depth>${lock.depth}</D:depth><D:timeout>Second-${ttl}</D:timeout>
  <D:locktoken><D:href>${lock.token}</D:href></D:locktoken>
</D:activelock></D:lockdiscovery></D:prop>`);
  }
  if (method === 'UNLOCK'){
    const key = davOwnerId + '|/' + segs.join('/');
    const lock = davLocks.get(key);
    const token = String(req.headers['lock-token'] || '').replace(/[<>]/g, '').trim();
    if (!lock || lock.expires <= Date.now()) return send(res, 409, { error: 'lock not found' });
    if (!token || token !== lock.token) return send(res, 409, { error: 'lock token mismatch' });
    davLocks.delete(key);
    persistDavLocks();
    return send(res, 204);
  }
  if (method === 'PROPPATCH'){
    if (!r.item) return send(res, 404, { error: 'not found' });
    let updates;
    try{ updates = davParsePropPatch(await body(req, 64 * 1024)); }
    catch(e){ return send(res, 400, { error:'invalid PROPPATCH: ' + String(e.message || e) }); }
    const current = Array.isArray(r.item.davProps) ? r.item.davProps.slice() : [];
    const byKey = new Map(current.map(p => [String(p.namespace || '') + '|' + String(p.name || ''), p]));
    const okProps = [], forbiddenProps = [];
    for (const p of updates){
      const key = p.namespace + '|' + p.name;
      if (p.namespace === 'DAV:'){ forbiddenProps.push(p); continue; }
      if (p.action === 'remove') byKey.delete(key);
      else byKey.set(key, { namespace:p.namespace, name:p.name, value:p.value });
      okProps.push(p);
    }
    if ([...byKey.values()].length > 128 || [...byKey.values()].reduce((n,p)=>n + Buffer.byteLength(String(p.value || ''),'utf8'),0) > 32 * 1024) return send(res, 507, { error:'dead property storage limit exceeded' });
    if (okProps.length){
      r.item.davProps = [...byKey.values()];
      r.item.modified = new Date().toISOString().slice(0, 16);
      r.item._rev = bumpRevision(davOwnerId);
      save();
    }
    const propXml = (list, empty=false) => list.map((p,i) => {
      const tag = `<P${i}:${p.name} xmlns:P${i}=\"${davX(p.namespace || 'DAV:')}\"/>`;
      return tag;
    }).join('') || (empty ? '<D:resourcetype/>' : '');
    const parts = [
      okProps.length ? `<D:propstat><D:prop>${propXml(okProps)}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>` : '',
      forbiddenProps.length ? `<D:propstat><D:prop>${propXml(forbiddenProps)}</D:prop><D:status>HTTP/1.1 403 Forbidden</D:status></D:propstat>` : '',
    ].join('');
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', 'DAV':'1, 2' });
    return res.end(davMultistatus(`<D:response><D:href>${davHref(segs, r.item.kind === 'folder')}</D:href>${parts}</D:response>`));
  }
  return send(res, 405, { error: 'method not allowed' });
}

/* ── 历史版本：旧内容先快照，再原子替换当前文件 ───────── */
function versionPath(id, versionId){
  if (!validId(id) || !/^[a-z0-9-]{8,80}$/i.test(String(versionId || ''))) return null;
  return path.join(VERSIONS, safe(id), String(versionId));
}
function trimVersions(id, rec){
  if (!Array.isArray(rec.versions)) rec.versions = [];
  while (rec.versions.length > VERSION_MAX){
    const v = rec.versions.pop();
    const f = versionPath(id, v.id);
    if (f) try{ fs.unlinkSync(f); }catch(e){}
  }
  if (!VERSION_MAX){
    try{ fs.rmSync(path.join(VERSIONS, safe(id)), { recursive:true, force:true }); }catch(e){}
    rec.versions = [];
  }
}
async function snapshotCurrent(id, rec){
  if (!VERSION_MAX || !rec || !rec.hasContent) return null;
  const current = path.join(BLOBS, safe(id));
  if (!fs.existsSync(current)) return null;
  const st = fs.statSync(current);
  if (!st.isFile()) return null;
  const versionId = Date.now().toString(36) + '-' + crypto.randomBytes(6).toString('hex');
  const dir = path.join(VERSIONS, safe(id));
  await fs.promises.mkdir(dir, { recursive:true });
  const dest = path.join(dir, versionId), temp = dest + '.tmp';
  await fs.promises.copyFile(current, temp);
  await fs.promises.rename(temp, dest);
  const v = { id:versionId, size:st.size, mime:rec.mime || mimeOf(rec.name), modified:rec.modified || st.mtime.toISOString(), created:new Date().toISOString(), name:rec.name };
  if (!Array.isArray(rec.versions)) rec.versions = [];
  rec.versions.unshift(v);
  trimVersions(id, rec);
  return v;
}
function listVersions(id, rec){
  if (!rec || !Array.isArray(rec.versions)) return [];
  return rec.versions.filter(v => v && versionPath(id, v.id) && fs.existsSync(versionPath(id, v.id)))
    .map(v => ({ id:v.id, size:v.size, mime:v.mime || '', modified:v.modified || '', created:v.created || '', name:v.name || rec.name || '' }));
}

/* ── 内容哈希索引（秒传 / 去重） ── */
async function indexHash(id){
  const f = path.join(BLOBS, safe(id));
  try{
    if (!fs.existsSync(f)) return;
    const before=fs.statSync(f), h=crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(f)) h.update(chunk);
    const sha=h.digest('hex');
    await withDbWriteLock(()=>{
      const rec=db.items[id]; if(!rec||!fs.existsSync(f))return;
      const now=fs.statSync(f);
      if(now.size!==before.size||now.mtimeMs!==before.mtimeMs||now.ino!==before.ino)return;
      const key=hashKey(rec.ownerId||'admin',sha); let changed=false;
      for(const [k,v] of Object.entries(db.hashIndex))if(v===id&&k!==key){delete db.hashIndex[k];changed=true;}
      if(db.hashIndex[key]!==id){db.hashIndex[key]=id;changed=true;}
      if(changed)save();
    });
  }catch(e){ /* 索引失败不影响主流程；后续可由健康检查或上传后重试。 */ }
}

/* ── ZIP 只读解析（中央目录；供预览与单条解压） ── */
function zipList(abs){
  const fd = fs.openSync(abs, 'r');
  try{
    const size = fs.fstatSync(fd).size;
    const tailLen = Math.min(size, 66 * 1024);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--){ if (tail.readUInt32LE(i) === 0x06054b50){ eocd = i; break; } }
    if (eocd < 0) throw Object.assign(new Error('不是有效的 zip 文件'), { code: 400 });
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOff = tail.readUInt32LE(eocd + 16);
    if (cdOff === 0xFFFFFFFF || count === 0xFFFF) throw Object.assign(new Error('暂不支持 zip64'), { code: 400 });
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOff);
    const entries = [];
    let p = 0;
    while (p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50){
      const method = cd.readUInt16LE(p + 10);
      const csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24);
      const nlen = cd.readUInt16LE(p + 28), elen = cd.readUInt16LE(p + 30), clen = cd.readUInt16LE(p + 32);
      const lho = cd.readUInt32LE(p + 42);
      const name = cd.slice(p + 46, p + 46 + nlen).toString('utf8');
      entries.push({
        name, method, csize, usize, offset: lho,
        isDir: name.endsWith('/') || usize === 0xFFFFFFFF,
        unsupported: usize === 0xFFFFFFFF || (method !== 0 && method !== 8),
      });
      p += 46 + nlen + elen + clen;
    }
    return entries;
  }finally{ fs.closeSync(fd); }
}
function zipEntryStream(abs, entry){
  const fd = fs.openSync(abs, 'r');
  const h = Buffer.alloc(30);
  fs.readSync(fd, h, 0, 30, entry.offset);
  fs.closeSync(fd);
  if (h.readUInt32LE(0) !== 0x04034b50) throw Object.assign(new Error('zip 条目损坏'), { code: 400 });
  const nlen = h.readUInt16LE(26), elen = h.readUInt16LE(28);
  const start = entry.offset + 30 + nlen + elen;
  const rs = fs.createReadStream(abs, { start, end: start + Math.max(0, entry.csize - 1) });
  if (entry.method === 0) return rs;
  if (entry.method === 8) return rs.pipe(zlib.createInflateRaw());
  throw Object.assign(new Error('不支持的压缩方式'), { code: 400 });
}

// Bounded, read-only text extraction for common Office Open XML formats.
// Both compressed and expanded bytes are capped to reduce ZIP-bomb exposure.
async function zipEntryText(abs, entry, maxBytes=256*1024){
  if (!entry || entry.unsupported || entry.usize > maxBytes) throw Object.assign(new Error('Office XML entry exceeds preview limit'),{code:413});
  const stream=zipEntryStream(abs,entry), chunks=[]; let size=0;
  try{
    await new Promise((resolve,reject)=>{
      stream.on('data',chunk=>{ size+=chunk.length; if(size>maxBytes){ stream.destroy(Object.assign(new Error('Office XML entry exceeds preview limit'),{code:413})); return; } chunks.push(chunk); });
      stream.on('end',resolve); stream.on('error',reject);
    });
  }catch(e){ throw e; }
  return Buffer.concat(chunks,size).toString('utf8');
}
function officeTextNodes(xml, tagPattern='(?:w|a):t'){
  const out=[]; const re=new RegExp('<'+tagPattern+'\\b[^>]*>([\\s\\S]*?)<\\/'+tagPattern+'\\s*>','gi');
  for(const m of String(xml||'').matchAll(re)){
    const raw=m[1].replace(/<[^>]*>/g,'');
    try{ out.push(davXmlDecode(raw)); }catch(e){ out.push(raw.replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>')); }
  }
  return out;
}
async function officePreview(abs, ext){
  const entries=zipList(abs);
  if(entries.length>10000) throw Object.assign(new Error('Office package has too many entries'),{code:413});
  const byName=new Map(entries.map(e=>[e.name,e]));
  let text='', truncated=false;
  if(ext==='.docx'){
    const ent=byName.get('word/document.xml'); if(!ent) throw Object.assign(new Error('DOCX main document not found'),{code:400});
    const xml=await zipEntryText(abs,ent,512*1024);
    const blocks=[...xml.matchAll(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/gi)].map(m=>officeTextNodes(m[0]).join('')).filter(Boolean);
    text=blocks.join('\n') || officeTextNodes(xml).join('');
  }else if(ext==='.pptx'){
    const slides=entries.filter(e=>/^ppt\/slides\/slide\d+\.xml$/i.test(e.name)).sort((a,b)=>Number((a.name.match(/slide(\d+)/i)||[])[1])-Number((b.name.match(/slide(\d+)/i)||[])[1]));
    if(!slides.length) throw Object.assign(new Error('PPTX slides not found'),{code:400});
    const chunks=[]; let budget=512*1024;
    for(const [i,ent] of slides.slice(0,80).entries()){
      const xml=await zipEntryText(abs,ent,Math.min(128*1024,budget));
      const lines=officeTextNodes(xml).join(' '); if(lines) chunks.push('第'+(i+1)+'页\n'+lines);
      budget-=Buffer.byteLength(lines,'utf8'); if(budget<=0){truncated=true;break;}
    }
    if(slides.length>80) truncated=true;
    text=chunks.join('\n\n');
  }else if(ext==='.xlsx'){
    const strings=[]; const ss=byName.get('xl/sharedStrings.xml');
    if(ss){const xml=await zipEntryText(abs,ss,256*1024); for(const item of xml.matchAll(/<si(?:\s[^>]*)?>[\s\S]*?<\/si>/gi)) strings.push(officeTextNodes(item[0],'(?:t)').join(''));}
    const sheets=entries.filter(e=>/^xl\/worksheets\/sheet\d+\.xml$/i.test(e.name)).sort((a,b)=>Number((a.name.match(/sheet(\d+)/i)||[])[1])-Number((b.name.match(/sheet(\d+)/i)||[])[1]));
    if(!sheets.length) throw Object.assign(new Error('XLSX worksheets not found'),{code:400});
    const chunks=[]; let budget=512*1024;
    for(const [i,ent] of sheets.slice(0,20).entries()){
      const xml=await zipEntryText(abs,ent,Math.min(128*1024,budget));
      const rows=[];
      for(const row of xml.matchAll(/<row(?:\s[^>]*)?>[\s\S]*?<\/row>/gi)){
        const cells=[];
        for(const cell of row[0].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)){
          const attrs=cell[1], body=cell[2], type=(/\bt="([^"]+)"/.exec(attrs)||[])[1]||'';
          const value=(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/i.exec(body)||[])[1];
          if(type==='s' && value!==undefined) cells.push(strings[Number(value)]||'');
          else if(type==='inlineStr') cells.push(officeTextNodes(body,'(?:t)').join(''));
          else if(value!==undefined) cells.push(value.replace(/&amp;/g,'&').replace(/&lt;/g,'<'));
          else cells.push('');
        }
        rows.push(cells.join('\t'));
      }
      const part=rows.join('\n'); chunks.push('工作表 '+(i+1)+'\n'+part); budget-=Buffer.byteLength(part,'utf8');
      if(budget<=0){truncated=true;break;}
    }
    if(sheets.length>20) truncated=true;
    text=chunks.join('\n\n');
  }
  const limit=512*1024;
  if(Buffer.byteLength(text,'utf8')>limit){text=Buffer.from(text,'utf8').subarray(0,limit).toString('utf8');truncated=true;}
  return {text,truncated,officeFormat:ext.slice(1)};
}

/* ── 临时 ZIP 任务（内存态，30 分钟过期） ──────────────── */
const ZIP_JOBS_FILE = path.join(DIR, 'zip-jobs.json');
const zipJobs = new Map();     // durable, owner-bound ZIP job manifest; payload is built on demand
try{
  const savedJobs = JSON.parse(fs.readFileSync(ZIP_JOBS_FILE, 'utf8'));
  for (const [id, job] of Object.entries(savedJobs || {})){
    if (job && Array.isArray(job.ids) && Number(job.expires) > Date.now() && job.ownerId) zipJobs.set(id, job);
  }
}catch(e){}
function persistZipJobs(){
  const tmp = ZIP_JOBS_FILE + '.tmp';
  const data = Object.fromEntries([...zipJobs].filter(([,j]) => j && Number(j.expires) > Date.now()));
  fs.writeFileSync(tmp, JSON.stringify(data), { mode:0o600 });
  try{ fs.chmodSync(tmp,0o600); }catch(e){}
  fs.renameSync(tmp, ZIP_JOBS_FILE);
}
setInterval(() => {
  const now = Date.now();
  let changed = false; for (const [k, v] of zipJobs) if (Number(v.expires || (v.created + 30 * 60 * 1000)) < now){ zipJobs.delete(k); changed = true; } if (changed) persistZipJobs();
}, 5 * 60 * 1000).unref();

/* ── E30 持久化下载队列：稳定快照 + HTTP Range 断点续传 ── */
const DOWNLOAD_JOBS_FILE = path.join(DIR, 'download-jobs.json');
const DOWNLOAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DOWNLOAD_MAX_PER_OWNER = 30;
const DOWNLOAD_MAX_PREPARERS = 2;
const downloadJobs = new Map();
const activeDownloadPreparations = new Set();
const activeDownloadResponses = new Map();
function downloadPayloadPath(id){ return path.join(TMP, 'download-' + safe(id) + '.payload'); }
function saveDownloadJobs(){
  const tmp = DOWNLOAD_JOBS_FILE + '.tmp';
  const out = Object.fromEntries([...downloadJobs].filter(([,j]) => j && Number(j.expires) > Date.now()));
  fs.writeFileSync(tmp, JSON.stringify(out), { mode:0o600 });
  try{ fs.chmodSync(tmp,0o600); }catch(e){}
  fs.renameSync(tmp, DOWNLOAD_JOBS_FILE);
  try{ fs.chmodSync(DOWNLOAD_JOBS_FILE,0o600); }catch(e){}
}
function loadDownloadJobs(){
  let dirty=false;
  try{
    const saved=JSON.parse(fs.readFileSync(DOWNLOAD_JOBS_FILE,'utf8'));
    for(const [id,raw] of Object.entries(saved || {})){
      if(!validId(id) || !raw || raw.id!==id || !raw.ownerId || !Array.isArray(raw.ids) || Number(raw.expires)<=Date.now()) { dirty=true; if(validId(id)) try{fs.unlinkSync(downloadPayloadPath(id));}catch(e){}; continue; }
      const job={...raw};
      if(job.status==='preparing'){ job.status='queued'; dirty=true; }
      if(job.status==='downloading'){ job.status='ready'; dirty=true; }
      if(['ready','completed','paused'].includes(job.status) && !fs.existsSync(downloadPayloadPath(id))){ job.status='failed'; job.error='下载快照不存在，请重新创建任务'; dirty=true; }
      if(!Array.isArray(job.ranges)) job.ranges=[];
      downloadJobs.set(id,job);
    }
  }catch(e){}
  if(dirty){ try{saveDownloadJobs();}catch(e){console.warn('! 下载队列恢复状态落盘失败：'+e.message);} }
}
loadDownloadJobs();
function normalizeByteRanges(ranges,size){
  const sorted=(Array.isArray(ranges)?ranges:[]).filter(x=>Array.isArray(x)&&Number.isSafeInteger(x[0])&&Number.isSafeInteger(x[1])&&x[0]>=0&&x[1]>=x[0]&&x[1]<size).map(x=>[x[0],x[1]]).sort((a,b)=>a[0]-b[0]);
  const out=[];
  for(const r of sorted){ const last=out[out.length-1]; if(last && r[0]<=last[1]+1) last[1]=Math.max(last[1],r[1]); else out.push(r.slice()); }
  return out;
}
function downloadCoveredBytes(job){ return (job.ranges||[]).reduce((n,r)=>n+Math.max(0,Number(r[1])-Number(r[0])+1),0); }
function downloadPublic(job){
  return { id:job.id, name:job.fileName, archive:!!job.archive, status:job.status, totalBytes:Number(job.payloadSize||job.totalBytes||0),
    downloadedBytes:downloadCoveredBytes(job), ranges:(job.ranges||[]).map(r=>r.slice()), created:job.created, updated:job.updated,
    expires:job.expires, error:job.error||'', downloadUrl:'/downloads/'+encodeURIComponent(job.id)+'/content',
    contentType:job.contentType||'application/octet-stream', sha256:job.sha256||'' };
}
function buildDownloadPlan(ids,ownerId,name){
  const unique=[...new Set(ids)];
  if(!unique.length || unique.length>100) throw Object.assign(new Error('请选择 1–100 个有效项目'),{code:400});
  for(const id of unique){ const it=db.items[id]; if(!itemOwnedBy(it,ownerId) || it.trashed) throw Object.assign(new Error('项目不存在或无权访问'),{code:404}); }
  const archive=unique.length>1 || unique.some(id=>db.items[id].kind==='folder');
  const sources=new Map(), entries=[]; let totalBytes=0, count=0;
  const addSource=it=>{ if(!sources.has(it.id)) sources.set(it.id,{id:it.id,rev:Number(it._rev||0),kind:it.kind}); };
  const addFile=(it,entryName)=>{
    const abs=path.join(BLOBS,safe(it.id));
    if(!it.hasContent || !fs.existsSync(abs)) throw Object.assign(new Error('文件内容不存在：'+String(it.name||it.id)),{code:409});
    const st=fs.statSync(abs); if(!st.isFile()) throw Object.assign(new Error('文件内容不可读取'),{code:409});
    totalBytes+=st.size; entries.push({name:entryName,isDir:false,id:it.id,size:st.size,mtime:st.mtime.toISOString()});
  };
  const walk=(folderId,prefix,depth,seen)=>{
    if(depth>128 || seen.has(folderId)) throw Object.assign(new Error('文件夹层级异常'),{code:409});
    seen.add(folderId);
    const children=Object.values(db.items).filter(x=>x.parent===folderId&&!x.trashed&&itemOwnedBy(x,ownerId));
    for(const it of children){
      if(++count>10000) throw Object.assign(new Error('单个任务最多打包 10000 个条目'),{code:413});
      addSource(it); const rel=prefix+zipName(it.name);
      if(it.kind==='folder'){ entries.push({name:rel,isDir:true,id:it.id,mtime:it.modified||new Date().toISOString()}); walk(it.id,rel+'/',depth+1,seen); }
      else addFile(it,rel);
    }
    seen.delete(folderId);
  };
  for(const id of unique){
    const it=db.items[id]; addSource(it);
    if(it.kind==='folder'){
      const root=zipName(it.name); entries.push({name:root,isDir:true,id:it.id,mtime:it.modified||new Date().toISOString()});
      walk(it.id,root+'/',0,new Set());
    }else addFile(it,zipName(it.name));
  }
  if(!entries.length) throw Object.assign(new Error('没有可下载的内容'),{code:404});
  if(archive && totalBytes>ZIP_LIMIT) throw Object.assign(new Error('打包内容超过 ZIP 大小限制'),{code:413});
  const rootName=name?String(name).trim().slice(0,80): (unique.length===1?db.items[unique[0]].name:'云枢打包-'+unique.length+'项');
  const fileName=archive ? (zipName(rootName).replace(/\.zip$/i,'')+'.zip') : zipName(db.items[unique[0]].name);
  return { ids:unique, archive, entries, sources:[...sources.values()], totalBytes, fileName,
    contentType:archive?'application/zip':String(db.items[unique[0]].mime||mimeOf(db.items[unique[0]].name)).replace(/[\r\n]/g,'') };
}
function assertDownloadSourcesUnchanged(job){
  for(const snap of job.sources||[]){
    const it=db.items[snap.id];
    if(!itemOwnedBy(it,job.ownerId) || it.trashed || Number(it._rev||0)!==Number(snap.rev||0))
      throw Object.assign(new Error('生成期间源文件已变化，请重新创建下载任务'),{code:409});
  }
}
async function prepareDownloadJob(job){
  const target=downloadPayloadPath(job.id), tmp=target+'.tmp';
  try{
    if(job.status!=='preparing') return;
    assertDownloadSourcesUnchanged(job);
    try{fs.unlinkSync(tmp);}catch(e){}
    if(job.archive){
      const entries=job.entries.map(e=>e.isDir?({name:e.name,isDir:true,mtime:new Date(e.mtime||Date.now())}):({name:e.name,isDir:false,abs:path.join(BLOBS,safe(e.id)),size:e.size,mtime:new Date(e.mtime||Date.now())}));
      const ws=fs.createWriteStream(tmp,{flags:'wx',mode:0o600});
      const finished=new Promise((resolve,reject)=>{ws.once('finish',resolve);ws.once('error',reject);});
      await zipWrite(ws,entries); await finished;
    }else{
      const ent=job.entries[0], src=path.join(BLOBS,safe(ent.id));
      await fs.promises.copyFile(src,tmp,fs.constants.COPYFILE_EXCL);
    }
    assertDownloadSourcesUnchanged(job);
    const st=await fs.promises.stat(tmp);
    if(!st.isFile()) throw new Error('快照生成失败');
    const sha=await hashFile(tmp);
    await fs.promises.rename(tmp,target);
    try{await fs.promises.chmod(target,0o600);}catch(e){}
    if(job.status==='cancelled'){ try{await fs.promises.unlink(target);}catch(e){}; return; }
    job.payloadSize=st.size; job.sha256=sha; job.ranges=[]; job.status=job.status==='paused'?'paused':'ready'; job.error=''; job.updated=Date.now();
    saveDownloadJobs();
  }catch(e){
    try{await fs.promises.unlink(tmp);}catch(e){}
    if(job.status!=='cancelled'){
      job.status='failed'; job.error=String(e && e.message || '下载快照生成失败').slice(0,240); job.updated=Date.now();
      try{saveDownloadJobs();}catch(e2){console.warn('! 下载任务失败状态落盘失败：'+e2.message);}
    }
  }
}
function pumpDownloadJobs(){
  while(activeDownloadPreparations.size<DOWNLOAD_MAX_PREPARERS){
    const job=[...downloadJobs.values()].filter(j=>j.status==='queued' && Number(j.expires)>Date.now()).sort((a,b)=>a.created-b.created)[0];
    if(!job) break;
    job.status='preparing'; job.updated=Date.now(); activeDownloadPreparations.add(job.id);
    try{saveDownloadJobs();}catch(e){ job.status='queued'; activeDownloadPreparations.delete(job.id); console.warn('! 下载任务状态落盘失败：'+e.message); break; }
    setImmediate(async()=>{ try{await prepareDownloadJob(job);}finally{activeDownloadPreparations.delete(job.id);pumpDownloadJobs();} });
  }
}
function persistDownloadRanges(job,start,end){
  job.ranges=normalizeByteRanges([...(job.ranges||[]),[start,end]],Number(job.payloadSize||0));
  job.status=downloadCoveredBytes(job)>=Number(job.payloadSize||0)?'completed':'ready';
  job.updated=Date.now(); saveDownloadJobs();
}
setInterval(()=>{
  const now=Date.now(); let changed=false;
  for(const [id,job] of downloadJobs){
    if(Number(job.expires)<=now){ downloadJobs.delete(id); try{fs.unlinkSync(downloadPayloadPath(id));}catch(e){} changed=true; }
  }
  if(changed) try{saveDownloadJobs();}catch(e){}
},5*60*1000).unref();
setImmediate(pumpDownloadJobs);

/* ── E44：回收站生命周期。trashedAt 是进入回收站的时间；旧条目回退到 modified。 ── */
function trashAgeMs(it, now = Date.now()){
  const t = Date.parse(it && (it.trashedAt || it.modified) || '');
  return Number.isFinite(t) ? now - t : Infinity;
}
function trashSweepStats(now = Date.now()){
  const days = +CFG.trashRetentionDays || 0;
  if (days <= 0) return { retentionDays:0, enabled:false, roots:0, items:0, files:0, bytes:0, rootIds:[] };
  const cutoff = days * 86400000;
  const trashed = Object.values(db.items || {}).filter(it => it && it.trashed && trashAgeMs(it, now) > cutoff);
  const idSet = new Set(trashed.map(it => it.id));
  const roots = trashed.filter(it => {
    let p = it.parent;
    while (p && p !== 'root'){
      if (idSet.has(p)) return false;
      const parent = db.items[p];
      if (!parent) break;
      p = parent.parent;
    }
    return true;
  });
  const seen = new Set(), all = [];
  const walk = id => {
    if (seen.has(id)) return;
    const it = db.items[id];
    if (!it) return;
    seen.add(id); all.push(it);
    for (const child of Object.values(db.items)) if (child.parent === id) walk(child.id);
  };
  roots.forEach(r => walk(r.id));
  return {
    retentionDays: days, enabled: true, roots: roots.length, items: all.length,
    files: all.filter(x => x.kind !== 'folder').length,
    bytes: all.reduce((n, x) => n + (Number(x.size) || 0), 0),
    rootIds: roots.map(r => r.id),
  };
}
function trashPublicStats(s){
  return { retentionDays:s.retentionDays, enabled:s.enabled, roots:s.roots, items:s.items, files:s.files, bytes:s.bytes };
}
/* ── 清理：残留分片 / 过期临时文件 / 回收站超期 ────────── */
function sweep(now = Date.now()){
  try{
    for (const n of fs.readdirSync(TMP)){
      const f = path.join(TMP, n);
      // A durable E30 snapshot follows its 7-day job expiry, not the generic 24h temp sweep.
      if(/^download-[A-Za-z0-9_.-]+\.payload$/.test(n)){
        const id=n.slice('download-'.length,-'.payload'.length), job=downloadJobs.get(id);
        if(job && Number(job.expires)>now && ['ready','downloading','paused','completed'].includes(job.status)) continue;
      }
      try{ if (now - fs.statSync(f).mtimeMs > 24 * 3600 * 1000) fs.unlinkSync(f); }catch (e) {}
    }
  }catch (e) {}
  const trashStats = trashSweepStats(now);
  let changed = false;
  if (trashStats.enabled && trashStats.rootIds.length){
    for (const id of trashStats.rootIds) deleteTree(id);
    changed = true;
  }
  /* 墓碑过期：修订号拉开足够距离后清理 */
  for (const [id, r] of Object.entries(db.tomb)){
    const scope=String(db.tombOwners[id] || 'admin');
    if (currentRevision(scope) - r > 10000){
      if (!db.spaceFloorRev || typeof db.spaceFloorRev !== 'object') db.spaceFloorRev = {};
      db.spaceFloorRev[scope] = Math.max(Number(db.spaceFloorRev[scope]) || 0, Number(r) || 0);
      delete db.tomb[id]; delete db.tombOwners[id]; changed = true;
    }
  }
  if (changed) save();
  return trashStats;
}
withDbWriteLock(()=>sweep()).catch(e=>console.warn('! 启动数据清理未执行：'+String(e.message||e)));
setInterval(()=>{withDbWriteLock(()=>sweep()).catch(e=>console.warn('! 定时数据清理未执行：'+String(e.message||e)));}, 3600 * 1000).unref();

/* ── 静态页面（托管前端 + 可选注入令牌 → 开箱即用） ───── */
const INDEX = path.join(__dirname, String(CFG.indexFile || 'index.html'));
/* 页面按 mtime 缓存：避免每次请求都做 300KB 读 + 字符串替换 */
let indexCache = { raw: null, mtime: 0, injected: null, token: null, mode: null, publicName: null };
function loadIndex(){
  let st;
  try{ st = fs.statSync(INDEX); }catch (e) { return null; }
  if (indexCache.mtime !== st.mtimeMs){ indexCache = { raw: fs.readFileSync(INDEX, 'utf8'), mtime: st.mtimeMs, injected: null, token: null, mode: null, publicName: null }; }
  const usersPresent = Object.keys(db.users || {}).length > 0;
  if (indexCache.injected !== null && indexCache.token === TOKEN && indexCache.mode === ACCESS_MODE && indexCache.publicName === PUBLIC_NAME && indexCache.usersPresent === usersPresent) return indexCache.injected;
  let html = indexCache.raw;
  const accountMode = !PUBLIC_MODE && usersPresent;
  let boot = '';
  if (PUBLIC_MODE){
    boot = `<script>window.YUNSHU_BOOT={publicMode:true,accountMode:false,publicName:${JSON.stringify(PUBLIC_NAME)},role:"editor"};<\/script>`;
  }else if (accountMode){
    boot = '<script>window.YUNSHU_BOOT={accountMode:true};</script>';
  }else if (CFG.injectToken && TOKEN){
    boot = `<script>window.YUNSHU_BOOT={token:${JSON.stringify(String(TOKEN))}};<\/script>`;
  }
  if (boot) html = /<\/head>/.test(html) ? html.replace(/<\/head>/, boot + '\n</head>') : html.replace(/<head[^>]*>/, m => m + boot);
  indexCache.injected = html;
  indexCache.token = TOKEN;
  indexCache.mode = ACCESS_MODE;
  indexCache.publicName = PUBLIC_NAME;
  indexCache.usersPresent = usersPresent;
  return html;
}
let indexGz = { src:null, buf:null, br:null, etag:null };
function serveIndex(req, res){
  const html = loadIndex();
  if (html == null) return send(res, 404, { error: 'index.html not found' });
  if (indexGz.src !== html){
    indexGz.buf = zlib.gzipSync(Buffer.from(html), { level: 9 });
    indexGz.br = zlib.brotliCompressSync(Buffer.from(html), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } });
    indexGz.etag = '"' + crypto.createHash('md5').update(html).digest('hex').slice(0, 20) + '"';
    indexGz.src = html;
  }
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'public, max-age=0, must-revalidate',
    'ETag': indexGz.etag,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': "frame-ancestors 'self'; base-uri 'self'; object-src 'none'",
    'X-Frame-Options': 'SAMEORIGIN',
    'Vary': 'Accept-Encoding',
  };
  const inm = String((req && req.headers && req.headers['if-none-match']) || '');
  if (inm && inm === indexGz.etag){
    res.writeHead(304, headers);
    return res.end();
  }
  const accept = String((req && req.headers && req.headers['accept-encoding']) || '');
  if (/\bbr\b/i.test(accept) && indexGz.br){
    res.writeHead(200, Object.assign({}, headers, { 'Content-Encoding': 'br', 'Content-Length': indexGz.br.length }));
    return res.end(indexGz.br);
  }
  if (/\bgzip\b/i.test(accept) && Buffer.byteLength(html) > 1024){
    res.writeHead(200, Object.assign({}, headers, { 'Content-Encoding': 'gzip', 'Content-Length': indexGz.buf.length }));
    return res.end(indexGz.buf);
  }
  res.writeHead(200, headers);
  res.end(html);
}

/* ── 内容输出（Range / 下载头 / 防脚本执行） ──────────── */
function serveBlob(req, res, id, download, nameHint, etagHint){
  const f = path.join(BLOBS, safe(id));
  let st;
  try{ st = fs.statSync(f); }
  catch(e){ return send(res, 404, { error: 'no content' }); }
  const rec = db.items[id] || {};
  const size = st.size;
  const etag = etagHint || ('"' + size.toString(16) + '-' + Math.trunc(st.mtimeMs).toString(16) + '"');
  const ifMatch = String(req.headers['if-match'] || '').trim();
  if (ifMatch && !etagHeaderMatches(ifMatch, etag)){ res.writeHead(412, { ETag:etag, 'Cache-Control':'no-cache' }); return res.end(); }
  if (!req.headers.range && etagHeaderMatches(req.headers['if-none-match'], etag, true)){
    res.writeHead(304, { ETag:etag, 'Last-Modified':st.mtime.toUTCString(), 'Cache-Control':'private, no-cache' }); return res.end();
  }
  const rangeAllowed = !req.headers['if-range'] || req.headers['if-range'] === etag || req.headers['if-range'] === st.mtime.toUTCString();
  const m = rangeAllowed ? /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim()) : null;
  let s = 0, e = size - 1, partial = false;
  if (m && size > 0){
    if (m[1] === '' && m[2] !== ''){          // 后缀范围：bytes=-N
      const len = Math.min(+m[2] || 0, size);
      s = size - len; e = size - 1; partial = len > 0;
    } else if (m[1] !== ''){
      const from = +m[1];
      if (from >= size){
        res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'X-Content-Type-Options': 'nosniff' });
        return res.end();
      }
      s = from;
      e = m[2] === '' ? size - 1 : Math.min(+m[2], size - 1);
      if (s > e){                               // 非法区间
        res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'X-Content-Type-Options': 'nosniff' });
        return res.end();
      }
      partial = true;
    }
  }
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': rec.mime || mimeOf(rec.name || id),
    'Accept-Ranges': 'bytes',
    'Content-Length': size ? e - s + 1 : 0,
    ETag:etag,
    'Last-Modified':st.mtime.toUTCString(),
    'Cache-Control':'private, no-cache',
  };
  if (/html|svg|xml|javascript/i.test(h['Content-Type'])) h['Content-Security-Policy'] = 'sandbox';
  if (download) h['Content-Disposition'] = "attachment; filename*=UTF-8''" + encodeURIComponent(nameHint || rec.name || id);
  if (partial) h['Content-Range'] = `bytes ${s}-${e}/${size}`;
  if (req.method === 'HEAD'){ res.writeHead(partial ? 206 : 200, h); return res.end(); }
  if (!size) { res.writeHead(partial ? 206 : 200, h); return res.end(); }
  // 文件在 stat 与打开之间可能被删除或移动：流错误必须就地销毁响应，绝不能让进程退出。
  let stream;
  try{ stream = fs.createReadStream(f, { start: s, end: e }); }
  catch(e){ return send(res, 404, { error: 'no content' }); }
  stream.once('error', () => { try{ res.destroy(); }catch(e2){} });
  res.writeHead(partial ? 206 : 200, h);
  return stream.pipe(res);
}

/* E30 下载快照响应：固定 ETag + 单区间 Range，适合断点续传客户端。 */
function serveDownloadPayload(req,res,job){
  if(job.status==='paused') return send(res,409,{error:'下载任务已暂停',code:'DOWNLOAD_PAUSED'});
  if(job.status==='cancelled'||job.status==='failed') return send(res,409,{error:'下载任务当前不可下载',code:'DOWNLOAD_NOT_READY'});
  const f=downloadPayloadPath(job.id);
  if(!fs.existsSync(f)) return send(res,410,{error:'下载快照已过期',code:'DOWNLOAD_PAYLOAD_MISSING'});
  const st=fs.statSync(f), size=st.size, etag='"sha256-'+String(job.sha256||'')+'"';
  if(!req.headers.range && etagHeaderMatches(req.headers['if-none-match'],etag,true)){
    res.writeHead(304,{ETag:etag,'Cache-Control':'private, no-cache'}); return res.end();
  }
  const rangeAllowed=!req.headers['if-range'] || req.headers['if-range']===etag || req.headers['if-range']===st.mtime.toUTCString();
  const range=rangeAllowed?String(req.headers.range||'').trim():'';
  let start=0,end=Math.max(0,size-1),partial=false;
  if(range){
    const m=/^bytes=(\d*)-(\d*)$/.exec(range);
    if(!m || !size){ res.writeHead(416,{'Content-Range':'bytes */'+size,'Accept-Ranges':'bytes',ETag:etag}); return res.end(); }
    if(m[1]==='' && m[2]!==''){
      const len=Math.min(Number(m[2])||0,size); if(len<=0){res.writeHead(416,{'Content-Range':'bytes */'+size});return res.end();}
      start=size-len; end=size-1; partial=true;
    }else if(m[1]!==''){
      start=Number(m[1]); end=m[2]===''?size-1:Math.min(Number(m[2]),size-1);
      if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>=size||start>end){res.writeHead(416,{'Content-Range':'bytes */'+size,'Accept-Ranges':'bytes',ETag:etag});return res.end();}
      partial=true;
    }else{res.writeHead(416,{'Content-Range':'bytes */'+size,'Accept-Ranges':'bytes',ETag:etag});return res.end();}
  }
  const ackToken=crypto.randomBytes(18).toString('base64url');
  const headers={'Content-Type':job.contentType||'application/octet-stream','Content-Length':size?end-start+1:0,'Accept-Ranges':'bytes',ETag:etag,
    'Last-Modified':st.mtime.toUTCString(),'Cache-Control':'private, no-cache','X-Content-Type-Options':'nosniff',
    'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(job.fileName||'download'),
    'X-Download-Ack-Token':ackToken};
  if(partial) headers['Content-Range']=`bytes ${start}-${end}/${size}`;
  if(req.method==='HEAD'){res.writeHead(partial?206:200,headers);return res.end();}
  if(!Array.isArray(job.pendingRanges)) job.pendingRanges=[];
  job.pendingRanges=job.pendingRanges.filter(x=>Number(x.expires)>Date.now());
  job.pendingRanges.push({token:ackToken,start,end,expires:Date.now()+30*60*1000});
  let active=activeDownloadResponses.get(job.id); if(!active){active=new Set();activeDownloadResponses.set(job.id,active);}
  active.add(res); job.status='downloading'; job.updated=Date.now();
  try{saveDownloadJobs();}catch(e){}
  let finished=false, stream=null;
  const detach=()=>{
    const set=activeDownloadResponses.get(job.id); if(set){set.delete(res);if(!set.size)activeDownloadResponses.delete(job.id);}
    if(!finished){ if(stream) stream.destroy(); job.pendingRanges=(job.pendingRanges||[]).filter(x=>x.token!==ackToken); }
    if(job.status==='downloading' && !activeDownloadResponses.has(job.id)){job.status='ready';job.updated=Date.now();}
    try{saveDownloadJobs();}catch(e){}
  };
  res.once('finish',()=>{
    finished=true;
    const set=activeDownloadResponses.get(job.id);
    if(job.status==='downloading' && (!set || set.size<=1)) job.status='ready';
    job.updated=Date.now();
    try{saveDownloadJobs();}catch(e){console.warn('! 下载任务状态落盘失败：'+String(e.message||e));}
    detach();
  });
  res.once('close',detach);
  res.writeHead(partial?206:200,headers);
  if(!size) return res.end();
  stream=fs.createReadStream(f,{start,end});
  stream.once('error',()=>{try{res.destroy();}catch(e){}});
  stream.pipe(res);
}

/* ── 上传分片合并 ─────────────────────────────────────── */
/* 分片上传会话防泄漏：10 分钟无进展即回收（分片临时文件由 sweep 负责删除） */
setInterval(() => {
  const now = Date.now();
  for (const [id, meta] of uploads){
    if (now - (meta.touched || meta.created || 0) > 10 * 60 * 1000) uploads.delete(id);
  }
}, 5 * 60 * 1000).unref();
function getUploadMeta(id, ownerId='admin'){
  // E36：进程内 Map 只能作缓存，不能作为权威状态。同一上传会话可能由另一个
  // Node 进程刚刚更新 manifest；在共享 db-write.lock 内必须每次读取最新磁盘版本。
  let meta;
  try{ meta = JSON.parse(fs.readFileSync(path.join(TMP, id + '.upload.json'), 'utf8')); }
  catch (e){ uploads.delete(id); return null; }
  if (meta && String(meta.ownerId || 'admin') !== String(ownerId || 'admin')) return null;
  if (!meta || !Number.isInteger(meta.parts) || meta.parts < 1 || meta.parts > 10000 ||
      !Number.isSafeInteger(meta.size) || meta.size < 0 || Date.now() - (meta.touched || meta.created || 0) > 10 * 60 * 1000){
    uploads.delete(id);
    try{ fs.unlinkSync(path.join(TMP, id + '.upload.json')); }catch(e){}
    return null;
  }
  uploads.set(id, meta);
  return meta;
}
function saveUploadMeta(id, meta){
  const file = path.join(TMP, id + '.upload.json');
  atomicWriteFileSync(file, JSON.stringify(meta), 0o600);
}
async function hashFile(abs){
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(abs)) h.update(chunk);
  return h.digest('hex');
}
async function mergeParts(id, meta, ownerId='admin'){
  const final = path.join(BLOBS, id);
  if (!meta){
    if (db.items[id] && db.items[id].hasContent && fs.existsSync(final)) return fs.statSync(final).size;
    throw Object.assign(new Error('upload session expired or missing'), { code: 400 });
  }
  const tmpOut = final + '.tmp';
  const fd = fs.openSync(tmpOut, 'w');
  let size = 0;
  const totalHash = crypto.createHash('sha256');
  try{
    // 必须按 manifest 指定的 0..N-1 分片合并；缺片、乱序、额外分片及被篡改的分片均不能被静默接受。
    for (let i = 0; i < meta.parts; i++){
      const part = path.join(TMP, `${id}.part.${i}`);
      if (!fs.existsSync(part)) throw Object.assign(new Error(`missing upload part ${i}`), { code: 400 });
      const expectedPartHash = meta.partHashes && meta.partHashes[String(i)];
      if (!expectedPartHash || await hashFile(part) !== expectedPartHash) throw Object.assign(new Error(`upload part ${i} integrity check failed`), { code:400 });
      for await (const chunk of fs.createReadStream(part)){
        totalHash.update(chunk);
        size += chunk.length;
        if (size > MAX_FILE || size > meta.size) throw Object.assign(new Error('upload size exceeded'), { code: 413 });
        let off = 0;
        while (off < chunk.length) off += fs.writeSync(fd, chunk, off, chunk.length - off);
      }
    }
  }catch (e){
    try{ fs.closeSync(fd); }catch (e2){}
    try{ fs.unlinkSync(tmpOut); }catch (e2){}
    throw e;
  }
  try{fs.fsyncSync(fd);}catch(e){}
  fs.closeSync(fd);
  if (size !== meta.size){
    try{ fs.unlinkSync(tmpOut); }catch(e){}
    throw Object.assign(new Error(`upload size mismatch: expected ${meta.size}, got ${size}`), { code: 400 });
  }
  const actualHash = totalHash.digest('hex');
  if (/^[0-9a-f]{64}$/i.test(String(meta.fingerprint || '')) && actualHash !== meta.fingerprint.toLowerCase()){
    try{ fs.unlinkSync(tmpOut); }catch(e){}
    throw Object.assign(new Error('upload fingerprint verification failed'), { code:400 });
  }
  const rec = db.items[id];
  const sameCurrent = !!(meta.fingerprint && /^[0-9a-f]{64}$/i.test(meta.fingerprint) && hashLookup(ownerId, meta.fingerprint) === id);
  const snapshotBytes = VERSION_MAX && rec && rec.hasContent && !sameCurrent && fs.existsSync(final) ? (fs.statSync(final).size || 0) : 0;
  if (used(id, ownerId) + size + snapshotBytes > quotaFor(ownerId)){
    try{ fs.unlinkSync(tmpOut); }catch(e){}
    throw Object.assign(new Error('quota exceeded'), { code: 413 });
  }
  const previousRec=JSON.parse(JSON.stringify(rec||{})), previousRev=db.rev, previousSpaceRev={...(db.spaceRev||{})};
  let pendingPath=null, blobCommitted=false, metadataCommitted=false;
  try{
    if(snapshotBytes)await snapshotCurrent(id,rec);
    rec.hasContent=true; rec.size=size; rec.modified=new Date().toISOString();
    rec._rev=bumpRevision(ownerId);
    if(meta.mime&&!rec.mime)rec.mime=meta.mime;
    const nonce=crypto.randomBytes(12).toString('hex');
    const pendingName=`db.json.pending-${nonce}`; pendingPath=path.join(DIR,pendingName);
    atomicWriteFileSync(pendingPath,JSON.stringify(db),0o600);
    atomicWriteFileSync(DB_TXN_FILE,JSON.stringify({version:1,id,ownerId,size,sha256:actualHash,pending:pendingName,created:Date.now()}),0o600);
    fs.renameSync(tmpOut,final); blobCommitted=true; fsyncDirectorySync(BLOBS);
    fs.renameSync(pendingPath,DBF); metadataCommitted=true; fsyncDirectorySync(DIR); dbDiskSignature=dbFileSignature();
    try{fs.unlinkSync(DB_TXN_FILE);}catch(e){} fsyncDirectorySync(DIR);
  }catch(e){
    // Once the new blob is visible, never roll back metadata in memory or erase the recovery journal.
    // Prefer completing the pending DB rename immediately; otherwise fail closed until restart recovery.
    if(blobCommitted && !metadataCommitted){
      try{
        if(pendingPath && fs.existsSync(pendingPath) && fs.existsSync(final) && fs.statSync(final).size===size && hashFileSync(final)===actualHash){
          fs.renameSync(pendingPath,DBF); metadataCommitted=true; dbDiskSignature=dbFileSignature(); fsyncDirectorySync(DIR);
          try{fs.unlinkSync(DB_TXN_FILE);}catch(e2){}
        }
      }catch(e2){}
      if(!metadataCommitted){databaseRecoveryRequired=true;throw Object.assign(new Error('文件内容已提交，但数据库提交需要恢复；服务已暂停写入，请重启以自动恢复'),{code:500});}
    }
    if(!blobCommitted){
      for(const k of Object.keys(rec||{}))delete rec[k]; Object.assign(rec,previousRec);
      db.rev=previousRev; db.spaceRev=previousSpaceRev;
      try{fs.unlinkSync(tmpOut);}catch(e2){}
      if(pendingPath)try{fs.unlinkSync(pendingPath);}catch(e2){}
      try{fs.unlinkSync(DB_TXN_FILE);}catch(e2){}
    }
    if(metadataCommitted){
      for(let i=0;i<meta.parts;i++)try{fs.unlinkSync(path.join(TMP,`${id}.part.${i}`));}catch(e2){}
      try{fs.unlinkSync(path.join(TMP,id+'.upload.json'));}catch(e2){}
      uploads.delete(id);
      return size;
    }
    throw Object.assign(new Error('upload commit failed: '+String(e.message||e)),{code:500});
  }
  for (let i = 0; i < meta.parts; i++){ try{ fs.unlinkSync(path.join(TMP, `${id}.part.${i}`)); }catch(e){} }
  try{ fs.unlinkSync(path.join(TMP, id + '.upload.json')); }catch(e){}
  uploads.delete(id);
  return size;
}

/* ── 主服务 ───────────────────────────────────────────── */
async function handleRequest(req, res) {
  res.setHeader('Access-Control-Allow-Origin', ORIGIN);
  res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,Range,Depth,Destination,Overwrite,Timeout,Lock-Token,If,If-Match,If-None-Match,If-Range,Content-Range');
  res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS,PROPFIND,MKCOL,MOVE,COPY,LOCK,UNLOCK,PROPPATCH');
  res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges,Content-Range,Content-Length,ETag,DAV,Lock-Token,X-Yunshu-Rev,X-Download-Ack-Token');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  if (req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  const u = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS'){
    if (/^\/dav(\/|$)/.test(u.pathname)) res.setHeader('DAV', '1, 2');
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    return res.end();
  }
  const p = u.pathname.split('/').filter(Boolean);
  const auth = (req.headers.authorization || '').replace(/^Bearer /, '') || u.searchParams.get('token') || '';

  /* 公开端点：健康检查 / 分享 / 静态首页 */
  if (p[0] === 'health' && req.method === 'GET') return send(res, 200, {
    ok: true, name: 'yunshu', version: 8,
    accessMode: ACCESS_MODE, publicMode: PUBLIC_MODE, publicName: PUBLIC_NAME,
    uptime: Math.round(process.uptime()),
    features: { dedup: true, zip: true, share: true, incremental: true, range: true, resume: true, personalSpaces:!PUBLIC_MODE, publicDrop:PUBLIC_MODE, downloadQueue:true, durableDownloads:true, rangeDownloads:true, downloadAck:true },
  });

  if (p[0] === 's' && p[1] && (req.method === 'GET' || req.method === 'POST')){
    if (!validShareSlug(p[1])) return send(res,404,{error:'分享不存在或已过期'});
    const shSlug = p[1];
    let sh = shareValid(shares()[shSlug]);
    if (!sh) return send(res, 404, { error: '分享不存在或已过期' });
    /* 提取码暴力破解防护：先限速后验码（限流期间正确码也拦）
       per-IP 8 次/分 + per-slug 20 次/10 分 */
    const ip0 = req.socket.remoteAddress || '?', t0 = Date.now();
    const r0 = (fails.get(ip0) || []).filter(t => t0 - t < 60000);
    const s0 = (shareFails.get(shSlug) || []).filter(t => t0 - t < 600000);
    if (r0.length >= 8 || s0.length >= 20) return send(res, 429, { error: 'too many attempts' });
    if (!shareAuth(u, sh)){
      r0.push(t0); fails.set(ip0, r0);
      s0.push(t0); shareFails.set(shSlug, s0);
      return send(res, 401, { error: 'code', message: '需要提取码' });
    }
    shareFails.delete(shSlug);
    if (!p[2]){
      if (req.method !== 'GET') return send(res, 405, { error:'method not allowed' });
      /* E43: 访问次数在写锁内原子累加；超过上限返回 410，不泄露文件列表 */
      const access = await withDbWriteLock(() => {
        const live = db.shares[shSlug];
        if (!shareValid(live)) return { invalid:true };
        const max = Math.max(0, Number(live.maxAccess) || 0);
        const count = Math.max(0, Number(live.accessCount) || 0);
        if (max > 0 && count >= max) return { limited:true, max };
        live.accessCount = count + 1;
        live.lastAccess = new Date().toISOString();
        save();
        return { share:live, count:live.accessCount, max };
      });
      if (access.invalid) return send(res, 404, { error:'分享不存在或已过期' });
      if (access.limited) return send(res, 410, { error:'分享访问次数已达上限', code:'access-limit', maxAccess:access.max });
      sh = access.share;
      const items = sh.perm === 'drop' ? [] : shareItems(sh.slug).map(it => ({
        id: it.id, name: it.name, kind: it.kind, size: it.size || 0,
        modified: it.modified, mime: it.mime || null, parent: it.parent,
        hasContent: !!(it.hasContent), path: sharePath(it, sh.ownerId || 'admin'),
      }));
      const dropTarget = sh.perm === 'drop' && Array.isArray(sh.ids) && sh.ids.length === 1 && db.items[sh.ids[0]]
        ? { id: sh.ids[0], name: db.items[sh.ids[0]].name } : null;
      return send(res, 200, {
        slug: sh.slug, name: sh.name || '云枢分享', perm: sh.perm || 'download',
        codeRequired: !!sh.code, expires: sh.expires || null,
        accessCount: access.count, maxAccess: access.max,
        remaining: access.max > 0 ? Math.max(0, access.max - access.count) : null,
        drop: sh.perm === 'drop', dropTarget, dropMaxBytes: Math.min(MAX_FILE, 64 * 1024 * 1024),
        items,
      });
    }
    /* E43: 投递链接只接收文件，不返回分享内文件列表；大小上限 64MB。 */
    if (p[2] === 'upload' && req.method === 'POST'){
      if (sh.perm !== 'drop') return send(res, 403, { error:'该分享不允许上传' });
      const targetId = Array.isArray(sh.ids) && sh.ids.length === 1 ? sh.ids[0] : '';
      const folder = targetId && db.items[targetId];
      const owner = String(sh.ownerId || 'admin');
      if (!folder || folder.kind !== 'folder' || folder.trashed || !itemOwnedBy(folder, owner)) {
        return send(res, 409, { error:'接收文件夹已不可用' });
      }
      const MAX_DROP = Math.min(MAX_FILE, 64 * 1024 * 1024);
      const declared = Number(req.headers['content-length'] || 0);
      if (declared > MAX_DROP) return send(res, 413, { error:'投递文件不能超过 64MB', maxBytes:MAX_DROP });
      let rawName = String(u.searchParams.get('name') || req.headers['x-filename'] || '').trim();
      rawName = path.basename(rawName).replace(/[\x00-\x1f\x7f\\/:*?"<>|]/g, '_').trim().slice(0, 180);
      if (!validName(rawName)) return send(res, 400, { error:'文件名无效' });
      let buf;
      try{ buf = await body(req, MAX_DROP + 1); }
      catch(e){ return send(res, e && e.code === 413 ? 413 : 400, { error:'投递文件读取失败或超过 64MB' }); }
      if (!buf || !buf.length) return send(res, 400, { error:'空文件不能投递' });
      if (buf.length > MAX_DROP) return send(res, 413, { error:'投递文件不能超过 64MB', maxBytes:MAX_DROP });
      const id = 'f' + crypto.randomBytes(12).toString('hex');
      const targetAbs = path.join(BLOBS, safe(id));
      const tmpAbs = targetAbs + '.drop.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
      try{ fs.writeFileSync(tmpAbs, buf, { mode:0o600 }); }
      catch(e){ return send(res, 500, { error:'投递写入失败' }); }
      let finalName = rawName;
      try{
        await withDbWriteLock(() => {
          if (used(undefined, owner) + buf.length > quotaFor(owner)) throw Object.assign(new Error('空间不足'), { code:413 });
          const liveShare = db.shares[shSlug];
          if (!liveShare || !shareValid(liveShare) || liveShare.perm !== 'drop') throw Object.assign(new Error('分享已失效'), { code:410 });
          const liveFolder = db.items[targetId];
          if (!liveFolder || liveFolder.kind !== 'folder' || liveFolder.trashed || !itemOwnedBy(liveFolder, owner)) throw Object.assign(new Error('接收文件夹已不可用'), { code:409 });
          const names = new Set(Object.values(db.items).filter(it => itemOwnedBy(it, owner) && it.parent === targetId && !it.trashed).map(it => it.name));
          if (names.has(finalName)){
            const dot = finalName.lastIndexOf('.');
            const stem = dot > 0 ? finalName.slice(0, dot) : finalName, ext = dot > 0 ? finalName.slice(dot) : '';
            let n = 2; while (names.has(stem + ' (' + n + ')' + ext) && n < 1000) n++;
            finalName = stem + ' (' + n + ')' + ext;
          }
          fs.renameSync(tmpAbs, targetAbs);
          db.items[id] = {
            id, ownerId:owner, name:finalName, kind:kindOf(finalName), parent:targetId,
            size:buf.length, modified:new Date().toISOString(), owner:'我', hasContent:true,
            mime:mimeOf(finalName), _rev:bumpRevision(owner),
          };
          save();
          auditRecord({actor:'share:' + shSlug,method:'SHARE_DROP_UPLOAD',path:'/s/' + shSlug + '/upload',status:201,owner,size:buf.length});
        });
      }catch(e){
        try{ fs.unlinkSync(tmpAbs); }catch(e2){}
        return send(res, e && e.code === 413 ? 413 : e && e.code === 410 ? 410 : 409, { error:String(e.message || '投递失败') });
      }
      setImmediate(() => indexHash(id));
      return send(res, 201, { ok:true, name:finalName, size:buf.length });
    }
    if (p[2] === 'content' && p[3]){
      if (!validId(p[3])) return send(res,404,{error:'not found'});
      const id = p[3];
      const allow = shareItems(sh.slug).some(it => it.id === id);
      if (!allow) return send(res, 404, { error: 'not found' });
      return serveBlob(req, res, id, sh.perm === 'download' && u.searchParams.get('download') === '1');
    }
    return send(res, 404, { error: 'not found' });
  }

  /* ── 登录与后台（公开入口 + 会话鉴权） ─────────────── */
  if (p[0] === 'auth'){
    /* 登录状态：公开，用来决定页面显示登录页还是后台 */
    if (p[1] === 'session' && req.method === 'GET'){
      if (PUBLIC_MODE){
        return send(res, 200, {
          authenticated: true, publicMode: true, user: PUBLIC_NAME, email: null, role: 'editor',
          isAdmin: false, adminUser: '', adminEmail: '', tokenHint: '', injectToken: false,
          publicName: PUBLIC_NAME, accountMode: 'public-drop',
          emailAuth: { registrationEnabled:false, emailConfigured:false, captchaConfigured:false, otpLoginEnabled:false, siteKey:'' },
          expiresIn: 0,
        });
      }
      const s = sessionOf(req, u);
      return send(res, 200, {
        authenticated: !!s,
        user: s ? s.user : null,
        email: s ? (s.userId && s.userId !== 'admin' ? ((db.users[s.userId] && db.users[s.userId].email) || null) : (normalizeEmail(CFG.adminEmail) || null)) : null,
        role: s ? (s.role || 'admin') : null,
        isAdmin: !!(s && (s.role || 'admin') === 'admin'),
        adminUser: ADMIN_USER,       // 兼容迁移用户名
        adminEmail: normalizeEmail(CFG.adminEmail),
        tokenHint: '',
        injectToken: !!CFG.injectToken,
        emailAuth: (()=>{const c=emailConfigPublic();return { registrationEnabled:c.registrationReady, emailConfigured:c.emailConfigured, captchaConfigured:c.captchaConfigured, otpLoginEnabled:c.otpLoginEnabled, siteKey:c.turnstileSiteKey }; })(),
        expiresIn: s ? Math.max(0, SESSION_TTL - (Date.now() - s.created)) : 0,
      });
    }
    /* E34：持久化设备会话管理；设备列表仅返回当前账户会话，不返回 Cookie/SID。 */
    if (p[1] === 'devices'){
      const me=currentMemberSession(req,u);
      if(!me)return send(res,401,{error:'请使用成员邮箱账户登录后管理设备'});
      if(req.method!=='GET'&&!authCsrfAllowed(req))return send(res,403,{error:'CSRF: origin mismatch'});
      if(p.length===2&&req.method==='GET'){
        const devices=listAccountSessions(me.account.id).map(record=>publicDeviceSession(record,me.session.sidKey));
        devices.sort((a,b)=>Number(b.seen)-Number(a.seen));
        return send(res,200,{devices,current:me.session.sessionId||null,sessionCount:devices.length,knownDevices:(me.account.securityDevices||[]).length,storage:'persistent',maxSessionsPerAccount:MAX_SESSIONS_PER_ACCOUNT});
      }
      if(p.length===3&&p[2]==='revoke-others'&&req.method==='POST'){
        const count=revokeAccountSessions(me.account.id,me.session.sidKey);
        auditRecord({actor:me.account.email,method:'SESSIONS_REVOKE_OTHERS',path:'/auth/devices/revoke-others',status:200,ip:req.socket.remoteAddress||'?',count});
        return send(res,200,{ok:true,revoked:count});
      }
      if(p.length===3&&p[2]==='revoke-all'&&req.method==='POST'){
        const count=revokeAccountSessions(me.account.id);
        clearSessionCookie(res);auditRecord({actor:me.account.email,method:'SESSIONS_REVOKE_ALL',path:'/auth/devices/revoke-all',status:200,ip:req.socket.remoteAddress||'?',count});
        return send(res,200,{ok:true,revoked:count});
      }
      if(p.length===3&&req.method==='DELETE'){
        const revoked=findAndRevokeAccountSession(me.account.id,p[2]);
        if(!revoked.removed)return send(res,404,{error:'设备会话不存在或已失效'});
        if(revoked.sidKey===me.session.sidKey)clearSessionCookie(res);
        auditRecord({actor:me.account.email,method:'SESSION_REVOKE',path:'/auth/devices/'+p[2],status:204,ip:req.socket.remoteAddress||'?',current:revoked.sidKey===me.session.sidKey});
        return send(res,204);
      }
      return send(res,405,{error:'method not allowed'});
    }
    /* E33：邮箱换绑必须同时证明旧邮箱、新邮箱和当前密码的控制权。 */
    if(p[1]==='email'&&p[2]==='change'&&p[3]==='send-code'&&req.method==='POST'){
      const me=currentMemberSession(req,u);if(!me)return send(res,401,{error:'请先登录成员账户'});
      if(!authCsrfAllowed(req))return send(res,403,{error:'CSRF: origin mismatch'});
      let r={};try{r=JSON.parse(await body(req,8192))||{};}catch(e){return send(res,400,{error:'请求格式无效'});}
      if(!verifyPassword(String(r.currentPassword||''),me.account))return send(res,401,{error:'当前密码不正确'});
      if(!me.account.email||!me.account.emailVerified)return send(res,409,{error:'当前账户没有已验证邮箱，暂不支持自助换绑'});
      const stage=String(r.stage||''),newEmail=normalizeEmail(r.newEmail||'');
      if(!['old','new'].includes(stage))return send(res,400,{error:'验证阶段无效'});
      let target=me.account.email,purpose='email_change_old';
      if(stage==='new'){
        if(!validEmail(newEmail)||newEmail===normalizeEmail(me.account.email))return send(res,400,{error:'请输入不同且有效的新邮箱地址'});
        if(normalizeEmail(CFG.adminEmail)&&newEmail===normalizeEmail(CFG.adminEmail))return send(res,409,{error:'该邮箱为管理员保留邮箱'});
        const occupied=accountByEmail(newEmail),nameCollision=Object.values(db.users||{}).find(a=>String(a.username||'').toLowerCase()===newEmail&&a.id!==me.account.id);if((occupied&&occupied.id!==me.account.id)||nameCollision)return send(res,409,{error:'新邮箱已被其他账户使用'});
        target=newEmail;purpose='email_change_new';
      }
      if(!CFG.emailApiKey||!CFG.emailFrom)return send(res,503,{error:'邮件服务尚未配置'});
      try{await issueAuthFlowCode(purpose,target,req.socket.remoteAddress||'?');}
      catch(e){return send(res,e.status||502,{error:e.status?e.message:'验证码邮件发送失败，请稍后重试'});}
      auditRecord({actor:me.account.email,method:stage==='old'?'EMAIL_CHANGE_OLD_CODE':'EMAIL_CHANGE_NEW_CODE',path:'/auth/email/change/send-code',status:200,ip:req.socket.remoteAddress||'?'});
      return send(res,200,{ok:true,expiresIn:600,resendAfter:60,message:'验证码已发送，请检查邮箱'});
    }
    if(p[1]==='email'&&p[2]==='change'&&p.length===3&&req.method==='POST'){
      const me=currentMemberSession(req,u);if(!me)return send(res,401,{error:'请先登录成员账户'});
      if(!authCsrfAllowed(req))return send(res,403,{error:'CSRF: origin mismatch'});
      let r={};try{r=JSON.parse(await body(req,8192))||{};}catch(e){return send(res,400,{error:'请求格式无效'});}
      const oldEmail=normalizeEmail(me.account.email||''),newEmail=normalizeEmail(r.newEmail||''),oldCode=String(r.oldCode||'').trim(),newCode=String(r.newCode||'').trim();
      if(!verifyPassword(String(r.currentPassword||''),me.account))return send(res,401,{error:'当前密码不正确'});
      if(!me.account.emailVerified||!validEmail(newEmail)||newEmail===oldEmail)return send(res,400,{error:'邮箱信息无效或未完成当前邮箱验证'});
      if(!/^\d{6}$/.test(oldCode)||!/^\d{6}$/.test(newCode))return send(res,400,{error:'请输入两组 6 位验证码'});
      if(normalizeEmail(CFG.adminEmail)&&newEmail===normalizeEmail(CFG.adminEmail))return send(res,409,{error:'该邮箱为管理员保留邮箱'});
      const occupied=accountByEmail(newEmail),nameCollision=Object.values(db.users||{}).find(a=>String(a.username||'').toLowerCase()===newEmail&&a.id!==me.account.id);if((occupied&&occupied.id!==me.account.id)||nameCollision)return send(res,409,{error:'新邮箱已被其他账户使用'});
      const codeError=consumeDurableOtpPair('email_change_old',oldEmail,oldCode,'email_change_new',newEmail,newCode);
      if(codeError)return send(res,400,{error:codeError});
      me.account.email=newEmail;me.account.username=newEmail;me.account.emailVerified=true;me.account.emailVerifiedAt=new Date().toISOString();me.account.emailChangedAt=new Date().toISOString();
      const revoked=revokeAccountSessions(me.account.id);
      save();clearSessionCookie(res);
      auditRecord({actor:newEmail,method:'EMAIL_CHANGE',path:'/auth/email/change',status:200,previousEmail:oldEmail,ip:req.socket.remoteAddress||'?',revokedSessions:revoked});
      const note=`你的云枢网盘账户邮箱已更换。\n时间：${new Date().toISOString()}\n原邮箱：${oldEmail}\n新邮箱：${newEmail}\n来源 IP：${req.socket.remoteAddress||'?'}\n\n如果不是本人操作，请尽快联系管理员。`;
      sendSecurityNotice(oldEmail,'云枢网盘：账户邮箱已变更',note).catch(e=>auditRecord({actor:newEmail,method:'SECURITY_NOTICE_FAILED',path:'/auth/notice',status:502,reason:String(e.message||e).slice(0,160)}));
      sendSecurityNotice(newEmail,'云枢网盘：新邮箱绑定成功',note).catch(e=>auditRecord({actor:newEmail,method:'SECURITY_NOTICE_FAILED',path:'/auth/notice',status:502,reason:String(e.message||e).slice(0,160)}));
      return send(res,200,{ok:true,email:newEmail,revokedSessions:revoked,message:'邮箱已更换，所有设备已退出，请使用新邮箱重新登录'});
    }
    /* E31：公开邮箱注册配置与验证码流程 */
    if (p[1] === 'config' && req.method === 'GET') { const c=emailConfigPublic(); return send(res,200,{registrationEnabled:c.registrationReady,emailConfigured:c.emailConfigured,captchaConfigured:c.captchaConfigured,otpLoginEnabled:c.otpLoginEnabled,siteKey:c.turnstileSiteKey}); }
    if (p[1] === 'register' && p[2] === 'send-code' && req.method === 'POST'){
      const ip=req.socket.remoteAddress||'?'; let r={}; try{r=JSON.parse(await body(req,8192))||{};}catch(e){return send(res,400,{error:'请求格式无效'});}
      const email=normalizeEmail(r.email);
      if(!CFG.registrationEnabled)return send(res,403,{error:'当前暂未开放自助注册'});
      if(!validEmail(email))return send(res,400,{error:'请输入有效邮箱地址'});
      if(normalizeEmail(CFG.adminEmail) && email===normalizeEmail(CFG.adminEmail))return send(res,409,{error:'该邮箱为管理员保留邮箱'});
      if(!CFG.emailApiKey||!CFG.emailFrom||!CFG.turnstileSiteKey||!CFG.turnstileSecretKey)return send(res,503,{error:'邮箱服务或人机验证尚未完成配置'});
      const human=await verifyHuman(r.captchaToken,ip); if(!human.ok)return send(res,400,{error:human.reason});
      if(accountByEmail(email)||accountByName(email))return send(res,409,{error:'该邮箱已注册或与旧账户标识冲突，请直接登录或联系管理员'});
      const reservation=authChallengeStart('register',email,ip,{perEmail:3,perIp:8});
      if(reservation.error)return send(res,reservation.status,{error:reservation.error});
      try{await sendRegistrationCode(email,reservation.code);authChallengeActivate(reservation.key,reservation.digest);}catch(e){authChallengeRemove(reservation.key,reservation.digest);auditRecord({actor:'unknown',method:'REGISTER_CODE_SEND',path:'/auth/register/send-code',status:502,ip});return send(res,502,{error:'验证码邮件发送失败，请检查邮件服务配置'});}
      auditRecord({actor:'unknown',method:'REGISTER_CODE_SEND',path:'/auth/register/send-code',status:200,ip}); return send(res,200,{ok:true,expiresIn:600,resendAfter:60});
    }
    if (p[1] === 'register' && !p[2] && req.method === 'POST'){
      const ip=req.socket.remoteAddress||'?'; let r={}; try{r=JSON.parse(await body(req,8192))||{};}catch(e){return send(res,400,{error:'请求格式无效'});}
      const email=normalizeEmail(r.email), password=String(r.password||''), code=String(r.code||'').trim();
      if(!CFG.registrationEnabled)return send(res,403,{error:'当前暂未开放自助注册'});
      if(!validEmail(email))return send(res,400,{error:'请输入有效邮箱地址'});
      if(normalizeEmail(CFG.adminEmail) && email===normalizeEmail(CFG.adminEmail))return send(res,409,{error:'该邮箱为管理员保留邮箱'});
      if(password.length<10||password.length>256)return send(res,400,{error:'密码长度需为 10–256 个字符'});
      if(!/^\d{6}$/.test(code))return send(res,400,{error:'请输入 6 位邮箱验证码'});
      if(!recordAuthLimit('register-attempt-ip',ip,60*60*1000,10))return send(res,429,{error:'注册尝试过于频繁，请稍后再试'});
      const human=await verifyHuman(r.captchaToken,ip); if(!human.ok)return send(res,400,{error:human.reason});
      if(accountByEmail(email)||accountByName(email))return send(res,409,{error:'该邮箱已注册或与旧账户标识冲突，请直接登录'});
      const codeError=consumeDurableOtp('register',email,code);if(codeError)return send(res,codeError.includes('次数过多')?429:400,{error:codeError});
      const id=newAccountId(),salt=crypto.randomBytes(16).toString('hex'),quotaBytes=2*1024**3;
      const account={id,username:email,email,role:'editor',quotaBytes,salt,passwordHash:passwordDigest(password,salt),enabled:true,emailVerified:true,emailVerifiedAt:new Date().toISOString(),created:new Date().toISOString(),lastLogin:new Date().toISOString()};
      db.users[id]=account;
      const createdSession=createAccountSession(req,{id,user:email,role:'editor'},account,r.deviceId,{notify:false}); save();
      const secure=!!req.socket.encrypted||String(req.headers['x-forwarded-proto']||'').split(',')[0].trim()==='https'; setSessionCookie(res,createdSession.sid,Math.floor(SESSION_TTL/1000),secure);
      auditRecord({actor:email,method:'REGISTER',path:'/auth/register',status:201,ip,role:'editor'});
      return send(res,201,{ok:true,user:email,role:'editor',expiresIn:SESSION_TTL});
    }
    /* E32/E40：已验证邮箱的一次性登录与密码重置。邮件服务是硬前提；Turnstile 配置后强制校验，未配置则依赖邮箱/IP 双限流。 */
    if ((p[1] === 'login' && p[2] === 'send-code' || p[1] === 'password' && p[2] === 'reset' && p[3] === 'send-code') && req.method === 'POST'){
      const purpose=p[1]==='login'?'login':'reset', ip=req.socket.remoteAddress||'?'; let r={};
      try{r=JSON.parse(await body(req,8192))||{};}catch(e){return send(res,400,{error:'请求格式无效'});}
      const email=normalizeEmail(r.email);
      if(!validEmail(email))return send(res,400,{error:'请输入有效邮箱地址'});
      if(!CFG.emailApiKey||!CFG.emailFrom)return send(res,503,{error:'邮件服务尚未配置，请管理员在后台「邮件与验证码」中完成配置'});
      if(CFG.turnstileSiteKey&&CFG.turnstileSecretKey){
        const human=await verifyHuman(r.captchaToken,ip);if(!human.ok)return send(res,400,{error:human.reason});
      }
      const account=accountByEmail(email);
      const adminEmail=normalizeEmail(CFG.adminEmail);
      const adminLogin=purpose==='login'&&!!adminEmail&&email===adminEmail;
      // 对外统一响应，避免通过接口枚举已注册邮箱；仅对启用且已验证邮箱的账户或管理员邮箱发送邮件。
      if(adminLogin||(account&&account.enabled!==false&&account.emailVerified)){
        try{await issueAuthFlowCode(purpose,email,ip);}catch(e){return send(res,e.status||502,{error:e.status?e.message:'验证码邮件发送失败，请稍后重试'});}
      }else{
        if(!recordAuthLimit('opaque-auth-send-ip',ip,3600000,8))return send(res,429,{error:'请求过于频繁，请稍后再试'});
      }
      return send(res,200,{ok:true,message:'如果该邮箱已验证且账户可用，验证码邮件将很快送达',expiresIn:600,resendAfter:60});
    }
    if (p[1] === 'login' && p[2] === 'code' && req.method === 'POST'){
      const ip=req.socket.remoteAddress||'?';if(loginBlocked(ip))return send(res,429,{error:'尝试过于频繁，请 5 分钟后再试'});
      let r={};try{r=JSON.parse(await body(req,8192))||{};}catch(e){return send(res,400,{error:'请求格式无效'});}
      const email=normalizeEmail(r.email),code=String(r.code||'').trim();if(!validEmail(email)||!/^\d{6}$/.test(code))return send(res,400,{error:'邮箱或验证码格式无效'});
      const err=consumeAuthFlowCode('login',email,code);if(err){loginFailed(ip);return send(res,401,{error:err});}
      const adminEmail=normalizeEmail(CFG.adminEmail);
      const adminLogin=!!adminEmail&&email===adminEmail;
      const account=adminLogin?null:accountByEmail(email);
      if(!adminLogin&&(!account||account.enabled===false||!account.emailVerified)){loginFailed(ip);return send(res,401,{error:'邮箱或验证码不正确，或账户不可用'});}
      const principal=adminLogin?{id:'admin',user:adminEmail,role:'admin'}:{id:account.id,user:email,role:account.role||'viewer'};
      const createdSession=createAccountSession(req,principal,account,r.deviceId);
      if(account){account.lastLogin=new Date().toISOString();save();}
      const secure=!!req.socket.encrypted||String(req.headers['x-forwarded-proto']||'').split(',')[0].trim()==='https';setSessionCookie(res,createdSession.sid,Math.floor(SESSION_TTL/1000),secure);
      auditRecord({actor:email,method:'LOGIN_OTP',path:'/auth/login/code',status:200,ip,role:principal.role});return send(res,200,{ok:true,user:email,role:principal.role,expiresIn:SESSION_TTL});
    }
    if (p[1] === 'password' && p[2] === 'reset' && !p[3] && req.method === 'POST'){
      let r={};try{r=JSON.parse(await body(req,8192))||{};}catch(e){return send(res,400,{error:'请求格式无效'});}
      const email=normalizeEmail(r.email),code=String(r.code||'').trim(),password=String(r.newPassword||'');
      if(!validEmail(email)||!/^\d{6}$/.test(code))return send(res,400,{error:'邮箱或验证码格式无效'});
      if(password.length<10||password.length>256)return send(res,400,{error:'新密码长度需为 10–256 个字符'});
      const err=consumeAuthFlowCode('reset',email,code);if(err)return send(res,400,{error:err});
      const account=accountByEmail(email);if(!account||account.enabled===false||!account.emailVerified)return send(res,400,{error:'账户不可用，请联系管理员'});
      const salt=crypto.randomBytes(16).toString('hex');account.salt=salt;account.passwordHash=passwordDigest(password,salt);account.passwordChangedAt=new Date().toISOString();save();
      revokeAccountSessions(account.id);
      auditRecord({actor:email,method:'PASSWORD_RESET',path:'/auth/password/reset',status:200,ip:req.socket.remoteAddress||'?',role:account.role});
      sendSecurityNotice(email,'云枢网盘：账户密码已重置',`你的云枢网盘账户密码已重置。\n时间：${new Date().toISOString()}\n来源 IP：${req.socket.remoteAddress||'?'}\n\n如果不是本人操作，请立即联系管理员。`).catch(e=>auditRecord({actor:email,method:'SECURITY_NOTICE_FAILED',path:'/auth/notice',status:502,reason:String(e.message||e).slice(0,160)}));
      return send(res,200,{ok:true,message:'密码已重置，请使用新密码登录'});
    }
    /* 登录：邮箱 + 密码；旧账号在绑定邮箱前暂保留用户名迁移入口 */
    if (p[1] === 'login' && req.method === 'POST'){
      const ip = req.socket.remoteAddress || '?';
      if (loginBlocked(ip)){ auditRecord({ actor:'unknown', method:'LOGIN', path:'/auth/login', status:429, ip }); return send(res, 429, { error: '尝试过于频繁，请 5 分钟后再试' }); }
      let r = {};
      try{ r = JSON.parse(await body(req, 4096)) || {}; }catch (e) { return send(res, 400, { error: 'bad request' }); }
      const user = String(r.email || r.user || ADMIN_USER).trim();
      const emailInput = normalizeEmail(r.email || '');
      const pass = String(r.token || r.password || '');
      let account = emailInput ? accountByEmail(emailInput) : (CFG.allowLegacyUsernameLogin ? accountByName(user) : null);
      if (!emailInput && account && account.email) account = null; // 已绑定邮箱的账户禁止继续使用旧用户名登录
      let principal = null;
      if (account){
        if (account.enabled !== false && verifyPassword(pass, account)) principal = { id:account.id, user:account.email || account.username, role:account.role || 'viewer' };
      }else if (normalizeEmail(CFG.adminEmail) && emailInput === normalizeEmail(CFG.adminEmail) && TOKEN && same(pass, TOKEN)){
        principal = { id:'admin', user:normalizeEmail(CFG.adminEmail), role:'admin' };
      }else if (!normalizeEmail(CFG.adminEmail) && user.toLowerCase() === ADMIN_USER.toLowerCase() && TOKEN && same(pass, TOKEN)){
        principal = { id:'admin', user:ADMIN_USER, role:'admin' };
      }
      if (!principal){
        loginFailed(ip);
        auditRecord({ actor:user || 'unknown', method:'LOGIN', path:'/auth/login', status:401, ip });
        return send(res, 401, { error: '用户名或密码/令牌不正确，或账户已停用' });
      }
      const createdSession = createAccountSession(req,principal,account,r.deviceId);
      if (account){ account.lastLogin = new Date().toISOString(); save(); }
      const secure = !!req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
      setSessionCookie(res, createdSession.sid, Math.floor(SESSION_TTL / 1000), secure);
      auditRecord({ actor:principal.user, method:'LOGIN', path:'/auth/login', status:200, ip, role:principal.role });
      return send(res, 200, { ok: true, user: principal.user, role:principal.role, expiresIn: SESSION_TTL });
    }
    if (p[1] === 'logout' && req.method === 'POST'){
      const s = sessionOf(req, u);
      if (s){ revokeSessionByKey(s.sidKey); auditRecord({ actor:s.user, method:'LOGOUT', path:'/auth/logout', status:200, ip:req.socket.remoteAddress || '?' }); }
      clearSessionCookie(res);
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'not found' });
  }

  /* 静态首页（公开，令牌由注入或设置面板提供） */
  if ((p.length === 0 || (p[0] === 'index.html' && !p[1])) && req.method === 'GET'){
    if (!CFG.serveStatic) return send(res, 404, { error: 'not found' });
    return serveIndex(req, res);
  }
  if (p[0] === 'favicon.ico') return send(res, 204);
  /* PWA：manifest 与图标（公开） */
  if (p[0] === 'manifest.json' && req.method === 'GET'){
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    return res.end(JSON.stringify({
      name: '云枢 · 网盘', short_name: '云枢', description: '纸本档案美学的网盘',
      start_url: '/', scope: '/', display: 'standalone',
      background_color: '#faf6ed', theme_color: '#b4472e',
      icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
    }));
  }
  if (p[0] === 'icon.svg' && req.method === 'GET'){
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
    return res.end("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 64 64\"><rect x=\"2\" y=\"2\" width=\"60\" height=\"60\" rx=\"14\" fill=\"#b4472e\"/><text x=\"32\" y=\"45\" font-size=\"34\" text-anchor=\"middle\" fill=\"#faf6ed\" font-family=\"Georgia,serif\">云</text></svg>");
  }

  /* ── WebDAV（自带 Basic/令牌/会话认证，挂载网盘用） ── */
  if (p[0] === 'dav'){
    if (PUBLIC_MODE) return send(res, 404, { error:'public mode does not expose WebDAV' });
    if (['PUT','DELETE','MKCOL','MOVE','COPY','PROPPATCH','LOCK','UNLOCK'].includes(req.method)) res.once('finish',()=>auditRecord({ actor:'webdav', method:req.method, path:u.pathname, status:res.statusCode, ip:req.socket.remoteAddress || '?' }));
    return davHandle(req, res, u, p.slice(1));
  }

  /* 其余端点需要令牌（Bearer token 或登录会话 cookie） */
  const ip = req.socket.remoteAddress || '?';
  const now = Date.now();
  const recent = (fails.get(ip) || []).filter(t => now - t < 60000);
  if (recent.length >= 8) return send(res, 429, { error: 'too many attempts' });
  const sess = PUBLIC_MODE ? null : sessionOf(req, u);
  const tokenOk = !PUBLIC_MODE && !!TOKEN && same(auth, TOKEN);
  const authed = PUBLIC_MODE || tokenOk || !!sess;
  if (!authed){
    recent.push(now); fails.set(ip, recent);
    return send(res, 401, { error: 'unauthorized' });
  }
  req._session = sess || null;
  req._principal = PUBLIC_MODE
    ? { id:PUBLIC_OWNER, username:PUBLIC_NAME, role:'editor' }
    : (sess ? { id:sess.userId || 'admin', username:sess.user, role:sess.role || 'admin' } : { id:'admin', username:ADMIN_USER, role:'admin' });
  req._ownerId = ownerOf(req._principal);
  const ownerId = req._ownerId;
  const isWriteRequest = ['POST','PUT','PATCH','DELETE','MKCOL','MOVE','COPY','PROPPATCH','LOCK','UNLOCK'].includes(req.method);
  // ZIP job creation only prepares a read-only download of existing workspace entries; viewers may use it.
  const isReadOnlyZipPost = req.method === 'POST' && p[0] === 'zip' && !p[1];
  const isDownloadQueueMutation = ['POST','PATCH','DELETE'].includes(req.method) && p[0] === 'downloads';
  if (isWriteRequest && !roleCanWrite(req._principal.role) && !isReadOnlyZipPost && !isDownloadQueueMutation) return send(res, 403, { error:'read-only account', code:'ROLE_READ_ONLY' });
  if ((p[0] === 'export' || p[0] === 'import' || p[0] === 'admin') && req._principal.role !== 'admin') return send(res, 403, { error:'administrator role required' });
  if (['POST','PUT','PATCH','DELETE','MKCOL','MOVE','COPY','PROPPATCH','LOCK','UNLOCK'].includes(req.method) && !(p[0] === 'uploads' && p[2] === 'parts')){
    res.once('finish',()=>auditRecord({ actor:sess ? sess.user : 'token', method:req.method, path:u.pathname, status:res.statusCode, ip:req.socket.remoteAddress || '?' }));
  }
  /* 仅会话 Cookie 认证的写操作：校验 Origin，防 CSRF */
  if (!tokenOk && sess && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)){
    const origin = String(req.headers.origin || '');
    const referer = String(req.headers.referer || '');
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    let sourceHost = '';
    try{ sourceHost = origin && origin !== 'null' ? new URL(origin).host : (referer ? new URL(referer).host : ''); }catch (e){}
    if (sourceHost){
      if (sourceHost !== String(req.headers.host || '')) return send(res, 403, { error: 'CSRF: origin mismatch' });
    }else if (fetchSite !== 'same-origin'){
      return send(res, 403, { error: 'CSRF: missing same-origin context' });
    }
  }
  /* JSON 体端点只接受 application/json（挡住表单 CSRF 与误用） */
  const wantsJson = (req.method === 'POST' || req.method === 'PATCH') &&
    (p[0] === 'files' || p[0] === 'shares' || p[0] === 'zip' ||
     (p[0] === 'uploads' && (p[1] === 'check' || p[2] === 'complete')) || p[0] === 'downloads');
  if (wantsJson && !/application\/json/i.test(String(req.headers['content-type'] || ''))){
    return send(res, 415, { error: 'expecting application/json' });
  }

  try{
    if (p[0] === 'me' && req.method === 'GET'){
      const account = ownerId === 'admin' ? null : db.users[ownerId];
      const quota = account ? (Number.isFinite(Number(account.quotaBytes)) && Number(account.quotaBytes)>0 ? Number(account.quotaBytes) : 2*1024**3) : QUOTA;
      return send(res, 200, { quota, used: used(undefined, ownerId), maxFile: MAX_FILE, name: '云枢', version: 8, share: true, zip: true, versions:VERSION_MAX > 0, rev: currentRevision(ownerId), user:req._principal.username, role:req._principal.role, accountMode:PUBLIC_MODE?'public-drop':'personal-spaces', publicMode:PUBLIC_MODE, spaceId:ownerId });
    }

    /* ── E30 持久化下载队列 ── */
    if(p[0]==='downloads'){
      if(p[1] && !validId(p[1])) return send(res,404,{error:'download job not found'});
      if(p.length===1 && req.method==='GET'){
        const jobs=[...downloadJobs.values()].filter(j=>String(j.ownerId)===ownerId&&Number(j.expires)>Date.now()).sort((a,b)=>b.created-a.created).map(downloadPublic);
        return send(res,200,{jobs,limit:DOWNLOAD_MAX_PER_OWNER});
      }
      if(p.length===1 && req.method==='POST'){
        const r=JSON.parse(await body(req,128*1024))||{};
        const ids=Array.isArray(r.ids)?r.ids.filter(validId):[];
        if(!ids.length||ids.length>100||ids.some(id=>!itemOwnedBy(db.items[id],ownerId)||db.items[id].trashed)) return send(res,404,{error:'项目不存在或无权访问'});
        const ownedJobs=[...downloadJobs.values()].filter(j=>String(j.ownerId)===ownerId&&Number(j.expires)>Date.now()&&!['cancelled','failed'].includes(j.status));
        if(ownedJobs.length>=DOWNLOAD_MAX_PER_OWNER) return send(res,429,{error:'下载队列已满，请清理已完成任务',code:'DOWNLOAD_QUEUE_FULL'});
        let plan; try{plan=buildDownloadPlan(ids,ownerId,r.name);}catch(e){return send(res,e.code===413?413:(e.code===404?404:(e.code===409?409:400)),{error:String(e.message||e)});}
        const projected=plan.totalBytes + (plan.archive ? plan.entries.length*128+65536 : 0);
        const cacheUsed=[...downloadJobs.values()].filter(j=>Number(j.expires)>Date.now()&&!['cancelled','failed'].includes(j.status)).reduce((n,j)=>n+Number(j.payloadSize||j.totalBytes||0)+(j.archive?65536:0),0);
        if(cacheUsed+projected>DOWNLOAD_CACHE_LIMIT) return send(res,507,{error:'下载快照缓存空间不足，请清理已完成任务或提高 downloadCacheGB',code:'DOWNLOAD_CACHE_FULL'});
        const id='dl'+crypto.randomBytes(14).toString('hex'), now=Date.now();
        const job={id,ownerId, ...plan, status:'queued', ranges:[], payloadSize:0, sha256:'', error:'', created:now,updated:now,expires:now+DOWNLOAD_TTL_MS};
        downloadJobs.set(id,job);
        try{saveDownloadJobs();}catch(e){downloadJobs.delete(id);return send(res,500,{error:'下载任务无法持久化'});}
        pumpDownloadJobs();
        auditRecord({actor:req._principal.username,method:'DOWNLOAD_CREATE',path:'/downloads/'+id,status:201,items:ids.length});
        return send(res,201,downloadPublic(job));
      }
      if(p[1] && p.length===2 && req.method==='GET'){
        const job=downloadJobs.get(p[1]);
        if(!job||String(job.ownerId)!==ownerId||Number(job.expires)<=Date.now()) return send(res,404,{error:'download job not found'});
        return send(res,200,downloadPublic(job));
      }
      if(p[1] && p[2]==='content' && p.length===3 && (req.method==='GET'||req.method==='HEAD')){
        const job=downloadJobs.get(p[1]);
        if(!job||String(job.ownerId)!==ownerId||Number(job.expires)<=Date.now()) return send(res,404,{error:'download job not found'});
        if(job.status==='queued'||job.status==='preparing') return send(res,202,{error:'download snapshot is preparing',code:'DOWNLOAD_PREPARING',job:downloadPublic(job)});
        return serveDownloadPayload(req,res,job);
      }
      if(p[1] && p.length===2 && req.method==='PATCH'){
        const job=downloadJobs.get(p[1]);
        if(!job||String(job.ownerId)!==ownerId||Number(job.expires)<=Date.now()) return send(res,404,{error:'download job not found'});
        const r=JSON.parse(await body(req,16*1024))||{}, action=String(r.action||'');
        if(action==='pause'){
          if(!['ready','downloading'].includes(job.status)) return send(res,409,{error:'任务仍在准备或当前状态无法暂停'});
          job.status='paused'; job.updated=Date.now();
          const active=activeDownloadResponses.get(job.id); if(active) for(const response of [...active]) try{response.destroy();}catch(e){}
          try{saveDownloadJobs();}catch(e){return send(res,500,{error:'任务状态保存失败'});}
          return send(res,200,downloadPublic(job));
        }
        if(action==='resume'){
          if(job.status!=='paused') return send(res,409,{error:'只有已暂停任务可以继续'});
          if(!fs.existsSync(downloadPayloadPath(job.id))) return send(res,410,{error:'下载快照已丢失'});
          job.status='ready'; job.updated=Date.now(); saveDownloadJobs();
          return send(res,200,downloadPublic(job));
        }
        if(action==='ack'){
          const ackToken=String(r.token||'');
          const pending=(job.pendingRanges||[]).find(x=>x.token===ackToken&&Number(x.expires)>Date.now());
          if(!pending) return send(res,409,{error:'下载区间确认凭据无效或已过期',code:'DOWNLOAD_ACK_INVALID'});
          job.pendingRanges=(job.pendingRanges||[]).filter(x=>x.token!==ackToken);
          job.ranges=normalizeByteRanges([...(job.ranges||[]),[pending.start,pending.end]],Number(job.payloadSize||0));
          job.status=downloadCoveredBytes(job)>=Number(job.payloadSize||0)?'completed':(activeDownloadResponses.has(job.id)?'downloading':'ready');
          job.updated=Date.now(); saveDownloadJobs();
          return send(res,200,downloadPublic(job));
        }
        if(action==='retry'){
          if(job.status!=='failed') return send(res,409,{error:'只有失败任务可以重试'});
          let plan; try{plan=buildDownloadPlan(job.ids,ownerId,job.name);}catch(e){return send(res,e.code===413?413:409,{error:String(e.message||e)});}
          try{fs.unlinkSync(downloadPayloadPath(job.id));}catch(e){}
          Object.assign(job,plan,{status:'queued',ranges:[],payloadSize:0,sha256:'',error:'',updated:Date.now()}); saveDownloadJobs(); pumpDownloadJobs();
          return send(res,202,downloadPublic(job));
        }
        return send(res,400,{error:'unsupported download action'});
      }
      if(p[1] && p.length===2 && req.method==='DELETE'){
        const job=downloadJobs.get(p[1]);
        if(!job||String(job.ownerId)!==ownerId) return send(res,404,{error:'download job not found'});
        job.status='cancelled'; job.updated=Date.now();
        const active=activeDownloadResponses.get(job.id); if(active) for(const response of [...active]) try{response.destroy();}catch(e){}
        try{fs.unlinkSync(downloadPayloadPath(job.id));}catch(e){}
        try{saveDownloadJobs();}catch(e){return send(res,500,{error:'任务状态保存失败'});}
        return send(res,204);
      }
    }

    /* ── E23/E24 成员账户管理：每个账户拥有独立私有空间 ── */
    /* E40：管理员可视化配置邮件验证码；密钥只写不读，接口只返回是否已配置。 */
    if (p[0] === 'admin' && p[1] === 'email-config'){
      if (req._principal.role !== 'admin') return send(res,403,{error:'administrator role required'});
      if (p.length === 2 && req.method === 'GET') return send(res,200,{ok:true,emailAuth:emailConfigPublic()});
      if (p.length === 3 && p[2] === 'test' && req.method === 'POST'){
        const ip=req.socket.remoteAddress||'?';
        let r={};try{r=JSON.parse(await body(req,8192))||{};}catch(e){return send(res,400,{error:'请求格式无效'});}
        const to=normalizeEmail(r.to||CFG.adminEmail||'');
        if(!validEmail(to))return send(res,400,{error:'请输入有效的测试收件邮箱'});
        if(!CFG.emailApiKey||!CFG.emailFrom)return send(res,503,{error:'邮件服务尚未配置，请先填写发件地址与 API Key'});
        if(!recordAuthLimit('email-config-test',ip,60000,3))return send(res,429,{error:'测试邮件发送过于频繁，请稍后再试'});
        try{await sendEmailMessage(to,'云枢网盘：邮件服务配置测试',`这是一封来自云枢网盘的配置测试邮件。\n\n发件地址：${CFG.emailFrom}\n时间：${new Date().toISOString()}\n\n如果你收到这封邮件，说明 Resend 发件配置可用。`);}
        catch(e){auditRecord({actor:req._principal.username,method:'EMAIL_CONFIG_TEST',path:'/admin/email-config/test',status:502,ip,reason:String(e.message||e).slice(0,160)});return send(res,502,{error:'测试邮件发送失败：'+String(e.message||e).slice(0,180)});}
        auditRecord({actor:req._principal.username,method:'EMAIL_CONFIG_TEST',path:'/admin/email-config/test',status:200,ip,to});
        return send(res,200,{ok:true,message:'测试邮件已发送，请检查收件箱与垃圾邮件'});
      }
      if (p.length === 2 && (req.method === 'POST' || req.method === 'PATCH')){
        let r={};try{r=JSON.parse(await body(req,32768))||{};}catch(e){return send(res,400,{error:'请求格式无效'});}
        const updates={};let changed=false;
        if(r.emailProvider!==undefined){
          const provider=String(r.emailProvider||'resend').toLowerCase();
          if(provider!=='resend')return send(res,400,{error:'当前仅支持 Resend 邮件服务'});
          updates.emailProvider=provider;changed=true;
        }
        if(r.emailFrom!==undefined){
          const from=String(r.emailFrom||'').trim();
          if(from&&!validFromAddress(from))return send(res,400,{error:'发件地址格式无效，例如：云枢 <noreply@example.com>'});
          updates.emailFrom=from;changed=true;
        }
        if(r.clearEmailApiKey===true){updates.emailApiKey='';changed=true;}
        else if(r.emailApiKey!==undefined){
          const key=String(r.emailApiKey||'').trim();
          if(key.length>4096||/[\r\n]/.test(key))return send(res,400,{error:'邮件 API Key 格式无效'});
          if(key){updates.emailApiKey=key;changed=true;}
        }
        if(r.turnstileSiteKey!==undefined){
          const key=String(r.turnstileSiteKey||'').trim();
          if(key.length>256||/[\r\n]/.test(key))return send(res,400,{error:'Turnstile Site Key 格式无效'});
          updates.turnstileSiteKey=key;changed=true;
        }
        if(r.clearTurnstileSecret===true){updates.turnstileSecretKey='';changed=true;}
        else if(r.turnstileSecretKey!==undefined){
          const key=String(r.turnstileSecretKey||'').trim();
          if(key.length>4096||/[\r\n]/.test(key))return send(res,400,{error:'Turnstile Secret Key 格式无效'});
          if(key){updates.turnstileSecretKey=key;changed=true;}
        }
        if(r.registrationEnabled!==undefined){updates.registrationEnabled=!!r.registrationEnabled;changed=true;}
        if(r.adminEmail!==undefined){
          const ae=normalizeEmail(r.adminEmail);
          if(ae&&!validEmail(ae))return send(res,400,{error:'管理员邮箱格式无效'});
          if(ae&&(accountByEmail(ae)||accountByName(ae)))return send(res,409,{error:'该邮箱已被成员账户使用，不能设为管理员邮箱'});
          updates.adminEmail=ae;changed=true;
        }
        if(!changed)return send(res,400,{error:'没有可保存的配置项'});
        try{persistConfigPatch(updates);}
        catch(e){return send(res,500,{error:'配置写入失败：'+String(e.message||e).slice(0,180)});}
        auditRecord({actor:req._principal.username,method:'EMAIL_CONFIG_UPDATE',path:'/admin/email-config',status:200,ip:req.socket.remoteAddress||'?',fields:Object.keys(updates).join(',')});
        return send(res,200,{ok:true,emailAuth:emailConfigPublic(),message:'邮件与验证码配置已保存'});
      }
      return send(res,404,{error:'not found'});
    }
    if (p[0] === 'admin' && p[1] === 'users'){
      if (req._principal.role !== 'admin') return send(res, 403, { error:'administrator role required' });
      if (p.length === 2 && req.method === 'GET') return send(res, 200, {
        users:Object.values(db.users).map(account => ({
          ...publicAccount(account),
          used:used(undefined,account.id),
          items:ownerItems(account.id).length,
          quotaBytes:quotaFor(account.id),
        })),
        roles:['admin','editor','viewer'],
        workspace:'personal-spaces'
      });
      if (p.length === 2 && req.method === 'POST'){
        const r = JSON.parse(await body(req, 8192)) || {};
        const email=normalizeEmail(r.email || ''); const username=String(r.username || email || '').trim(); const password=String(r.password || ''); const role=String(r.role || 'editor');
        if (email && !validEmail(email)) return send(res,400,{error:'邮箱地址无效'});
        if (email && normalizeEmail(CFG.adminEmail) && email===normalizeEmail(CFG.adminEmail)) return send(res,409,{error:'该邮箱为管理员保留邮箱'});
        if (!email && !validAccountName(username)) return send(res, 400, { error:'请填写有效邮箱地址（旧版用户名仅用于迁移）' });
        if (username.toLowerCase() === ADMIN_USER.toLowerCase() || accountByName(username) || (email && accountByEmail(email))) return send(res, 409, { error:'用户名或邮箱已存在或保留' });
        if (password.length < 10 || password.length > 256) return send(res, 400, { error:'密码长度需为 10–256 个字符' });
        if (!['editor','viewer'].includes(role)) return send(res, 400, { error:'成员角色仅支持 editor / viewer' });
        const requestedQuota = r.quotaGB === undefined ? 2 : Number(r.quotaGB);
        if (!Number.isFinite(requestedQuota) || requestedQuota < 0.1 || requestedQuota > 1024) return send(res, 400, { error:'成员配额需在 0.1–1024 GB 之间' });
        const salt=crypto.randomBytes(16).toString('hex'), id=newAccountId();
        const account={ id, username, ...(email?{email,emailVerified:true}:{}), role, quotaBytes:Math.floor(requestedQuota * 1024 ** 3), salt, passwordHash:passwordDigest(password,salt), enabled:true, created:new Date().toISOString(), lastLogin:null };
        db.users[id]=account; save(); auditRecord({ actor:req._principal.username, method:'USER_CREATE', path:'/admin/users', status:201, target:username, role });
        return send(res, 201, { user:publicAccount(account) });
      }
      if (p[2] && req.method === 'PATCH'){
        if(!validId(p[2])) return send(res,404,{error:'user not found'});
        const account=db.users[p[2]]; if (!account) return send(res, 404, { error:'user not found' });
        const r=JSON.parse(await body(req,8192)) || {};
        if (r.email !== undefined){ const email=normalizeEmail(r.email); if(!validEmail(email))return send(res,400,{error:'邮箱地址无效'}); if(normalizeEmail(CFG.adminEmail)&&email===normalizeEmail(CFG.adminEmail))return send(res,409,{error:'该邮箱为管理员保留邮箱'}); const other=accountByEmail(email), otherName=Object.values(db.users||{}).find(a=>String(a.username||'').toLowerCase()===email&&a.id!==account.id); if((other&&other.id!==account.id)||otherName)return send(res,409,{error:'邮箱已被其他账户占用'}); account.email=email; account.emailVerified=true; account.emailVerifiedAt=new Date().toISOString(); account.username=email; }
        if (r.role !== undefined){ if (!['editor','viewer'].includes(String(r.role))) return send(res,400,{error:'角色无效'}); account.role=String(r.role); }
        if (r.enabled !== undefined) account.enabled=!!r.enabled;
        if (r.quotaGB !== undefined){ const q=Number(r.quotaGB); if(!Number.isFinite(q)||q<0.1||q>1024)return send(res,400,{error:'成员配额需在 0.1–1024 GB 之间'}); if(used(undefined,account.id)>q*1024**3)return send(res,409,{error:'新配额低于当前已用空间'}); account.quotaBytes=Math.floor(q*1024**3); }
        if (r.password !== undefined){ const password=String(r.password); if(password.length<10 || password.length>256)return send(res,400,{error:'密码长度需为 10–256 个字符'}); account.salt=crypto.randomBytes(16).toString('hex'); account.passwordHash=passwordDigest(password,account.salt); }
        // 角色/密码/停用变化后撤销该用户全部在线会话。
        revokeAccountSessions(account.id);
        save(); auditRecord({ actor:req._principal.username, method:'USER_UPDATE', path:'/admin/users/'+account.id, status:200, target:account.username, role:account.role, enabled:account.enabled });
        return send(res,200,{user:publicAccount(account)});
      }
      if (p[2] && req.method === 'DELETE'){
        if(!validId(p[2])) return send(res,404,{error:'user not found'});
        const account=db.users[p[2]]; if(!account)return send(res,404,{error:'user not found'});
        revokeAccountSessions(account.id);
        delete db.users[account.id]; save(); auditRecord({ actor:req._principal.username, method:'USER_DELETE', path:'/admin/users/'+account.id, status:204, target:account.username });
        return send(res,204);
      }
      return send(res,405,{error:'method not allowed'});
    }

    /* ── E43 管理员分享总览与强制下线：只给聚合信息 ── */
    if (p[0] === 'admin' && p[1] === 'shares'){
      if (req._principal.role !== 'admin') return send(res,403,{error:'administrator role required'});
      if (req.method === 'GET'){
        const rows = Object.values(db.shares || {}).map(s => ({
          slug:s.slug, ownerId:s.ownerId || 'admin', name:s.name || '', perm:s.perm || 'download',
          itemCount:shareItems(s.slug).length, accessCount:Number(s.accessCount) || 0,
          maxAccess:Number(s.maxAccess) || 0, expires:s.expires || null, created:s.created || null,
          lastAccess:s.lastAccess || null, valid:!!shareValid(s),
        }));
        return send(res,200,{shares:rows});
      }
      if (p[2] && req.method === 'DELETE'){
        if (!validShareSlug(p[2])) return send(res,404,{error:'not found'});
        const sh=db.shares[p[2]];
        if (!sh) return send(res,404,{error:'not found'});
        delete db.shares[p[2]]; save();
        auditRecord({actor:req._principal.username,method:'SHARE_FORCE_OFFLINE',path:'/admin/shares/'+p[2],status:204,ip:req.socket.remoteAddress||'?',owner:sh.ownerId||'admin'});
        return send(res,204);
      }
      return send(res,405,{error:'method not allowed'});
    }
    /* ── E44 回收站维护：只返回聚合数字，管理员可预览并显式执行 ── */
    if (p[0] === 'admin' && p[1] === 'trash'){
      if (req._principal.role !== 'admin') return send(res,403,{error:'administrator role required'});
      if (p[2] === 'preview' && req.method === 'GET') return send(res,200,trashPublicStats(trashSweepStats()));
      if (p[2] === 'sweep' && req.method === 'POST'){
        let r = {}; try{ r = JSON.parse(await body(req) || '{}') || {}; }catch(e){ return send(res,400,{error:'bad json'}); }
        if (r.confirm !== true) return send(res,400,{error:'必须显式确认清理',code:'confirmation-required'});
        const result = await withDbWriteLock(() => sweep(Date.now()));
        auditRecord({actor:req._principal.username,method:'TRASH_SWEEP',path:'/admin/trash/sweep',status:200,ip:req.socket.remoteAddress||'?',roots:result.roots,items:result.items,files:result.files,bytes:result.bytes,retentionDays:result.retentionDays});
        return send(res,200,{ok:true,...trashPublicStats(result)});
      }
      return send(res,405,{error:'method not allowed'});
    }
    /* ── E42 管理员运行策略：回收站保留天数等，仅后台可写 ── */
    if (p[0] === 'admin' && p[1] === 'settings'){
      if (req._principal.role !== 'admin') return send(res,403,{error:'administrator role required'});
      if (req.method === 'GET') return send(res,200,{settings:{trashRetentionDays:Number(CFG.trashRetentionDays)||0}});
      if (req.method === 'PATCH' || req.method === 'POST'){
        let r={}; try{ r=JSON.parse(await body(req,8192))||{}; }catch(e){ return send(res,400,{error:'请求格式无效'}); }
        if (r.trashRetentionDays === undefined) return send(res,400,{error:'没有可保存的配置项'});
        const days=Number(r.trashRetentionDays);
        if (!Number.isInteger(days) || days < 0 || days > 3650) return send(res,400,{error:'回收站保留天数需为 0–3650 的整数（0 表示不自动清理）'});
        try{ persistConfigPatch({trashRetentionDays:days}); }
        catch(e){ return send(res,500,{error:'配置写入失败：'+String(e.message||e).slice(0,180)}); }
        auditRecord({actor:req._principal.username,method:'SETTINGS_UPDATE',path:'/admin/settings',status:200,ip:req.socket.remoteAddress||'?',fields:'trashRetentionDays',value:days});
        return send(res,200,{ok:true,settings:{trashRetentionDays:Number(CFG.trashRetentionDays)||0}});
      }
      return send(res,405,{error:'method not allowed'});
    }
    /* ── E42 空间完整性审计：只给聚合数字 ── */
    if (p[0] === 'admin' && p[1] === 'space-audit' && req.method === 'GET'){
      if (req._principal.role !== 'admin') return send(res,403,{error:'administrator role required'});
      return send(res,200,{...auditSpaceInvariants(),startup:startupSpaceAudit});
    }
    /* ── E24 账户空间容量总览：只给聚合数字，不暴露成员文件名或内容 ── */
    if (p[0] === 'admin' && p[1] === 'spaces' && req.method === 'GET'){
      if (req._principal.role !== 'admin') return send(res,403,{error:'administrator role required'});
      const spaces = [{ id:'admin', username:ADMIN_USER, role:'admin', used:used(undefined,'admin'), quota:QUOTA, items:ownerItems('admin').length }];
      for (const account of Object.values(db.users || {})) spaces.push({ id:account.id, username:account.username, role:account.role, enabled:account.enabled!==false, used:used(undefined,account.id), quota:quotaFor(account.id), items:ownerItems(account.id).length });
      return send(res,200,{spaces,totalUsed:spaces.reduce((n,x)=>n+x.used,0),totalQuota:spaces.reduce((n,x)=>n+x.quota,0)});
    }

    /* ── 管理后台审计查询 ─────────────────────────────── */
    if (p[0] === 'admin' && p[1] === 'audit' && req.method === 'GET'){
      const limit = Math.max(1, Math.min(200, Number(u.searchParams.get('limit')) || 50));
      return send(res, 200, { entries:readAudit(limit), limit });
    }

    /* E28: operational health / storage integrity diagnostics (administrator only). */
    if (p[0] === 'admin' && p[1] === 'health' && req.method === 'GET'){
      if (req._principal.role !== 'admin') return send(res,403,{error:'administrator role required'});
      let disk = null;
      try{ const st=fs.statfsSync(DIR); disk={ total:st.blocks*st.bsize, free:st.bavail*st.bsize, available:st.bavail*st.bsize }; }catch(e){ disk={ available:false }; }
      let missingBlobs=0, sizeMismatch=0, missingVersions=0;
      const scoped = Object.values(db.items);
      for (const it of scoped){
        if (it.kind === 'folder' || !it.hasContent) continue;
        const blob=path.join(BLOBS,safe(it.id));
        if (!fs.existsSync(blob)){ missingBlobs++; continue; }
        try{ if(fs.statSync(blob).size !== Number(it.size||0)) sizeMismatch++; }catch(e){ missingBlobs++; }
        for (const v of (Array.isArray(it.versions)?it.versions:[])){
          const vf=versionPath(it.id,v.id); if(!vf || !fs.existsSync(vf)) missingVersions++;
        }
      }
      let uploadSessions=0;
      try{ uploadSessions=fs.readdirSync(TMP).filter(n=>n.endsWith('.upload.json')).length; }catch(e){}
      return send(res,200,{ok:missingBlobs===0&&sizeMismatch===0&&missingVersions===0,version:8,uptime:Math.round(process.uptime()),revision:currentRevision('admin'),spaces:Object.keys(db.users||{}).length+1,storage:{disk,used:Object.keys(db.users||{}).reduce((n,id)=>n+used(undefined,id),used(undefined,'admin')),quota:QUOTA+Object.values(db.users||{}).reduce((n,a)=>n+quotaFor(a.id),0)},integrity:{checkedFiles:scoped.filter(it=>it.kind!=='folder'&&it.hasContent).length,missingBlobs,sizeMismatch,missingVersions},queues:{zipJobs:zipJobs.size,downloadJobs:downloadJobs.size,downloadQueued:[...downloadJobs.values()].filter(j=>j.status==='queued').length,downloadPreparing:[...downloadJobs.values()].filter(j=>j.status==='preparing').length,downloadReady:[...downloadJobs.values()].filter(j=>j.status==='ready').length,downloadDownloading:[...downloadJobs.values()].filter(j=>j.status==='downloading').length,downloadPaused:[...downloadJobs.values()].filter(j=>j.status==='paused').length,downloadFailed:[...downloadJobs.values()].filter(j=>j.status==='failed').length,uploadSessions},auditLog:{exists:fs.existsSync(AUDITF),bytes:fs.existsSync(AUDITF)?fs.statSync(AUDITF).size:0}});
    }

    /* ── 后台总览 ─────────────────────────────────────── */
    if (p[0] === 'admin' && p[1] === 'stats' && req.method === 'GET'){
      const all = ownerItems(ownerId);
      const byKind = {};
      for (const it of all) byKind[it.kind] = (byKind[it.kind] || 0) + 1;
      const kinds = Object.keys(byKind);
      const typeBytes = {};
      let usedTotal = 0;
      for (const it of all){
        usedTotal += (it.size || 0) + versionBytes(it);
        if (it.kind !== 'folder') typeBytes[it.kind] = (typeBytes[it.kind] || 0) + (it.size || 0);
      }
      const recent = all
        .filter(it => !it.trashed)
        .sort((a, b) => (b.modified || '').localeCompare(a.modified || ''))
        .slice(0, 8)
        .map(it => ({ id: it.id, name: it.name, kind: it.kind, size: it.size || 0, modified: it.modified, parent: it.parent }));
      const topTypes = Object.entries(typeBytes)
        .map(([kind, bytes]) => ({ kind, bytes }))
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 8);
      const liveShares = Object.values(db.shares).filter(s => String(s.ownerId || 'admin') === ownerId && shareValid(s)).length;
      return send(res, 200, {
        ok: true,
        items: all.length,
        folders: all.filter(it => it.kind === 'folder' && !it.trashed).length,
        trashed: all.filter(it => it.trashed).length,
        starred: all.filter(it => it.star && !it.trashed).length,
        shared: all.filter(it => it.shared?.includes('我') && !it.trashed).length,
        byKind, topTypes,
        used: usedTotal, quota: quotaFor(ownerId),
        shares: liveShares,
        sessions: countActiveSessions(),
        users: Object.keys(db.users || {}).length + 1,
        roles: { admin:1, editor:Object.values(db.users || {}).filter(a=>a.role==='editor' && a.enabled!==false).length, viewer:Object.values(db.users || {}).filter(a=>a.role==='viewer' && a.enabled!==false).length },
        rev: currentRevision(ownerId),
        uptime: Math.round(process.uptime()),
        version: 8,
        spaceIsolation:'ownerId',
        versionBytes:all.reduce((n,it) => n + versionBytes(it), 0),
        auditLog:fs.existsSync(AUDITF),
        recent,
        emailAuth: emailConfigPublic(),
        config: {
          quotaGB: +CFG.quotaGB, maxFileGB: +CFG.maxFileGB,
          adminUser: ADMIN_USER, sessionHours: +CFG.sessionHours, maxSessionsPerAccount:MAX_SESSIONS_PER_ACCOUNT,
          injectToken: !!CFG.injectToken, trashRetentionDays: +CFG.trashRetentionDays,
          zipLimitGB: +CFG.zipLimitGB, downloadCacheGB:+CFG.downloadCacheGB, versionMaxCount:VERSION_MAX, zipJobs:zipJobs.size, downloadJobs:downloadJobs.size,
        },
      });
    }
    /* ── 服务端文件搜索：名称 / 路径 / 小型文本文件内容 ───── */
    if (p[0] === 'search' && req.method === 'GET'){
      const rawQuery = String(u.searchParams.get('q') || '').trim().slice(0, 120);
      const query = rawQuery.toLocaleLowerCase();
      const limit = Math.max(1, Math.min(100, Number(u.searchParams.get('limit')) || 50));
      const offset = Math.max(0, Math.floor(Number(u.searchParams.get('offset')) || 0));
      if (!query) return send(res, 200, { query:'', total:0, offset, limit, hasMore:false, results:[] });
      /* 与前端 E9 语法保持一致：type:/tag:/owner:/is:/size: 只作为过滤条件，
         不参与名称、路径、正文的词项匹配；否则 type:代码 云枢 会把 type:代码 当正文词。 */
      const filterNames = { '类型':'type', '标签':'tag', '所有者':'owner', '大小':'size' };
      const filters = { type:[], tag:[], owner:[], is:[], size:[] };
      const terms = [];
      for (const token of query.split(/\s+/).filter(Boolean).slice(0, 12)){
        const m = token.match(/^(type|类型|tag|标签|owner|所有者|is|size|大小)[:：](.+)$/i);
        if (!m){ terms.push(token); continue; }
        const key = filterNames[m[1]] || m[1].toLowerCase();
        if (filters[key]) filters[key].push(m[2]);
      }
      terms.splice(8);
      const e9Group = { pdf:'doc', doc:'doc', sheet:'doc', slide:'doc', image:'image', video:'video', audio:'audio', archive:'other', code:'other', fig:'other', file:'other' };
      const e9Label = { folder:'文件夹', pdf:'PDF 文档', doc:'Word 文档', sheet:'表格', slide:'演示文稿', image:'图片', video:'视频', audio:'音频', archive:'压缩包', code:'代码 / 文本', fig:'设计源文件', file:'文件' };
      const e9Limit = value => {
        const m = String(value).match(/^([<>])(\d+(?:\.\d+)?)(b|kb|mb|gb)?$/);
        return m ? [m[1], +m[2] * ({ b:1, kb:1024, mb:1048576, gb:1073741824 })[m[3] || 'mb']] : null;
      };
      const e9Filter = it => {
        for (const value of filters.type){
          if (it.kind === 'folder') return false;
          const group = e9Group[it.kind] || 'other';
          if (!(group === value || it.kind === value || String(e9Label[it.kind] || '').toLowerCase().includes(value))) return false;
        }
        for (const value of filters.tag) if (!String(it.tag || '').toLowerCase().includes(value)) return false;
        for (const value of filters.owner) if (!String(it.owner || '我').toLowerCase().includes(value)) return false;
        for (const value of filters.is){
          if (value === 'star' || value === '收藏'){ if (!it.star) return false; }
          else if (value === 'shared' || value === '共享'){ if (!(it.shared && it.shared.length)) return false; }
          else if (value === 'folder' || value === '文件夹'){ if (it.kind !== 'folder') return false; }
          else if (value === 'file' || value === '文件'){ if (it.kind === 'folder') return false; }
          else return false;
        }
        for (const value of filters.size){
          const r = e9Limit(value);
          if (!r || it.kind === 'folder') return false;
          if (r[0] === '>' ? (it.size || 0) <= r[1] : (it.size || 0) >= r[1]) return false;
        }
        return true;
      };
      const includeTrashed = u.searchParams.get('includeTrashed') === '1';
      const matches = [];
      const pathOf = it => {
        const names = [it.name], seen = new Set([it.id]); let parent = it.parent;
        while (parent && parent !== 'root' && !seen.has(parent)){
          seen.add(parent); const p0 = db.items[parent]; if (!p0 || !itemOwnedBy(p0, ownerId)) break; names.unshift(p0.name); parent = p0.parent;
        }
        return names.join(' / ');
      };
      const looksText = (buf, text) => {
        if (!buf.length) return true;
        if (buf.includes(0)) return false;
        let replacement = 0, control = 0;
        for (let i = 0; i < text.length; i++){
          const c = text.charCodeAt(i);
          if (c === 0xFFFD) replacement++;
          else if (c < 9 || (c > 13 && c < 32)) control++;
        }
        return replacement <= Math.max(2, text.length * 0.01) && control <= buf.length * 0.02;
      };
      const cleanSnippet = value => String(value || '')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
        .replace(/\s+/g, ' ').trim().slice(0, 220);
      for (const it of Object.values(db.items)){
        if (!itemOwnedBy(it, ownerId) || (!includeTrashed && it.trashed)) continue;
        if (!e9Filter(it)) continue;
        const hasTerms = terms.length > 0;
        const rawPath = pathOf(it);
        const fullPath = rawPath.toLocaleLowerCase();
        const nameHay = (String(it.name || '') + ' ' + String(it.tag || '')).toLocaleLowerCase();
        const nameMatch = hasTerms ? terms.every(t => nameHay.includes(t)) : true;
        const pathMatch = hasTerms ? terms.every(t => fullPath.includes(t)) : true;
        let hay = fullPath, rawHay = rawPath, snippet = '', contentMatch = false;
        const file = path.join(BLOBS, safe(it.id));
        // 只有名称和路径都没有全量命中时才读正文；路径命中文件夹不再把所有子文件正文读一遍。
        if (hasTerms && !nameMatch && !pathMatch && it.kind !== 'folder' && fs.existsSync(file) &&
            (/(text|json|xml|javascript|csv|markdown)/i.test(it.mime || '') || /\.(txt|md|csv|json|js|ts|css|html|xml|svg|ya?ml|log|ini|sql|py|java|sh)$/i.test(it.name))){
          try{
            const n = Math.min(fs.statSync(file).size, TEXT_PREVIEW_MAX);
            const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, 0); fs.closeSync(fd);
            const text = b.toString('utf8');
            // 扩展名/MIME 可能误标；用 NUL、替换字符和控制字符再挡一层二进制。
            if (looksText(b, text)){
              rawHay += '\n' + text;
              hay += '\n' + text.toLocaleLowerCase();
              contentMatch = terms.every(t => hay.includes(t));
            }
          }catch(e){}
        }
        if (!nameMatch && !pathMatch && !contentMatch) continue;
        const match = nameMatch ? 'name' : (pathMatch ? 'path' : 'content');
        if (match === 'content'){
          /* 多词查询时，首词可能只在路径里；必须在正文区间找最早出现的关键词，
             否则会出现 match=content 却没有摘要的“内容命中”空结果。 */
          let idx = -1;
          for (const t of terms){
            const at = hay.indexOf(t, fullPath.length);
            if (at >= 0 && (idx < 0 || at < idx)) idx = at;
          }
          if (idx >= 0){
            let start = Math.max(fullPath.length, idx - 80);
            let end = Math.min(rawHay.length, idx + 180);
            // 切在词/标点边界，避免摘要从半个单词开始。
            if (start > fullPath.length){
              const boundary = rawHay.slice(start, idx).search(/[\s，。；、,.;:!?！？]/);
              if (boundary >= 0) start += boundary + 1;
            }
            while (end < rawHay.length && !/[\s，。；、,.;:!?！？]/.test(rawHay[end])) end++;
            snippet = cleanSnippet((start > fullPath.length ? '…' : '') + rawHay.slice(start, end) + (end < rawHay.length ? '…' : ''));
          }
        }
        matches.push({ id:it.id, name:it.name, kind:it.kind, size:it.size || 0, modified:it.modified || '', parent:it.parent || 'root', trashed:!!it.trashed, path:rawPath, snippet, match });
      }
      matches.sort((a,b) => (b.modified || '').localeCompare(a.modified || ''));
      const total = matches.length;
      const page = matches.slice(offset, offset + limit);
      return send(res, 200, { query, total, offset, limit, hasMore: offset + page.length < total, results:page });
    }

    /* ── 文件内容预览 ─────────────────────────────────── */
    if (p[0] === 'files' && p[2] === 'preview' && req.method === 'GET'){
      if (!validId(p[1])) return send(res,404,{error:'not found'});
      const id = p[1];
      const it = db.items[id];
      if (!itemOwnedBy(it, ownerId) || it.trashed) return send(res, 404, { error: 'not found' });
      const abs = path.join(BLOBS, safe(id));
      const mime = it.mime || mimeOf(it.name) || 'application/octet-stream';
      const base = { id, name: it.name, kind: it.kind, mime, size: it.size || 0, modified: it.modified, parent: it.parent };
      if (it.kind === 'folder') return send(res, 200, { ...base, folder: folderOf(id, ownerId).length });
      /* Office Open XML：只读提取文本，不伪装成版式保真预览或在线编辑。 */
      const officeExt=path.extname(it.name||'').toLowerCase();
      if(['.docx','.pptx','.xlsx'].includes(officeExt)){
        if(!fs.existsSync(abs)) return send(res,404,{error:'office document content missing'});
        try{ const office=await officePreview(abs,officeExt); return send(res,200,{...base,...office,previewKind:'office-text',readOnly:true}); }
        catch(e){ return send(res,e.code===413?413:400,{error:'Office preview failed: '+String(e.message||e)}); }
      }
      /* 文本类：读前 N 字节，尽力 UTF-8 解码 */
      const textKinds = { text: 1 };
      if (textKinds[it.kind] || /^text\/|json|xml|javascript|svg|markdown|csv/.test(mime) || /\.(md|txt|csv|json|js|ts|jsx|tsx|css|html|xml|svg|yml|yaml|ini|log|py|java|c|cpp|go|rs|sh|sql|vue|php|rb|toml|conf)$/i.test(it.name)){
        if (!fs.existsSync(abs)) return send(res, 200, { ...base, text: '', truncated: false });
        const st = fs.statSync(abs);
        const n = Math.min(st.size, TEXT_PREVIEW_MAX);
        const fd = fs.openSync(abs, 'r');
        const buf = Buffer.alloc(n);
        fs.readSync(fd, buf, 0, n, 0);
        fs.closeSync(fd);
        const truncated = st.size > TEXT_PREVIEW_MAX;
        let text = buf.toString('utf8');
        if (text.includes('\uFFFD') && buf.length > 0){
          // 含替换符：可能是 UTF-16 或 GBK，尝试 UTF-16LE 解码
          const t16 = buf.toString('utf16le');
          if (!t16.includes('\uFFFD')) text = t16;
        }
        return send(res, 200, { ...base, text, truncated, encoding: 'utf8', previewKind: 'text' });
      }
      /* 可直接嵌入的媒体/文档：返回带令牌的内容地址 */
      if (['image', 'video', 'audio', 'pdf'].includes(it.kind)){
        return send(res, 200, {
          ...base,
          contentUrl: '/files/' + encodeURIComponent(id) + '/content' + (TOKEN ? '?token=' + encodeURIComponent(TOKEN) : ''),
          previewKind: 'media',
        });
      }
      if (it.kind === 'archive'){
        return send(res, 200, {
          ...base,
          contentUrl: '/files/' + encodeURIComponent(id) + '/download',
          previewKind: 'archive',
        });
      }
      return send(res, 200, { ...base, previewKind: 'none' });
    }

    /* 分享管理 */
    if (p[0] === 'shares'){
      if (!p[1] && req.method === 'GET'){
        return send(res, 200, Object.values(db.shares).filter(s => String(s.ownerId || 'admin') === ownerId).map(s => ({ ...s, itemCount: shareItems(s.slug).length })));
      }
      if (!p[1] && req.method === 'POST'){
        const r = JSON.parse(await body(req)) || {};
        const ids = Array.isArray(r.ids) ? [...new Set(r.ids.filter(validId).filter(id => itemOwnedBy(db.items[id], ownerId) && !db.items[id].trashed))] : [];
        if (!ids.length) return send(res, 400, { error: 'bad ids' });
        if (r.perm === 'drop' && (ids.length !== 1 || db.items[ids[0]].kind !== 'folder')) {
          return send(res, 400, { error: '投递分享必须且只能选择一个文件夹作为接收位置', code:'drop-target' });
        }
        const requested = r.slug && /^[a-z0-9_-]{4,32}$/i.test(r.slug) ? db.shares[r.slug] : null;
        const prev = requested && String(requested.ownerId || 'admin') === ownerId ? requested : null;
        const slug = prev ? r.slug : newSlug();
        const daysRaw = Number(r.expiryDays);
        const days = r.expiryDays === 0 ? 0 : (Number.isFinite(daysRaw) ? Math.max(1, Math.min(365, Math.floor(daysRaw))) : 7);
        const maxAccessRaw = Number(r.maxAccess);
        const maxAccess = Number.isFinite(maxAccessRaw) ? Math.max(0, Math.min(100000, Math.floor(maxAccessRaw))) : 0;
        db.shares[slug] = {
          ...(prev || {}),
          slug, ownerId, ids,
          code: r.code ? String(r.code).slice(0, 16) : '',
          perm: ['view','download','drop'].includes(r.perm) ? r.perm : 'download',
          name: r.name ? String(r.name).slice(0, 80) : '',
          maxAccess,
          accessCount: Number(prev && prev.accessCount) || 0,
          lastAccess: prev && prev.lastAccess || null,
          created: prev && prev.created || new Date().toISOString(),
          expires: days > 0 ? new Date(Date.now() + days * 86400000).toISOString() : null,
        };
        save();
        return send(res, 201, db.shares[slug]);
      }
      if (p[1] && req.method === 'DELETE'){
        if (!validShareSlug(p[1])) return send(res,404,{error:'not found'});
        const share = db.shares[p[1]];
        if (!share || String(share.ownerId || 'admin') !== ownerId) return send(res, 404, { error:'not found' });
        delete db.shares[p[1]]; save(); return send(res, 204);
      }
      return send(res, 404, { error: 'not found' });
    }

    /* 打包任务 */
    if (p[0] === 'zip' && !p[1] && req.method === 'POST'){
      const r = JSON.parse(await body(req)) || {};
      const ids = Array.isArray(r.ids) ? [...new Set(r.ids.filter(validId).filter(id => itemOwnedBy(db.items[id], ownerId))) ] : [];
      if (!ids.length) return send(res, 400, { error: 'bad ids' });
      const zipId = newSlug() + '-' + Date.now().toString(36);
      zipJobs.set(zipId, { ids, ownerId, created: Date.now(), expires:Date.now()+30*60*1000, name: r.name ? String(r.name).slice(0, 80) : '' });
      persistZipJobs();
      return send(res, 201, { zipId, expiresIn:1800, state:'queued' });
    }
    if (p[0] === 'zip' && p[1] && req.method === 'GET'){
      if(!validId(p[1])) return send(res,404,{error:'zip expired or not found'});
      const job = zipJobs.get(p[1]);
      if (!job || String(job.ownerId || 'admin') !== ownerId || Number(job.expires || 0) < Date.now()) return send(res, 404, { error: 'zip expired or not found' });
      const entries = [];
      const budget = { total: 0 };
      for (const id of job.ids){
        const it = db.items[id];
        if (!it || it.trashed) continue;
        if (it.kind === 'folder'){
          entries.push({ name: zipName(it.name), isDir: true, mtime: new Date(it.modified || Date.now()) });
          collectTree(id, zipName(it.name) + '/', entries, budget, ownerId);
        }else{
          const abs = path.join(BLOBS, safe(id));
          if (!fs.existsSync(abs)) continue;
          const st = fs.statSync(abs);
          budget.total += st.size;
          entries.push({ name: zipName(it.name), abs, size: st.size, isDir: false, mtime: st.mtime });
        }
      }
      if (!entries.length) return send(res, 404, { error: 'nothing to pack' });
      if (budget.total > ZIP_LIMIT) return send(res, 413, { error: 'zip too large' });
      const fname = (job.name || '云枢打包') + '.zip';
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(fname),
        'X-Content-Type-Options': 'nosniff',
      });
      res.once('finish', () => { zipJobs.delete(p[1]); try{ persistZipJobs(); }catch(e){} });
      await zipWrite(res, entries);
      return;
    }

    /* 数据导出（换机迁移：db.json + blobs，plain 格式可再导入） */
    if (p[0] === 'export' && req.method === 'GET'){
      const expDir = path.join(TMP, 'export-' + Date.now());
      fs.mkdirSync(expDir, { recursive: true });
      const dbFile = path.join(expDir, 'db.json');
      fs.writeFileSync(dbFile, JSON.stringify(db));
      const entries = [{ name: 'db.json', abs: dbFile, size: fs.statSync(dbFile).size, isDir: false, mtime: new Date() }];
      for (const n of fs.readdirSync(BLOBS)){
        const abs = path.join(BLOBS, n);
        const st = fs.statSync(abs);
        if (!st.isFile()) continue;
        entries.push({ name: 'blobs/' + n, abs, size: st.size, isDir: false, mtime: st.mtime });
      }
      for (const itemId of fs.readdirSync(VERSIONS)){
        const dir = path.join(VERSIONS, itemId);
        let stDir; try{ stDir = fs.statSync(dir); }catch(e){ continue; }
        if (!stDir.isDirectory() || !validId(itemId)) continue;
        for (const vn of fs.readdirSync(dir)){
          if (!/^[a-z0-9-]{8,80}$/i.test(vn)) continue;
          const abs = path.join(dir, vn); const st = fs.statSync(abs);
          if (st.isFile()) entries.push({ name:'versions/' + itemId + '/' + vn, abs, size:st.size, isDir:false, mtime:st.mtime });
        }
      }
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent('云枢备份-' + new Date().toISOString().slice(0, 10) + '.zip'),
        'X-Content-Type-Options': 'nosniff',
      });
      await zipWrite(res, entries, { plain: true });
      try{ fs.rmSync(expDir, { recursive: true, force: true }); }catch (e) {}
      return;
    }
    /* 数据导入（消费本工具导出的 plain zip；整库替换） */
    if (p[0] === 'import' && req.method === 'POST'){
      const impDir = path.join(TMP, 'import-' + Date.now());
      fs.mkdirSync(impDir, { recursive: true });
      const files = [];
      let state = 'hdr', need = 0, buf = Buffer.alloc(0), cur = null;
      let total = 0;
      const MAX_TOTAL = QUOTA * 2 + 1024 ** 3;
      const cleanup = () => { try{ fs.rmSync(impDir, { recursive: true, force: true }); }catch (e) {} };
      const bad = m => { if (cur){ cur.end(); cur = null; } cleanup(); throw Object.assign(new Error(m), { code: 400 }); };
      const finishCur = () => new Promise(ok => {
        if (!cur){ ok(); return; }
        const c = cur; cur = null;
        c.end(ok);                       // 等待落盘后再校验内容
      });
      const feed = async chunk => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
        for (;;){
          if (state === 'hdr'){
            if (buf.length < 30) return;
            const sig = buf.readUInt32LE(0);
            if (sig === 0x02014b50 || sig === 0x06054b50){ state = 'end'; return; }
            if (sig !== 0x04034b50) return bad('不是本工具导出的 zip');
            const flags = buf.readUInt16LE(6), method = buf.readUInt16LE(8);
            const csize = buf.readUInt32LE(18), nlen = buf.readUInt16LE(26), elen = buf.readUInt16LE(28);
            if ((flags & 0x08) || method !== 0) return bad('zip 格式不受支持（需用本工具导出的备份）');
            if (buf.length < 30 + nlen + elen) return;
            const name = buf.slice(30, 30 + nlen).toString('utf8');
            buf = buf.slice(30 + nlen + elen);
            total += csize;
            if (total > MAX_TOTAL) return bad('备份体积超出限制');
            if (name === 'db.json' || /^blobs\/[A-Za-z0-9_-]{1,128}(?:\.thumb)?$/.test(name) || /^versions\/[A-Za-z0-9_-]{1,128}\/[a-z0-9-]{8,80}$/i.test(name)){
              const full = path.join(impDir, files.length + '.bin');
              cur = fs.createWriteStream(full);
              files.push({ name, path: full, size: csize });
            }else cur = null;
            need = csize;
            state = 'data';
            if (need === 0){ await finishCur(); state = 'hdr'; }
            continue;
          }
          if (state === 'data'){
            if (!buf.length) return;
            const take = Math.min(need, buf.length);
            if (cur){
              const ok = cur.write(buf.slice(0, take));
              if (!ok) await new Promise(r => cur.once('drain', r));
            }
            buf = buf.slice(take);
            need -= take;
            if (need === 0){ await finishCur(); state = 'hdr'; }
            continue;
          }
          return;
        }
      };
      try{
        for await (const chunk of req){
          if (state === 'end') break;
          await feed(chunk);
        }
      }catch (e){
        if (e.code === 400) return send(res, 400, { error: e.message });
        cleanup();
        return send(res, 500, { error: String(e.message || e) });
      }
      await finishCur();
      const dbEntry = files.find(f => f.name === 'db.json');
      if (!dbEntry){ cleanup(); return send(res, 400, { error: '备份里缺少 db.json' }); }
      let parsed;
      try{ parsed = JSON.parse(fs.readFileSync(dbEntry.path, 'utf8')); }
      catch (e){ cleanup(); return send(res, 400, { error: 'db.json 解析失败' }); }
      const newItems = parsed && parsed.items && typeof parsed.items === 'object' ? parsed.items : parsed;
      if (!newItems || typeof newItems !== 'object' || Array.isArray(newItems)){ cleanup(); return send(res, 400, { error: '数据格式不对' }); }
      const newUsers = parsed && parsed.users && typeof parsed.users === 'object' && !Array.isArray(parsed.users) ? parsed.users : {};
      for (const [uid, account] of Object.entries(newUsers)){
        if (!validId(uid) || !account || account.id !== uid || !validAccountName(account.username) || !['editor','viewer'].includes(account.role) || !/^[a-f0-9]{32}$/i.test(String(account.salt||'')) || !/^[a-f0-9]{128}$/i.test(String(account.passwordHash||''))){ cleanup(); return send(res,400,{error:'备份中的成员账户结构无效：'+uid}); }
        if (account.quotaBytes !== undefined && (!Number.isSafeInteger(Number(account.quotaBytes)) || Number(account.quotaBytes)<Math.floor(.1*1024**3) || Number(account.quotaBytes)>1024*1024**3)){ cleanup(); return send(res,400,{error:'备份中的成员配额无效：'+uid}); }
      }
      // Pre-E24 backups have no owner columns; preserve those legacy records in the admin space.
      for (const it of Object.values(newItems)) if (it && !it.ownerId) it.ownerId='admin';
      for (const [id,it] of Object.entries(newItems)) if (it && it.ownerId!=='admin' && !newUsers[it.ownerId]){ cleanup(); return send(res,400,{error:'备份引用了不存在的空间：'+id}); }
      const newShares = parsed && parsed.shares && typeof parsed.shares === 'object' && !Array.isArray(parsed.shares) ? parsed.shares : {};
      for (const [slug,sh] of Object.entries(newShares)){
        if (!sh || (sh.ownerId && sh.ownerId!=='admin' && !newUsers[sh.ownerId])){ cleanup(); return send(res,400,{error:'备份中的分享空间无效：'+slug}); }
        if (!sh.ownerId) sh.ownerId='admin';
      }
      const newTombOwners = parsed && parsed.tombOwners && typeof parsed.tombOwners === 'object' && !Array.isArray(parsed.tombOwners) ? parsed.tombOwners : {};
      for (const id of Object.keys((parsed && parsed.tomb) || {})) if (!newTombOwners[id]) newTombOwners[id]='admin';
      for (const [id,scope] of Object.entries(newTombOwners)) if (scope!=='admin' && !newUsers[scope]){ cleanup(); return send(res,400,{error:'备份中的删除记录空间无效：'+id}); }
      /* 记录与文件引用完整性：校验 ID、名称、父目录、大小、循环与内容文件。 */
      const staged = new Map();
      for (const f of files){
        if (f.name.startsWith('blobs/')){
          const n = f.name.slice(6);
          if (staged.has(n)){ cleanup(); return send(res, 400, { error: '备份中有重复文件：' + n }); }
          staged.set(n, f);
        }
      }
      const archiveNames = new Set();
      for (const f of files){
        if (archiveNames.has(f.name)){ cleanup(); return send(res, 400, { error:'备份中存在重复路径：' + f.name }); }
        archiveNames.add(f.name);
      }
      let importBytes = 0;
      const ownerImportBytes = new Map();
      const totalImportQuota = QUOTA + Object.values(newUsers).reduce((n,a)=>n+(Number(a.quotaBytes)||2*1024**3),0);
      const ownerImportQuota = scope => scope==='admin' ? QUOTA : (Number(newUsers[scope] && newUsers[scope].quotaBytes)||2*1024**3);
      for (const [k, it] of Object.entries(newItems)){
        if (!validId(k) || !it || typeof it !== 'object' || Array.isArray(it) || (it.id !== undefined && it.id !== k) || !validName(it.name) || typeof it.kind !== 'string'){
          cleanup(); return send(res, 400, { error: '备份中有损坏的记录：' + k });
        }
        it.id = k;
        if (!it.parent) it.parent = 'root';
        const size = Number(it.size || 0);
        if (!Number.isFinite(size) || size < 0 || size > MAX_FILE){ cleanup(); return send(res, 400, { error: '备份中有非法文件大小：' + k }); }
        importBytes += size;
        if (importBytes > totalImportQuota){ cleanup(); return send(res, 413, { error: '备份内容超过所有空间配额总和' }); }
        if (it.parent && it.parent !== 'root' && !newItems[it.parent]){ cleanup(); return send(res, 400, { error: '备份中有缺失的父目录：' + k }); }
        if (it.parent && it.parent !== 'root' && newItems[it.parent].ownerId !== it.ownerId){ cleanup(); return send(res,400,{error:'备份目录跨越账户空间：'+k}); }
        const ownerScope=String(it.ownerId||'admin');
        ownerImportBytes.set(ownerScope,(ownerImportBytes.get(ownerScope)||0)+size);
        if(ownerImportBytes.get(ownerScope)>ownerImportQuota(ownerScope)){ cleanup(); return send(res,413,{error:'空间配额不足：'+ownerScope}); }
        if (it.kind !== 'folder' && it.hasContent){
          const content = staged.get(k);
          if (!content || content.size !== size){ cleanup(); return send(res, 400, { error: '备份缺少文件内容或大小不匹配：' + k }); }
        }
        if (it.versions !== undefined && (!Array.isArray(it.versions) || it.versions.length > 50)){ cleanup(); return send(res, 400, { error:'历史版本清单格式错误：' + k }); }
        for (const v of (it.versions || [])){
          const key = 'versions/' + k + '/' + String(v && v.id || '');
          const vf = files.find(x => x.name === key);
          const vsize = Number(v && v.size);
          if (!v || !/^[a-z0-9-]{8,80}$/i.test(String(v.id || '')) || !Number.isSafeInteger(vsize) || vsize < 0 || vsize > MAX_FILE || !vf || vf.size !== vsize){ cleanup(); return send(res, 400, { error:'备份缺少历史版本或大小不匹配：' + k }); }
          importBytes += vsize;
          ownerImportBytes.set(ownerScope,(ownerImportBytes.get(ownerScope)||0)+vsize);
          if(ownerImportBytes.get(ownerScope)>ownerImportQuota(ownerScope)){ cleanup(); return send(res,413,{error:'空间历史版本超出配额：'+ownerScope}); }
        }
      }
      // 父链循环检测，防止异常备份造成目录树无限递归。
      for (const [k, it] of Object.entries(newItems)){
        let parent = it.parent, seen = new Set([k]);
        while (parent && parent !== 'root'){
          if (seen.has(parent)){ cleanup(); return send(res, 400, { error: '备份目录结构存在循环：' + k }); }
          seen.add(parent);
          const pi = newItems[parent];
          if (!pi || pi.kind !== 'folder'){ cleanup(); return send(res, 400, { error: '备份父级不是文件夹：' + k }); }
          parent = pi.parent;
        }
      }
      const expectedVersionPaths = new Set();
      for (const [k, it] of Object.entries(newItems)) for (const v of (it.versions || [])) expectedVersionPaths.add('versions/' + k + '/' + v.id);
      for (const f of files){
        if (f.name.startsWith('versions/')){
          const parts = f.name.split('/');
          if (parts.length !== 3 || !validId(parts[1]) || !/^[a-z0-9-]{8,80}$/i.test(parts[2]) || !expectedVersionPaths.has(f.name)){ cleanup(); return send(res, 400, { error:'备份包含未引用或路径非法的历史版本：' + f.name }); }
        }
      }
      let blobCount = 0;
      const stagedBlobDir = path.join(TMP, 'import-blobs-' + Date.now());
      const backupBlobDir = path.join(TMP, 'previous-blobs-' + Date.now());
      const stagedVersionsDir = path.join(TMP, 'import-versions-' + Date.now());
      const backupVersionsDir = path.join(TMP, 'previous-versions-' + Date.now());
      fs.mkdirSync(stagedBlobDir, { recursive: true });
      fs.mkdirSync(stagedVersionsDir, { recursive: true });
      try{
        for (const f of files){
          if (f.name.startsWith('blobs/')){
            const name = f.name.slice(6);
            fs.renameSync(f.path, path.join(stagedBlobDir, name));
            blobCount++;
          }else if (f.name.startsWith('versions/')){
            const parts = f.name.split('/');
            const dir = path.join(stagedVersionsDir, parts[1]);
            fs.mkdirSync(dir, { recursive:true });
            fs.renameSync(f.path, path.join(dir, parts[2]));
          }
        }
      }catch (e){
        try{ fs.rmSync(stagedBlobDir, { recursive: true, force: true }); }catch(e2){}
        cleanup(); return send(res, 500, { error: '准备恢复文件失败：' + String(e.message || e) });
      }
      const nextDb = {
        items: newItems,
        shares: newShares,
        users: newUsers,
        tomb: parsed.tomb && typeof parsed.tomb === 'object' && !Array.isArray(parsed.tomb) ? parsed.tomb : {},
        tombOwners: newTombOwners,
        spaceRev: parsed.spaceRev && typeof parsed.spaceRev === 'object' && !Array.isArray(parsed.spaceRev) ? parsed.spaceRev : {},
        spaceFloorRev: parsed.spaceFloorRev && typeof parsed.spaceFloorRev === 'object' && !Array.isArray(parsed.spaceFloorRev) ? parsed.spaceFloorRev : {},
        hashIndex: parsed.hashIndex && typeof parsed.hashIndex === 'object' && !Array.isArray(parsed.hashIndex) ? parsed.hashIndex : {},
        rev: typeof parsed.rev === 'number' ? parsed.rev : 0,
      };
      // Normalize the hash index into per-owner namespaces; malformed/stale entries are discarded.
      const scopedHashes={};
      for(const [rawHash,id] of Object.entries(nextDb.hashIndex)){
        const rec=nextDb.items[id]; if(!rec || rec.kind==='folder' || !rec.hasContent || !validId(id)) continue;
        const match=/^([A-Za-z0-9_-]+):([a-f0-9]{64})$/i.exec(rawHash);
        const sha=match?match[2]:(/^([a-f0-9]{64})$/i.test(rawHash)?rawHash:null);
        if(!sha) continue;
        const owner=String(rec.ownerId||'admin');
        if(match && match[1]!==owner) continue;
        scopedHashes[owner+':'+sha.toLowerCase()]=id;
      }
      nextDb.hashIndex=scopedHashes;
      // Restore is a new global state transition: revisions must move beyond the live DB,
      // not merely beyond the imported snapshot, otherwise clients with a newer cursor miss it.
      const previousDb = db;
      const previousScopes = ['admin', ...Object.keys(previousDb.users || {}), ...Object.keys(nextDb.users || {})];
      const previousMaxRev = Math.max(Number(previousDb.rev) || 0, ...previousScopes.map(scope => currentRevision(scope)));
      const R = Math.max(Number(nextDb.rev) || 0, previousMaxRev) + 1;
      nextDb.rev = R;
      // Existing clients must observe deletions caused by rolling back to an older backup.
      for (const [id, oldItem] of Object.entries(previousDb.items || {})){
        const replacement = nextDb.items[id];
        const oldOwner = String(oldItem && oldItem.ownerId || 'admin');
        if (!replacement || String(replacement.ownerId || 'admin') !== oldOwner){
          nextDb.tomb[id] = R;
          nextDb.tombOwners[id] = oldOwner;
        }
      }
      // Re-stamp retained tombstones so clients ahead of an old backup cursor still see them.
      for (const id of Object.keys(nextDb.tomb || {})){
        const tombOwner = String(nextDb.tombOwners[id] || 'admin');
        const live = nextDb.items[id];
        if (live && String(live.ownerId || 'admin') === tombOwner){
          delete nextDb.tomb[id]; delete nextDb.tombOwners[id];
        }else nextDb.tomb[id] = R;
      }
      // Keep the cursor-compaction watermark from both the live DB and imported backup.
      for (const scope of previousScopes){
        nextDb.spaceFloorRev[scope] = Math.max(Number(nextDb.spaceFloorRev[scope]) || 0, Number(previousDb.spaceFloorRev && previousDb.spaceFloorRev[scope]) || 0);
      }
      for (const it of Object.values(nextDb.items)) it._rev = R;
      for(const uid of ['admin',...Object.keys(nextDb.users)]) nextDb.spaceRev[uid]=R;
      let blobsSwapped = false, versionsSwapped = false;
      try{
        fs.renameSync(BLOBS, backupBlobDir);
        fs.renameSync(stagedBlobDir, BLOBS);
        blobsSwapped = true;
        fs.renameSync(VERSIONS, backupVersionsDir);
        fs.renameSync(stagedVersionsDir, VERSIONS);
        versionsSwapped = true;
        db = nextDb;
        save();
      }catch (e){
        db = previousDb;
        if (versionsSwapped){ try{ fs.renameSync(VERSIONS, stagedVersionsDir); }catch(e2){} }
        if (fs.existsSync(backupVersionsDir)) try{ fs.renameSync(backupVersionsDir, VERSIONS); }catch(e2){}
        if (blobsSwapped){ try{ fs.renameSync(BLOBS, stagedBlobDir); }catch(e2){} }
        if (fs.existsSync(backupBlobDir)) try{ fs.renameSync(backupBlobDir, BLOBS); }catch(e2){}
        try{ fs.rmSync(stagedBlobDir, { recursive: true, force: true }); }catch(e2){}
        try{ fs.rmSync(stagedVersionsDir, { recursive: true, force: true }); }catch(e2){}
        cleanup(); return send(res, 500, { error: '恢复未能提交，已尝试回滚：' + String(e.message || e) });
      }
      try{ fs.rmSync(backupBlobDir, { recursive: true, force: true }); }catch(e){}
      try{ fs.rmSync(backupVersionsDir, { recursive: true, force: true }); }catch(e){}
      for (const it of Object.values(db.items)) if (it.kind !== 'folder' && it.hasContent) setImmediate(() => indexHash(it.id));
      cleanup();
      return send(res, 200, { ok: true, imported: Object.keys(db.items).length, blobs: blobCount });
    }

    /* 条目 CRUD */
    if (p[0] === 'files' && !p[1]){
      if (req.method === 'GET'){
        const since = u.searchParams.get('since');
        res.setHeader('X-Yunshu-Rev', String(currentRevision(ownerId)));
        if (since != null && /^\d+$/.test(since)){
          const n = +since;
          const rev = currentRevision(ownerId);
          const floor = Number(db.spaceFloorRev && db.spaceFloorRev[ownerId]) || 0;
          // Tombstones older than the compaction watermark no longer exist. Force a full
          // owner-scoped snapshot rather than silently leaving stale deleted items on clients.
          if (n < floor) return send(res, 200, {
            items: ownerItems(ownerId).map(pub), deleted: [], rev,
            reset: true, resetReason: 'cursor_expired', minRevision: floor,
          });
          return send(res, 200, {
            items: ownerItems(ownerId).filter(it => (it._rev || 0) > n).map(pub),
            deleted: Object.entries(db.tomb).filter(([id, r]) => r > n && String(db.tombOwners[id] || 'admin') === ownerId).map(([id]) => id),
            rev,
          });
        }
        return send(res, 200, ownerItems(ownerId).map(pub));
      }
      if (req.method === 'POST'){
        const r = JSON.parse(await body(req));
        if (!r || !validId(r.id) || !validName(r.name)) return send(res, 400, { error: 'bad id or name' });
        const parent = r.parent || 'root';
        if (!parentIsValid(parent, ownerId)) return send(res, 409, { error: 'parent folder not found' });
        const size = Number(r.size || 0);
        if (typeof r.kind !== 'string' || !r.kind.trim()) return send(res, 400, { error: 'bad item kind' });
        if (!Number.isFinite(size) || size < 0) return send(res, 400, { error: 'bad file size' });
        if (r.kind === 'folder' && size !== 0) return send(res, 400, { error: 'folder size must be zero' });
        if (r.kind !== 'folder' && (size > MAX_FILE || used(r.id, ownerId) + size > quotaFor(ownerId))) return send(res, 413, { error: 'quota exceeded' });
        const rawExisting = db.items[r.id];
        if (rawExisting && !itemOwnedBy(rawExisting, ownerId)) return send(res, 404, { error:'not found' });
        const existing = rawExisting;
        if (existing && existing.kind !== r.kind) return send(res, 409, { error: 'item kind is immutable; create a new item to change its type' });
        if (existing && parent !== existing.parent && isWithin(parent, r.id)) return send(res, 409, { error: 'folder cycle' });
        delete r.thumbData; delete r._rev;             // 旧客户端兼容：不再接受内嵌缩略图
        db.items[r.id] = { ...existing, ...r, ownerId, parent, id:r.id, name:r.name, size, modified:r.modified||new Date().toISOString(), _rev: bumpRevision(ownerId) };
        save();
        res.setHeader('ETag', itemEtag(db.items[r.id]));
        return send(res, existing ? 200 : 201, pub(db.items[r.id]));
      }
    }
    if (p[0] === 'files' && p[1]){
      if (!validId(p[1])) return send(res, 400, { error: 'bad id' });
      const id = p[1];
      const rawRec = db.items[id];
      const rec = itemOwnedBy(rawRec, ownerId) ? rawRec : null;
      if (p[2] === 'versions' && req.method === 'GET' && p.length === 3){
        if (!rec || rec.kind === 'folder') return send(res, 404, { error:'file not found' });
        return send(res, 200, { id, enabled:VERSION_MAX > 0, versions:listVersions(id, rec), current:{ size:rec.size || 0, modified:rec.modified || '', name:rec.name } });
      }
      if (p[2] === 'versions' && p[3] && p[4] === 'restore' && req.method === 'POST'){
        if (!rec || rec.kind === 'folder') return send(res, 404, { error:'file not found' });
        const source = versionPath(id, p[3]);
        const v = Array.isArray(rec.versions) ? rec.versions.find(x => x.id === p[3]) : null;
        if (!source || !v || !fs.existsSync(source)) return send(res, 404, { error:'version not found' });
        const newSize = fs.statSync(source).size;
        const snapshotBytes = VERSION_MAX && rec.hasContent && fs.existsSync(path.join(BLOBS, id)) ? Number(rec.size || 0) : 0;
        if (used(id, ownerId) + newSize + snapshotBytes > quotaFor(ownerId)) return send(res, 413, { error:'quota exceeded' });
        const target = path.join(BLOBS, id), temp = target + '.restore.tmp';
        try{
          await fs.promises.copyFile(source, temp);
          if (snapshotBytes) await snapshotCurrent(id, rec);
          fs.renameSync(temp, target);
          rec.size = newSize; rec.hasContent = true; rec.mime = v.mime || rec.mime || mimeOf(rec.name);
          rec.modified = new Date().toISOString(); rec._rev = bumpRevision(ownerId);
          save(); setImmediate(() => indexHash(id));
          return send(res, 200, { ok:true, item:pub(rec), restoredVersion:v.id, versions:listVersions(id, rec) });
        }catch(e){ try{ fs.unlinkSync(temp); }catch(e2){}; return send(res, 500, { error:'restore failed: ' + String(e.message || e) }); }
      }
      if (p[2] === 'versions' && p[3] && req.method === 'DELETE'){
        if (!rec || !Array.isArray(rec.versions)) return send(res, 404, { error:'version not found' });
        const ix = rec.versions.findIndex(x => x.id === p[3]);
        if (ix < 0) return send(res, 404, { error:'version not found' });
        const f = versionPath(id, p[3]); if (f) try{ fs.unlinkSync(f); }catch(e){}
        rec.versions.splice(ix, 1); rec._rev = bumpRevision(ownerId); save();
        return send(res, 200, { ok:true, versions:listVersions(id, rec) });
      }
      if (p[2] === 'content' && (req.method === 'GET' || req.method === 'HEAD')){
        if (!rec || rec.trashed) return send(res, 404, { error:'not found' });
        return serveBlob(req, res, id, u.searchParams.get('download') === '1');
      }
      if (p[2] === 'download' && (req.method === 'GET' || req.method === 'HEAD')){
        if (!rec) return send(res, 404, { error: 'not found' });
        if (rec.kind !== 'folder') return serveBlob(req, res, id, true);
        if (req.method === 'HEAD'){ res.writeHead(200, { 'Content-Type': 'application/zip' }); return res.end(); }
        const entries = [];
        const budget = { total: 0 };
        entries.push({ name: zipName(rec.name), isDir: true, mtime: new Date(rec.modified || Date.now()) });
        collectTree(id, zipName(rec.name) + '/', entries, budget, ownerId);
        if (budget.total > ZIP_LIMIT) return send(res, 413, { error: '内容过大，请分批下载' });
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(zipName(rec.name) + '.zip'),
          'X-Content-Type-Options': 'nosniff',
        });
        await zipWrite(res, entries);
        return;
      }
      if (p[2] === 'thumb' && req.method === 'GET'){
        if (!rec || rec.trashed) return send(res, 404, { error:'not found' });
        const f = path.join(BLOBS, id + '.thumb');
        if (!fs.existsSync(f)) return send(res, 404, { error: 'no thumb' });
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': fs.statSync(f).size,
          'Cache-Control': 'private, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
        });
        const thumbStream=fs.createReadStream(f);
        thumbStream.once('error',()=>{try{res.destroy();}catch(e2){}});
        return thumbStream.pipe(res);
      }
      if (p[2] === 'thumb' && req.method === 'PUT'){
        if (!rec) return send(res, 404, { error: 'not found' });
        const buf = await body(req, 1024 * 1024);
        if (!buf.length) return send(res, 400, { error: 'empty thumb' });
        const f = path.join(BLOBS, id + '.thumb');
        fs.writeFileSync(f + '.tmp', buf);
        fs.renameSync(f + '.tmp', f);
        if (db.items[id]){ db.items[id]._rev = bumpRevision(ownerId); save(); }
        return send(res, 204);
      }
      if (p[2] === 'zip' && req.method === 'GET'){
        const f = path.join(BLOBS, id);
        if (!rec || rec.kind === 'folder' || !fs.existsSync(f)) return send(res, 404, { error: 'not found' });
        let entries;
        try{ entries = zipList(f); }catch(e){ return send(res, e.code === 400 ? 400 : 500, { error: String(e.message || e) }); }
        if (!p[3]){
          return send(res, 200, { name: rec.name, entries: entries.map((e, i) =>
            ({ i, name: e.name, size: e.isDir ? 0 : e.usize, isDir: e.isDir, method: e.method, unsupported: !!e.unsupported })) });
        }
        const ent = entries[+p[3]];
        if (!ent || ent.isDir) return send(res, 404, { error: 'not found' });
        if (ent.unsupported) return send(res, 415, { error: '不支持的压缩方式' });
        const h = {
          'Content-Type': mimeOf(ent.name),
          'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': (u.searchParams.get('download') === '1' ? 'attachment' : 'inline') +
            "; filename*=UTF-8''" + encodeURIComponent(ent.name.split('/').pop() || 'entry'),
        };
        if (/html|svg|xml|javascript/i.test(h['Content-Type'])) h['Content-Security-Policy'] = 'sandbox';
        res.writeHead(200, h);
        const stream = zipEntryStream(f, ent);
        stream.on('error', () => { try{ res.destroy(); }catch(e){} });
        return stream.pipe(res);
      }
      if (p[2] === 'uploads' && req.method === 'POST'){
        if (!rec || rec.kind === 'folder') return send(res, 404, { error: 'upload target not found' });
        const r = JSON.parse(await body(req)) || {};
        const size = Number(r.size), parts = Number(r.parts);
        const now = Date.now();
        const mime = String(r.mime || '').slice(0, 128);
        const fingerprint = String(r.fingerprint || '').slice(0, 200);
        const expectedTag=String(req.headers['if-match'] || '').trim();
        if (expectedTag && !ifMatchForItem(expectedTag, rec)) return send(res,409,{error:'上传开始前文件已被其他设备修改',code:'UPLOAD_CONFLICT',current:pub(rec)});
        const sameCurrent = !!(fingerprint && /^[0-9a-f]{64}$/i.test(fingerprint) && hashLookup(ownerId, fingerprint) === id);
        const snapshotBytes = VERSION_MAX && rec.hasContent && !sameCurrent && fs.existsSync(path.join(BLOBS, id)) ? Number(rec.size || 0) : 0;
        const reservedBytes = size + snapshotBytes;
        const reservedOther = reservedBytesFor(ownerId, id);
        if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE || used(id, ownerId) + reservedBytes + reservedOther > quotaFor(ownerId) ||
            !Number.isInteger(parts) || parts < 1 || parts > 10000) return send(res, 413, { error: 'invalid upload size or quota exceeded' });
        let meta = getUploadMeta(id, ownerId);
        const resumable = !!meta && meta.size === size && meta.parts === parts && (meta.mime || '') === mime && (meta.fingerprint || '') === fingerprint && Number(meta.baseRev || 0) === Number(rec._rev || 0);
        if (!resumable){
          // 新会话才清理旧分片；相同声明的重试会保留已落盘分片，可跨进程重启续传。
          for (const n of fs.readdirSync(TMP)) if (n.startsWith(id + '.part.')) { try{ fs.unlinkSync(path.join(TMP, n)); }catch(e){} }
          meta = { ownerId, size, parts, mime, fingerprint, baseRev:Number(rec._rev || 0), reservedBytes, created:now, touched:now };
        }else{ meta.touched = now; meta.reservedBytes = reservedBytes; }
        if (!meta.partHashes || typeof meta.partHashes !== 'object') meta.partHashes = {};
        uploads.set(id, meta);
        saveUploadMeta(id, meta);
        const received = [];
        for (let i = 0; i < parts; i++){
          const part = path.join(TMP, `${id}.part.${i}`);
          const expected = meta.partHashes[String(i)];
          if (fs.existsSync(part) && expected && await hashFile(part) === expected) received.push(i);
          else if (fs.existsSync(part)){ try{ fs.unlinkSync(part); }catch(e){}; delete meta.partHashes[String(i)]; }
        }
        saveUploadMeta(id, meta);
        return send(res, resumable ? 200 : 201, { uploadId:id, received, resumed:resumable });
      }
      if (!p[2] && req.method === 'PATCH'){
        if (!rec) return send(res, 404, { error: 'not found' });
        const upd = JSON.parse(await body(req));
        if (!upd || typeof upd !== 'object' || Array.isArray(upd)) return send(res, 400, { error: 'bad update' });
        if (upd.kind !== undefined && upd.kind !== rec.kind) return send(res, 409, { error: 'item kind is immutable' });
        if (upd.name !== undefined && !validName(upd.name)) return send(res, 400, { error: 'bad name' });
        if (upd.parent !== undefined){
          if (!parentIsValid(upd.parent, ownerId)) return send(res, 409, { error: 'parent folder not found' });
          if (upd.parent === id || (rec.kind === 'folder' && isWithin(upd.parent, id))) return send(res, 409, { error: 'folder cycle' });
        }
        if (upd.size !== undefined){
          const size = Number(upd.size);
          if (!Number.isFinite(size) || size < 0 || size > MAX_FILE || used(id, ownerId) + size > quotaFor(ownerId)) return send(res, 413, { error: 'quota exceeded' });
          if (rec.kind === 'folder' && size !== 0) return send(res, 400, { error: 'folder size must be zero' });
          upd.size = size;
        }
        // Internal/security fields and content ownership cannot be overwritten by metadata sync.
        const wasTrashed = !!rec.trashed;
        for (const key of ['thumbData','_rev','id','revision','etag','versions','davProps','owner','ownerId','hasContent','mime','trashedAt']) delete upd[key];
        if (upd.trashed !== undefined && typeof upd.trashed !== 'boolean') return send(res, 400, { error:'trashed must be boolean' });
        if (upd.trashed === true && !wasTrashed) upd.trashedAt = new Date().toISOString();
        if (upd.trashed === false) upd.trashedAt = null;
        if (!ifMatchForItem(req.headers['if-match'], rec)){
          let copy;
          try{ copy=conflictCopyOf(rec, upd); }catch(e){ return send(res,e.code===413?413:500,{error:String(e.message||e),code:e.code===413?'SYNC_CONFLICT_QUOTA':'SYNC_CONFLICT_COPY_FAILED',current:pub(rec)}); }
          save();
          auditRecord({ actor:req._principal.username, method:'SYNC_CONFLICT', path:'/files/'+id, status:409, conflictId:copy.id });
          return send(res,409,{ error:'检测到其他设备已修改此文件，已保留为冲突副本', code:'SYNC_CONFLICT', current:pub(rec), conflictCopy:pub(copy) });
        }
        db.items[id] = { ...rec, ...upd, id, _rev: bumpRevision(ownerId) };
        save();
        res.setHeader('ETag', itemEtag(db.items[id]));
        return send(res, 200, pub(db.items[id]));
      }
      if (!p[2] && req.method === 'DELETE'){
        if (!rec) return send(res, 204);
        deleteTree(id);
        save();
        return send(res, 204);
      }
    }
    /* 秒传 / 去重：同内容命中则硬链接，免重复上传 */
    if (p[0] === 'uploads' && p[1] === 'check' && req.method === 'POST'){
      const r = JSON.parse(await body(req)) || {};
      const sha = String(r.sha256 || '').toLowerCase();
      const target = String(r.targetId || '');
      if (!/^[0-9a-f]{64}$/.test(sha) || !validId(target)) return send(res, 400, { error: 'bad request' });
      if (!itemOwnedBy(db.items[target], ownerId) || db.items[target].kind === 'folder') return send(res, 404, { error: 'target item not found' });
      const src = hashLookup(ownerId, sha);
      const srcFile = src ? path.join(BLOBS, safe(src)) : null;
      if (!src || !fs.existsSync(srcFile)){
        if (src) delete db.hashIndex[hashKey(ownerId, sha)];
        return send(res, 200, { deduped: false });
      }
      if (target === src) return send(res, 200, { deduped: false });
      const st = fs.statSync(srcFile);
      if (st.size > MAX_FILE || used(target, ownerId) + st.size + (VERSION_MAX && db.items[target].hasContent ? Number(db.items[target].size || 0) : 0) > quotaFor(ownerId)) return send(res, 413, { error: 'quota exceeded' });
      const dst = path.join(BLOBS, target);
      const tmp = dst + '.dedup.tmp';
      try{ await snapshotCurrent(target, db.items[target]); }catch(e){ return send(res, 500, { error:'cannot preserve previous version: ' + String(e.message || e) }); }
      try{ fs.unlinkSync(tmp); }catch(e){}
      try{ fs.linkSync(srcFile, tmp); }catch (e) { fs.copyFileSync(srcFile, tmp); }
      fs.renameSync(tmp, dst);
      db.items[target].hasContent = true;
      db.items[target].size = st.size;
      db.items[target].modified = new Date().toISOString();
      db.items[target]._rev = bumpRevision(ownerId);
      db.hashIndex[hashKey(ownerId, sha)] = target; // 哈希命中仅限当前个人空间
      save();
      return send(res, 200, { deduped: true, from: src });
    }
    if (p[0] === 'uploads' && p[1]){
      if (!validId(p[1])) return send(res, 400, { error: 'bad upload id' });
      const id = p[1];
      if (p[0] === 'uploads' && p[1] && !p[2] && req.method === 'DELETE'){
        const meta = getUploadMeta(id, ownerId);
        if (!meta) return send(res, 404, { error: 'upload session not found' });
        const parts=Number(meta.parts||0);
        for(let i=0;i<parts;i++){ try{ fs.unlinkSync(path.join(TMP,`${id}.part.${i}`)); }catch(e){} }
        try{ fs.unlinkSync(path.join(TMP,id+'.upload.json')); }catch(e){}
        uploads.delete(id);
        return send(res, 204);
      }
      if (p[2] === 'parts' && req.method === 'PUT'){
        const meta = getUploadMeta(id, ownerId);
        const n = Number(p[3]);
        if (!meta) return send(res, 410, { error: 'upload session expired; restart upload' });
        if (!Number.isInteger(n) || n < 0 || n >= meta.parts) return send(res, 400, { error: 'part index out of range' });
        const buf = await body(req, 64 * 1024 * 1024);
        if (buf.length > meta.size) return send(res, 413, { error: 'part too large' });
        const f = path.join(TMP, `${id}.part.${n}`);
        // 分片先做唯一临时文件写入与 fsync，再原子替换；随后才把哈希写入 manifest。
        atomicWriteFileSync(f, buf, 0o600);
        if (!meta.partHashes || typeof meta.partHashes !== 'object') meta.partHashes = {};
        meta.partHashes[String(n)] = crypto.createHash('sha256').update(buf).digest('hex');
        meta.touched = Date.now();
        saveUploadMeta(id, meta);
        return send(res, 204);
      }
      if (p[2] === 'complete' && req.method === 'POST'){
        const rawTarget = db.items[id];
        const rec = itemOwnedBy(rawTarget, ownerId) ? rawTarget : null;
        if (!rec || rec.kind === 'folder') return send(res, 404, { error: 'upload target not found' });
        const meta = getUploadMeta(id, ownerId);
        if (meta && meta.baseRev !== undefined && Number(meta.baseRev) !== Number(rec._rev || 0)) return send(res,409,{error:'上传期间文件已被其他设备修改，请重新发起上传',code:'UPLOAD_CONFLICT',current:pub(rec)});
        if(!meta && rec.hasContent && fs.existsSync(path.join(BLOBS,id))){
          const st=fs.statSync(path.join(BLOBS,id));
          return send(res,200,{ok:true,size:st.size,revision:rec._rev,etag:itemEtag(rec),recovered:true});
        }
        const merged = await mergeParts(id, meta, ownerId);
        setImmediate(() => indexHash(id));        // 后台建哈希索引，供后续秒传
        return send(res, 200, { ok: true, size: merged, revision:rec._rev, etag:itemEtag(rec) });
      }
    }
    send(res, 404, { error: 'not found' });
  }catch (e){
    send(res, e.code === 413 ? 413 : (e.code === 400 ? 400 : 500), { error: String(e.message || e) });
  }
}
function requestNeedsDbLock(req){
  const method=String(req.method||'').toUpperCase();
  if(!['POST','PUT','PATCH','DELETE','MKCOL','MOVE','COPY','PROPPATCH','LOCK','UNLOCK'].includes(method))return false;
  const pathname=String(req.url||'').split('?')[0];
  // ZIP preparation and download queue persist their own manifests; they do not mutate db.json.
  if(/^\/zip(?:\/|$)/.test(pathname)||/^\/downloads(?:\/|$)/.test(pathname))return false;
  return true;
}
const server=http.createServer(async (req,res)=>{
  try{
    if(databaseRecoveryRequired){res.setHeader('Retry-After','5');return send(res,503,{error:'数据提交需要恢复，请重启服务后自动修复',code:'DB_RECOVERY_REQUIRED'});}
    if(requestNeedsDbLock(req)){
      await withDbWriteLock(()=>handleRequest(req,res));
    }else{
      refreshDbFromDisk(false);
      await handleRequest(req,res);
    }
  }catch(e){
    if(!res.headersSent){
      if(e.code==='DB_LOCK_TIMEOUT'){res.setHeader('Retry-After','1');send(res,503,{error:e.message,code:'DB_BUSY'});}
      else send(res,500,{error:'数据状态读取或事务失败：'+String(e.message||e)});
    }else{try{res.destroy(e);}catch(e2){}}
  }
}).listen(PORT, CFG.host, () => {
  serverStarted=true;
  const url = `http://${CFG.host === '0.0.0.0' ? 'localhost' : CFG.host}:${PORT}`;
  console.log('┌──────────────────────────────────────────────┐');
  console.log('│  云枢 · 网盘后端已启动                        │');
  console.log('├──────────────────────────────────────────────┤');
  console.log(`│  页面地址：${url}/  （浏览器直接打开即可用）`);
  console.log(`│  访问令牌：${TOKEN}`);
  console.log(`│  配置文件：${CONFIG_FILE}`);
  console.log(`│  数据目录：${DIR}`);
  console.log('└──────────────────────────────────────────────┘');
  if (CFG.injectToken) console.log('提示：托管页面会自动带令牌（开箱即用）。公开部署请在 config.json 设 "injectToken": false 并自行加 HTTPS / 反代鉴权。');
}).on('error', err => {
  if (err.code === 'EADDRINUSE'){
    console.error('× 端口 ' + PORT + ' 被占用。请关闭占用该端口的程序，或在 config.json 里改 port 后重启。');
    process.exit(1);
  }
  throw err;
});
