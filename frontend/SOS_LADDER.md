# Escalation ladder, duress PIN and safety setup

A zone alone never starts an SOS. It needs a trigger, and the zone sets the speed.

## Triggers
1. **Stopped during a journey** (off until switched on): Settings > Safety setup.
2. **Server "Are you safe?" check not answered** (geofence, or not arrived in time): the phone now texts the
   contacts itself 5 seconds after the deadline (on by default).

| Zone | First question after | Questions | Then | Then |
|---|---|---|---|---|
| Green | 15 min stopped | 3, every 3 min | Alarm 60 s | SMS contacts |
| Yellow (and no data) | 10 min | 3, every 2 min | Alarm 60 s | SMS contacts |
| Orange | 5 min | 2, every 60 s | Alarm 30 s | SMS contacts, dialer button |
| Red | 2 min | 1, wait 30 s | SMS contacts | dialer button |

- A manual SOS has a 3-second cancel and goes to the contacts only.
- The **emergency number** is empty and off by default. If the user types one and switches it on, an
  unanswered SOS texts it too (any zone, or Red only).
- "I'm safe" at the same place doubles the wait before the next question. "Staying 15/30/60 min" silences it.
- A question ends by itself only if you get clearly closer to your destination, never in a Red zone.

## Duress PIN
With the two PINs set, "I'm safe" asks for one. The duress PIN closes the screen the same way and texts the
contacts "SILENT ALERT: do not call or text back". The app and server show nothing while it is active (it
appears in SOS history after it is closed, at most 12 hours later). The sent text is visible in the phone's
Messages app.

## Test with dummy numbers only
1. Make every emergency contact a phone of your own team. Leave the emergency number empty, or use a team phone.
2. Settings > Safety setup: every item ticked.
3. Switch on "Ask if I stop during a journey", start a journey, and stay still. In a Red zone the question
   comes after 2 minutes; elsewhere later.
4. Answer once. Then do not answer once, with the screen locked.
5. Set PINs and try the duress PIN.
6. Repeat step 4 with mobile data off (SMS needs signal, not data).

## Limits
- Android development build only for automatic texts. iPhones and Expo Go cannot send a text by themselves.
- If the system kills the app, the scheduled questions still appear but no text is sent. Set battery use to
  "Unrestricted". The server's own escalation still runs when it can.
- A locked phone shows a notification, not a full-screen alarm (that needs more native code).
- Not built yet: low-battery message and a server "journey went silent" switch.

## Switching it off
The switches in Safety setup, `EXPO_PUBLIC_SOS_LADDER=0`, or `SOS_LADDER=false` in `backend/.env`.
