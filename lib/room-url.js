'use strict';

/**
 * 桌面悬浮窗的「地址 + 房间码」解析（纯 Node 模块，可独立测试）。
 *
 * 每个用户 / 每个窗口都必须有自己的房间码，绝不能把某台机器上
 * proxy.conf 里的房间码当成全局默认值强加给所有人。
 * 优先级：启动参数 > 窗口自己记住的房间 > 链接自带 > 本机配置 > 交给页面随机生成。
 */

const fs = require('fs');

const DEFAULT_URL = 'https://thesis-defense-listen.app.workbuddy.host/?sharecode=5XDZZRLWKC';
const ROOM_RE = /^[a-zA-Z0-9_-]{1,40}$/;

function normalizeRoom(value) {
  const room = String(value == null ? '' : value).trim().slice(0, 40);
  return ROOM_RE.test(room) ? room.toLowerCase() : '';
}

/** 依次读取配置文件，后者覆盖前者；文件不存在 / 损坏时静默忽略。 */
function readConf(files = []) {
  const out = {};
  for (const file of files) {
    try {
      if (!file || !fs.existsSync(file)) continue;
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const m = /^\s*([a-zA-Z_-]+)\s*=\s*(.+?)\s*$/.exec(line);
        if (m) out[m[1].toLowerCase()] = m[2];
      }
    } catch (_) { /* 配置损坏时回落到默认地址 */ }
  }
  return out;
}

/**
 * @returns {{ url: string, room: string }} url 为最终加载地址；room 为空表示交给前端自行生成。
 */
function resolveTargetUrl({ env = process.env, conf = {}, savedRoom = '' } = {}) {
  let url;
  try {
    url = new URL(String(env.DEFENSE_WINDOW_URL || conf.url || DEFAULT_URL));
  } catch (_) {
    url = new URL(DEFAULT_URL);
  }
  const explicit = normalizeRoom(env.DEFENSE_WINDOW_ROOM || env.DEFENSE_ROOM || '');
  const urlRoom = normalizeRoom(url.searchParams.get('room'));
  const room = explicit || normalizeRoom(savedRoom) || urlRoom || normalizeRoom(conf.room);
  if (room) url.searchParams.set('room', room);
  else url.searchParams.delete('room');
  return { url: url.toString(), room };
}

module.exports = { DEFAULT_URL, normalizeRoom, readConf, resolveTargetUrl };
