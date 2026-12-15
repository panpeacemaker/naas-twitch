// Test for twitch-title.js: run with `npm test`.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// twitch-title.js against a fake fetch that routes by URL: no network access.
const { setTwitchTitle } = require('./twitch-title.js');

// Returns a fake fetch that serves `reasons` in turn and answers the PATCH
// with `patchStatus`; every request lands in `calls`.
function fakeTwitch(calls, reasons, patchStatus) {
  return async (url, options = {}) => {
    calls.push({ url, options });
    const json = (data) => new Response(JSON.stringify(data), { status: 200 });
    if (url === 'https://id.twitch.tv/oauth2/token') {
      const body = new URLSearchParams(options.body);
      assert.strictEqual(body.get('grant_type'), 'refresh_token');
      assert.strictEqual(body.get('refresh_token'), 'old-refresh');
      assert.strictEqual(body.get('client_secret'), 'client-secret');
      return json({ access_token: 'new-access', refresh_token: 'new-refresh' });
    }
    if (url === 'https://id.twitch.tv/oauth2/validate') {
      return json({ user_id: '12345', login: 'tester', client_id: 'client-id', scopes: ['channel:manage:broadcast'], expires_in: 14000 });
    }
    if (url === 'https://miroslavkral.eu/ne') return json({ reason: reasons.shift() });
    if (url.startsWith('https://api.twitch.tv/helix/channels')) {
      return new Response(patchStatus === 204 ? null : '{"message":\r\n\u0085\u009b\t"bad request"}', { status: patchStatus });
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

    console.log('twitch-title.js: fake Twitch run OK');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
