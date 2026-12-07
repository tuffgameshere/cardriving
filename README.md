# Costa Libre: Free Roam Driving

| File | What it is | Where it runs |
|---|---|---|
| `index.html` | the whole game | GitHub Pages |
| `server/worker.js` | the room server for online multiplayer | Cloudflare (free plan) |
| `server/wrangler.jsonc` | the room server's settings | Cloudflare |

GitHub Pages can only hand out files. The online room needs a program that is always
ready to pass messages between players, which is what the room server does.

## 1. Put the files on GitHub
1. Create a repository (it must be public to use Pages on GitHub Free), or use your existing one.
2. Unzip the download. Choose **Add file > Upload files** and drag in `index.html`,
   `README.md` and the whole `server` folder. Click **Commit changes**.
3. Check that the repository shows `index.html` at the top level and a `server` folder.
4. If Pages isn't on yet: **Settings > Pages > Deploy from a branch**, then `main` and `/ (root)`.

## 2. Start the room server
1. Create a free account at https://dash.cloudflare.com
2. Open **Workers & Pages**, choose **Create application**, and choose the option to
   import or connect a **GitHub** repository. Allow access to this repository and select it.
3. Set these:
   - Project name: `costa-libre-rooms` (the same as in `wrangler.jsonc`)
   - Root directory: `server` (may be under advanced settings)
   - Build command: leave empty
   - Deploy command: `npx wrangler deploy`
4. Deploy. When it finishes, copy the address. It looks like
   `https://costa-libre-rooms.YOURNAME.workers.dev`
5. Open that address in your browser. You should see: `Costa Libre room server is running.`

## 3. Tell the game where the server is
1. On GitHub open `index.html` and click the pencil (edit) button.
2. Near the very top, find:

       window.ROOM_SERVER='';

3. Paste your address between the quotes:

       window.ROOM_SERVER='https://costa-libre-rooms.YOURNAME.workers.dev';

4. Commit the change and wait for Pages to update (it can take up to 10 minutes).

If the editor struggles with the large file, make the same change in a text editor on
your computer and upload the file again.

## 4. Play
1. Everyone opens your GitHub Pages address.
2. Press **I** (or tap **Multiplayer**).
3. One person sends their room name to the others. Everyone types that name and
   presses **Join room**.
4. Press **Done** and drive. Pick the same map to see each other. Up to 16 per room (redeploy `server/worker.js` if you run your own relay).

## Limit access (recommended)
Your server's address is visible in your repository. To stop other websites using it,
add this to `server/wrangler.jsonc` (put a comma after the line before it), using your
own Pages address **without** the repository name or a final slash:

    "vars": { "ALLOWED_ORIGIN": "https://YOURNAME.github.io" }

This covers other websites opened in a browser. It does not stop a custom program.
After adding it, the downloaded or locally opened copy of the game can no longer use
the server. Anyone who knows the server address and a room name can join that room,
so use a hard-to-guess name.

## Free plan limits
Cloudflare's free plan has daily limits (Durable Objects: 100,000 requests and
13,000 GB-s). Incoming game updates count as 1 request per 20. By estimate, that is
roughly 35 player-hours of driving a day, for example four friends for about 9 hours.
Other use of the same Cloudflare account counts too. Over the limit, the free plan
returns errors until the reset at 00:00 UTC.
Check the current figures: https://developers.cloudflare.com/durable-objects/platform/pricing/

## Privacy
In an online room, game data (your chosen name, car, position and damage) goes through
your Cloudflare server. The server code stores none of it. Players don't connect to
each other directly.

## Problems
| Message or symptom | What to check |
|---|---|
| "No room server is set up" | Step 3 hasn't been saved, or Pages hasn't updated. Reload the page. |
| "address ... is not valid" | It should start with `https://` and have no spaces. |
| "Could not reach the room server" | Open the address in a browser (step 2.5). If you set `ALLOWED_ORIGIN`, check it exactly. You may also be over the daily limit. |
| Cloudflare build fails | Root directory must be `server`, and the project name must match `wrangler.jsonc`. |
| Friends don't appear | Same room name, same map, and everyone out of the garage (press Drive). |

## What's in this version
- Five maps: Mexico, Hawaiʻi (boat to Motu island), Australia, Swiss Alps and Sydney.
- Cars, motorbikes, planes (take off from the airfields) and boats (start at the dock).
- Night mode (T cycles day / sunset / night), everyday traffic (Settings, Driving), and racing (press B).
- Multiplayer rooms of up to 16 and a tag mode (normal or gang up), started from the Multiplayer panel.
- Planes: S/W pitch, A/D roll, Q/E rudder, Shift or X throttle up, Z throttle down, Space brake.
- If you run your own relay, redeploy `server/worker.js` (the player limit is now 16). Everyone in a room must run the same version.

## Admin panel (v12+)

Redeploy `server/worker.js` (it now keeps a ban/mute list). In the game: **Multiplayer → Admin → type the admin code → Log in** (you must be in a room on your own server). An **ADMIN** button then appears bottom left.

- The code is checked only by the server. To change it, add a secret named `ADMIN_SECRET` in Cloudflare (Settings → Variables and Secrets). Without it, the default code that came with the game works.
- Powers: kick, ban (device, or device + network), mute, unban/unmute, bomb, launch, freeze, repair, bring, go to, make tagger, end tag game, announcement, set time of day, and "all" versions of several of these.
- **Bans match the device by default**, so friends on the same wifi are not affected. **Ban + network** also blocks the offender's network for 24 hours, but never a network an admin has logged in from. Real IP addresses are never shown.
- A web page cannot read a true hardware id. The "device" part of a ban is a random id stored in the browser, so a banned player can get around it by clearing all site data and cookies (use Ban + network for repeat offenders).
- Admin works only on your own room server, not in the Claude-hosted live room.
- The panel also lists every room that has players, with a Join button. Admin actions (freeze, bomb, bring and so on) never show the admin's name to the player they hit.

## Anti-cheat

The room server checks every update a player sends before passing it on (in `server/worker.js`, function `vet`). It cannot see
the player's game, so it looks for things that cannot happen in normal play:

- speeds far above what the chosen vehicle can do, and moving far too fast over and over (a single map jump or respawn is allowed)
- teleporting while a tag game is running
- tags from someone who is not "it", or from someone who was nowhere near the player they tagged
- impossible tag scores, malformed data, out of range positions
- more than 3 connections from one device in one room

Bad updates are dropped and add to a score that fades by 1 every second. A high score removes the player (close code 4005, the
admin panel shows a note). Three removals within a day become an IP + device ban, which an admin can lift in the Bans tab.
Players an admin launches, brings or bombs are not checked for 10 seconds, and admins are never checked.

**If you add or reorder cars in the game, update `CAR_TOP` at the top of `worker.js`** (top speed in km/h, same order as the car list).
No browser game can be made fully cheat proof, because the player's own browser runs it. This stops the common cheats in
multiplayer; it does nothing for single player. The `window.__game` debug object is only available if the page address ends in `#dev`.
