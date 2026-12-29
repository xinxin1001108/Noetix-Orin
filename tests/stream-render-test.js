'use strict';

/**
 * 流式渲染稳定性测试（纯 Node，无需浏览器）：
 * 用极简 DOM 模拟加载 public/app.js，验证吐字阶段只追加文本节点、
 * 按帧合批、不反复重建 DOM，且收尾时保持阅读位置。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8')
  .replace(/init\(\)\.catch\([^\n]*\);\s*$/, '');

const nodes = new Map();
function makeEl(id) {
  const el = {
    id, textContent: '', _html: '', _innerSetCount: 0, value: '', checked: false,
    disabled: false, hidden: false, className: '', title: '', children: [],
    scrollTop: 0, scrollHeight: 1000, clientHeight: 400,
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    appendChild(node) { this.children.push(node); },
    addEventListener() {}, removeAttribute() {}, removeEventListener() {},
    querySelectorAll() { return []; }, closest() { return null; },
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._html; },
    set(v) { el._html = v; el._innerSetCount += 1; el.children = []; },
  });
  return el;
}
function getEl(id) {
  if (!nodes.has(id)) nodes.set(id, makeEl(id));
  return nodes.get(id);
}

let rafQueue = [];
const ctx = {
  console,
  document: {
    getElementById: getEl,
    body: { classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } } },
    addEventListener() {},
    createTextNode(text) { return { text: String(text) }; },
    querySelectorAll() { return []; },
    activeElement: null,
  },
  window: { desktopAPI: null },
  location: { hostname: 'localhost', search: '', href: 'http://localhost/', origin: 'http://localhost' },
  localStorage: { getItem() { return null; }, setItem() {} },
  navigator: {},
  URL, URLSearchParams, AbortController, TextDecoder, fetch: async () => { throw new Error('unused'); },
  requestAnimationFrame(cb) { rafQueue.push(cb); return rafQueue.length; },
  cancelAnimationFrame() { rafQueue = []; },
  setTimeout, clearTimeout, setInterval, clearInterval,
};
vm.createContext(ctx);
vm.runInContext(source, ctx);
const flushRaf = () => { const q = rafQueue; rafQueue = []; for (const cb of q) cb(); };
const read = (expr) => vm.runInContext(expr, ctx);

function check(cond, msg) {
  assert.ok(cond, msg);
  console.log(`[PASS] ${msg}`);
}

function run() {
  ctx.beginStream('连接中…');
  const body = getEl('answerBody');
  const textNode = getEl('streamText');
  check(body._innerSetCount === 1, '开始流式时仅初始化一次容器，此后不再重建 DOM');
  check(getEl('answerModelTag').textContent === '连接中…', '模型标签在流开始时更新');

  ctx.appendStream('各位');
  ctx.appendStream('老师');
  ctx.appendStream('好，');
  check(textNode.children.length === 0 && rafQueue.length === 1, '连续 delta 合并为一次按帧刷新');
  flushRaf();
  check(textNode.children.length === 1, '一帧内只做一次文本节点追加');
  check(textNode.children[0].text === '各位老师好，', '合批文本顺序与内容完整');
  check(body._innerSetCount === 1, '吐字阶段没有再次整体替换 innerHTML（页面不抽搐）');

  // 自动跟随：仅在用户没有手动上滚时滚到底
  body.scrollTop = 0;
  ctx.appendStream('我来回答。');
  flushRaf();
  check(body.scrollTop === body.scrollHeight, '默认跟随最新输出，滚动到底部');
  read('streamView.follow = false');
  body.scrollTop = 77;
  ctx.appendStream('补充一句。');
  flushRaf();
  check(body.scrollTop === 77, '用户上翻后不再抢滚动位置');

  body.scrollTop = 123;
  const text = ctx.finishStream();
  check(text === '各位老师好，我来回答。补充一句。', '收尾返回完整文本');
  check(body.scrollTop === 123, '收尾后保持当前阅读位置，不再跳回顶部');
  check(body._innerSetCount === 2, '只在收尾时做一次完整 Markdown 渲染');
  check(read('state.lastAnswerText') === text, '完整回答已记录，可用于复制/朗读');
  check(ctx.finishStream() === '', 'finishStream 幂等，重复收尾不会二次重排');

  console.log('\n流式渲染稳定性测试全部通过！');
}

run();
