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

    // 8. 本地回环代理心跳与转写推送链路
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/listening/events`, { signal: ac.signal });
    assert.strictEqual(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const readEvent = async (want) => {
      for (let i = 0; i < 20; i++) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('SSE timeout')), 3000)),
        ]);
        if (chunk.done) throw new Error('SSE closed');
        sseBuf += decoder.decode(chunk.value, { stream: true });
        const blocks = sseBuf.split('\n\n');
        sseBuf = blocks.pop() || '';
        for (const block of blocks) {
          let ev = '', dt = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            if (line.startsWith('data:')) dt += line.slice(5).trim();
          }
          if (ev === want) return JSON.parse(dt);
        }
      }
      throw new Error(`未收到事件 ${want}`);
    };
    const ready = await readEvent('ready');
    assert.strictEqual(ready.loopback.online, false);
    const agent = await jsonFetch(`${base}/api/listening/agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'running', model: 'small', backend: 'cpu' }),
    });
    assert.strictEqual(agent.data.online, true);
    assert.strictEqual((await readEvent('agent')).online, true);
    const partial = await jsonFetch(`${base}/api/listening/partial`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '请说明你的创新' }),
    });
    assert.strictEqual(partial.data.ok, true);
    assert.strictEqual((await readEvent('partial')).text, '请说明你的创新');
    const pushed = await jsonFetch(`${base}/api/listening/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '请说明你的创新点', source: 'loopback-whisper' }),
    });
    assert.strictEqual(pushed.data.ok, true);
    assert.strictEqual((await readEvent('transcript')).text, '请说明你的创新点');
    // 重复幻觉：草稿不显示、final 不广播、绝不触发大模型作答
    const loop = '卫生、'.repeat(20);
    const badDraft = await jsonFetch(`${base}/api/listening/partial`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: loop }),
    });
    assert.strictEqual(badDraft.data.ok, true);
    assert.strictEqual((await readEvent('partial')).text, '');
    const badPush = await jsonFetch(`${base}/api/listening/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: loop, source: 'loopback-whisper', autoAnswer: true }),
    });
    assert.strictEqual(badPush.data.filtered, 'repetition-loop');
    assert.strictEqual(badPush.data.clients, undefined);
    ac.abort();
    console.log('[PASS] /api/listening/agent + events + partial + push + 重复幻觉过滤');

    // 9. 无 ASR 密钥时的明确错误提示
    const asrForm = new FormData();
    asrForm.append('file', new Blob([new Uint8Array([1, 2, 3, 4])]), 'test.wav');
    const asr = await jsonFetch(`${base}/api/audio/transcribe`, { method: 'POST', body: asrForm });
    assert.strictEqual(asr.status, 400);
    assert.ok(asr.data.error.includes('API Key'));
    console.log('[PASS] /api/audio/transcribe (missing key guard)');

    // 10. 中断流式生成：客户端取消后服务仍正常，且不写入半截演练记录
    const before = (await jsonFetch(`${base}/api/history`)).data.length;
    const stopAc = new AbortController();
    const chatRes = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'qa', question: '中断测试', documentIds: [] }),
      signal: stopAc.signal,
    });
    const chatReader = chatRes.body.getReader();
    await chatReader.read();
    stopAc.abort();
    await chatReader.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 150));
    const after = (await jsonFetch(`${base}/api/history`)).data.length;
    assert.strictEqual(after, before, '中断后不应写入不完整的演练记录');
    assert.strictEqual((await jsonFetch(`${base}/api/health`)).data.ok, true);
    console.log('[PASS] 中断流式生成（客户端取消）');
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
