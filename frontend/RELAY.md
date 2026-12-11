# Bluetooth relay (Phase 8)

An SOS from a phone with no internet and no signal is passed between SafeTours phones by Bluetooth until one of
them can upload it to the backend and/or text the authority number. Android only; needs a development build.

## Path

1. The SOS button also puts a signed alert on the relay (`services/sosDispatcher.js` → `services/relayService.js`).
2. Native service (`modules/safetours-relay`): every relay phone announces a score 0..100 (internet + mobile signal).
   The alert is handed at once to a clearly better-scored neighbour; if none appears (5 s for the sender, 20 s for a
   relay) up to 4 spare copies go to other neighbours. Hop limit 6, kept 6 hours.
3. A relay phone with a network uploads it to `POST /api/relay/alerts`. A relay phone with signal texts the authority
   number after a short wait (better placed phones wait less; others cancel when they hear it was sent).
4. Receipts travel back: "stored" (signed by the server) and "texted" (signed by the sending phone).

The server stores one SOS per alert id (the same id as the sender's own queued SOS) and emails contacts that have an
email address when `SMTP_HOST` is set. Contacts' numbers never leave the server and the sender's phone.

## Set up

- `backend/.env`: `RELAY_AUTHORITY_NUMBER=<a team member's phone>` — never 112 while testing. Restart the backend.
- Build the app again (new native code): from `frontend/`, `npx eas-cli build --profile development --platform android`.
- On each phone, online and signed in: Settings → Safety setup → switch on "Pass SOS alerts by Bluetooth", allow the
  permissions, set battery use to Unrestricted. Android 15+ may need Settings → Apps → SafeTours → ⋮ → Allow
  restricted settings before SMS can be allowed.
- A relay phone uploads to the backend address its own app uses, so for a laptop backend it must be on that Wi-Fi.

## Phone tests (not yet run)

Load the app on every phone first, then change the radios without closing it (a development build needs the laptop
to load).

| # | Setup | Expect |
|---|---|---|
| 1 | A: airplane mode, then Bluetooth on. B: normal, screen locked. A presses SOS | A: "passed to a nearby phone"; backend shows the SOS; the team phone gets the text; A is notified of both |
| 2 | Same, B swiped away from recent apps | Note whether it still relays (depends on the phone brand) |
| 3 | A and B in airplane mode + Bluetooth, C normal. A and C far apart, B between | After about 5–30 s the alert reaches C through B; the text says 2 phones |
| 4 | B and C both normal and near A | One text, or two if they cannot hear each other |
| 5 | A cancels before any helper appears, then B comes near | Nothing is texted or alerted |
| 6 | A walks out of range after B has the alert, and comes back | A gets the confirmation when it returns |

## Checks without a phone

- `node --test` in `backend/` and in `frontend/`.
- `modules/safetours-relay/test/RelayCoreCheck.kt` (forwarding rules and a simulated 4-phone chain), run through
  `backend/src/services/relay/kotlinCheck.js` after compiling it with `RelayCore.kt`.

## Known limits

- Needs other SafeTours phones with the relay on. Nobody nearby means the alert waits on the sender's phone.
- Whoever relays can technically read the sender's name, phone number and location (signed, not encrypted).
- "Texted" means the radio sent it, not that anyone read it.
- Phones that cannot hear each other may each text the authority.
- The sender's own phone never texts the authority; it keeps to its contacts.
- After a phone restart the relay starts again only when the app is opened.
