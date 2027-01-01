#!/usr/bin/env node
// 撮影ページ（remote.html）の実物の JS を、画面・Google・通信だけ差し替えて動かす。
// 契約＝アプリ側リポの docs/quality/契約_20270101_Webからセキュリティライトと最後の検知画像.md
// 走らせ方＝`node tool/test_remote_page.js`
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const html = fs.readFileSync(path.join(__dirname, '..', 'remote.html'), 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
const EMAIL = 'owner@example.com';
const jwt = (email) => 'h.' + Buffer.from(JSON.stringify({ email })).toString('base64url') + '.s';
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(check, label) {
  for (let i = 0; i < 500; i++) { if (check()) return; await tick(); }
  assert.fail('待っても起きない: ' + label);
}

function page({ relay = {}, driveEmail = EMAIL, grant = true, folders = {}, holdImage } = {}) {
  const nodes = {};
  const node = (id) => {
    // ⛔ 本物の HTML に無い id を使ったら、実物の画面と同じように落とす。
    if (!ids.has(id)) return null;
    return (nodes[id] ??= (() => {
      const classes = new Set(new RegExp(`class="([^"]*)"[^>]*id="${id}"`).exec(html)?.[1].split(' ') || []);
      return {
        textContent: '', value: '', disabled: false, listeners: {},
        classList: {
          add: (c) => classes.add(c), remove: (c) => classes.delete(c),
          contains: (c) => classes.has(c),
          toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
        },
        addEventListener(type, fn) { this.listeners[type] = fn; },
        click() { return this.disabled ? undefined : this.listeners.click({}); },
        removeAttribute(name) { delete this[name]; },
        replaceChildren() {},
      };
    })());
  };
  const requests = [];
  let onCredential;
  const answer = (status, body) => ({ status, ok: status === 200, json: async () => body, blob: async () => body });
  async function fetchStub(url, options = {}) {
    const u = new URL(url);
    requests.push({ url: u, body: options.body && JSON.parse(options.body), auth: options.headers.Authorization });
    if (u.host.endsWith('cloudfunctions.net')) {
      const name = u.pathname.slice(1);
      if (name === 'getMonitorStatus') return answer(200, { linked: true });
      const reply = relay[name] || [200, {}];
      return answer(...(typeof reply === 'function' ? reply() : reply));
    }
    if (u.pathname.endsWith('/about')) return answer(200, { user: { emailAddress: driveEmail } });
    if (u.searchParams.get('alt') === 'media') {
      if (holdImage) await holdImage;
      return answer(200, { image: u.pathname.split('/').pop() });
    }
    const parent = /'([^']+)' in parents/.exec(u.searchParams.get('q'))[1];
    return answer(200, { files: folders[parent] || [] });
  }
  const context = {
    console, Buffer, setImmediate, URLSearchParams, Date,
    setTimeout: (fn) => setImmediate(fn),
    atob: (v) => Buffer.from(v, 'base64').toString('binary'),
    escape, navigator: { languages: ['ja-JP'] }, location: { search: '' },
    URL: { createObjectURL: (blob) => 'blob:' + blob.image, revokeObjectURL() {} },
    document: { getElementById: node, documentElement: {}, createElement: () => ({}) },
    fetch: fetchStub,
    google: { accounts: {
      id: { initialize: (o) => { onCredential = o.callback; }, renderButton() {}, disableAutoSelect() {} },
      oauth2: {
        hasGrantedAllScopes: () => grant,
        initTokenClient: (o) => ({ requestAccessToken() {
          assert.strictEqual(o.scope, 'https://www.googleapis.com/auth/drive.file');
          o.callback({ access_token: 'drive-token' });
        } }),
      },
    } },
  };
  context.window = context;
  vm.runInNewContext(script, context);
  return {
    $: node, requests,
    async signIn() {
      onCredential({ credential: jwt(EMAIL) });
      await until(() => !node('light-on').disabled, 'ログイン');
    },
  };
}

const folder = (id, name) => ({ id, name });
const drive = (days) => ({
  root: [folder('r', 'BlackShisa')], r: [folder('e', 'Events')],
  e: Object.keys(days).map((d) => folder('day-' + d, d)),
  ...Object.fromEntries(Object.entries(days).map(([d, names]) =>
    ['day-' + d, names.map((n) => folder(n, n))])),
});

const tests = {
  async '点ける・消すのボタンが正しい命令を送り、結果を出す'() {
    for (const [button, on, status, text] of [
      ['light-on', true, 'light_on', 'セキュリティライトが点いています。'],
      ['light-off', false, 'light_off', 'セキュリティライトを消しました。'],
    ]) {
      const p = page({ relay: {
        requestLight: [200, { requestId: 'q' }], getCaptureResult: [200, { status }],
      } });
      await p.signIn();
      p.$(button).click();
      await until(() => p.$('light-status').textContent === text, text);
      const sent = p.requests.find((r) => r.url.pathname === '/requestLight');
      assert.deepStrictEqual(sent.body, { on });
      await until(() => !p.$(button).disabled, 'ボタンが戻る');
    }
  },
  async '点かなかった理由と、回数の上限を出す'() {
    const p = page({ relay: {
      requestLight: [200, { requestId: 'q' }],
      getCaptureResult: [200, { status: 'failed', reason: 'no_torch' }],
    } });
    await p.signIn();
    p.$('light-on').click();
    await until(() => /使えるライトがありません/.test(p.$('light-status').textContent), '理由');
    const q = page({ relay: { requestLight: [429, { error: 'too_many_per_minute' }] } });
    await q.signIn();
    q.$('light-on').click();
    await until(() => /続けて送りすぎ/.test(q.$('light-status').textContent), '上限');
  },
  async '写真の結果はこれまでどおり出る'() {
    const p = page({ relay: {
      requestCapture: [200, { requestId: 'q' }], getCaptureResult: [200, { status: 'captured' }],
    } });
    await p.signIn();
    p.$('shoot').click();
    await until(() => /撮影が完了しました/.test(p.$('status').textContent), '撮影');
  },
  async 'いちばん新しい検知画像を出し、手動記録は新旧どの名前でも出さない'() {
    const p = page({ folders: drive({
      '2026-12-30': ['20261230_235959_動体検知.jpg'],
      '2026-12-31': ['20261231_080000_衝撃検知.jpg', '20261231_120000_音声検知.jpg',
        '20261231_130000_手動記録.jpg', '20261231_140000_Manuelle Aufnahme.jpg',
        '20261231_150000_Grabación manual.jpg'.normalize('NFD'),
        '20261231_160000_manual_recording_frame.jpg', '20261231_170000_Manual recording.jpg'],
      '2027-01-01': ['20270101_010000_手動記録.jpg'],
    }) });
    await p.signIn();
    p.$('last-show').click();
    await until(() => p.$('last-image').src, '画像');
    assert.strictEqual(decodeURIComponent(p.$('last-image').src), 'blob:20261231_120000_音声検知.jpg');
    assert.match(p.$('last-status').textContent, /2026\/12\/31 12:00:00/);
    assert.ok(!p.$('last-image').classList.contains('hidden'));
  },
  async '画像も Drive の合言葉も中継へ送らない'() {
    const p = page({ folders: drive({ '2026-12-31': ['20261231_080000_動体検知.jpg'] }) });
    await p.signIn();
    p.$('last-show').click();
    await until(() => p.$('last-image').src, '画像');
    for (const r of p.requests) {
      const relay = r.url.host.endsWith('cloudfunctions.net');
      assert.strictEqual(r.auth === 'Bearer drive-token', !relay, r.url.href);
    }
  },
  async '別の口座の Drive は見せない'() {
    const p = page({ driveEmail: 'other@example.com',
      folders: drive({ '2026-12-31': ['20261231_080000_動体検知.jpg'] }) });
    await p.signIn();
    p.$('last-show').click();
    await until(() => /別のGoogleアカウント/.test(p.$('last-status').textContent), '口座');
    assert.ok(!p.$('last-image').src);
    assert.ok(!p.requests.some((r) => r.url.pathname.endsWith('/files')));
  },
  async '許可しない・画像が無いときは、そう出す'() {
    const p = page({ grant: false });
    await p.signIn();
    p.$('last-show').click();
    await until(() => /許可されなかった/.test(p.$('last-status').textContent), '拒否');
    const q = page({ folders: drive({ '2026-12-31': ['20261231_130000_手動記録.jpg'] }) });
    await q.signIn();
    q.$('last-show').click();
    await until(() => /検知画像がありません/.test(q.$('last-status').textContent), '無し');
  },
  async '読み込み中にログアウトしたら、遅れて届いた画像を出さない'() {
    let release;
    const holdImage = new Promise((resolve) => { release = resolve; });
    const p = page({ holdImage, folders: drive({ '2026-12-31': ['20261231_080000_動体検知.jpg'] }) });
    await p.signIn();
    p.$('last-show').click();
    await until(() => p.requests.some((r) => r.url.searchParams.get('alt') === 'media'), '取得の開始');
    p.$('signout').click();
    release();
    for (let i = 0; i < 20; i++) await tick();
    assert.ok(!p.$('last-image').src);
    assert.ok(p.$('last-image').classList.contains('hidden'));
    assert.ok(p.$('last-card').classList.contains('hidden'));
    assert.strictEqual(p.$('last-status').textContent, '');
  },
  async '4 言語の文言に抜けが無い'() {
    const table = vm.runInNewContext('(' + /const I18N = (\{[\s\S]*?\n      \});/.exec(script)[1] + ')');
    const keys = Object.keys(table.en).sort().join();
    for (const l of ['ja', 'de', 'es']) assert.strictEqual(Object.keys(table[l]).sort().join(), keys, l);
  },
};

(async () => {
  let failed = 0;
  for (const [name, test] of Object.entries(tests)) {
    try { await test(); console.log('  ✅ ' + name); }
    catch (error) { failed += 1; console.log('  ⛔ ' + name + '\n     ' + error.message); }
  }
  process.exit(failed ? 1 : 0);
})();
