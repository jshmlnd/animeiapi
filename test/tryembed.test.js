const test = require('node:test');
const assert = require('node:assert');
const { _internals } = require('../tryembed');

test('leadingZeroBits counts leading zero bits of a hex digest', () => {
  assert.equal(_internals.leadingZeroBits('ffff'), 0);
  assert.equal(_internals.leadingZeroBits('0fff'), 4);
  assert.equal(_internals.leadingZeroBits('000f'), 12);
  assert.equal(_internals.leadingZeroBits('00'), 8);
});

test('solvePow finds a nonce meeting the target', async () => {
  const pre = (n) => `probe|${n}~salt`;
  const nonce = await _internals.solvePow(pre, 8);
  assert.ok(_internals.leadingZeroBits(await _internals.sha256Hex(pre(Number(nonce)))) >= 8);
});

test('parseEmbedPage extracts bootstrap fields and rejects junk', () => {
  const html =
    'window.BOOTSTRAP_TICKET="abc";window.POW_BITS=4;window.POW_PRE=function(n){return n+"|x"};window.HOST="https://h";';
  const p = _internals.parseEmbedPage(html);
  assert.equal(p.ticket, 'abc');
  assert.equal(p.bits, 4);
  assert.equal(p.host, 'https://h');
  assert.equal(p.pre(2), '2|x');
  assert.throws(() => _internals.parseEmbedPage('<html>nope</html>'), /bootstrap fields missing/);
});

test('b64url matches standard base64url encoding', () => {
  const url = 'https://momo.anixx.cloud/stream/a.b.m3u8?x=1';
  assert.equal(_internals.b64url(url), Buffer.from(url).toString('base64url'));
});

test('POW_PRE interpreter (Workers path, no codegen) matches real JS on observed templates', () => {
  const samples = [
    // first observed shape
    'function(n){var x=n>>>0;x=((x<<27)|(x>>>5))>>>0;x=Math.imul(x,3266237281)>>>0;x=Math.imul(x,356787613)>>>0;x=Math.imul(x,1156251265)>>>0;x=(x^3259932025)>>>0;x=((x<<27)|(x>>>5))>>>0;return x+"|"+n+"~"+"b650a9229016d501"}',
    // second observed shape (different ops and return format)
    'function(n){var x=n>>>0;x=Math.imul(x,54680993)>>>0;x=Math.imul(x,4002603551)>>>0;x=(x^(x>>>3))>>>0;x=(x^708761018)>>>0;x=(x^(x>>>13))>>>0;return "59a9bca6f40ed9c5"+"|"+x+":"+n}',
  ];
  for (const src of samples) {
    const program = _internals.parsePowProgram(src);
    const interpret = (n) => {
      const env = { n };
      for (const stmt of program) {
        if (stmt.op === 'return') return _internals.evalPowExpr(stmt.expr, env);
        env[stmt.name] = _internals.evalPowExpr(stmt.expr, env);
      }
    };
    const direct = new Function(`return (${src})`)();
    for (let n = 0; n < 100; n++) assert.equal(interpret(n), direct(n));
  }
});

test('tryembedFinish rejects tampered state before any fetch', async () => {
  const { tryembedFinish } = require('../tryembed');
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const ok = { id: 1, ep: '1', cat: 'sub', ticket: 't', cookie: '', host: 'https://tryembed.site' };
  await assert.rejects(tryembedFinish('%%%', 1), { status: 400 });
  await assert.rejects(tryembedFinish(enc({ ...ok, host: 'https://evil.com' }), 1), /invalid state host/);
  await assert.rejects(tryembedFinish(enc({ ...ok, host: 'http://tryembed.site' }), 1), /invalid state host/);
  await assert.rejects(tryembedFinish(enc(ok), 'abc'), /invalid state or pow/);
  await assert.rejects(tryembedFinish(enc({ ...ok, id: 'x' }), 1), /numeric anime id/);
});

test('originFor: edges get the old origin, the site gets its own', () => {
  const { originFor } = require('../tryembed');
  assert.equal(originFor('https://chilli.anixx.cloud/stream/a.m3u8'), 'https://tryembed.us.cc');
  assert.equal(originFor('https://tryembed.site/s/t.m3u8'), 'https://tryembed.site');
  assert.equal(originFor('https://evil.com/?u=anixx.cloud'), null);
});

test('normalizeProviders drops Fizzy for dub (it serves the sub audio)', () => {
  const q = { qualities: [{ name: 'Auto', token: 't' }] };
  const payload = { providers: [{ id: 'fizzy', ...q }, { id: 'beta', ...q }] };
  const ids = (cat) => _internals.normalizeProviders(payload, { host: 'https://h', cat }).map((p) => p.id);
  assert.deepEqual(ids('sub'), ['fizzy', 'beta']);
  assert.deepEqual(ids('dub'), ['beta']);
});
