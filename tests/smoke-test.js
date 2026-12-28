'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'defense-test-'));
process.env.DEFENSE_DATA_DIR = tmpDir;

const app = require('../server');

async function jsonFetch(url, options) {
  const res = await fetch(url, options);
  const data = await res.json();
  return { status: res.status, data };
}

async function collectSse(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.strictEqual(res.status, 200, 'chat 接口应返回 200');
  const text = await res.text();
  const events = [];
  for (const block of text.split('\n\n')) {
    const lines = block.split('\n');
    let event = 'message';
    let data = '';
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (data) events.push({ event, data: JSON.parse(data) });
  }
  return events;
}

async function run() {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. health
    const health = await jsonFetch(`${base}/api/health`);
    assert.strictEqual(health.data.ok, true);
    console.log('[PASS] /api/health');

    // 2. settings
    const saved = await jsonFetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ demoMode: true, apiKey: '' }),
    });
    assert.strictEqual(saved.data.demoMode, true);
    console.log('[PASS] /api/settings');

    // 3. upload 3 sample files
    const samplesDir = path.resolve(__dirname, '..', 'samples');
    const form = new FormData();
    for (const name of ['答辩演示PPT.pptx', '毕业论文摘要.docx', 'experiment-results.pdf']) {
      const buf = fs.readFileSync(path.join(samplesDir, name));
      form.append('files', new Blob([buf]), name);
    }
    const up = await jsonFetch(`${base}/api/documents/upload`, { method: 'POST', body: form });
    assert.strictEqual(up.data.okCount, 3, `应成功解析 3 份文档，实际：${JSON.stringify(up.data.results)}`);
    const docs = up.data.results;
    assert.ok(docs.find((d) => d.name.endsWith('.pptx')).pages >= 5, 'PPTX 应解析出 5 页');
    assert.ok(docs.find((d) => d.name.endsWith('.docx')).charCount > 200, 'DOCX 应提取正文');
    assert.ok(docs.find((d) => d.name.endsWith('.pdf')).pages >= 1, 'PDF 应解析出至少 1 页');
    console.log('[PASS] /api/documents/upload (PPTX + DOCX + PDF)');

    // 4. content view
    const content = await jsonFetch(`${base}/api/documents/${docs[0].id}/content`);
    assert.ok(content.data.fullText.includes('选题背景'), 'PPTX 文本应包含选题背景');
    console.log('[PASS] /api/documents/:id/content');

    // 5. all chat modes
    const ids = docs.map((d) => d.id);
    for (const mode of ['mock', 'qa', 'self_intro', 'slide_script', 'risk_review', 'summary']) {
      const events = await collectSse(`${base}/api/chat`, {
        mode,
        question: mode === 'qa' ? '实验结果的解析成功率是多少？' : '',
        documentIds: ids,
        minutes: 5,
      });
      const meta = events.find((e) => e.event === 'meta');
      const done = events.find((e) => e.event === 'done');
      const delta = events.filter((e) => e.event === 'delta').map((e) => e.data.content).join('');
      assert.ok(meta && done, `${mode} 应返回 meta 与 done 事件`);
      assert.ok(delta.length > 100, `${mode} 应有流式内容`);
      assert.ok(!events.some((e) => e.event === 'error'), `${mode} 不应报错`);
      console.log(`[PASS] /api/chat (${mode}, ${delta.length} chars, ${meta.data.excerpts.length} excerpts)`);
    }

    // 6. history & export
    const history = await jsonFetch(`${base}/api/history`);
    assert.strictEqual(history.data.length, 6);
    const exportRes = await fetch(`${base}/api/history/export.md`);
    const md = await exportRes.text();
    assert.ok(md.includes('毕设答辩演练记录'));
    console.log('[PASS] /api/history & export.md');

    // 7. delete
    const del = await jsonFetch(`${base}/api/documents/${docs[0].id}`, { method: 'DELETE' });
    assert.strictEqual(del.data.ok, true);
    const left = await jsonFetch(`${base}/api/documents`);
    assert.strictEqual(left.data.length, 2);
    console.log('[PASS] DELETE /api/documents/:id');
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log('\n全部冒烟测试通过！');
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
