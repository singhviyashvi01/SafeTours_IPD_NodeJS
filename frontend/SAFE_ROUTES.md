# Safe routes and journey checks

## Routes
Start a journey and pick **Fastest**, **Balanced** or **Safest**. When they are the same road, the app says so.

How they are found (server):
1. openrouteservice gives up to 3 alternatives, then routes that go around our Orange and Red hexagons.
2. Each hexagon is scored for the time you would reach it.
3. The pieces of all those routes form one graph. A multi-criteria Dijkstra search (Martins' algorithm) finds every
   best trade-off between time and risk, including joins of two routes (walking only).
4. Risk of a route = time in each hexagon weighted by (score/100)², plus a penalty for the worst hexagon.
   Safest may take up to 1.8 times as long (or 10 minutes more). Balanced has the smallest time x risk.

"% less risk" compares those risk figures. It is not a probability of anything.

See it without waiting for real danger: `node scripts/demo-safe-routes.js` in `backend/`.

## Journey checks (on the phone, work offline)
Switch on **Settings > Safety setup > Ask if my journey looks wrong**.

| Check | Raised when |
|---|---|
| Left the route | clearly outside the route for about a minute (Kalman filter, then a CUSUM detector) |
| Wrong way | the distance left grows by 200 m walking / 400 m driving |
| Overdue | 2 minutes after the expected arrival time |
| Location quiet | no position for 10 minutes (not after a station) |

Each one asks "Are you OK?" using the zone timings of the SOS ladder (SOS_LADDER.md). **No answer: the contacts
are texted.** Red zones also get a 30 s alarm first. Coming back to the route ends the question, except in Red.
Stops at railway and metro stations are given 15 minutes (not in Red); driving gets 90 s extra for traffic lights.

## Test with dummy numbers only
1. Contacts = your team's phones. Emergency number empty.
2. Switch the check on, start a walking journey, follow the line: no questions.
3. Walk about 200 m off the line: "You have left your planned route." Answer it.
4. Do it again with the screen locked and do not answer.

## Limits
- Same as the SOS ladder: Android development build; no text if the system kills the app.
- Joined routes are walking only (turn rules for vehicles are not known to us).
- Trains and metro are not routed. Not built: fall or impact detection, and a learned anomaly model (needs trip data).

## Switching it off
The switch in Safety setup, `EXPO_PUBLIC_JOURNEY_ANOMALIES=0`, or in `backend/.env`:
`JOURNEY_ANOMALIES=false`, `SAFE_ROUTES=false`.
