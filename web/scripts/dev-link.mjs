#!/usr/bin/env node
// Dev helper for manual testing: mints an HS256 JWT (sub = user id) exactly like the backend expects and prints the launch link.
//   JWT_SECRET=<same as backend> node scripts/dev-link.mjs <userId> <sessionId> [webOrigin]
// Never use this with a production secret on a shared machine; the link contains a bearer token (it is moved out of the URL on load).
import { createHmac } from 'node:crypto';

const [userId, sessionId, origin = 'http://localhost:5173'] = process.argv.slice(2);
const secret = process.env.JWT_SECRET;
if (!userId || !sessionId || !secret) {
  console.error('usage: JWT_SECRET=... node scripts/dev-link.mjs <userId> <sessionId> [webOrigin]');
  process.exit(1);
}
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const head = b64({ alg: 'HS256', typ: 'JWT' });
const body = b64({ sub: userId, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 });
const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
console.log(`${origin}/#session=${sessionId}&token=${head}.${body}.${sig}`);
