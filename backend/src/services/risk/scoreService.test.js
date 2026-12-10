const test = require('node:test');
const assert = require('node:assert/strict');
const h3 = require('h3-js');
const { createScoreService, reportsFor, toResult, newsItemsFor, groupByCell, severityOf } = require('./scoreService');
const baseCfg = require('../../config/scoreService.config');

const NOW = new Date('2026-12-09T06:30:00Z');
const BANDRA = { lat: 19.0596, lng: 72.8295 };
const CELL = h3.latLngToCell(BANDRA.lat, BANDRA.lng, 9);
const cfg = { ...baseCfg, url: 'http://score.test', apiKey: 'test-key', crowdMinActiveUsers: 3 };

const incident = (over = {}) => ({ _id: 'i1', incidentType: 'Theft', description: 'Phone snatched', h3CellId: CELL, createdAt: NOW, confirmationCount: 0, falseReportCount: 0, ...over });

const answer = (id, over = {}) => ({
  id, score: 42, zone: 'YELLOW', fallback: false, confidence: 0.9, unavailable: ['crowd'], stale: [], reasons: ['Crime level of the area (77/100)'],
  override: null, top_factor: 'crime',
  breakdown: { crime: 76.8, time: 20, community_reports: 0, crowd: null, infra: 8.8, weather: 30, news: 0 },
  ...over,
});

function fakes({ zone = 'YELLOW', fail = false, active = [], seen = [] } = {}) {
  const calls = [];
  let now = NOW.getTime();
  const service = createScoreService({
    cfg,
    clock: () => now,
    incidents: async () => active,
    positions: async () => seen,
    http: {
      post: async (url, body, options) => {
        calls.push({ url, body, options });
        if (fail) throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
        if (url.endsWith('/crowd/observations')) return { data: { stored: true } };
        return { data: { results: body.cells.map((c) => answer(c.id, { zone, score: zone === 'UNKNOWN' ? null : 42 })), news_events: [] } };
      },
    },
  });
  return { service, calls, advance: (ms) => { now += ms; } };
}

test('severity follows the category points, within 1..5', () => {
  assert.deepEqual(['Street Light Failure', 'Harassment', 'Assault', 'Fire', 'Something new'].map(severityOf), [1, 3, 4, 5, 1]);
});

test('an unconfirmed report is sent but not verified; a confirmed one counts once per witness', () => {
  const unconfirmed = reportsFor(CELL, groupByCell([incident()]), cfg);
  assert.deepEqual(unconfirmed.reports.map((r) => r.verified), [false]);
  const confirmed = reportsFor(CELL, groupByCell([incident({ confirmationCount: 2 })]), cfg);
  assert.equal(confirmed.reports.length, 3);
  assert.equal(confirmed.own, 1);
  assert.ok(confirmed.reports.every((r) => r.verified && r.severity === 3 && r.category === 'Theft'));
  const disputed = reportsFor(CELL, groupByCell([incident({ confirmationCount: 1, falseReportCount: 1 })]), cfg);
  assert.deepEqual(disputed.reports.map((r) => r.verified), [false]);
});

test('a neighbouring report counts only when widely confirmed, at reduced severity', () => {
  const neighbour = h3.gridDisk(CELL, 1).find((c) => c !== CELL);
  assert.equal(reportsFor(CELL, groupByCell([incident({ h3CellId: neighbour, confirmationCount: 1 })]), cfg).reports.length, 0);
  const spread = reportsFor(CELL, groupByCell([incident({ h3CellId: neighbour, confirmationCount: 2 })]), cfg);
  assert.equal(spread.own, 0);
  assert.equal(spread.reports[0].severity, 2); // 3 x 0.5, rounded
});

test('the answer takes the shape of the Node engine result', () => {
  const r = toResult(answer(CELL), { ownReports: 1, now: NOW });
  assert.equal(r.level, 'YELLOW');
  assert.equal(r.totalRisk, 42);
  assert.equal(r.baseRisk, null);
  assert.equal(r.topFactor, 'crime');
  assert.deepEqual(r.missing, ['crowd']);
  assert.equal(r.breakdown.community.reports, 1);
  assert.equal(r.breakdown.crowd.score, null);
  assert.ok(r.notes.some((n) => n.includes('confirms')));
});

test('headlines near the cell come first', () => {
  const events = [
    { keyword: 'fire', title: 'Far', source: 'A', published: null, places: [{ name: 'Borivali', lat: 19.2307, lng: 72.8567 }] },
    { keyword: 'riot', title: 'Near', source: 'B', published: null, places: [{ name: 'Bandra', lat: 19.0596, lng: 72.8295 }] },
  ];
  assert.deepEqual(newsItemsFor(BANDRA.lat, BANDRA.lng, events).map((e) => e.title), ['Near', 'Far']);
});

test('sends reports and the key, caches the score, and leaves crowd out when there are too few users', async () => {
  const { service, calls, advance } = fakes({ active: [incident()], seen: [[BANDRA.lng, BANDRA.lat]] });
  const cells = [{ h3Index: CELL, ...BANDRA }];
  const first = await service.scoreCells(cells, { now: NOW });
  assert.equal(first.results.get(CELL).level, 'YELLOW');
  assert.equal(calls[0].url, 'http://score.test/score/batch');
  assert.equal(calls[0].options.headers['X-API-Key'], 'test-key');
  assert.equal(calls[0].body.cells[0].community_reports.length, 1);
  assert.equal('crowd_count' in calls[0].body.cells[0], false);

  await service.scoreCells(cells, { now: NOW });
  assert.equal(calls.length, 1);
  advance(cfg.resultTtlMs + 1);
  await service.scoreCells(cells, { now: new Date(NOW.getTime() + cfg.resultTtlMs + 1) });
  assert.equal(calls.length, 2);
});

test('with enough active users the cell count is sent', async () => {
  const here = [BANDRA.lng, BANDRA.lat];
  const { service, calls } = fakes({ seen: [here, here, [72.8464, 19.1197]] });
  await service.scoreCells([{ h3Index: CELL, ...BANDRA }], { now: NOW });
  assert.equal(calls[0].body.cells[0].crowd_count, 2);
});

test('a score for another time is asked for that time and not cached', async () => {
  const { service, calls } = fakes();
  const then = new Date(NOW.getTime() - 3600000);
  await service.scoreCells([{ h3Index: CELL, ...BANDRA }], { now: then });
  await service.scoreCells([{ h3Index: CELL, ...BANDRA }], { now: then });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.at, then.toISOString());
});

test('when the service is down nothing is returned, and it is not retried at once', async () => {
  const { service, calls, advance } = fakes({ fail: true });
  const cells = [{ h3Index: CELL, ...BANDRA }];
  const first = await service.scoreCells(cells, { now: NOW });
  assert.equal(first.results.size, 0);
  assert.equal(first.down, true);
  assert.equal((await service.scoreCells(cells, { now: NOW })).down, true);
  assert.equal(calls.length, 1);
  advance(cfg.retryAfterMs + 1);
  await service.scoreCells(cells, { now: NOW });
  assert.equal(calls.length, 2);
});

test('a cell the service has no data for is left to the Node engine', async () => {
  const { service } = fakes({ zone: 'UNKNOWN' });
  const out = await service.scoreCells([{ h3Index: CELL, ...BANDRA }], { now: NOW });
  assert.equal(out.results.size, 0);
  assert.equal(out.down, false);
});

test('usual busyness is passed on, and v2 highlights and alert score come back', async () => {
  const { service, calls } = fakes();
  await service.scoreCells([{ h3Index: CELL, ...BANDRA, activity: 0.4 }], { now: NOW });
  assert.equal(calls[0].body.cells[0].activity, 0.4);
  const r = toResult(answer(CELL, { engine: 'v2', highlights: ['Late at night with few people around'], alert_score: 45 }), { now: NOW });
  assert.equal(r.alertScore, 45);
  assert.equal(r.notes[0], 'Late at night with few people around');
});

test('the crowd observation carries counts per cell and no user data', async () => {
  const here = [BANDRA.lng, BANDRA.lat];
  const { service, calls } = fakes({ seen: [here, here] });
  assert.equal(await service.sendCrowdObservation(), true);
  assert.equal(calls[0].url, 'http://score.test/crowd/observations');
  assert.deepEqual(calls[0].body, { at: NOW.toISOString(), total: 2, counts: { [CELL]: 2 } });
});

test('without an API key, or switched off, the service is not called', async () => {
  for (const off of [{ apiKey: '' }, { url: 'off' }]) {
    const service = createScoreService({ cfg: { ...cfg, ...off }, http: { post: async () => assert.fail('called') } });
    assert.equal(service.enabled(), false);
    assert.equal((await service.scoreCells([{ h3Index: CELL, ...BANDRA }])).down, false);
  }
});
