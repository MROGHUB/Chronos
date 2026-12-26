// OpenID Connect authorization-code flow with PKCE (RS256 ID tokens). Users must already exist locally.
import crypto from 'node:crypto';
import { HttpError } from './validate.js';

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

async function getJson(url, options) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new HttpError(502, `Identity provider returned ${res.status}`);
  return res.json();
}

const discover = (issuer) => getJson(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);

export async function beginLogin(config, redirectUri) {
  const doc = await discover(config.issuer);
  const flow = { state: b64(crypto.randomBytes(24)), nonce: b64(crypto.randomBytes(24)), verifier: b64(crypto.randomBytes(48)) };
  const url = new URL(doc.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: 'code', client_id: config.clientId, redirect_uri: redirectUri, scope: 'openid email profile',
    state: flow.state, nonce: flow.nonce, code_challenge_method: 'S256',
    code_challenge: b64(crypto.createHash('sha256').update(flow.verifier).digest()),
  }).toString();
  return { url: url.toString(), flow };
}

export function verifyIdToken(token, jwks, { issuer, clientId, nonce }, now = Date.now()) {
  const [h, p, s] = String(token).split('.');
  if (!h || !p || !s) throw new HttpError(401, 'Malformed ID token');
  const header = decode(h);
  if (header.alg !== 'RS256') throw new HttpError(401, 'Unsupported ID token algorithm');
  const jwk = jwks.keys.find((k) => k.kid === header.kid && k.kty === 'RSA');
  if (!jwk) throw new HttpError(401, 'Unknown signing key');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  if (!crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'))) {
    throw new HttpError(401, 'Bad ID token signature');
  }
  const claims = decode(p);
  const audiences = [].concat(claims.aud);
  if (claims.iss !== issuer || !audiences.includes(clientId) || claims.nonce !== nonce || claims.exp * 1000 < now) {
    throw new HttpError(401, 'ID token claims rejected');
  }
  return claims;
}

export async function finishLogin(config, redirectUri, code, flow) {
  const doc = await discover(config.issuer);
  const tokens = await getJson(doc.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: config.clientId,
      client_secret: config.clientSecret, code_verifier: flow.verifier,
    }),
  });
  const jwks = await getJson(doc.jwks_uri);
  const claims = verifyIdToken(tokens.id_token, jwks, { issuer: doc.issuer, clientId: config.clientId, nonce: flow.nonce });
  if (claims.email && claims.email_verified === false) throw new HttpError(401, 'Email address is not verified');
  const identity = claims.email || claims.preferred_username;
  if (!identity) throw new HttpError(401, 'ID token has no email or username');
  return identity;
}
