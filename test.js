// Test for twitch-title.js: run with `npm test`.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// twitch-title.js against a fake fetch that routes by URL: no network access.
const { setTwitchTitle } = require('./twitch-title.js');

// Returns a fake fetch that serves `reasons` in turn and answers the PATCH
// with `patchStatus`; every request lands in `calls`. `refresh` replaces the
// token response, `errorBody` the body of a failed PATCH.
function fakeTwitch(calls, reasons, patchStatus, { refresh, errorBody } = {}) {
  return async (url, options = {}) => {
    calls.push({ url, options });
    // Without a signal a hung request would block later timer runs.
    assert.ok(options.signal instanceof AbortSignal);
    const headers = new Headers(options.headers);
    const json = (data) => new Response(JSON.stringify(data), { status: 200 });
    if (url === 'https://id.twitch.tv/oauth2/token') {
      assert.strictEqual(options.method, 'POST');
      assert.strictEqual(headers.get('content-type'), 'application/x-www-form-urlencoded');
      const body = new URLSearchParams(options.body);
      assert.strictEqual(body.get('client_id'), 'client-id');
      assert.strictEqual(body.get('grant_type'), 'refresh_token');
      assert.strictEqual(body.get('refresh_token'), 'old-refresh');
      assert.strictEqual(body.get('client_secret'), 'client-secret');
      if (refresh) return refresh();
      return json({ access_token: 'new-access', refresh_token: 'new-refresh' });
    }
    if (url === 'https://id.twitch.tv/oauth2/validate') {
      assert.strictEqual(headers.get('authorization'), 'OAuth new-access');
      return json({ user_id: '12345', login: 'tester', client_id: 'client-id', scopes: ['channel:manage:broadcast'], expires_in: 14000 });
    }
    if (url === 'https://miroslavkral.eu/ne') return json({ reason: reasons.shift() });
    if (url.startsWith('https://api.twitch.tv/helix/channels')) {
      assert.strictEqual(headers.get('content-type'), 'application/json');
      return new Response(patchStatus === 204 ? null : errorBody ?? '{"message":\r\n\u0085\u009b\t"bad request"}', { status: patchStatus });
    }
    throw new Error(`unexpected URL in test: ${url}`);
  };
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'naas-twitch-'));
  try {
    const tokenFile = path.join(dir, 'token.json');
    const env = { TWITCH_CLIENT_ID: 'client-id', TWITCH_CLIENT_SECRET: 'client-secret', TWITCH_TOKEN_FILE: tokenFile };
    const readToken = () => JSON.parse(fs.readFileSync(tokenFile, 'utf-8'));

    await assert.rejects(setTwitchTitle({}, fakeTwitch([], [], 204)), /TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, TWITCH_TOKEN_FILE/);

    // Success: an empty reason is fetched again, the second one becomes the title.
    fs.writeFileSync(tokenFile, JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh' }));
    let calls = [];
    const fetchSuccess = fakeTwitch(calls, ['  ', 'Až naprší a uschne.'], 204);
    let tokenAtValidate;
    const title = await setTwitchTitle(env, (url, options) => {
      // The new refresh token must be on disk before any later step runs.
      if (url === 'https://id.twitch.tv/oauth2/validate') tokenAtValidate = readToken();
      return fetchSuccess(url, options);
    });
    assert.strictEqual(title, 'Až naprší a uschne.');
    assert.deepStrictEqual(tokenAtValidate, { refresh_token: 'new-refresh' });
    assert.deepStrictEqual(readToken(), { refresh_token: 'new-refresh' });
    assert.strictEqual(fs.statSync(tokenFile).mode & 0o777, 0o600);
    const patch = calls.find((c) => c.options.method === 'PATCH');
    assert.strictEqual(patch.url, 'https://api.twitch.tv/helix/channels?broadcaster_id=12345');
    const headers = new Headers(patch.options.headers);
    assert.strictEqual(headers.get('client-id'), 'client-id');
    assert.strictEqual(headers.get('authorization'), 'Bearer new-access');
    assert.deepStrictEqual(JSON.parse(patch.options.body), { title: 'Až naprší a uschne.' });

    // A non-204 PATCH fails the run on one line, but the rotated refresh token is already saved.
    fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'old-refresh' }));
    calls = [];
    await assert.rejects(setTwitchTitle(env, fakeTwitch(calls, ['Až naprší a uschne.'], 400)), (err) => {
      assert.strictEqual(err.message, 'update title: HTTP 400 {"message": "bad request"}');
      return true;
    });
    assert.deepStrictEqual(readToken(), { refresh_token: 'new-refresh' });

    // A token file that is not JSON fails without quoting its content.
    fs.writeFileSync(tokenFile, 'secret-token-not-json');
    calls = [];
    await assert.rejects(setTwitchTitle(env, fakeTwitch(calls, [], 204)), (err) => {
      assert.strictEqual(err.message, `token file ${tokenFile} is not valid JSON`);
      assert.ok(!err.message.includes('secret')); // JSON.parse would quote "secret-tok"
      return true;
    });
    assert.strictEqual(calls.length, 0);

    // Only unusable reasons (empty or over 140 code points): give up after 3 attempts, no PATCH.
    fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'old-refresh' }));
    calls = [];
    await assert.rejects(
      setTwitchTitle(env, fakeTwitch(calls, ['', '   ', '😀'.repeat(141), 'Až naprší a uschne.'], 204)),
      /fetch reason: no usable reason \(1 to 140 characters\) in 3 attempts/,
    );
    assert.strictEqual(calls.filter((c) => c.url === 'https://miroslavkral.eu/ne').length, 3);
    assert.ok(!calls.some((c) => c.options.method === 'PATCH'));

    // Exactly 140 emoji fit: the limit counts code points, not UTF-16 units.
    fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'old-refresh' }));
    calls = [];
    const emoji = '😀'.repeat(140);
    assert.strictEqual(await setTwitchTitle(env, fakeTwitch(calls, [emoji], 204)), emoji);
    assert.deepStrictEqual(JSON.parse(calls.find((c) => c.options.method === 'PATCH').options.body), { title: emoji });

    // A reason with an inner newline is unusable, so another one is fetched.
    fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'old-refresh' }));
    calls = [];
    assert.strictEqual(await setTwitchTitle(env, fakeTwitch(calls, ['Až naprší\na uschne.', 'Až naprší a uschne.'], 204)), 'Až naprší a uschne.');
    assert.strictEqual(calls.filter((c) => c.url === 'https://miroslavkral.eu/ne').length, 2);

    // A long error body is cut to 300 characters.
    fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'old-refresh' }));
    calls = [];
    await assert.rejects(setTwitchTitle(env, fakeTwitch(calls, ['Až naprší a uschne.'], 400, { errorBody: 'x'.repeat(1000) })), (err) => {
      assert.strictEqual(err.message, `update title: HTTP 400 ${'x'.repeat(300)}`);
      return true;
    });

    // A refresh response that is not JSON: no body in the message, token file unchanged.
    fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'old-refresh' }));
    calls = [];
    const notJson = () => new Response('secret-body-not-json', { status: 200 });
    await assert.rejects(setTwitchTitle(env, fakeTwitch(calls, [], 204, { refresh: notJson })), (err) => {
      assert.strictEqual(err.message, 'refresh token: response is not valid JSON');
      assert.ok(!err.message.includes('secret-body'));
      return true;
    });
    assert.deepStrictEqual(readToken(), { refresh_token: 'old-refresh' });

    // An access token that cannot go into a header: the rotated refresh token
    // is still saved, the token never reaches the message, validate never runs.
    fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'old-refresh' }));
    calls = [];
    const badAccess = () => new Response(JSON.stringify({ access_token: 'a\nb', refresh_token: 'new-refresh' }), { status: 200 });
    await assert.rejects(setTwitchTitle(env, fakeTwitch(calls, [], 204, { refresh: badAccess })), (err) => {
      assert.strictEqual(err.message, 'refresh token: response has no usable access_token');
      assert.ok(!err.message.includes('a\nb'));
      return true;
    });
    assert.deepStrictEqual(readToken(), { refresh_token: 'new-refresh' });
    assert.ok(!calls.some((c) => c.url === 'https://id.twitch.tv/oauth2/validate'));

    // A refresh response without refresh_token leaves the token file unchanged.
    fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'old-refresh' }));
    calls = [];
    const noRefresh = () => new Response(JSON.stringify({ access_token: 'new-access' }), { status: 200 });
    await assert.rejects(setTwitchTitle(env, fakeTwitch(calls, [], 204, { refresh: noRefresh })), (err) => {
      assert.strictEqual(err.message, 'refresh token: response has no refresh_token');
      return true;
    });
    assert.deepStrictEqual(readToken(), { refresh_token: 'old-refresh' });

    // A rejected refresh leaves the token file unchanged and quotes no secret.
    fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'old-refresh' }));
    calls = [];
    const refused = () => new Response('{"status":400,"message":"Invalid refresh token"}', { status: 400 });
    await assert.rejects(setTwitchTitle(env, fakeTwitch(calls, [], 204, { refresh: refused })), (err) => {
      assert.strictEqual(err.message, 'refresh token: HTTP 400 {"status":400,"message":"Invalid refresh token"}');
      assert.ok(!err.message.includes('client-secret'));
      assert.ok(!err.message.includes('old-refresh'));
      return true;
    });
    assert.deepStrictEqual(readToken(), { refresh_token: 'old-refresh' });

    // A refresh error that echoes the request body has the secrets redacted.
    fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'old-refresh' }));
    let sentBody;
    const echoing = fakeTwitch([], [], 204, { refresh: () => new Response(`bad request: ${sentBody}`, { status: 400 }) });
    await assert.rejects(setTwitchTitle(env, (url, options) => {
      if (url === 'https://id.twitch.tv/oauth2/token') sentBody = options.body;
      return echoing(url, options);
    }), (err) => {
      assert.strictEqual(err.message, 'refresh token: HTTP 400 bad request: client_id=client-id&client_secret=[redacted]&grant_type=refresh_token&refresh_token=[redacted]');
      assert.ok(!err.message.includes('client-secret'));
      assert.ok(!err.message.includes('old-refresh'));
      return true;
    });
    assert.deepStrictEqual(readToken(), { refresh_token: 'old-refresh' });

    // A PATCH error that quotes the new tokens has them redacted.
    fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'old-refresh' }));
    const tokenEcho = { errorBody: '{"message":"invalid token new-access","refresh":"new-refresh"}' };
    await assert.rejects(setTwitchTitle(env, fakeTwitch([], ['Až naprší a uschne.'], 401, tokenEcho)), (err) => {
      assert.strictEqual(err.message, 'update title: HTTP 401 {"message":"invalid token [redacted]","refresh":"[redacted]"}');
      assert.ok(!err.message.includes('new-access'));
      assert.ok(!err.message.includes('new-refresh'));
      return true;
    });

    // A network error that quotes a token has it redacted in the message and the cause.
    fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'old-refresh' }));
    const fetchToValidate = fakeTwitch([], [], 204);
    await assert.rejects(setTwitchTitle(env, async (url, options) => {
      if (url === 'https://id.twitch.tv/oauth2/validate') {
        throw new Error('fetch failed new-access', { cause: new Error('socket closed new-refresh') });
      }
      return fetchToValidate(url, options);
    }), (err) => {
      assert.strictEqual(err.message, 'validate token: fetch failed [redacted] (socket closed [redacted])');
      return true;
    });

    // A token directory without write permission fails before any request.
    // Root ignores the permission, so the case only runs as a normal user.
    if (process.getuid?.() !== 0) {
      const lockedDir = path.join(dir, 'locked');
      const lockedFile = path.join(lockedDir, 'token.json');
      fs.mkdirSync(lockedDir);
      fs.writeFileSync(lockedFile, JSON.stringify({ refresh_token: 'old-refresh' }));
      fs.chmodSync(lockedDir, 0o500);
      try {
        calls = [];
        await assert.rejects(setTwitchTitle({ ...env, TWITCH_TOKEN_FILE: lockedFile }, fakeTwitch(calls, [], 204)), (err) => {
          // Only the prefix: the rest is Node's own wording, which may change.
          assert.ok(err.message.startsWith(`cannot write token directory ${lockedDir}: `), err.message);
          return true;
        });
        assert.strictEqual(calls.length, 0);
      } finally {
        fs.chmodSync(lockedDir, 0o700); // or the cleanup below cannot delete it
      }
    }

    console.log('twitch-title.js: fake Twitch run OK');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
