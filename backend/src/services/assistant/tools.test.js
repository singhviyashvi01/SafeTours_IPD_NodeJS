const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { runTool, declarations } = require('./tools');
const { chat } = require('./assistant.service');
const { generate } = require('./gemini');
const { SYSTEM_INSTRUCTION } = require('./prompt');

const NOW = new Date('2026-12-11T14:00:00Z');
const position = { latitude: 19.1663, longitude: 72.8526 };
const hit = (name, latitude, longitude) => ({ name, address: name, latitude, longitude });
const deps = (over = {}) => ({
  search: async () => [hit('Bandra, Pune', 18.5, 73.8), hit('Bandra West, Mumbai', 19.0596, 72.8295)],
  risk: async () => ({ riskLevel: 'GREEN', totalRiskScore: 22, topFactor: 'crowd', breakdown: { crowd: 40 }, confidenceLabel: 'medium', demo: true }),
  nearby: async () => ({ status: 'ok', nearest: { hospital: [{ name: 'Holy Family <b>', distance: 300, phone: '+91 22 2640 0000' }] } }),
  route: async () => ({ source: 'openrouteservice', options: [{ labels: ['fastest'], distanceMeters: 2400, durationSeconds: 1800, risk: { worstLevel: 'YELLOW', meanScore: 31 } }] }),
  forecast: async () => [{ dt: NOW.getTime() / 1000, main: { temp: 26.4 }, weather: [{ description: 'light rain' }], pop: 0.62, rain: { '3h': 1.2 } }],
  ...over,
});
const run = (name, args, over, where = position) => runTool(name, args, { position: where, now: NOW }, deps(over));

test('another area is rated at the match inside Mumbai, never at one outside it', async () => {
  const out = await run('check_area', { place: 'Bandra West' });
  assert.equal(out.matchedPlace, 'Bandra West, Mumbai');
  assert.equal(out.level, 'GREEN');
  assert.equal(out.sampleData, true);
  const outside = await run('check_area', { place: 'Pune' }, { search: async () => [hit('Pune', 18.5, 73.8)] });
  assert.match(outside.error, /only area covered/);
});

test('a search answer that is not the place asked for is refused, the right one further down is taken', async () => {
  const city = hit('Mumbai', 19.076, 72.877);
  const wrong = await run('check_area', { place: 'Bandra West' }, { search: async () => [city] });
  assert.match(wrong.error, /not found/);
  const right = await run('check_area', { place: 'Bandra West' }, { search: async () => [city, hit('Bandra East', 19.06, 72.85), hit('Bandra West', 19.0596, 72.8295)] });
  assert.equal(right.matchedPlace, 'Bandra West');
});

test('places, routes and forecast are returned in a compact, cleaned form', async () => {
  const places = await run('find_places', { place: 'Bandra', type: 'hospital' });
  assert.ok(!/[<>]/.test(places.places[0].name));
  const route = await run('plan_route', { destination: 'Bandra' });
  assert.deepEqual([route.routes[0].km, route.routes[0].minutes, route.routes[0].highestRiskLevel], [2.4, 30, 'YELLOW']);
  const forecast = await run('get_forecast', {});
  assert.equal(forecast.steps[0].chanceOfRainPercent, 62);
});

test('a failing or unknown tool answers with an error and never leaks a URL or key', async () => {
  const failed = await run('check_area', { place: 'Bandra' }, { search: async () => { const e = new Error('GET https://x?apiKey=SECRET'); e.code = 'ECONNRESET'; throw e; } });
  assert.ok(!/SECRET|http/.test(failed.error));
  assert.deepEqual(await run('send_sos', {}), { error: 'unknown tool' });
  assert.deepEqual(await run('constructor', {}), { error: 'unknown tool' });
  assert.match((await run('plan_route', { destination: 'Bandra' }, {}, null)).error, /location/);
});

test('every tool offered to the model is read-only', () => {
  assert.deepEqual(declarations.map((d) => d.name).sort(), ['check_area', 'find_places', 'get_forecast', 'plan_route']);
});

const buildContext = async () => ({ ctx: { location: { ...position, h3Index: 'x' }, nearby: { nearest: {} } }, untrusted: { communityNotes: [] }, unavailable: [] });
const call = { text: '', functionCalls: [{ name: 'find_places', args: { place: 'Bandra', type: 'hospital' }, id: 'c1' }], content: { role: 'model', parts: [{ functionCall: {} }] } };
const answer = (reply) => ({ text: JSON.stringify({ reply, reportProposal: null }) });
const ask = (script) => {
  const seen = [];
  return chat({ userId: 'u', message: 'hospital in Bandra?', location: position }, {
    buildContext,
    runTool: async () => ({ places: [{ name: 'Holy Family', phone: '+91 22 2640 0000' }] }),
    generate: async (request) => { seen.push(request); return script[Math.min(seen.length - 1, script.length - 1)]; },
  }).then((out) => ({ out, seen }));
};

test('the model looks something up, gets the result back and answers; a looked-up phone number is allowed', async () => {
  const { out, seen } = await ask([call, answer('Holy Family, +91 22 2640 0000.')]);
  assert.equal(out.source, 'gemini');
  assert.match(out.reply, /Holy Family/);
  const last = seen[1].contents.at(-1).parts[0].functionResponse;
  assert.equal(last.id, 'c1');
  assert.equal(last.response.places[0].name, 'Holy Family');
});

test('look-ups are limited: the last turn forbids them, and a model that insists gets the rule-based answer', async () => {
  const { out, seen } = await ask([call]);
  assert.equal(seen.length, 3);
  assert.equal(seen[2].toolConfig.functionCallingConfig.mode, 'NONE');
  assert.equal(out.source, 'rules');
  assert.match(out.reply, /^I could not finish looking that up/);
});

test('a brief server failure from Gemini is retried once, a quota error is not', async () => {
  const body = { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
  let calls = 0;
  const flaky = async () => ((calls += 1) === 1 ? { ok: false, status: 503 } : { ok: true, json: async () => body });
  assert.equal((await generate({ contents: [] }, { apiKey: 'K', fetchImpl: flaky, retryDelayMs: 1 })).text, 'ok');
  calls = 0;
  await assert.rejects(() => generate({ contents: [] }, { apiKey: 'K', fetchImpl: async () => { calls += 1; return { ok: false, status: 429 }; } }), (e) => e.code === 'http_429');
  assert.equal(calls, 1);
});

test('the app guide states the SOS countdown the app really uses', () => {
  const app = require(path.join(__dirname, '../../../../frontend/src/offline/offlineConfig'));
  assert.ok(SYSTEM_INSTRUCTION.includes(`A ${app.sos.countdownSeconds}-second countdown`));
});
