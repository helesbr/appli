const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { loadServer } = require('../test-support/fake-mongo');

const PASSWORD = 'mot-de-passe-test';
const EXPORT_TOKEN = 'cle-export-test-0123456789abcdefghij';
const realWebPush = require('web-push');
const vapid = realWebPush.generateVAPIDKeys();
const pushes = [];
let pushError = null;
let pushDelayMs = 0;
const fakeWebPush = {
  sendNotification: async (subscription, payload) => {
    if (pushDelayMs) await new Promise(r => setTimeout(r, pushDelayMs));
    if (pushError) throw pushError;
    pushes.push({ subscription, payload: JSON.parse(payload) });
  }
};

const published = [];
let qstashStatus = 200;
const qstash = http.createServer((req, res) => {
  if (req.method === 'GET') {
    // Vérification du jeton par le contrôle de santé
    res.statusCode = req.headers.authorization === 'Bearer jeton-test' ? 200 : 401;
    return res.end('[]');
  }
  published.push({ url: req.url, auth: req.headers.authorization, delay: req.headers['upstash-delay'] });
  res.statusCode = qstashStatus;
  res.end(qstashStatus === 200 ? '{}' : JSON.stringify({ error: 'invalid token' }));
});

let base, server, collections, state;
const ecdh = crypto.createECDH('prime256v1');
ecdh.generateKeys();
const subscription = {
  endpoint: 'https://web.push.apple.com/abc',
  keys: { p256dh: ecdh.getPublicKey('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
};

test.before(async () => {
  await new Promise(r => qstash.listen(0, r));
  const loaded = loadServer(path.join(__dirname, '..', 'server.js'), {
    webPush: fakeWebPush,
    env: {
      APP_PASSWORD: PASSWORD,
      LOGIN_DELAY_MS: '1',
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      QSTASH_TOKEN: ' QSTASH_TOKEN="jeton-test"\n',
      QSTASH_URL: `http://127.0.0.1:${qstash.address().port}`,
      PUBLIC_URL: 'https://exemple.test',
      EXPORT_TOKEN: EXPORT_TOKEN
    }
  });
  ({ collections, state } = loaded);
  ({ sessionDay } = loaded.app);
  await new Promise(r => { server = loaded.app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); qstash.close(); server.closeAllConnections(); });

function call(method, url, { token, body, ip } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (ip) headers['X-Forwarded-For'] = ip;
  return fetch(base + url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
async function login(deviceName = 'iPhone (appli)', ip = '10.0.0.1') {
  const res = await call('POST', '/api/login', { body: { password: PASSWORD, deviceName }, ip });
  assert.strictEqual(res.status, 200);
  return (await res.json()).token;
}
const sign = payload => crypto.createHmac('sha256', 'moggtrack:' + PASSWORD).update(payload).digest('base64url');
let sessionDay;

test('sans connexion, les données sont refusées', async () => {
  for (const url of ['/api/sessions', '/api/templates', '/api/export', '/api/devices', '/api/top-perfs']) {
    assert.strictEqual((await call('GET', url)).status, 401, url);
  }
  assert.strictEqual((await call('GET', '/api/sessions', { token: 'd.faux.faux' })).status, 401);
});

test('le blocage après 5 mauvais mots de passe ne touche que cette adresse', async () => {
  const ip = '10.9.9.9';
  for (let i = 0; i < 5; i++) {
    const res = await call('POST', '/api/login', { body: { password: 'faux' }, ip });
    assert.strictEqual(res.status, 401);
  }
  const blocked = await call('POST', '/api/login', { body: { password: PASSWORD }, ip });
  assert.strictEqual(blocked.status, 429);
  assert.match((await blocked.json()).error, /réessaie dans \d+ min/);
  assert.strictEqual((await call('POST', '/api/login', { body: { password: PASSWORD }, ip: '10.9.9.8' })).status, 200);
});

test('une connexion réussie efface les échecs précédents', async () => {
  const ip = '10.8.8.8';
  for (let i = 0; i < 4; i++) await call('POST', '/api/login', { body: { password: 'faux' }, ip });
  assert.strictEqual((await call('POST', '/api/login', { body: { password: PASSWORD }, ip })).status, 200);
  assert.strictEqual((await call('POST', '/api/login', { body: { password: 'faux' }, ip })).status, 401);
  assert.strictEqual((await call('POST', '/api/login', { body: { password: PASSWORD }, ip })).status, 200);
});

test('un appareil peut être déconnecté sans toucher aux autres', async () => {
  const phone = await login('Téléphone');
  const laptop = await login('Ordinateur');
  const devices = await (await call('GET', '/api/devices', { token: phone })).json();
  const laptopDevice = devices.find(d => d.name === 'Ordinateur');
  assert.strictEqual(devices.find(d => d.name === 'Téléphone').current, true);
  assert.strictEqual(laptopDevice.current, false);

  assert.strictEqual((await call('DELETE', `/api/devices/${laptopDevice.id}`, { token: phone })).status, 200);
  assert.strictEqual((await call('GET', '/api/sessions', { token: laptop })).status, 401);
  assert.strictEqual((await call('GET', '/api/sessions', { token: phone })).status, 200);
});

test('une signature d\'appareil falsifiée est refusée', async () => {
  const token = await login();
  const [, id] = token.split('.');
  assert.strictEqual((await call('GET', '/api/sessions', { token: `d.${id}.fausse` })).status, 401);
});

test('la journée de connexion change à 4 h à Paris, hiver comme été', () => {
  const day = iso => sessionDay(new Date(iso).getTime());
  assert.strictEqual(day('2026-01-10T02:59:00Z'), '2026-01-09'); // 3 h 59 à Paris
  assert.strictEqual(day('2026-01-10T03:01:00Z'), '2026-01-10'); // 4 h 01
  assert.strictEqual(day('2026-07-10T01:59:00Z'), '2026-07-09'); // 3 h 59
  assert.strictEqual(day('2026-07-10T02:01:00Z'), '2026-07-10'); // 4 h 01
});

test('une séance tardive reste dans la même journée après minuit', () => {
  const day = iso => sessionDay(new Date(iso).getTime());
  assert.strictEqual(day('2026-01-10T22:30:00Z'), day('2026-01-10T23:30:00Z')); // 23 h 30 et 0 h 30 à Paris
});

test('la connexion de la veille est refusée, celle du jour acceptée', async () => {
  const token = await login('Veille');
  const [, id] = token.split('.');
  const yesterday = sessionDay(Date.now() - 24 * 60 * 60 * 1000);
  const old = `d.${id}.${yesterday}.${sign(`device:${id}:${yesterday}`)}`;
  assert.strictEqual((await call('GET', '/api/sessions', { token: old })).status, 401);
  assert.strictEqual((await call('GET', '/api/sessions', { token })).status, 200);
  // On ne peut pas changer la date d'un jeton sans refaire sa signature
  const forged = `d.${id}.${sessionDay()}.${sign(`device:${id}:${yesterday}`)}`;
  assert.strictEqual((await call('GET', '/api/sessions', { token: forged })).status, 401);
});

test('les anciens jetons sans date sont refusés : il faut se connecter', async () => {
  const token = await login('Ancien');
  const [, id] = token.split('.');
  assert.strictEqual((await call('GET', '/api/sessions', { token: `d.${id}.${sign('device:' + id)}` })).status, 401);
  const exp = String(Date.now() + 100000);
  assert.strictEqual((await call('GET', '/api/sessions', { token: `${exp}.${sign(exp)}` })).status, 401);
});

test('se reconnecter garde le même appareil dans la liste', async () => {
  const first = await login('Téléphone quotidien');
  const [, id] = first.split('.');
  const again = await call('POST', '/api/login', { body: { password: PASSWORD, deviceId: id, deviceName: 'Téléphone quotidien' }, ip: '10.0.0.1' });
  const { token } = await again.json();
  assert.strictEqual(token.split('.')[1], id);
  const devices = await (await call('GET', '/api/devices', { token })).json();
  assert.strictEqual(devices.filter(d => d.name === 'Téléphone quotidien').length, 1);
});

test('un identifiant d\'appareil inconnu ou invalide crée un nouvel appareil', async () => {
  for (const deviceId of [crypto.randomUUID(), 'pas-un-uuid', { $ne: null }]) {
    const res = await call('POST', '/api/login', { body: { password: PASSWORD, deviceId, deviceName: 'Nouveau' }, ip: '10.0.0.1' });
    const { token } = await res.json();
    assert.notStrictEqual(token.split('.')[1], deviceId);
    assert.strictEqual((await call('GET', '/api/sessions', { token })).status, 200);
  }
});

test('séance créée hors connexion : garde son identifiant, et un renvoi ne crée pas de doublon', async () => {
  const token = await login();
  const id = crypto.randomUUID();
  const body = { date: '2026-03-02', name: 'Push', blocks: [{ type: 'single', exercises: [{ name: 'Bench', rest: 90, sets: [{ reps: '8', weight: '82,5', target: '8', done: true }] }] }], completed: false };
  for (let i = 0; i < 2; i++) {
    const res = await call('PUT', `/api/sessions/${id}`, { token, body });
    assert.strictEqual(res.status, 200);
    const saved = await res.json();
    assert.strictEqual(saved.id, id);
    assert.strictEqual(saved._id, undefined);
    assert.strictEqual(saved.blocks[0].exercises[0].sets[0].weight, '82.5');
    assert.strictEqual(saved.blocks[0].exercises[0].sets[0].done, true);
  }
  const all = await (await call('GET', '/api/sessions', { token })).json();
  assert.strictEqual(all.filter(s => s.id === id).length, 1);
});

test('modifier une séance conserve la semaine type d\'origine', async () => {
  const token = await login();
  const tpl = await (await call('POST', '/api/templates', { token, body: { name: 'Force', weekType: 'Lourd', sessions: [{ name: 'Legs', dayOfWeek: 3, blocks: [{ type: 'single', exercises: [{ name: 'Squat', setsCount: 2, reps: '5', rest: 180 }] }] }] } })).json();
  const applied = await (await call('POST', `/api/templates/${tpl.id}/apply`, { token, body: { weekStart: '2026-03-02' } })).json();
  const session = applied.sessions[0];
  assert.strictEqual(session.date, '2026-03-04');
  assert.strictEqual(session.blocks[0].exercises[0].sets.length, 2);

  const updated = await (await call('PUT', `/api/sessions/${session.id}`, { token, body: { date: session.date, name: 'Legs lourd', blocks: session.blocks, completed: true } })).json();
  assert.strictEqual(updated.templateName, 'Force');
  assert.strictEqual(updated.weekType, 'Lourd');
  assert.strictEqual(updated.completed, true);
});

test('les notes sont gardées sur les séances, les semaines types et à l\'application', async () => {
  const token = await login();
  const id = crypto.randomUUID();
  const saved = await (await call('PUT', `/api/sessions/${id}`, { token, body: { date: '2026-06-01', name: 'S', blocks: [{ type: 'single', exercises: [{ name: 'Presse', note: '  Siège cran 4  ', sets: [] }] }] } })).json();
  assert.strictEqual(saved.blocks[0].exercises[0].note, 'Siège cran 4');

  const long = await (await call('PUT', `/api/sessions/${id}`, { token, body: { date: '2026-06-01', name: 'S', blocks: [{ type: 'single', exercises: [{ name: 'Presse', note: 'x'.repeat(600), sets: [] }] }] } })).json();
  assert.strictEqual(long.blocks[0].exercises[0].note.length, 500);

  const tpl = await (await call('PUT', `/api/templates/${crypto.randomUUID()}`, { token, body: { name: 'T', sessions: [{ name: 'A', dayOfWeek: 1, blocks: [{ type: 'single', exercises: [{ name: 'Presse', setsCount: 1, note: 'Pieds hauts' }] }] }] } })).json();
  assert.strictEqual(tpl.sessions[0].blocks[0].exercises[0].note, 'Pieds hauts');
  const applied = await (await call('POST', `/api/templates/${tpl.id}/apply`, { token, body: { weekStart: '2026-06-01' } })).json();
  assert.strictEqual(applied.sessions[0].blocks[0].exercises[0].note, 'Pieds hauts');
});

test('une séance dupliquée garde sa semaine type', async () => {
  const token = await login();
  const res = await call('PUT', `/api/sessions/${crypto.randomUUID()}`, { token, body: { date: '2026-06-08', name: 'Copie', blocks: [], completed: false, templateName: 'Force', weekType: 'Lourd' } });
  const saved = await res.json();
  assert.strictEqual(saved.templateName, 'Force');
  assert.strictEqual(saved.weekType, 'Lourd');
});

test('modification invalide : refusée sans créer de séance', async () => {
  const token = await login();
  const id = crypto.randomUUID();
  assert.strictEqual((await call('PUT', `/api/sessions/${id}`, { token, body: { date: 'hier', name: 'x' } })).status, 400);
  assert.strictEqual((await call('PUT', `/api/sessions/${id}`, { token, body: {} })).status, 400);
  assert.strictEqual((await call('PUT', `/api/sessions/${id}`, { token, body: { completed: true } })).status, 404);
  assert.strictEqual((await call('PUT', '/api/sessions/pas-un-uuid', { token, body: { date: '2026-01-01', name: 'x' } })).status, 404);
});

test('semaine type créée hors connexion : garde son identifiant', async () => {
  const token = await login();
  const id = crypto.randomUUID();
  const res = await call('PUT', `/api/templates/${id}`, { token, body: { name: 'Volume', weekType: '', sessions: [] } });
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.json()).id, id);
  assert.strictEqual((await call('PUT', `/api/templates/${crypto.randomUUID()}`, { token, body: { weekType: 'x' } })).status, 404);
});

test('les records regroupent un exercice écrit de plusieurs façons', async () => {
  const token = await login();
  const make = (name, weight) => ({ date: '2026-04-01', name: 'S', blocks: [{ type: 'single', exercises: [{ name, sets: [{ reps: '5', weight }] }] }] });
  await call('PUT', `/api/sessions/${crypto.randomUUID()}`, { token, body: make('Développé incliné', '60') });
  await call('PUT', `/api/sessions/${crypto.randomUUID()}`, { token, body: make('developpe  INCLINE', '70') });
  const perfs = await (await call('GET', '/api/top-perfs', { token })).json();
  const found = perfs.filter(p => /incline|incliné/i.test(p.exercise));
  assert.strictEqual(found.length, 1);
  assert.strictEqual(found[0].weight, 70);
});

test('records : podium des 3 meilleures séances, une seule série par séance', async () => {
  const token = await login();
  const make = (date, sets) => ({ date, name: 'Push ' + date, blocks: [{ type: 'single', exercises: [{ name: 'Dips lestés', sets }] }] });
  const ids = {};
  for (const [date, sets] of [
    ['2026-06-01', [{ reps: '8', weight: '20' }, { reps: '6', weight: '25' }]],   // meilleure série : 25 × 6
    ['2026-06-08', [{ reps: '5', weight: '30' }, { reps: '5', weight: '30' }]],   // 30 × 5 (deux fois la même)
    ['2026-06-15', [{ reps: '8', weight: '25' }]],                              // 25 × 8 : bat 25 × 6
    ['2026-06-22', [{ reps: '6', weight: '25' }]],                              // égalité avec le 1er juin, plus récente
    ['2026-06-29', [{ reps: '', weight: '' }]]                                  // pas encore faite
  ]) {
    ids[date] = crypto.randomUUID();
    await call('PUT', `/api/sessions/${ids[date]}`, { token, body: make(date, sets) });
  }
  const perf = (await (await call('GET', '/api/top-perfs', { token })).json()).find(p => p.exercise === 'Dips lestés');
  assert.strictEqual(perf.weight, 30);
  assert.strictEqual(perf.sessionId, ids['2026-06-08']);
  assert.deepStrictEqual(perf.podium.map(p => [p.date, p.weight, p.reps]), [
    ['2026-06-08', 30, 5], ['2026-06-15', 25, 8], ['2026-06-01', 25, 6]
  ]);
});

test('export JSON complet et CSV lisible, sans formule exécutable', async () => {
  const token = await login();
  await call('PUT', `/api/sessions/${crypto.randomUUID()}`, { token, body: { date: '2026-05-01', name: '=HACK()', blocks: [{ type: 'single', exercises: [{ name: 'Tirage; poulie', rest: 60, sets: [{ reps: '10', weight: '50.5', target: '10', done: true }] }] }] } });

  const json = await call('GET', '/api/export', { token });
  assert.match(json.headers.get('content-disposition'), /moggtrack-.*\.json/);
  const data = await json.json();
  assert.ok(data.sessions.length > 0);
  assert.ok(Array.isArray(data.templates));
  assert.strictEqual(data.sessions[0]._id, undefined);

  const csv = await call('GET', '/api/export?format=csv', { token });
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  const buffer = Buffer.from(await csv.arrayBuffer());
  assert.strictEqual(buffer.subarray(0, 3).toString('hex'), 'efbbbf');
  const text = buffer.toString('utf8');
  const line = text.split('\r\n').find(l => l.includes('poulie'));
  assert.strictEqual(line, `2026-05-01;'=HACK();non;simple;"Tirage; poulie";60;1;10;10;50.5;oui;`);
});

test('la clé d\'export ouvre seulement la lecture des séances', async () => {
  const token = await login();
  for (const date of ['2026-06-03', '2026-06-01']) {
    await call('POST', '/api/sessions', { token, body: { date, name: 'Export ' + date, blocks: [] } });
  }
  await call('POST', '/api/sessions', { token, body: { date: '2026-06-02', name: 'Footing export', kind: 'run', blocks: [], run: { type: 'footing', distanceKm: 8 } } });
  const before = (await (await call('GET', '/api/sessions', { token })).json()).length;
  const get = (url, headers = {}) => fetch(base + url, { headers });

  // Sans clé, mauvaise clé, clé vide : refusé
  assert.strictEqual((await get('/api/export')).status, 401);
  assert.strictEqual((await get('/api/export?token=mauvaise-cle-0123456789abcdefghijkl')).status, 401);
  assert.strictEqual((await get('/api/export', { 'x-export-token': 'mauvaise-cle-0123456789abcdefghijkl' })).status, 401);
  assert.strictEqual((await get('/api/export?token=')).status, 401);

  // Bonne clé, en paramètre ou en en-tête
  for (const res of [await get('/api/export?token=' + EXPORT_TOKEN), await get('/api/export', { 'x-export-token': EXPORT_TOKEN })]) {
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.deepStrictEqual(Object.keys(body).sort(), ['exportedAt', 'sessions']);
    assert.ok(!Number.isNaN(Date.parse(body.exportedAt)));
    assert.strictEqual(body.sessions.length, before);
    assert.ok(body.sessions.every(s => !('_id' in s)));
    const dates = body.sessions.map(s => s.date);
    assert.deepStrictEqual(dates, [...dates].sort());
    assert.ok(body.sessions.some(s => s.kind === 'run' && s.name === 'Footing export'));
  }

  // La clé n'ouvre rien d'autre, et ne permet ni d'écrire ni de supprimer
  for (const url of ['/api/sessions', '/api/templates', '/api/devices', '/api/top-perfs', '/api/strava']) {
    assert.strictEqual((await get(url, { 'x-export-token': EXPORT_TOKEN })).status, 401, url);
    assert.strictEqual((await get(url + '?token=' + EXPORT_TOKEN)).status, 401, url);
  }
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const res = await fetch(base + '/api/export?token=' + EXPORT_TOKEN, { method, headers: { 'x-export-token': EXPORT_TOKEN } });
    assert.ok([401, 404].includes(res.status), method);
  }
  assert.strictEqual((await fetch(base + '/api/devices/logout-all', { method: 'POST', headers: { 'x-export-token': EXPORT_TOKEN } })).status, 401);
  assert.strictEqual((await (await call('GET', '/api/sessions', { token })).json()).length, before);

  // L'export des Réglages (connecté) fonctionne toujours, avec les modèles
  const app = await (await call('GET', '/api/export', { token })).json();
  assert.ok(Array.isArray(app.sessions) && Array.isArray(app.templates));
});

test('notification : programmée via QStash, envoyée une fois, annulable et remplaçable', async () => {
  const token = await login();
  const create = async (extra = {}) => (await (await call('POST', '/api/rest-timer', { token, body: { seconds: 90, label: 'Bench', subscription, ...extra } })).json()).id;

  const id = await create();
  const last = published.at(-1);
  assert.strictEqual(last.url, `/v2/publish/https://exemple.test/api/rest-timer/${id}/fire`);
  assert.strictEqual(last.auth, 'Bearer jeton-test');
  assert.strictEqual(last.delay, '90s');

  const before = pushes.length;
  assert.strictEqual((await (await call('POST', `/api/rest-timer/${id}/fire`)).json()).sent, true);
  assert.strictEqual((await (await call('POST', `/api/rest-timer/${id}/fire`)).json()).sent, false);
  assert.strictEqual(pushes.length, before + 1);
  assert.strictEqual(pushes.at(-1).payload.body, "Bench : c'est reparti !");

  const skipped = await create();
  await call('DELETE', `/api/rest-timer/${skipped}`, { token });
  assert.strictEqual((await (await call('POST', `/api/rest-timer/${skipped}/fire`)).json()).sent, false);

  const first = await create();
  const second = await create({ replaces: first, seconds: 105 });
  assert.strictEqual(published.at(-1).delay, '105s');
  assert.strictEqual((await (await call('POST', `/api/rest-timer/${first}/fire`)).json()).sent, false);
  assert.strictEqual((await (await call('POST', `/api/rest-timer/${second}/fire`)).json()).sent, true);
});

test('notification : deux rappels simultanés de QStash n\'envoient qu\'une notification', async () => {
  const token = await login();
  const id = (await (await call('POST', '/api/rest-timer', { token, body: { seconds: 60, label: 'Squat', subscription } })).json()).id;
  const before = pushes.length;
  pushDelayMs = 50; // l'envoi réel prend du temps : le second rappel arrive pendant le premier
  const results = await Promise.all([1, 2].map(async () => (await call('POST', `/api/rest-timer/${id}/fire`)).json()));
  pushDelayMs = 0;
  assert.strictEqual(pushes.length, before + 1);
  assert.deepStrictEqual(results.map(r => r.sent).sort(), [false, true]);
});

test('notification : abonnement expiré sans relance, erreur temporaire relancée', async () => {
  const token = await login();
  const create = async () => (await (await call('POST', '/api/rest-timer', { token, body: { seconds: 60, subscription } })).json()).id;

  const expired = await create();
  pushError = Object.assign(new Error('gone'), { statusCode: 410 });
  assert.deepStrictEqual(await (await call('POST', `/api/rest-timer/${expired}/fire`)).json(), { sent: false, expired: true });

  const temporary = await create();
  pushError = Object.assign(new Error('boom'), { statusCode: 500 });
  assert.strictEqual((await call('POST', `/api/rest-timer/${temporary}/fire`)).status, 502);
  pushError = null;
  assert.strictEqual((await (await call('POST', `/api/rest-timer/${temporary}/fire`)).json()).sent, true);
});

test('notification : refus de QStash signalé à l\'appli', async () => {
  const token = await login();
  qstashStatus = 401;
  const res = await call('POST', '/api/rest-timer', { token, body: { seconds: 60, subscription } });
  qstashStatus = 200;
  assert.strictEqual(res.status, 502);
  assert.match((await res.json()).error, /QStash \(401 : invalid token\)/);
  assert.strictEqual((await call('POST', '/api/rest-timer', { token, body: { seconds: 60, subscription: { endpoint: 'http://x' } } })).status, 400);
});

test('la forme du jeton QStash est reconnue sans en révéler le contenu', () => {
  const { qstashTokenShape } = require('../server.js');
  const real = Buffer.from(JSON.stringify({ UserID: 'u', Password: 'p' })).toString('base64');
  assert.strictEqual(qstashTokenShape(real), 'valide');
  assert.strictEqual(qstashTokenShape('******'), 'mal formée');
  assert.strictEqual(qstashTokenShape(Buffer.from('{"a":1}').toString('base64')), 'inattendue');
  assert.strictEqual(qstashTokenShape(''), 'absent');
});

test('les valeurs collées avec QSTASH_TOKEN=, guillemets ou espaces sont nettoyées', () => {
  const { cleanEnvValue } = require('../server.js');
  assert.strictEqual(cleanEnvValue('QSTASH_TOKEN="abc="', 'QSTASH_TOKEN'), 'abc=');
  assert.strictEqual(cleanEnvValue('  "abc"\n', 'QSTASH_TOKEN'), 'abc');
  assert.strictEqual(cleanEnvValue("'abc'", 'QSTASH_TOKEN'), 'abc');
  assert.strictEqual(cleanEnvValue('qstash_url = "https://x.io"', 'QSTASH_URL'), 'https://x.io');
  assert.strictEqual(cleanEnvValue(undefined, 'QSTASH_TOKEN'), '');
});

test('état du serveur : public, sans détail, et en échec si la base tombe', async () => {
  collections.appErrors.docs = [];
  const ok = await call('GET', '/api/health');
  assert.strictEqual(ok.status, 200);
  const body = await ok.json();
  assert.strictEqual(body.ok, true);
  assert.deepStrictEqual(
    { ...body.checks, qstashRegion: undefined },
    {
      database: true, password: true, notifications: true, qstash: true, qstashToken: 'mal formée',
      qstashTokenId: require('node:crypto').createHash('sha256').update('jeton-test').digest('hex').slice(0, 8),
      qstashRegion: undefined, recentErrors: 0
    }
  );
  assert.match(body.checks.qstashRegion, /^127\.0\.0\.1:\d+$/);
  assert.ok(!JSON.stringify(body).includes('jeton-test'));

  state.down = true;
  const down = await call('GET', '/api/health');
  state.down = false;
  assert.strictEqual(down.status, 503);
  assert.strictEqual((await down.json()).checks.database, false);
});

test('état du serveur : en échec après plusieurs erreurs récentes', async () => {
  const now = new Date();
  collections.appErrors.docs = [1, 2, 3].map(i => ({ _id: i, source: 'push', message: 'x', at: now }));
  const res = await call('GET', '/api/health');
  collections.appErrors.docs = [];
  assert.strictEqual(res.status, 503);
  assert.strictEqual((await res.json()).checks.recentErrors, 3);
});

// Exécuté en dernier : déconnecte tout le monde
test('« Tout déconnecter » coupe tous les appareils', async () => {
  const token = await login();
  const other = await login('Autre');
  assert.strictEqual((await call('POST', '/api/devices/logout-all', { token, body: {} })).status, 200);
  assert.strictEqual((await call('GET', '/api/sessions', { token })).status, 401);
  assert.strictEqual((await call('GET', '/api/sessions', { token: other })).status, 401);
  const fresh = await login();
  assert.strictEqual((await call('GET', '/api/sessions', { token: fresh })).status, 200);
});

test('le chiffrement réel des notifications et la signature VAPID fonctionnent', () => {
  const details = realWebPush.generateRequestDetails(subscription, JSON.stringify({ title: 'Repos terminé' }), {
    vapidDetails: { subject: 'https://moggtrack.vercel.app', publicKey: vapid.publicKey, privateKey: vapid.privateKey },
    TTL: 120,
    urgency: 'high'
  });
  assert.strictEqual(details.headers['Content-Encoding'], 'aes128gcm');
  assert.ok(details.headers.Authorization.startsWith('vapid t='));
});
