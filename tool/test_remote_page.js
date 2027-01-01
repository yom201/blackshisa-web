#!/usr/bin/env node
// 撮影ページ（remote.html）の実物の JS を、画面・Google・通信だけ差し替えて動かす。
// 契約＝アプリ側リポの docs/quality/契約_20270101_Webからセキュリティライトと最後の検知画像.md
//   と docs/quality/契約_20270101_撮影ページで端末を選ぶと検知画像の自動表示.md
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
const jwt = (email, exp = Date.now() / 1000 + 3600) =>
  'h.' + Buffer.from(JSON.stringify({ email, exp })).toString('base64url') + '.s';
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(check, label) {
  for (let i = 0; i < 500; i++) { if (check()) return; await tick(); }
  assert.fail('待っても起きない: ' + label);
}

/** ブラウザ 1 つ分の保存。ページを開き直しても残る。 */
const browser = () => ({ images: {}, choice: {} });

function page({ relay = {}, driveEmail = EMAIL, grant = true, folders = {}, holdImage,
  devices, disk = browser(), holdSave, holdRestore, tab = {}, login = EMAIL } = {}) {
  const timers = [];
  const prompts = [];
  const doc = { hidden: false };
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
        replaceChildren(...children) { this.children = children; },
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
      if (name === 'getMonitorStatus') return answer(200, { linked: true, devices });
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
    setInterval: (fn, ms) => { timers.push({ fn, ms }); },
    Response: class {
      constructor(body, { headers }) { this.body = body; this.headers = { get: (k) => headers[k] }; }
      async blob() { return this.body; }
    },
    caches: {
      open: async (name) => ({
        put: async (key, value) => { if (holdSave) await holdSave; (disk.images[name] ??= {})[key] = value; },
        match: async (key) => { if (holdRestore) await holdRestore; return (disk.images[name] || {})[key]; },
      }),
      delete: async (name) => delete disk.images[name],
    },
    localStorage: {
      getItem: (k) => disk.choice[k] ?? null,
      setItem: (k, v) => { disk.choice[k] = v; }, removeItem: (k) => { delete disk.choice[k]; },
    },
    sessionStorage: {
      getItem: (k) => tab[k] ?? null,
      setItem: (k, v) => { tab[k] = v; }, removeItem: (k) => { delete tab[k]; },
    },
    document: { get hidden() { return doc.hidden; }, getElementById: node, documentElement: {}, createElement: () => ({}) },
    fetch: fetchStub,
    google: { accounts: {
      id: { initialize: (o) => { onCredential = o.callback; }, renderButton() {}, disableAutoSelect() {},
        prompt() { prompts.push(1); } },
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
    $: node, requests, doc, disk, folders, tab, prompts,
    /** 60 秒ごとの自動の読み込みを 1 回 起こす。 */
    async minute() {
      assert.deepStrictEqual(timers.map((t) => t.ms), [60000]);
      timers[0].fn();
      for (let i = 0; i < 60; i++) await tick();
    },
    async signIn(as = login) {
      onCredential({ credential: jwt(as) });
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
  async '2 台あれば選べて、選んだ 1 台へ写真もライトも送り、次に開いても覚えている'() {
    const devices = [{ id: 'i', platform: 'ios', registeredAt: 1 }, { id: 'a', platform: 'android', registeredAt: 1 }];
    const relay = { requestLight: [200, { requestId: 'q' }], requestCapture: [200, { requestId: 'q' }],
      getCaptureResult: [200, { status: 'failed', reason: 'other' }] };
    const disk = browser();
    const p = page({ relay, devices, disk });
    await p.signIn();
    assert.ok(!p.$('device-row').classList.contains('hidden'));
    assert.match(p.$('device').children.map((o) => o.textContent).join(), /^iPhone（.*,Android（/);
    const press = async (q, button, route) => {
      await until(() => !q.$(button).disabled, button);
      q.$(button).click();
      assert.ok(q.$('device').disabled, '依頼の途中で送り先を替えられる');
      await until(() => !q.$(button).disabled, button);
      return q.requests.filter((r) => r.url.pathname === route).at(-1).body;
    };
    assert.deepStrictEqual(await press(p, 'light-on', '/requestLight'), { on: true, deviceId: 'i' });
    p.$('device').listeners.change({ target: { value: 'a' } });
    assert.deepStrictEqual(await press(p, 'light-off', '/requestLight'), { on: false, deviceId: 'a' });
    assert.deepStrictEqual(await press(p, 'shoot', '/requestCapture'), { deviceId: 'a' });
    const again = page({ relay, devices, disk });
    await again.signIn();
    assert.strictEqual(again.$('device').value, 'a');
    assert.deepStrictEqual(await press(again, 'shoot', '/requestCapture'), { deviceId: 'a' });
    again.$('signout').click();
    assert.deepStrictEqual(disk.choice, {});
  },
  async '1 台なら選ぶ欄を出さない'() {
    const p = page({ devices: [{ id: 'i', platform: 'ios', registeredAt: 1 }] });
    await p.signIn();
    assert.ok(p.$('device-row').classList.contains('hidden'));
  },
  async '読み込んだ画像は、次に開いたときログイン前から出て、ログアウトで消える'() {
    const disk = browser();
    const folders = drive({ '2026-12-31': ['20261231_080000_動体検知.jpg'] });
    const p = page({ disk, folders });
    await p.signIn();
    p.$('last-show').click();
    await until(() => Object.keys(disk.images).length, '保存');
    assert.ok(!JSON.stringify(disk).includes('drive-token'));
    const again = page({ disk, folders });
    await until(() => again.$('last-image').src, '保存した画像');
    assert.ok(!again.$('last-card').classList.contains('hidden'));
    assert.ok(again.$('last-show').classList.contains('hidden'));
    assert.match(again.$('last-status').textContent, /2026\/12\/31 8:00:00.*前回読み込んだ画像/);
    assert.strictEqual(again.requests.length, 0);
    await again.signIn();
    assert.ok(again.$('last-image').src);
    assert.ok(!again.$('last-show').classList.contains('hidden'));
    again.$('signout').click();
    await until(() => !Object.keys(disk.images).length, '消去');
    assert.ok(!again.$('last-image').src);
    assert.ok(again.$('last-card').classList.contains('hidden'));
  },
  async '別の人がログインしたら、前の人の画像を画面からも保存からも消す'() {
    const disk = browser();
    const folders = drive({ '2026-12-31': ['20261231_080000_動体検知.jpg'] });
    const p = page({ disk, folders });
    await p.signIn();
    p.$('last-show').click();
    await until(() => Object.keys(disk.images).length, '保存');
    const other = page({ disk, folders, login: 'other@example.com' });
    await until(() => other.$('last-image').src, '保存した画像');
    await other.signIn();
    await until(() => !Object.keys(disk.images).length, '消去');
    assert.ok(!other.$('last-image').src);
  },
  async '保存の途中でログアウトしても、画像をブラウザに残さない'() {
    let release;
    const p = page({ holdSave: new Promise((resolve) => { release = resolve; }),
      folders: drive({ '2026-12-31': ['20261231_080000_動体検知.jpg'] }) });
    await p.signIn();
    p.$('last-show').click();
    await until(() => p.$('last-image').src, '画像');
    p.$('signout').click();
    for (let i = 0; i < 20; i++) await tick();
    release();
    for (let i = 0; i < 20; i++) await tick();
    assert.deepStrictEqual(p.disk.images, {});
  },
  async '読み込み中に別の口座へ替わったら、前の人の画像を出さず保存もしない'() {
    let release;
    const p = page({ holdImage: new Promise((resolve) => { release = resolve; }),
      folders: drive({ '2026-12-31': ['20261231_080000_動体検知.jpg'] }) });
    await p.signIn();
    p.$('last-show').click();
    await until(() => p.requests.some((r) => r.url.searchParams.get('alt') === 'media'), '取得の開始');
    await p.signIn('other@example.com');
    release();
    for (let i = 0; i < 30; i++) await tick();
    assert.ok(!p.$('last-image').src);
    assert.deepStrictEqual(p.disk.images, {});
  },
  async '保存した画像を出す前に口座が替わっても、前の人の画像を残さない'() {
    const disk = browser();
    const p = page({ disk, folders: drive({ '2026-12-31': ['20261231_080000_動体検知.jpg'] }) });
    await p.signIn();
    p.$('last-show').click();
    await until(() => Object.keys(disk.images).length, '保存');
    let release;
    const q = page({ disk, holdRestore: new Promise((resolve) => { release = resolve; }) });
    await q.signIn();
    await q.signIn('other@example.com');
    release();
    for (let i = 0; i < 30; i++) await tick();
    assert.ok(!q.$('last-image').src);
    assert.deepStrictEqual(disk.images, {});
  },
  async '許可がある間は新しい画像に自動で替わり、同じ画像は取り直さず、隠れた画面では動かない'() {
    const p = page({ folders: drive({ '2026-12-31': ['20261231_080000_動体検知.jpg'] }) });
    await p.signIn();
    const before = p.requests.length;
    await p.minute();
    assert.strictEqual(p.requests.length, before, '許可の前に Drive を読んだ');
    p.$('last-show').click();
    await until(() => p.$('last-image').src && !p.$('last-show').disabled, '画像');
    const media = () => p.requests.filter((r) => r.url.searchParams.get('alt') === 'media').length;
    await p.minute();
    assert.strictEqual(media(), 1);
    p.folders['day-2026-12-31'].push(folder('new', '20261231_090000_衝撃検知.jpg'));
    p.doc.hidden = true;
    await p.minute();
    assert.strictEqual(media(), 1);
    p.doc.hidden = false;
    await p.minute();
    assert.strictEqual(p.$('last-image').src, 'blob:new');
    assert.match(p.$('last-status').textContent, /9:00:00$/);
  },
  async '読み込み直してもログインが残り、画像も自動で最新になる'() {
    const disk = browser();
    const tab = {};
    const folders = drive({ '2026-12-31': ['20261231_080000_動体検知.jpg'] });
    const p = page({ disk, tab, folders });
    await p.signIn();
    assert.strictEqual(p.prompts.length, 1);
    p.$('last-show').click();
    await until(() => Object.keys(disk.images).length, '保存');
    assert.ok(!JSON.stringify(disk).includes('drive-token'), 'タブの外に合言葉を残した');
    folders['day-2026-12-31'].push(folder('new', '20261231_090000_衝撃検知.jpg'));
    const again = page({ disk, tab, folders });
    await until(() => !again.$('light-on').disabled, 'ログインが残る');
    assert.strictEqual(again.prompts.length, 0);
    assert.ok(again.$('signin-card').classList.contains('hidden'));
    await until(() => again.$('last-image').src === 'blob:new', '最新の画像');
    assert.match(again.$('last-status').textContent, /9:00:00$/);
    again.$('signout').click();
    assert.deepStrictEqual(tab, {});
  },
  async '期限の切れたログインは戻さない'() {
    const tab = { blackshisa_remote_sign_in: JSON.stringify({ idToken: jwt(EMAIL, Date.now() / 1000 - 1), driveToken: 'drive-token' }) };
    const p = page({ tab });
    for (let i = 0; i < 20; i++) await tick();
    assert.ok(!p.$('signin-card').classList.contains('hidden'));
    assert.strictEqual(p.requests.length, 0);
    assert.deepStrictEqual(tab, {});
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
