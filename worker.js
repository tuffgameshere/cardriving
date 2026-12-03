// Costa Libre room server (Cloudflare Worker + Durable Object).
// Players' updates are passed to everyone else in the same room. Nothing about the game itself is stored.
// The only things kept are the ban and mute lists, in one shared Durable Object, so a ban follows a player into every room.
//
// ADMIN: players who type the admin code in the game's Multiplayer window get the admin panel.
//   The code is checked HERE, never in the game page. Change it by adding a secret called ADMIN_SECRET in Cloudflare
//   (Workers > your worker > Settings > Variables and Secrets). If you set nothing, the code the game was shipped with works.
// BANS: a ban matches the player's IP address (as Cloudflare sees it) OR the random device id the game keeps in the browser.
//   A web page can never read a real hardware id, so a banned player can get around it with another network and cleared site data.
//   Nobody (not even the admin) is shown real IP addresses: the panel shows a short anonymous "IP id" that is the same for the same network.
//   Everyone behind one shared network (a school, for example) has the same IP, so an IP ban hits all of them.
import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 16;
const MAX_BYTES = 4096;      // one update from the game is about 1 KB
const MAX_PER_SECOND = 30;   // the game sends about 15
const DEFAULT_ADMIN_HASH = "7cd0658a95972c6a8757f343501373b1353699c89646b2f8b52060876f8695b1"; // SHA-256 of the default admin code
const TARGET_OPS = new Set(["bomb", "launch", "freeze", "unfreeze", "repair", "bring", "makeit"]);
const GLOBAL_OPS = new Set(["endtag", "announce", "tod"]);
const SEEN_BY_ALL = new Set(["bomb", "launch"]);   // the explosion is shown to everyone nearby

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha = async (text) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const ipId = async (ip) => (await sha("cl-ip:" + ip)).slice(0, 6);
const bansStub = (env) => env.ROOMS.get(env.ROOMS.idFromName("__bans"));
const bansCall = async (env, path, body) => {
  const r = await bansStub(env).fetch("https://bans/" + path, { method: "POST", body: JSON.stringify(body || {}) });
  return r.json();
};
const closedSocket = (code, why) => {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.close(code, why);
