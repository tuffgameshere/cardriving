// Costa Libre room server (Cloudflare Worker + Durable Object).
// Players' updates are passed to everyone else in the same room. Nothing about the game itself is stored.
// The only things kept are the ban and mute lists, in one shared Durable Object, so a ban follows a player into every room.
//
// ADMIN: players who type the admin code in the game's Multiplayer window get the admin panel.
//   The code is checked HERE, never in the game page. Change it by adding a secret called ADMIN_SECRET in Cloudflare
//   (Workers > your worker > Settings > Variables and Secrets). If you set nothing, the code the game was shipped with works.
// BANS: by default a ban matches the DEVICE only: the random id the game keeps in that browser (in two places, so clearing one is not enough).
//   People who share a wifi network (friends at home, a school) are NOT affected, because their devices have different ids.
//   The admin can choose "device + network" for someone who keeps coming back with cleared data. That also blocks the player's
//   network for 24 hours, but never a network an admin has logged in from (so the admin and their friends cannot be locked out by it).
//   A web page can never read a real hardware id, so a determined player can still get around a device ban by clearing all site data.
//   Nobody (not even the admin) is shown real IP addresses: the panel shows a short anonymous "IP id".
// ANTI-CHEAT: every update a player sends is checked here before it is passed on (see vet() below). The server has no way to see
//   the player's game, so it looks for things that cannot happen in normal play: absurd speeds, driving that is much faster than the
//   chosen vehicle can go, teleporting while a tag game is on, tags from someone who is not "it" or is nowhere near, scores that are
//   impossibly high, and malformed data. Bad updates are dropped and add to a score that fades over time.
//   A high score removes the player (close code 4005); three removals within a day become an IP + device ban.
//   If the CAR LIST in the game changes, update CAR_TOP below (top speed in km/h, in the same order as the game's car list).
import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 16;
const MAX_BYTES = 4096;      // one update from the game is about 1 KB
const MAX_PER_SECOND = 30;   // the game sends about 15
const SALT = "e6ecb2c2bc5a7abf32401ab94d9dec9a";   // the default admin code is stored only as a slow, salted hash (PBKDF2, 100000 rounds)
const DEFAULT_HASH = "7f60aa892952e76fb2c3dea04b517748a8d433e3ecfce2d73e6179ee1f66ea9d";
const CAR_TOP = [350, 285, 245, 190, 155, 118, 225, 305, 200, 150, 299, 165, 250, 75, 250, 620, 130, 108];  // km/h, by car number
const MAP_IDS = new Set(["mexico", "hawaii", "australia", "alps", "sydney"]);
const SPEED_SLACK = 1.2, SPEED_PAD = 10;     // allowed horizontal speed = top speed * 1.2 + 10 m/s (crashes, ramps and falls add a little)
const KICK_SCORE = 12;                        // anti-cheat score that removes a player
const STRIKES_TO_BAN = 3;                     // removals (within a day) that turn into a ban
const MAX_PER_DEVICE = 3;                     // sockets from one device in one room
const NET_BAN_MS = 24 * 3600 * 1000;          // how long a "device + network" ban also blocks the network
const TRUST_MS = 30 * 24 * 3600 * 1000;       // networks an admin logged in from are safe from network bans for this long
const TARGET_OPS = new Set(["bomb", "launch", "freeze", "unfreeze", "repair", "bring", "makeit"]);
const GLOBAL_OPS = new Set(["endtag", "announce", "tod"]);
const SEEN_BY_ALL = new Set(["bomb", "launch"]);   // the explosion is shown to everyone nearby

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha = async (text) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const fromHex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
const slowHash = async (text) => {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(text), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: fromHex(SALT), iterations: 100000 }, key, 256));
};
const same = (a, b) => { let d = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0); return d === 0; };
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
  return new Response(null, { status: 101, webSocket: client });
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/room\/([a-z0-9-]{1,24})$/);
    if (url.pathname === "/debug") {
      // open this address in a browser to see whether the room server can talk to its own storage
      const out = { version: "v19" };
      try { out.rooms = (await bansCall(env, "rooms")).rooms; out.check = await bansCall(env, "check", { ip: "1.2.3.4", dev: "x" }); out.room = (await env.ROOMS.get(env.ROOMS.idFromName("debug-test")).fetch("https://bans/rooms", { method: "POST", body: "{}" })).status; }
      catch (e) { out.error = String((e && e.stack) || e); }
      out.adminSecretSet = !!(env.ADMIN_SECRET);
      out.allowedOrigin = env.ALLOWED_ORIGIN || null;
      return new Response(JSON.stringify(out, null, 1), { headers: { "content-type": "application/json" } });
    }
    if (!match) return new Response("Costa Libre room server is running (v19).");
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    // Optional: set ALLOWED_ORIGIN (for example https://yourname.github.io) so other websites cannot use your server.
    // Several addresses can be listed, separated by commas. A page served by this worker itself (same host) is always allowed.
    if (env.ALLOWED_ORIGIN) {
      const origin = (request.headers.get("Origin") || "").toLowerCase().replace(/\/+$/, "");
      const list = String(env.ALLOWED_ORIGIN).split(",").map((x) => x.trim().toLowerCase().replace(/\/+$/, "")).filter(Boolean);
      let sameHost = false;
      try { sameHost = new URL(origin).host === url.host; } catch (e) { /* no origin */ }
      if (!sameHost && !list.includes(origin)) return new Response("This website may not use this room server (origin: " + (origin || "none") + ")", { status: 403 });
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const dev = (url.searchParams.get("d") || "").replace(/[^a-z0-9]/gi, "").slice(0, 32);
    let status = { banned: false, muted: false };
    try { status = await bansCall(env, "check", { ip, dev }); } catch (e) { /* if the list cannot be read, let the player in */ }
    if (status.banned) return closedSocket(4003, "Banned");

    // the request goes on to the room exactly as it came in (the room reads the IP, device id and room name from it itself)
    try {
      return await env.ROOMS.get(env.ROOMS.idFromName(match[1])).fetch(request);
    } catch (e) {
      return new Response("Room error: " + String((e && e.message) || e), { status: 500 });
    }
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rates = new Map();
    this.fails = new Map();
    this.track = new Map();   // anti-cheat memory per player: last position, tag state, score
  }

  others(me) {
    return this.ctx.getWebSockets().filter((ws) => ws !== me && ws.readyState === 1);
  }

  players() {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === 1 && ws.deserializeAttachment());
  }

  send(ws, obj) {
    try { ws.send(typeof obj === "string" ? obj : JSON.stringify(obj)); } catch (e) { /* that player is on the way out */ }
  }

  // ---- the shared ban / mute list (only ever called by the worker itself, as host "bans") ----
  async bansApi(request) {
    const path = new URL(request.url).pathname.slice(1);
    const body = await request.json().catch(() => ({}));
    let list = (await this.ctx.storage.get("list")) || [];
    const trusted = (await this.ctx.storage.get("trusted")) || {};
    const isTrusted = (ip) => !!ip && trusted[ip] && Date.now() - trusted[ip] < TRUST_MS;
    // a device always matches by its id; the network only matches for a "device + network" entry that has not run out, and never a trusted network
    const hit = (e) => (body.dev && e.dev === body.dev) || (!!e.net && Date.now() - e.at < NET_BAN_MS && body.ip && e.ip === body.ip && !isTrusted(body.ip));
    if (path === "trust") {
      if (body.ip) { trusted[body.ip] = Date.now(); for (const k of Object.keys(trusted)) if (Date.now() - trusted[k] > TRUST_MS) delete trusted[k]; await this.ctx.storage.put("trusted", trusted); }
      return Response.json({ ok: 1 });
    }
    if (path === "check") {
      return Response.json({ banned: list.some((e) => e.kind === "ban" && hit(e)), muted: list.some((e) => e.kind === "mute" && hit(e)) });
    }
    if (path === "add") {
      list = list.filter((e) => !(e.kind === body.kind && e.dev === body.dev));
      list.push({ id: crypto.randomUUID().slice(0, 8), kind: body.kind, ip: body.ip, dev: body.dev, ipid: body.ipid, net: body.net ? 1 : 0, name: String(body.name || "").slice(0, 14), reason: String(body.reason || "").slice(0, 60), at: Date.now() });
      if (list.length > 500) list = list.slice(-500);
      await this.ctx.storage.put("list", list);
      return Response.json({ ok: 1 });
    }
    if (path === "remove") {
      list = list.filter((e) => e.id !== body.id);
      await this.ctx.storage.put("list", list);
      return Response.json({ ok: 1 });
    }
    if (path === "unmute") {
      list = list.filter((e) => !(e.kind === "mute" && e.dev === body.dev));
      await this.ctx.storage.put("list", list);
      return Response.json({ ok: 1 });
    }
    if (path === "room") {
      const rooms = (await this.ctx.storage.get("rooms")) || {};
      if (body.n > 0) rooms[String(body.name).slice(0, 24)] = { n: body.n, at: Date.now() };
      else delete rooms[String(body.name).slice(0, 24)];
      await this.ctx.storage.put("rooms", rooms);
      return Response.json({ ok: 1 });
    }
    if (path === "rooms") {
      const rooms = (await this.ctx.storage.get("rooms")) || {};
      const out = Object.entries(rooms).filter(([, r]) => Date.now() - r.at < 6 * 3600 * 1000).map(([name, r]) => ({ name, n: r.n }));
      return Response.json({ rooms: out });
    }
    if (path === "strike") {
      const strikes = (await this.ctx.storage.get("strikes")) || {};
      const key = body.dev || body.ip || "";
      const day = Date.now() - 24 * 3600 * 1000;
      const mine = (strikes[key] || []).filter((t) => t > day);
      mine.push(Date.now());
      strikes[key] = mine;
      for (const k of Object.keys(strikes)) { strikes[k] = strikes[k].filter((t) => t > day); if (!strikes[k].length) delete strikes[k]; }
      await this.ctx.storage.put("strikes", strikes);
      return Response.json({ n: mine.length });
    }
    if (path === "list") {
      return Response.json({ list: list.map((e) => ({ id: e.id, kind: e.kind, name: e.name, reason: e.reason, ipid: e.ipid, at: e.at, net: e.net && Date.now() - e.at < NET_BAN_MS ? 1 : 0 })) });
    }
    return new Response("?", { status: 404 });
  }

  async fetch(request) {
    if (new URL(request.url).hostname === "bans") return this.bansApi(request);
    const [client, server] = Object.values(new WebSocketPair());
    const url = new URL(request.url);
    const dev0 = (url.searchParams.get("d") || "").replace(/[^a-z0-9]/gi, "").slice(0, 32);
    const crowded = !!dev0 && this.players().filter((w) => { const a = w.deserializeAttachment(); return a && a.dev === dev0; }).length >= MAX_PER_DEVICE;
    const full = this.players().length >= MAX_PLAYERS || crowded;
    this.ctx.acceptWebSocket(server);
    if (full) server.close(crowded ? 4006 : 4001, crowded ? "Too many connections" : "Room full");
    else {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const dev = (url.searchParams.get("d") || "").replace(/[^a-z0-9]/gi, "").slice(0, 32);
      const m = url.pathname.match(/^\/room\/([a-z0-9-]{1,24})$/);
      if (m) this.roomName = m[1];
      let muted = false;
      try { muted = (await bansCall(this.env, "check", { ip, dev })).muted; } catch (e) { /* leave unmuted */ }
      server.serializeAttachment({ id: crypto.randomUUID().slice(0, 13), ip, dev, ipid: await ipId(ip), muted: !!muted, admin: 0, n: "" });
      this.tell(0);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async adminOk(code, ip) {
    const f = this.fails.get(ip);
    if (f && f.until > Date.now()) return false;
    const ok = typeof code === "string" && code.length < 64 && (env_secret(this.env) ? same(code, env_secret(this.env)) : same(await slowHash(code), DEFAULT_HASH));
    if (!ok) {
      const n = (f ? f.n : 0) + 1;
      this.fails.set(ip, { n, until: n >= 5 ? Date.now() + 300000 : 0 });
    } else this.fails.delete(ip);
    return ok;
  }

  // keep the shared list of rooms (and how many are in each) up to date, so an admin can see every room
  tell(minus) {
    if (!this.roomName) return;
    const n = this.players().length - minus;
    bansCall(this.env, "room", { name: this.roomName, n }).catch(() => {});
  }

  find(id) {
    return this.players().find((w) => w.deserializeAttachment().id === id);
  }

  async admin(ws, me, a) {
    if (a.op === "login") {
      const ok = await this.adminOk(a.code, me.ip);
      if (ok) { me.admin = 1; ws.serializeAttachment(me); bansCall(this.env, "trust", { ip: me.ip }).catch(() => {}); }
      this.send(ws, { id: "srv", c: { op: "admin", ok: ok ? 1 : 0 } });
      return;
    }
    if (!me.admin) return;
    if (a.op === "list") {
      const p = this.players().map((w) => { const m = w.deserializeAttachment(); return { id: m.id, n: m.n, ipid: m.ipid, d: m.dev.slice(0, 5), mu: m.muted ? 1 : 0, ad: m.admin ? 1 : 0 }; });
      this.send(ws, { id: "srv", c: { op: "list", p } });
      return;
    }
    if (a.op === "rooms") {
      const r = await bansCall(this.env, "rooms");
      this.send(ws, { id: "srv", c: { op: "rooms", r: r.rooms.slice(0, 60) } });
      return;
    }
    if (a.op === "bans") {
      const r = await bansCall(this.env, "list");
      this.send(ws, { id: "srv", c: { op: "bans", l: r.list } });
      return;
    }
    if (a.op === "unban" && typeof a.b === "string") {
      await bansCall(this.env, "remove", { id: a.b.slice(0, 8) });
      this.send(ws, { id: "srv", c: { op: "note", text: "Removed from the list" } });
      return;
    }
    const target = typeof a.t === "string" ? this.find(a.t) : null;
    const tm = target && target.deserializeAttachment();
    if (a.op === "kick" && target && !tm.admin) { this.send(target, { id: "srv", c: { op: "kicked" } }); target.close(4004, "Kicked"); return; }
    if (a.op === "ban" && target && !tm.admin) {
      await bansCall(this.env, "add", { kind: "ban", ip: tm.ip, dev: tm.dev, ipid: tm.ipid, net: a.net ? 1 : 0, name: tm.n, reason: String(a.r || "").slice(0, 60) });
      target.close(4003, "Banned");
      this.send(ws, { id: "srv", c: { op: "note", text: "Banned " + (tm.n || "player") + (a.net ? " (device + network for 24 h)" : " (device only)") } });
      return;
    }
    if (a.op === "mute" && target && !tm.admin) {
      const on = !!a.on;
      tm.muted = on; target.serializeAttachment(tm);
      if (on) await bansCall(this.env, "add", { kind: "mute", ip: tm.ip, dev: tm.dev, ipid: tm.ipid, net: 0, name: tm.n, reason: "muted" });
      else await bansCall(this.env, "unmute", { ip: tm.ip, dev: tm.dev });
      this.send(target, { id: "srv", c: { op: "muted", on: on ? 1 : 0 } });
      return;
    }
    if (a.op === "fx") {
      const k = String(a.k);
      const args = {};
      if (typeof a.sec === "number") args.sec = Math.max(1, Math.min(120, a.sec));
      if (typeof a.text === "string") args.text = a.text.replace(/[\u0000-\u001f]/g, "").slice(0, 120);
      if (typeof a.m === "string") args.m = a.m.replace(/[^a-z0-9]/gi, "").slice(0, 16);
      if (Number.isFinite(a.x) && Number.isFinite(a.z) && Math.abs(a.x) < 5000 && Math.abs(a.z) < 5000) { args.x = a.x; args.z = a.z; }
      if (["day", "sunset", "night"].includes(a.v)) args.v = a.v;
      if (GLOBAL_OPS.has(k)) {
        for (const w of this.players()) this.send(w, { id: "srv", c: { k, you: 1, ...args } });
      } else if (TARGET_OPS.has(k)) {
        if (a.t === "all") {
          for (const w of this.players()) if (w !== ws) { const m2 = w.deserializeAttachment(), t2 = m2 && this.track.get(m2.id); if (t2) t2.exempt = Date.now() + 10000; this.send(w, { id: "srv", c: { k, you: 1, ...args } }); }
        } else if (target) {
          const tt = this.track.get(tm.id); if (tt) tt.exempt = Date.now() + 10000;   // launches and teleports from an admin are not cheating
          this.send(target, { id: "srv", c: { k, you: 1, ...args } });
          if (SEEN_BY_ALL.has(k)) for (const w of this.players()) if (w !== target) this.send(w, { id: "srv", c: { k, t: tm.id, ...args } });
        }
      }
    }
  }

  // ---- anti-cheat ----
  flag(ws, me, t, weight, why) {
    t.score = Math.max(0, t.score - (Date.now() - t.scoreAt) / 1000) + weight;   // the score fades by 1 every second
    t.scoreAt = Date.now();
    t.why = why;
    return t.score >= KICK_SCORE;
  }

  async remove(ws, me, why) {
    let n = 1;
    try { n = (await bansCall(this.env, "strike", { ip: me.ip, dev: me.dev })).n; } catch (e) { /* ignore */ }
    const ban = n >= STRIKES_TO_BAN;
    if (ban) await bansCall(this.env, "add", { kind: "ban", ip: me.ip, dev: me.dev, ipid: me.ipid, net: 0, name: me.n, reason: ("Anti-cheat: " + why).slice(0, 60) }).catch(() => {});
    for (const w of this.players()) {
      const m = w.deserializeAttachment();
      if (m && m.admin) this.send(w, { id: "srv", c: { op: "note", text: (ban ? "Anti-cheat banned " : "Anti-cheat removed ") + (me.n || "a player") + " (" + why + ")" } });
    }
    this.send(ws, { id: "srv", c: { op: "kicked" } });
    const tt = this.track.get(me.id); if (tt) tt.gone = true;
    try { ws.close(ban ? 4003 : 4005, ban ? "Banned" : "Removed by anti-cheat"); } catch (e) { /* gone */ }
  }

  // look at one update. Returns false to drop it. May clean up fields in place. Admins are never checked.
  vet(ws, me, s, now) {
    if (me.admin) return { ok: true };
    let t = this.track.get(me.id);
    if (!t) this.track.set(me.id, (t = { score: 0, scoreAt: now, x: 0, y: 0, z: 0, lx: 0, lz: 0, at: 0, m: "", hot: 0, exempt: 0, tok: null, it: 0, tg: 0 }));
    if (t.gone) return { ok: false };
    const bad = (w, why) => ({ ok: false, kick: this.flag(ws, me, t, w, why), why });
    const fin3 = (a, lim) => Array.isArray(a) && a.length === 3 && a.every((n) => Number.isFinite(n) && Math.abs(n) <= lim);
    // shape and range
    if (!MAP_IDS.has(s.m) || !Number.isInteger(s.c) || s.c < 0 || s.c > 199 || !fin3(s.p, 6000) || !fin3(s.l, 400)) return bad(1, "bad data");
    if (Number.isFinite(s.t)) t.tok = s.t;   // the number the game uses to name this player in tags
    const carTop = CAR_TOP[s.c] === undefined ? 300 : CAR_TOP[s.c];
    const cap = (carTop * (s.c === 14 || s.c === 15 ? 1.35 : SPEED_SLACK)) / 3.6 + SPEED_PAD;   // aircraft can dive faster than their level top speed
    const exempt = now < t.exempt;
    // the speed the car says it has
    const vh = Math.hypot(s.l[0], s.l[2]);
    if (!exempt && vh > cap) return bad(5, "speed " + Math.round(vh * 3.6) + " km/h");   // (the game's own "not driving" flag is NOT trusted: a cheat can set it)
    if (!exempt && Math.abs(s.l[1]) > 260) return bad(4, "vertical speed");
    // how far it really moved
    const tag = Array.isArray(s.tg) && s.tg.length === 5;
    // (the map name is not used to reset anything: a cheat could swap it every update to hide its movement)
    if (t.at && !exempt) {
      const dt = (now - t.at) / 1000;
      const d = Math.hypot(s.p[0] - t.x, s.p[1] - t.y, s.p[2] - t.z);
      if (tag && dt < 3 && d > 90 + cap * dt) return bad(4, "teleport during tag");     // teleporting is switched off in tag games
      if (dt >= 1) {
        // over a longer window: one big jump is a legal teleport (map jump, respawn); doing it again and again is speed hacking
        if (d / dt > cap * 1.15 && d > 80) { if (++t.hot >= 2) { t.hot = 0; return bad(8, "moving too fast (" + Math.round((d / dt) * 3.6) + " km/h)"); } } else t.hot = 0;
        t.x = s.p[0]; t.y = s.p[1]; t.z = s.p[2]; t.at = now;
      }
    } else if (!t.at || exempt) { t.x = s.p[0]; t.y = s.p[1]; t.z = s.p[2]; t.at = now; t.hot = 0; }
    t.lx = s.p[0]; t.lz = s.p[2];   // latest position (the other one is only refreshed about once a second)
    // tag game: start time, score, who is "it", and tags
    if (tag) {
      const [g, it, sc] = s.tg;
      // (players' clocks differ, so the start time is not compared with the server's clock; a round lasts 180 s, so a score far above that is fake)
      if (![g, it, sc].every(Number.isFinite) || sc < 0 || sc > 400) { s.tg = null; s.tk = []; return bad(3, "tag data"); }
      t.it = it ? 1 : 0; t.tg = g;
    } else { t.it = 0; t.tg = 0; }
    if (Array.isArray(s.tk) && s.tk.length) {
      const ok = [];
      for (const tok of s.tk) {
        if (!Number.isFinite(tok)) continue;
        // a tag only counts from someone who is "it" in a running game, and who was close to the one they tagged
        let target = null;
        for (const [id, o] of this.track) if (o.tok === tok && id !== me.id) target = o;
        if (!target) { if (t.it || !tag) ok.push(tok); continue; }   // unknown target (the room just woke up): let the game decide
        const near = target.m === s.m && Math.hypot(target.lx - s.p[0], target.lz - s.p[2]) < 60;
        if (t.it && tag && near) ok.push(tok);
        else if (this.flag(ws, me, t, 3, "false tag")) return { ok: false, kick: true, why: "false tags" };
      }
      s.tk = ok.slice(0, 4);
    }
    return { ok: true };
  }

  async webSocketMessage(ws, message) {
    const me = ws.deserializeAttachment();
    if (!me || typeof message !== "string" || message.length > MAX_BYTES) return;

    const now = Date.now();
    let rate = this.rates.get(me.id);
    if (!rate || now - rate.since >= 1000) this.rates.set(me.id, (rate = { since: now, count: 0 }));
    if (++rate.count > MAX_PER_SECOND) {
      if (rate.count > MAX_PER_SECOND * 3) ws.close(4002, "Sending too fast");
      return;
    }

    let data;
    try { data = JSON.parse(message); } catch (e) { return; }
    if (!data || typeof data !== "object") return;
    if (data.a && typeof data.a === "object") { await this.admin(ws, me, data.a); return; }
    if (typeof data.s !== "object" || data.s === null) return;

    // The server picks each player's id, so nobody can pose as someone else.
    const name = typeof data.s.n === "string" ? data.s.n.slice(0, 14) : "";
    if (name !== me.n) { me.n = name; ws.serializeAttachment(me); }
    if (me.muted) data.s.ch = [];
    if (data.s.c >= 200 && !me.admin) data.s.c = 0;   // the admin-only car
    const v = this.vet(ws, me, data.s, now);
    if (!v.ok) { if (v.kick) await this.remove(ws, me, v.why); return; }
    const out = JSON.stringify({ id: me.id, s: data.s });
    for (const other of this.others(ws)) if (other.deserializeAttachment()) this.send(other, out);
  }

  gone(ws) {
    const me = ws.deserializeAttachment();
    if (!me) return;
    this.rates.delete(me.id);
    this.track.delete(me.id);
    this.tell(1);
    const out = JSON.stringify({ id: me.id, bye: 1 });
    for (const other of this.others(ws)) this.send(other, out);
  }

  webSocketClose(ws) {
    this.gone(ws);
    try { ws.close(1000, "Goodbye"); } catch (e) { /* already closed */ }
  }

  webSocketError(ws) {
    this.gone(ws);
  }
}

function env_secret(env) {
  return typeof env.ADMIN_SECRET === "string" && env.ADMIN_SECRET ? env.ADMIN_SECRET : "";
}
