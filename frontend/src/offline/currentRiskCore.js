'use strict';

/**
 * One answer to "what is the risk where I am now", shared by every screen. Before this each screen read the location
 * once and kept it, so Home and Map could show the scores of two different (neighbouring) cells.
 *
 *  - the cell is the one containing the newest trustworthy GPS reading, the same reading the map draws its dot from;
 *  - a poor reading (accuracy worse than 50 m) does not replace a recent good one;
 *  - a new cell is fetched at once; otherwise the same cell is fetched again every refreshMs;
 *  - a score is never shown for a cell the user has left once the new cell could not be fetched.
 */
const CONFIG = { maxAccuracyMeters: 50, keepGoodForMs: 2 * 60 * 1000, refreshMs: 30 * 1000 };

const good = (fix, cfg) => Number.isFinite(fix.accuracy) && fix.accuracy <= cfg.maxAccuracyMeters;

function newerPosition(current, fix, cfg = CONFIG) {
  if (!fix || !Number.isFinite(fix.latitude) || !Number.isFinite(fix.longitude)) return current;
  if (!current) return fix;
  if (fix.timestamp < current.timestamp) return current;
  if (!good(fix, cfg) && good(current, cfg) && fix.timestamp - current.timestamp < cfg.keepGoodForMs) return current;
  return fix;
}

/**
 * @param {{fetchRisk:(lat:number,lng:number)=>Promise<{success:boolean,data?:Object,source?:string,fetchedAt?:number,error?:Object}>,
 *   cellOf:(lat:number,lng:number)=>string, bus:{subscribe:Function,getLast:Function}, now?:()=>number,
 *   every?:(fn:Function,ms:number)=>any, stop?:(timer:any)=>void}} deps
 */
function createCurrentRisk({ fetchRisk, cellOf, bus, now = Date.now, every = setInterval, stop = clearInterval }, cfg = CONFIG) {
  let position = null;
  let state = { cell: null, risk: null, riskCell: null, source: null, fetchedAt: null, loading: false, error: null };
  let inFlight = null; // the cell being fetched
  let sequence = 0;
  let timer = null;
  let offBus = null;
  const listeners = new Set();

  const set = (patch) => {
    state = { ...state, ...patch };
    listeners.forEach((fn) => fn());
  };

  async function refresh(force = false) {
    if (!position) return;
    const { cell } = state;
    if (!force && inFlight === cell) return;
    inFlight = cell;
    const mine = (sequence += 1);
    set({ loading: true });
    const res = await fetchRisk(position.latitude, position.longitude).catch(() => ({ success: false }));
    if (mine !== sequence) return; // a newer request (another cell, or a forced one) is on its way
    inFlight = null;
    if (res.success && res.data) {
      set({ risk: res.data, riskCell: cell, source: res.source || 'server', fetchedAt: res.fetchedAt || now(), loading: false, error: null });
    } else {
      const left = state.riskCell !== cell;
      set({ loading: false, error: res.error?.message || 'Could not load the area risk.', ...(left ? { risk: null, riskCell: null } : {}) });
    }
  }

  function observe(fix) {
    const next = newerPosition(position, fix, cfg);
    if (next === position) return;
    position = next;
    const cell = cellOf(next.latitude, next.longitude);
    if (cell === state.cell) return;
    set({ cell });
    refresh();
  }

  function subscribe(listener) {
    listeners.add(listener);
    if (listeners.size === 1) {
      offBus = bus.subscribe(observe);
      observe(bus.getLast());
      timer = every(() => refresh(), cfg.refreshMs);
      refresh(); // what is stored may be old if nothing was listening
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        offBus?.();
        stop(timer);
      }
    };
  }

  return { subscribe, refresh, observe, getState: () => state, getPosition: () => position };
}

module.exports = { CONFIG, newerPosition, createCurrentRisk };
