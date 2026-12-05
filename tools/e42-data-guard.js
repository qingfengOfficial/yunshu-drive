#!/usr/bin/env node
'use strict';
/*
 * E42 数据守护工具：备份 / 校验 / 恢复。
 * 用法：
 *   node tools/e42-data-guard.js verify ./data
 *   node tools/e42-data-guard.js backup ./data [备份根目录]
 *   node tools/e42-data-guard.js restore <备份目录> ./data --yes
 *
 * 只处理云枢数据目录，不读取成员文件正文；备份包含 db.json、认证状态、
 * WebDAV 锁、audit.log、blobs/ 和 versions/。
 */
const fs = require('fs');
const path = require('path');

const cmd = process.argv[2] || '';
const dataArg = process.argv[3] || './data';
const extra = process.argv[4] || '';
const dataDir = path.resolve(dataArg);
const dbFile = path.join(dataDir, 'db.json');

function readDb(){
  try{ return JSON.parse(fs.readFileSync(dbFile, 'utf8')); }
  catch(e){ throw new Error('无法读取数据库 ' + dbFile + '：' + e.message); }
}
function verify(){
  const db = readDb();
  const users = new Set(['admin', 'public', ...Object.keys(db.users || {})]);
  const issues = [];
  for (const [id, it] of Object.entries(db.items || {})){
    if (!it.ownerId) issues.push(`item ${id} missing ownerId`);
    else if (!users.has(String(it.ownerId))) issues.push(`item ${id} unknown ownerId`);
    if (it.parent && it.parent !== 'root'){
      const parent = db.items[it.parent];
      if (!parent) issues.push(`item ${id} orphan parent`);
      else if (String(parent.ownerId || 'admin') !== String(it.ownerId || 'admin')) issues.push(`item ${id} cross-owner parent`);
    }
  }
  for (const [id, sh] of Object.entries(db.shares || {})){
    if (!sh.ownerId) issues.push(`share ${id} missing ownerId`);
    const target = db.items[sh.id];
    if (target && String(target.ownerId || 'admin') !== String(sh.ownerId || 'admin')) issues.push(`share ${id} target owner mismatch`);
  }
  for (const key of Object.keys(db.hashIndex || {})){
    const [owner, sha] = String(key).split(':');
    if (!sha || !/^[a-f0-9]{64}$/i.test(sha)) issues.push(`hash index ${key} not owner-scoped`);
    else if (!users.has(owner)) issues.push(`hash index ${key} unknown owner`);
  }
  const result = { ok: issues.length === 0, dataDir, items: Object.keys(db.items || {}).length, users: users.size - 2, shares: Object.keys(db.shares || {}).length, issues };
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
function copyDir(src, dst){
  if (!fs.existsSync(src)) return;
  fs.cpSync(src, dst, { recursive: true, force: false, errorOnExist: true });
}
function backup(){
  const root = path.resolve(extra || path.join(path.dirname(dataDir), 'e42-backups'));
  fs.mkdirSync(root, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(root, 'backup-' + stamp);
  fs.mkdirSync(dest, { recursive: true });
  for (const name of ['db.json', 'auth-state.json', 'dav-locks.json', 'audit.log']){
    const src = path.join(dataDir, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dest, name));
  }
  copyDir(path.join(dataDir, 'blobs'), path.join(dest, 'blobs'));
  copyDir(path.join(dataDir, 'versions'), path.join(dest, 'versions'));
  console.log(JSON.stringify({ ok: true, backup: dest, note: '备份完成；恢复前先停止服务并确认 --yes' }, null, 2));
}
function restore(){
  if (process.argv[5] !== '--yes') throw new Error('恢复必须显式传入 --yes；恢复前请停止服务');
  const backupDir = path.resolve(process.argv[3] || '');
  const targetDir = path.resolve(process.argv[4] || './data');
  if (!backupDir || !fs.existsSync(path.join(backupDir, 'db.json'))) throw new Error('备份目录无效：' + backupDir);
  fs.mkdirSync(targetDir, { recursive: true });
  for (const name of ['db.json', 'auth-state.json', 'dav-locks.json', 'audit.log']){
    const src = path.join(backupDir, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(targetDir, name));
  }
  for (const name of ['blobs', 'versions']){
    const src = path.join(backupDir, name);
    const dst = path.join(targetDir, name);
    if (fs.existsSync(src)){ fs.rmSync(dst, { recursive: true, force: true }); fs.cpSync(src, dst, { recursive: true }); }
  }
  console.log(JSON.stringify({ ok: true, restored: targetDir, from: backupDir }, null, 2));
}

try{
  if (cmd === 'verify') verify();
  else if (cmd === 'backup') backup();
  else if (cmd === 'restore') restore();
  else{
    console.error('用法：node tools/e42-data-guard.js verify ./data | backup ./data | restore <备份目录> ./data --yes');
    process.exitCode = 2;
  }
}catch(e){
  console.error(String(e.message || e));
  process.exitCode = 1;
}
