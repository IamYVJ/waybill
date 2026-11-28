# Waybill

Claim routes between stations, collect consignments to pay for them, and complete your secret waybills before anyone else does. Two to five players, on one screen, against bots, or peer-to-peer over the internet. No accounts, no server, no build step.

Play live: https://iamyvj.github.io/waybill/

## How the game works

The deck holds 110 consignment cards: 12 in each of eight colours plus 14 **Any** wilds. Every colour has its own pattern and glyph, so colour is never the only cue.

| Colour | Pattern         | Glyph |
| ------ | --------------- | ----- |
| Brick  | solid           | ■     |
| Ochre  | diagonal stripes| ◆     |
| Moss   | dots            | ●     |
| Teal   | waves           | ≈     |
| Indigo | crosshatch      | ✕     |
| Plum   | chevrons        | ▲     |
| Chalk  | rings           | ○     |
| Soot   | vertical bars   | ∥     |
| Any    | sparkle         | ✱     |

**Setup.** Each player gets 4 consignments and 3 waybills (a pair of stations and a value); keep at least 2. Five consignments lie face up in the market.

**On your turn, do one of:**
1. **Draw consignments.** Take two from the market or the deck. A face-up Any is your whole turn, and cannot be your second pick.
2. **Claim a route.** Pay as many cards of one colour as the route is long (Any stands in for any colour); a grey route takes any single colour. Spend that many wagons and score: 1→1, 2→2, 3→4, 4→7, 5→10, 6→15, 7→18, 8→21.
3. **Draw waybills.** Draw 3, keep at least 1.

**Double routes.** Two parallel routes join the same stations. One player cannot own both; with 3 players or fewer, claiming one closes the other.

**The end.** When a player finishes a turn with 2 or fewer wagons, everyone gets one last turn. Then: each completed waybill adds its value, each unfinished one subtracts it, and the longest unbroken trail of your own routes earns +10 (shared on a tie). Ties go to more completed waybills, then the longest trail.

## Maps

| Map | Players | Notes |
| --- | --- | --- |
| USA | 2–5 | Stylised, not to scale |
| India | 2–5 | Stylised, not to scale |
| Europe | 2–5 | Stylised, not to scale |
| Honeycomb | 2–4 | Hub with two rings |
| Ring | 2–4 | Twelve stations and four chords |
| Lattice | 2–4 | A five by four grid |
| Star | 2–4 | Hub, spokes and an outer ring |
| Pyramid | 2–4 | Triangular lattice |
| Orbits | 2–4 | Three concentric rings |

## Ways to play

| Mode | What it is |
| --- | --- |
| Pass & play | 2 to 5 people on one screen, with a curtain between turns so hands stay hidden. |
| Against bots | You plus bots at Easy, Medium or Hard. |
| Online | One player hosts and shares a four-letter code (or a link); others join. Bots can be mixed in. |

### Host settings

Chosen in the lobby by the host; guests see them read-only.

| Setting | Options |
| --- | --- |
| Map | any of the nine maps |
| Wagons | 10–60 (map default) |
| Double routes | on/off, and the player count up to which a twin closes |
| Waybills dealt / minimum kept | 2–5 / 1 up to the number dealt |
| Longest trail bonus | off, 10 or 15 |
| Market size | 3–7 |
| Reset market on three Any | on/off |
| End threshold | 0–5 wagons |
| Turn timer | off, 30, 60, 90 or 120 seconds |
| Hide scores | hides running totals until the end (route points can still be worked out from the board) |
| Seed | random, or fixed for a replayable deal |
| Spectators | on/off, up to 8 |
| Previews, route lengths | on/off |

### Online play

Online mode uses [PeerJS](https://peerjs.com) (WebRTC); the free public broker only introduces the players. The host's tab is the game: it runs the rules and sends each player only their own hand and waybills; spectators see the public board only. If the host closes the tab the game stops. A guest who reloads is seated again automatically, and a host who reloads reopens the same room. Some Wi-Fi networks block WebRTC; try another network if joining keeps failing.

## Controls

Click a route, choose how to pay, confirm. `D` draws from the deck, `1`–`7` take a market card, `W` draws waybills, `Esc` cancels. Routes are keyboard focusable with full labels, moves are announced through a live region, and motion and colour scheme follow your system.

## Development

```
npm test        # rules, map validation, engine, bots
npm run serve   # http://localhost:8000
```

`js/state.js` is the pure game engine; `js/maps/` holds each map as plain data checked by `scripts/validate-maps.mjs`; `js/bot.js` plays from public information plus the bot's own hand. Hosting is GitHub Pages from the repository root.
