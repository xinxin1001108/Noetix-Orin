'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const { normalizeRoom, readConf, resolveTargetUrl } = require('../lib/room-url');

function run() {
  // 1. 全新用户：没有任何本机配置，房间码交给页面自己生成
  const fresh = resolveTargetUrl({ env: {}, conf: {} });
  assert.strictEqual(fresh.room, '', '无房间时应交给前端随机生成');
  assert.ok(fresh.url.includes('sharecode=5XDZZRLWKC'), '默认地址需保留访问凭据');
  assert.ok(!fresh.url.includes('room='), '不能把某个固定房间码强加给新用户');
  console.log('[PASS] 新用户无预设房间码');

  // 2. 显式 --room 参数优先
  const alice = resolveTargetUrl({ env: { DEFENSE_WINDOW_ROOM: 'alice01' }, conf: { room: 'fixed1' } });
  assert.strictEqual(alice.room, 'alice01');
  assert.ok(alice.url.includes('room=alice01'));
  console.log('[PASS] 启动参数 --room 生效');

  // 3. 窗口自己记住的房间优先于本机 proxy.conf
  const remembered = resolveTargetUrl({ env: {}, conf: { room: 'fixed1' }, savedRoom: 'saved01' });
  assert.strictEqual(remembered.room, 'saved01');
  console.log('[PASS] 窗口记忆的房间优先于本机配置');

  // 4. 带 ?room= 的链接优先于本机 proxy.conf（别人分享的房间链接不能被本机配置改写）
  const shared = resolveTargetUrl({
    env: {},
    conf: { url: 'https://thesis-defense-listen.app.workbuddy.host/?sharecode=5XDZZRLWKC&room=link01', room: 'fixed1' },
  });
  assert.strictEqual(shared.room, 'link01');
  assert.ok(shared.url.includes('sharecode=5XDZZRLWKC'));
  console.log('[PASS] 分享链接自带房间码不被本机配置覆盖');

  // 5. 非法房间码一律丢弃
  assert.strictEqual(normalizeRoom('a b!'), '');
  assert.strictEqual(normalizeRoom('x'.repeat(100)).length <= 40, true);
  assert.strictEqual(resolveTargetUrl({ env: { DEFENSE_WINDOW_ROOM: '<script>' }, conf: {} }).room, '');
  console.log('[PASS] 非法房间码被拒绝');

  // 6. 两个用户各自房间互不干扰
  const bob = resolveTargetUrl({ env: { DEFENSE_WINDOW_ROOM: 'bob999' }, conf: { room: 'fixed1' } });
  assert.notStrictEqual(alice.url, bob.url);
  assert.ok(bob.url.includes('room=bob999') && !bob.url.includes('alice01'));
  assert.ok(alice.url.includes('room=alice01') && !alice.url.includes('bob999'));
  console.log('[PASS] 不同用户房间码相互隔离');

  // 7. 配置文件读取与覆盖顺序
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'defense-room-'));
  try {
    const a = path.join(dir, 'a.conf');
    const b = path.join(dir, 'b.conf');
    fs.writeFileSync(a, 'url=https://example.com/?sharecode=X\nroom=aaa\n', 'utf8');
    fs.writeFileSync(b, 'room=bbb\n', 'utf8');
    const conf = readConf([a, path.join(dir, 'missing.conf'), b]);
    assert.strictEqual(conf.url, 'https://example.com/?sharecode=X');
    assert.strictEqual(conf.room, 'bbb');
    console.log('[PASS] 配置文件读取与覆盖顺序');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('\n房间码解析测试全部通过！');
}

run();
