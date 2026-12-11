import { useSyncExternalStore } from 'react';
import { latLngToCell } from 'h3-js';
import { createCurrentRisk } from '../offline/currentRiskCore';
import { riskService } from './riskService';
import { locationBus } from '../utils/locationBus';

/** The app-wide "risk where I am now" (rules: offline/currentRiskCore.js). */
export const currentRisk = createCurrentRisk({
  fetchRisk: (lat, lng) => riskService.getLocationRisk(lat, lng),
  cellOf: (lat, lng) => latLngToCell(lat, lng, 9),
  bus: locationBus,
});

export const useCurrentRisk = () => useSyncExternalStore(currentRisk.subscribe, currentRisk.getState);
