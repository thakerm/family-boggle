# Family Boggle — Standard (4×4) & Big Boggle (5×5)

Online multiplayer Boggle tailored for remote family game nights, complete with built-in WebRTC video & audio chat.

## Family Rules Built In
- **Standard Boggle (4×4)** and **Big Boggle (5×5)** with official cube distributions (`Qu` = 2 letters)
- **No Diagonal Word Crossing:** Cannot reuse a die or cross over your own diagonal `X` path (enforced both on live touch/drag tracing and during dictionary/board verification)
- **5-Letter Minimum Default:** 5 letters = **1 pt**, 6 = **2 pts**, 7 = **3 pts**, 8 = **4 pts**, and so on
- **Teams of 2 & Individual Scores:** Every player builds an individual score; teammates' scores combine into the Team Score
- **Shared-Word Miss Penalty (-0.5):** When 2 teams have a valid word and 1 team does not, the 2 teams get `0` and the missing team gets `-0.5`
- **Invalid Challenge Penalty (-0.25):** Challenging a player's word checks the built-in ~275,000-word Boggle dictionary + non-crossing board path; if invalid, that player gets `-0.25`
- **20-Second Reshuffle Vote:** If all active teams agree in the first 20 seconds, fresh dice are dealt and the timer resets
- **3 Play Modes (mixable in one room):** Pencil & Paper, Touch / Click-Drag on Grid, or Text Box entry
- **Built-in WebRTC Video & Audio Chat:** Zero accounts or external apps

## Run Locally
```bash
npm install
npm start
```
Open **http://localhost:3001**.

## Host on Your Synology NAS
See [SYNOLOGY-SETUP.md](SYNOLOGY-SETUP.md) to publish at `https://boggle.thaker.us` using your existing Cloudflare Tunnel.
