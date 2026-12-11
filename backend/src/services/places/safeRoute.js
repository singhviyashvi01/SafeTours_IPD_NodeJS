/**
 * safeRoute: pick Fastest, Safest and Balanced routes (pure; the network calls are in placesService.js).
 *
 * The routing provider returns a few candidate routes. Their pieces are merged into one directed graph (they share
 * vertices wherever they use the same road), and a multi-criteria Dijkstra search (Martins' label-setting algorithm)
 * finds every trade-off between travel time and risk that no other path beats on both. That includes paths that
 * switch from one candidate to another at a junction.
 *
 * Risk of a path = time spent in each hexagon weighted by (score / 100)^2, plus a penalty for its worst hexagon.
 * The square makes one dangerous minute cost more than several mildly risky ones.
 */
const { haversineMeters } = require('../../config/region.config');

const config = {
  maxEdgeMeters: 100, // long straight edges are cut so each piece has its own hexagon
  unknownScore: 45, // no data: neither safe nor dangerous (middle of Yellow)
  worstPenaltySeconds: 600, // the worst hexagon counts like this many extra seconds spent in it
  maxDetourFactor: 1.8, // "Safest" may take up to this many times the fastest time...
  maxDetourSeconds: 600, // ...or this much longer, whichever allows more
  minImprovement: 0.05, // less than 5% less risk is not worth calling safer
  labelTolerance: 0.01, // labels this close to an existing one are dropped
  maxLabelsPerNode: 24,
};

const rate = (score) => (score / 100) ** 2;

/**
 * Cuts a route into short edges, each with its own travel time.
 * @param {{path:Array<[number,number]>, durationSeconds:number, steps?:Array<{from:number,to:number,seconds:number}>}} route
 *   `steps` are the provider's per-section times (indices into path); without them the speed is taken as constant.
 * @returns {Array<{a:[number,number], b:[number,number], seconds:number, meters:number}>}
 */
function edgesOf(route, cfg = config) {
  const { path } = route;
  const lengths = path.slice(1).map((p, i) => haversineMeters(path[i][0], path[i][1], p[0], p[1]));
  const total = lengths.reduce((s, m) => s + m, 0) || 1;
  const seconds = lengths.map((m) => (route.durationSeconds * m) / total);
  for (const step of route.steps || []) {
    const meters = lengths.slice(step.from, step.to).reduce((s, m) => s + m, 0);
    if (!(step.seconds > 0) || !(meters > 0)) continue;
    for (let i = step.from; i < step.to; i += 1) seconds[i] = (step.seconds * lengths[i]) / meters;
  }

  const edges = [];
  for (let i = 0; i < lengths.length; i += 1) {
    if (lengths[i] === 0) continue;
    const pieces = Math.max(1, Math.ceil(lengths[i] / cfg.maxEdgeMeters));
    const at = (n) => (n === 0 ? path[i] : n === pieces ? path[i + 1]
      : [path[i][0] + ((path[i + 1][0] - path[i][0]) * n) / pieces, path[i][1] + ((path[i + 1][1] - path[i][1]) * n) / pieces]);
    for (let n = 0; n < pieces; n += 1) edges.push({ a: at(n), b: at(n + 1), seconds: seconds[i] / pieces, meters: lengths[i] / pieces });
  }
  return edges;
}

const middle = (e) => [(e.a[0] + e.b[0]) / 2, (e.a[1] + e.b[1]) / 2];
const keyOf = (p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`;

/**
 * Time, risk and worst hexagon of a list of edges.
 * @param {(lat:number,lng:number)=>{cell:string, score:number|null, level:string}} riskAt
 */
function measure(edges, riskAt, cfg = config) {
  let seconds = 0;
  let meters = 0;
  let exposure = 0;
  let scoreSeconds = 0;
  let worst = 0;
  const cells = new Map();
  for (const e of edges) {
    const [lat, lng] = middle(e);
    const risk = riskAt(lat, lng);
    const score = Number.isFinite(risk.score) ? risk.score : cfg.unknownScore;
    seconds += e.seconds;
    meters += e.meters;
    exposure += e.seconds * rate(score);
    scoreSeconds += e.seconds * score;
    if (score > worst) worst = score;
    cells.set(risk.cell, risk.level);
  }
  return {
    seconds,
    meters,
    worst,
    cost: exposure + cfg.worstPenaltySeconds * rate(worst),
    meanScore: seconds ? scoreSeconds / seconds : 0,
    cells,
  };
}

function heapPush(heap, item) {
  heap.push(item);
  let i = heap.length - 1;
  while (i > 0) {
    const up = (i - 1) >> 1;
    if (heap[up].t < heap[i].t || (heap[up].t === heap[i].t && heap[up].r <= heap[i].r)) break;
    [heap[up], heap[i]] = [heap[i], heap[up]];
    i = up;
  }
}
function heapPop(heap) {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      let best = i;
      for (const c of [2 * i + 1, 2 * i + 2]) {
        if (c < heap.length && (heap[c].t < heap[best].t || (heap[c].t === heap[best].t && heap[c].r < heap[best].r))) best = c;
      }
      if (best === i) break;
      [heap[best], heap[i]] = [heap[i], heap[best]];
      i = best;
    }
  }
  return top;
}

/**
 * Multi-criteria Dijkstra: all paths from any start to any end that are not beaten on both time and exposure,
 * using only edges whose hexagon score is at most `maxScore`.
 * @param {Map<string, Array<{to:string, seconds:number, exposure:number, score:number, edge:Object}>>} graph
 */
function paretoSearch(graph, starts, ends, maxScore = 100, cfg = config) {
  const heap = [];
  const settled = new Map(); // node -> [{t, r}]
  const beaten = (node, t, r) => (settled.get(node) || []).some((l) => l.t <= t * (1 + cfg.labelTolerance) && l.r <= r * (1 + cfg.labelTolerance));
  const found = [];
  for (const node of starts) heapPush(heap, { node, t: 0, r: 0, prev: null, edge: null });

  while (heap.length) {
    const label = heapPop(heap);
    // popped in time order, so a label survives only if it is less risky than every earlier one at its node
    if (beaten(label.node, label.t, label.r)) continue;
    const list = settled.get(label.node) || [];
    if (list.length >= cfg.maxLabelsPerNode) continue;
    list.push(label);
    settled.set(label.node, list);

    if (ends.has(label.node) && label.prev) {
      const edges = [];
      for (let l = label; l.edge; l = l.prev) edges.push(l.edge);
      found.push(edges.reverse());
      continue;
    }
    for (const next of graph.get(label.node) || []) {
      if (next.score > maxScore) continue;
      const t = label.t + next.seconds;
      const r = label.r + next.exposure;
      if (!beaten(next.to, t, r)) heapPush(heap, { node: next.to, t, r, prev: label, edge: next.edge });
    }
  }
  return found;
}

function buildGraph(edgeLists, riskAt, cfg = config) {
  const graph = new Map();
  for (const edges of edgeLists) {
    for (const edge of edges) {
      const from = keyOf(edge.a);
      const to = keyOf(edge.b);
      if (from === to) continue;
      const [lat, lng] = middle(edge);
      const risk = riskAt(lat, lng);
      const score = Number.isFinite(risk.score) ? risk.score : cfg.unknownScore;
      const out = graph.get(from) || [];
      const same = out.find((o) => o.to === to);
      const item = { to, seconds: edge.seconds, exposure: edge.seconds * rate(score), score, edge };
      if (!same) out.push(item);
      else if (item.seconds < same.seconds) Object.assign(same, item);
      graph.set(from, out);
    }
  }
  return graph;
}

const signature = (edges) => edges.map((e) => keyOf(e.b)).join(';');

/** Drops paths that another path matches or beats on time and risk cost. Result is ordered fastest first. */
function paretoFront(paths) {
  const sorted = [...paths].sort((x, y) => x.m.seconds - y.m.seconds || x.m.cost - y.m.cost);
  const front = [];
  let lowest = Infinity;
  for (const p of sorted) {
    if (p.m.cost < lowest - 1e-9) {
      front.push(p);
      lowest = p.m.cost;
    }
  }
  return front;
}

/** Fastest, safest (within the detour limit) and the best trade-off between them. */
function choose(front, cfg = config) {
  const fastest = front[0];
  const limit = Math.max(fastest.m.seconds * cfg.maxDetourFactor, fastest.m.seconds + cfg.maxDetourSeconds);
  const within = front.filter((p) => p.m.seconds <= limit);
  let safest = within[within.length - 1]; // the front's last is the least risky
  if (safest.m.cost > fastest.m.cost * (1 - cfg.minImprovement)) safest = fastest;

  // Balanced = the Nash bargaining point (smallest time x risk): a detour is taken when the share of risk it
  // removes outweighs the share of time it adds. Unlike a weighted sum it does not depend on the units.
  const value = (p) => p.m.seconds * p.m.cost;
  let balanced = fastest;
  for (const p of within) {
    if (p.m.seconds <= safest.m.seconds && value(p) < value(balanced)) balanced = p;
  }
  return { fastest, safest, balanced };
}

/**
 * The whole selection.
 * @param {Array<Object>} candidates provider routes (see edgesOf)
 * @param {Function} riskAt see measure()
 * @param {{splice?:boolean}} opts splice = may join parts of different candidates (walking only: turn rules for
 *   vehicles are not known here, so a car only ever gets a whole route from the provider)
 */
function selectRoutes(candidates, riskAt, { splice = true } = {}, cfg = config) {
  const lists = candidates.map((c) => edgesOf(c, cfg)).filter((l) => l.length);
  if (!lists.length) return null;
  const seen = new Set();
  const paths = [];
  const add = (edges, spliced) => {
    const sig = signature(edges);
    if (seen.has(sig)) return;
    seen.add(sig);
    paths.push({ edges, spliced, m: measure(edges, riskAt, cfg) });
  };
  lists.forEach((edges) => add(edges, false));

  if (splice && lists.length > 1) {
    const graph = buildGraph(lists, riskAt, cfg);
    const starts = new Set(lists.map((l) => keyOf(l[0].a)));
    const ends = new Set(lists.map((l) => keyOf(l[l.length - 1].b)));
    // The worst hexagon is not additive, so search once for each level of "nothing worse than this".
    const scores = [...graph.values()].flat().map((e) => e.score);
    const highest = Math.max(...scores);
    for (const maxScore of new Set([highest, 75, 55, 30].filter((s) => s <= highest))) {
      for (const edges of paretoSearch(graph, starts, ends, maxScore, cfg)) add(edges, true);
    }
  }
  return choose(paretoFront(paths), cfg);
}

const toPath = (edges) => [edges[0].a, ...edges.map((e) => e.b)];

module.exports = { config, edgesOf, measure, paretoSearch, buildGraph, paretoFront, choose, selectRoutes, toPath };
