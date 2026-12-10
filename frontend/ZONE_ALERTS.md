# Zone notifications

The phone tells you when you enter a Green, Yellow, Orange or Red zone: score, main reason, the zones around
you and the nearest police station and hospital. It is off until switched on in **Settings > Zone alerts**.
A zone alert never starts an SOS or a safety check.

## How it decides

City GPS is often 30 to 80 m off and a risk hexagon is about 300 m wide, so the colour under the GPS dot jumps
at borders. `src/offline/zoneCore.js` instead:

1. spreads each fix over its error circle and gives each hexagon's score a soft zone membership;
2. updates a hidden Markov filter over the four zones;
3. moves up a zone at 45% certainty, but down only at 85%;
4. applies a cooldown per zone (Red 5 min, Orange 15, Yellow 20, Green 30). Green is announced once.

Hexagons without saved data are "no data", never Green. The operating system also watches circles around nearby
Red areas, chosen by greedy set cover to stay within its limit.

## Simulation results

```
node scripts/simulate-zones.js 50001 1000
```

1000 simulated 40-minute walks that were not used to choose the settings:

| | Colour under the dot | Filter |
|---|---|---|
| Wrong notifications | 30% | 11% |
| Zone changes per walk | 7.6 | 3.8 |
| Orange/Red stretches missed (1 min or longer) | 0.3% | 3.6% |
| Average delay | 9 s | 23 s |

The filter trades some speed for far fewer wrong alerts. The city and GPS errors are simulated, so these are
not real-world accuracy figures. The settings need checking on real walks.

## Walk test (needs the development build; no new native code)

1. Start the three services and open the app once online, so the area is saved.
2. Settings > Zone alerts: switch on, allow notifications and location **Allow all the time**.
3. Press "Show the alert for where I am now".
4. Lock the phone and walk across a zone border (check the map first).
5. Repeat with mobile data and Wi-Fi off.

Expo Go only alerts while the app is open. Some phones need battery optimisation turned off for the app.

## Switching it off

The Settings switch, `EXPO_PUBLIC_ZONE_ALERTS=0` for the app, or `ZONE_ALERTS=false` in `backend/.env`
(phones pick this up within a day).
