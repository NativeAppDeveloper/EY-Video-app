// From backend/: node --env-file=.env scripts/local-launcher.mjs
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import jwt from 'jsonwebtoken';

const host = '127.0.0.1:5174';
const origin = 'http://' + host;
const api = 'http://localhost:3100/sessions';
const secret = process.env.JWT_SECRET;
if (!secret || process.env.NODE_ENV !== 'development') throw Error('Requires development backend/.env');

const page = body => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>RecorderApp · Local test</title>
<style>body{font:17px/1.5 system-ui;background:#eff4fa;color:#152541;margin:10vh auto;padding:24px;max-width:490px}
main{background:white;padding:32px;border-radius:20px;box-shadow:0 12px 45px #1231}
a,button{display:block;background:#204cca;color:white;padding:12px 18px;border:0;border-radius:10px;font:inherit;text-decoration:none;cursor:pointer;margin:16px 0}
small{color:#506080}</style><main><small>RecorderApp / Local test</small>${body}
<form method="post" action="/create"><button>Create a new session</button></form></main>`;

createServer(async (req,res) => {
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Referrer-Policy','same-origin');
  res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
  const home = () => res.writeHead(303, {Location: origin + '/'}).end();
  if (req.headers.host === 'localhost:5174') return home();
  if (req.headers.host !== host) return res.writeHead(403).end();
  const path = req.url.split('?')[0];
  if (req.method === 'GET' && path === '/') return res.end(page('<h1>Test a video call</h1><p>Have a second browser or private window ready. Both participants must join within 60 seconds. The call will be recorded.</p>'));
  if (path !== '/create') return res.writeHead(404).end();
  // Reopening the form target or resubmitting an old no-referrer page needs a fresh form.
  if (req.method === 'GET') return home();
  if (req.method !== 'POST') return res.writeHead(405).end();
  if (!req.headers.origin || req.headers.origin === 'null') return home();
  if (req.headers.origin !== origin) return res.writeHead(403).end();
  try {
    const users = [randomUUID(),randomUUID()];
    const tokens = users.map(sub => jwt.sign({sub},secret,{expiresIn:'15m'}));
    const response = await fetch(api,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{Authorization:'Bearer '+tokens[0],'Content-Type':'application/json','Idempotency-Key':randomUUID()},
      body:JSON.stringify({userAId:users[0],userBId:users[1]})
    });
    if (!response.ok) throw Error('API status '+response.status);
    const {id,noShowDeadlineAt} = await response.json();
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw Error('Invalid session');
    const links = tokens.map((token,i) => `<a target="_blank" rel="noopener noreferrer" href="http://localhost:5173/#session=${id}&amp;token=${token}">Participant ${i+1}</a>`);
    res.end(page(`<h1>Join by ${new Date(noShowDeadlineAt).toLocaleTimeString()}</h1>
    <p>Open participant 1 normally. Right-click participant 2 and open it in a private window. Use headphones to prevent feedback.</p>${links.join('')}`));
  } catch (error) {
    console.error(error.message);
    res.writeHead(502).end(page('<p>Could not create a session. Check the API on port 3100 and try again.</p>'));
  }
}).listen(5174,'127.0.0.1',()=>console.log(origin));
