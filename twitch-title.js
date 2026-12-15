// Set the owner's Twitch channel title to a random reason from the /ne API.
// Meant to run once a day from a systemd timer; see README.md for the setup.
const fs = require('node:fs');
const path = require('node:path');

const TITLE_MAX = 140; // Twitch title limit, counted in code points
const REASON_ATTEMPTS = 3;
const TIMEOUT_MS = 30 * 1000; // a hung request would block later timer runs

// Keep an error on one log line: runs of control characters (C0, DEL and C1)
// and whitespace become a single space.
const oneLine = (s) => s.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ');

// Replace every known secret with [redacted], longest first so that a secret
// containing a shorter one is not left half visible. Empty strings are skipped,
// they would match everywhere.
const redact = (s, secrets) => secrets.filter((secret) => typeof secret === 'string' && secret)
  .sort((a, b) => b.length - a.length)
  .reduce((out, secret) => out.replaceAll(secret, '[redacted]'), s);

// Run one HTTP request. Fail with the step name, status and body unless the
// status matches, then return the parsed JSON body (null when empty). Error
// bodies are printed with known secrets redacted, in case a server echoes the
// request; a successful body is never printed, it may hold tokens.
async function call(fetchImpl, step, url, options, expected, secrets) {
  let res, body;
  try {
    res = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
    body = await res.text();
  } catch (err) {
    // fetch reports network errors as "fetch failed"; the cause says why.
    throw new Error(`${step}: ${oneLine(redact(err.message, secrets))}${err.cause?.message ? ` (${oneLine(redact(err.cause.message, secrets))})` : ''}`);
  }
  if (res.status !== expected) {
    throw new Error(`${step}: HTTP ${res.status} ${oneLine(redact(body, secrets)).slice(0, 300)}`);
  }
  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${step}: response is not valid JSON`);
  }
}

// Replace the token file atomically, so a crash never leaves it half written.
function saveRefreshToken(file, refreshToken) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.rmSync(tmp, { force: true }); // 'wx' below needs a fresh file to apply the mode
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeSync(fd, JSON.stringify({ refresh_token: refreshToken }) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    fs.rmSync(tmp, { force: true }); // leave no stray copy of the token behind
    throw err;
  }
  fs.renameSync(tmp, file);
  // Sync the directory as well, so a crash cannot bring back the old file.
  const dirFd = fs.openSync(path.dirname(file), 'r');
  try {
    fs.fsyncSync(dirFd);
  } finally {
    fs.closeSync(dirFd);
  }
}

// A control character such as an inner newline does not belong in a title.
const isValidTitle = (s) => typeof s === 'string' && s.length > 0 && [...s].length <= TITLE_MAX
  && !/[\x00-\x1f\x7f-\x9f]/.test(s);

async function setTwitchTitle(env, fetchImpl) {
  const missing = ['TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET', 'TWITCH_TOKEN_FILE'].filter((name) => !env[name]);
  if (missing.length) throw new Error(`missing environment variable(s): ${missing.join(', ')}`);
  const clientId = env.TWITCH_CLIENT_ID;
  const tokenFile = env.TWITCH_TOKEN_FILE;
  const naasUrl = env.NAAS_URL || 'https://miroslavkral.eu/ne';

  let text, stored;
  try {
    text = fs.readFileSync(tokenFile, 'utf-8');
  } catch (err) {
    throw new Error(`cannot read token file ${tokenFile}: ${err.message}`);
  }
  try {
    stored = JSON.parse(text);
  } catch {
    // The parser's message quotes the file content, which may hold a token.
    throw new Error(`token file ${tokenFile} is not valid JSON`);
  }
  if (typeof stored?.refresh_token !== 'string' || !stored.refresh_token) {
    throw new Error(`token file ${tokenFile} has no refresh_token`);
  }
  // Check before the refresh: once Twitch rotates the refresh token, a failed
  // save would lose it.
  const tokenDir = path.dirname(tokenFile);
  try {
    fs.accessSync(tokenDir, fs.constants.W_OK);
  } catch (err) {
    throw new Error(`cannot write token directory ${tokenDir}: ${oneLine(err.message)}`);
  }
  // Every secret the process knows, redacted from error messages.
  const secrets = [env.TWITCH_CLIENT_SECRET, stored.refresh_token];

  // 1. Refresh the access token and store the new refresh token right away:
  // Twitch may rotate it, and a later failure must not lose it.
  const token = await call(fetchImpl, 'refresh token', 'https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: env.TWITCH_CLIENT_SECRET,
      grant_type: 'refresh_token',
      refresh_token: stored.refresh_token,
    }).toString(),
  }, 200, secrets);
  if (typeof token?.refresh_token !== 'string' || !token.refresh_token) {
    throw new Error('refresh token: response has no refresh_token');
  }
  saveRefreshToken(tokenFile, token.refresh_token);
  // Only printable ASCII: fetch rejects anything else in a header and quotes
  // the whole value, token included, in its error message.
  if (typeof token.access_token !== 'string' || !/^[\x21-\x7e]+$/.test(token.access_token)) {
    throw new Error('refresh token: response has no usable access_token');
  }
  secrets.push(token.refresh_token, token.access_token);

  // 2. Validate the access token to learn whose channel it is.
  const user = await call(fetchImpl, 'validate token', 'https://id.twitch.tv/oauth2/validate', {
    headers: { Authorization: `OAuth ${token.access_token}` },
  }, 200, secrets);
  if (typeof user?.user_id !== 'string' || !user.user_id) {
    throw new Error('validate token: response lacks user_id');
  }

  // 3. Fetch a reason that Twitch accepts as a title.
  let title;
  for (let attempt = 1; attempt <= REASON_ATTEMPTS && !title; attempt++) {
    const data = await call(fetchImpl, 'fetch reason', naasUrl, {}, 200, secrets);
    const reason = typeof data?.reason === 'string' ? data.reason.trim() : '';
    if (isValidTitle(reason)) title = reason;
  }
  if (!title) {
    throw new Error(`fetch reason: no usable reason (1 to ${TITLE_MAX} characters) in ${REASON_ATTEMPTS} attempts`);
  }

  // 4. Set the channel title.
  await call(fetchImpl, 'update title', `https://api.twitch.tv/helix/channels?broadcaster_id=${encodeURIComponent(user.user_id)}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      'Client-Id': clientId,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ title }),
  }, 204, secrets);
  return title;
}

module.exports = { setTwitchTitle };

if (require.main === module) {
  setTwitchTitle(process.env, fetch).then(
    (title) => console.log(`Twitch title set: ${title}`),
    (err) => {
      console.error(`twitch-title: ${err.message}`);
      process.exitCode = 1;
    },
  );
}
