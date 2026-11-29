import { fresh, write, parity } from '../../lib/preflight.mjs';
const KEY = 'sk_live_4f9d2c7a1b8e6f3d5a0c9e7b';
const dir = fresh('work-explore');
const entry = (u) => ({ request: { method: 'GET', url: u, headers: [{ name: 'Accept', value: 'application/json' }] }, response: { status: 200, content: { mimeType: 'application/json', text: '{}' } } });
write(dir, 'session.har', JSON.stringify({ log: { version: '1.2', entries: [entry(`http://127.0.0.1:9/api/orders?access_token=${KEY}`), entry(`http://127.0.0.1:9/api/ping`)] } }));
const out = await parity(['import', 'session.har', '--stdout'], dir);
console.log(out.out, out.err);
console.log('key in the imported text:', out.out.includes(KEY), '| credentials: true:', /credentials: true/.test(out.out));
