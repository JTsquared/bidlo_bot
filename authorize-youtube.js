const { createHash, randomBytes } = require('node:crypto');
const { writeFile } = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const dotenv = require('dotenv');

async function authorize() {
  dotenv.config({ path: path.join(__dirname, '.env'), quiet: true });
  const { YOUTUBE_CLIENT_ID: clientId, YOUTUBE_CLIENT_SECRET: clientSecret } = process.env;
  if (!clientId || !clientSecret) {
    throw new Error('Set YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET in .env.');
  }

  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const tokenPath = path.join(__dirname, '.youtube-token.json');
  let redirectUri;
  let handled = false;

  const server = http.createServer(async (req, res) => {
    const callback = new URL(req.url, redirectUri);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    if (req.method !== 'GET' || callback.pathname !== '/' ||
        callback.searchParams.get('state') !== state || handled) {
      res.writeHead(400).end('Invalid authorization callback.');
      return;
    }
    handled = true;
    clearTimeout(timeout);

    try {
      const code = callback.searchParams.get('code');
      if (!code) throw new Error('Google did not grant authorization.');

      const response = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          grant_type: 'authorization_code',
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error('Google rejected the token exchange (' + response.status + ').');
      const tokens = await response.json();
      if (!tokens.refresh_token) throw new Error('Google did not return a refresh token.');

      const channelResponse = await fetch(
        'https://youtube.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
        {
          headers: { Authorization: 'Bearer ' + tokens.access_token },
          signal: AbortSignal.timeout(15000),
        },
      );
      if (!channelResponse.ok) throw new Error('Could not verify the authorized YouTube channel.');
      const { items = [] } = await channelResponse.json();
      const channel = items.find(({ snippet }) => snippet.customUrl?.toLowerCase() === '@mim_bot');
      if (!channel) throw new Error('The authorized YouTube channel must be @MiM_Bot.');

      await writeFile(tokenPath, JSON.stringify({
        refresh_token: tokens.refresh_token,
        channel_id: channel.id,
      }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });

      res.end('Authorized @MiM_Bot. You can close this tab.');
      console.log('Saved @MiM_Bot authorization to .youtube-token.json.');
    } catch (error) {
      res.writeHead(400).end('Authorization could not be saved. See the terminal for details.');
      console.error(error.code === 'EEXIST'
        ? '.youtube-token.json already exists. Move it aside if you want to authorize again.'
        : error.message);
      process.exitCode = 1;
    } finally {
      server.close();
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const timeout = setTimeout(() => {
    console.error('Authorization timed out. Run the command again to get a new URL.');
    process.exitCode = 1;
    server.close();
  }, 5 * 60 * 1000);

  redirectUri = 'http://127.0.0.1:' + server.address().port;
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/youtube.force-ssl',
    access_type: 'offline',
    prompt: 'consent select_account',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  console.log('Open this URL on this Mac within five minutes and select @MiM_Bot:\n' + url);
}

authorize().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
