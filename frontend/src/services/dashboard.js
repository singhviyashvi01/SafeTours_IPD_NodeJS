import { apiClient } from './apiClient';

export const dashboardService = {
    // Current weather at the device's location, or null. The area risk comes from services/currentRisk.js.
    getWeather: async (latitude, longitude) => {
        const response = await apiClient.get('/weather', { params: { lat: latitude, lon: longitude } }).catch(() => null);
        return response?.data?.data || null;
    },
};
