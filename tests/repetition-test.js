'use strict';
/** 重复幻觉检测：Node 端与浏览器端共用同一份规则，逐项对齐。 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const nodeApi = require(path.join(ROOT, 'lib', 'repetition'));
const browserSource = fs.readFileSync(path.join(ROOT, 'public', 'quality.js'), 'utf8');
const sandbox = { globalThis: {} };
vm.createContext(sandbox);
vm.runInContext(browserSource, sandbox);
const browserApi = sandbox.globalThis.DefenseQuality || sandbox.DefenseQuality;

let passed = 0;
function check(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log(`[PASS] ${msg}`);
}

check(Boolean(browserApi), 'public/quality.js 在浏览器环境暴露 DefenseQuality');
check(fs.readFileSync(path.join(ROOT, 'lib', 'repetition.js'), 'utf8') === browserSource,
  '服务端与前端质量模块逐字节一致');

const loops = [
  '卫生、'.repeat(20),
  '轻轻轻轻轻轻轻轻轻轻轻轻轻轻轻轻轻轻轻轻轻轻轻轻',
  '介绍一下你的PPT、'.repeat(8),
  '嗯，' + '放在那边, '.repeat(10),
];
const clean = [
  '请介绍一下你的PPT的主要创新点',
  '你的系统用了Spring Boot和MySQL吗？为什么不用Redis',
  '请说明一下实验的对照组和评价指标',
  '老师好，我的毕设做的是基于深度学习的目标检测系统',
];

for (const api of [nodeApi, browserApi]) {
  const tag = api === nodeApi ? 'Node' : '浏览器';
  for (const text of loops) check(api.isRepetitionLoop(text), `${tag} 识别重复幻觉：${text.slice(0, 14)}…`);
  for (const text of clean) check(!api.isRepetitionLoop(text), `${tag} 不误杀正常提问：${text.slice(0, 14)}…`);
  check(api.isLowValueTranscript('嗯、好的'), `${tag} 口头语不值得作答`);
  check(!api.isLowValueTranscript('你的创新点是什么'), `${tag} 正常短问题仍可作答`);
  check(!api.isRepetitionLoop(''), `${tag} 空文本不判为幻觉`);
  const info = api.repetitionInfo('卫生、'.repeat(8));
  check(info.unit === '卫生' && info.repeats === 8 && info.coverage === 1,
    `${tag} 重复单元/次数/覆盖率计算正确`);
}

console.log(`\n重复幻觉检测测试全部通过（${passed} 项）！`);
