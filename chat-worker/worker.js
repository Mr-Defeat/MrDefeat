/**
 * Czat strona <-> Discord (Cloudflare Worker, darmowy plan).
 *
 * Każda rozmowa to osobny wątek (thread) na Twoim prywatnym kanale Discorda.
 * Odwiedzający pisze na stronie -> bot wrzuca to do wątku.
 * Ty odpisujesz w wątku na Discordzie -> strona pobiera Twoje odpowiedzi.
 * Komenda /zamknij w wątku: zamyka rozmowę, zapisuje ją do pliku HTML na kanale powiadomień,
 * zmienia status karty na "Zamknięty" i chowa (archiwizuje i blokuje) wątek.
 *
 * Zmienne (Settings -> Variables and Secrets w Cloudflare):
 *   DISCORD_BOT_TOKEN   token bota (Secret)
 *   DISCORD_CHANNEL_ID  ID kanału tekstowego na rozmowy (Secret)
 *   SIGNING_SECRET      dowolny długi, losowy tekst (min. 32 znaki) (Secret)
 *   ALLOWED_ORIGIN      https://mr-defeat.github.io
 *   ADMIN_USER_ID       Twoje ID na Discordzie (ping przy nowym czacie, tylko Ty możesz użyć /zamknij)
 *   NOTIFY_CHANNEL_ID   ID osobnego kanału na karty powiadomień i zapisy rozmów (HTML)
 *   DISCORD_PUBLIC_KEY  Public Key aplikacji (Developer Portal -> General Information), potrzebny do /zamknij
 *   AI                  (binding, opcjonalnie) Workers AI: automatyczne tłumaczenie odpowiedzi na język gościa
 *   MC_ADDRESS          (opcjonalnie) adres serwera Minecraft do licznika graczy, np. pixalis.pl
 *   TURNSTILE_SECRET    (opcjonalnie) sekret Cloudflare Turnstile przeciw botom
 *   KV                  (binding, opcjonalnie) przestrzeń Cloudflare KV: tu zapisują się rangi z komendy /ranga (i ich ikony)
 *
 * W wątku:  wiadomość zaczynająca się od //  jest prywatną notatką (strona jej nie pokaże)
 *           komenda /zamknij                zamyka rozmowę (odwiedzający zobaczy, że jest zakończona)
 * Poza wątkiem: komenda /ranga ustawia rangi w grach na stronie (bez zmieniania plików).
 */
const API = "https://discord.com/api/v10";
const MAX_MSG = 1500, MAX_NAME = 40;
const TOPICS = { question: "Pytanie", report: "Zgłoszenie gracza lub błędu", event: "Pomysł na event", collab: "Współpraca", other: "Inne" };
const CLOSED_MARK = "🔒 **Rozmowa zamknięta";
const NOTE_MARK = "📝 "; /* notatka prywatna dodana przyciskiem: gość jej nie widzi */
const AUTO_MARK = "🤖 "; /* automatyczna odpowiedź na słowa kluczowe: gość widzi ją z podpisem „automatyczna" */
const REPLY_MARK = "💬 "; /* odpowiedź wstawiona komendą /odp: gość widzi ją jako Twoją */
const UA = "MrDefeatChat (https://mr-defeat.github.io, 2.0)";

const NOTIFY_DEFAULT = "1573442062135722075"; /* kanał kart powiadomień i zapisów rozmów (można nadpisać zmienną NOTIFY_CHANNEL_ID) */
export default {
  async fetch(request, env0, ctx) {
    const env = Object.assign({}, env0, { NOTIFY_CHANNEL_ID: env0.NOTIFY_CHANNEL_ID || NOTIFY_DEFAULT });
    const url = new URL(request.url);

    /* --- ścieżki bez sprawdzania Origin: Discord (komenda /zamknij) i jednorazowa rejestracja komendy --- */
    if (request.method === "POST" && url.pathname === "/discord") return interaction(request, env, ctx);
    if (request.method === "GET" && url.pathname === "/setup") return setup(url, env);
    if (request.method === "GET" && url.pathname.startsWith("/rank/")) return rankImage(url, env); /* zwykłe <img>, bez Origin */

    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    };
    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_CHANNEL_ID || !env.SIGNING_SECRET || !env.ALLOWED_ORIGIN) return json({ error: "not_configured" }, 500);
    if (origin !== env.ALLOWED_ORIGIN) return json({ error: "forbidden" }, 403);

    try {
      if (request.method === "POST" && url.pathname === "/start") return await start(request, env, json, ctx);
      if (request.method === "POST" && url.pathname === "/send") return await send(request, env, json, ctx);
      if (request.method === "GET" && url.pathname === "/messages") return await messages(url, env, json);
      if (request.method === "POST" && url.pathname === "/rate") return await rate(request, env, json);
      if (request.method === "GET" && url.pathname === "/config") return await config(env, json);
      if (request.method === "GET" && url.pathname === "/status") return await mcStatus(url, env, json);
    } catch (e) {
      return json({ error: "server" }, 502);
    }
    return json({ error: "not_found" }, 404);
  },
};

/* ------------------------------------------------------------------ Discord API */
async function discord(env, method, path, body) {
  const r = await fetch(API + path, {
    method,
    headers: { Authorization: "Bot " + env.DISCORD_BOT_TOKEN, "Content-Type": "application/json", "User-Agent": UA },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) { const e = new Error("discord " + r.status); e.status = r.status; throw e; }
  return r.status === 204 ? null : r.json();
}
/* wysyłanie/edycja wiadomości z plikiem (multipart) */
async function discordFile(env, method, path, payload, filename, content, type) {
  const fd = new FormData();
  fd.append("payload_json", JSON.stringify({ ...payload, attachments: [{ id: 0, filename }] }));
  fd.append("files[0]", new Blob([content], { type: type || "text/html;charset=utf-8" }), filename);
  const r = await fetch(API + path, { method, headers: { Authorization: "Bot " + env.DISCORD_BOT_TOKEN, "User-Agent": UA }, body: fd });
  if (!r.ok) { const e = new Error("discord " + r.status); e.status = r.status; throw e; }
  return r.json();
}

const clean = (s, n) => String(s || "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim().slice(0, n);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const mdSafe = (s) => String(s).replace(/[*~`|>\\]/g, "");

/* ------------------------------------------------------------------ podpisy tokenów gości */
async function sign(env, thread) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("thread:" + thread)));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function authed(env, thread, token) {
  if (!/^\d{5,25}$/.test(thread || "")) return false;
  const good = await sign(env, thread);
  if (!token || token.length !== good.length) return false;
  let d = 0; for (let i = 0; i < good.length; i++) d |= good.charCodeAt(i) ^ token.charCodeAt(i);
  return d === 0;
}

async function turnstileOk(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return true;
  if (!token) return false;
  const fd = new FormData();
  fd.append("secret", env.TURNSTILE_SECRET); fd.append("response", token); if (ip) fd.append("remoteip", ip);
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: fd });
  const j = await r.json();
  return !!j.success;
}

/* ------------------------------------------------------------------ karta powiadomienia */
function card(o) {
  const closed = !!o.closedAt;
  return {
    title: "💬 Nowy czat: " + o.topic,
    color: closed ? 0x6b7280 : 0xe5484d,
    description:
      `🧵 **${mdSafe(o.name)}** · ${o.lang}${o.country ? " · " + o.country : ""}\n` +
      `**Temat:** ${o.topic}\n` +
      `**Status:** ${closed ? "⚫ Zamknięty" : "🔴 Otwarty"}\n` +
      `**Zgłoszono:** <t:${o.openedAt}:R>\n` +
      (closed ? `**Zamknięto:** <t:${o.closedAt}:R>\n` : "") +
      `[Otwórz rozmowę](https://discord.com/channels/${o.guild}/${o.thread})`,
  };
}

async function notifyOpen(env, o) {
  if (!env.NOTIFY_CHANNEL_ID || !/^\d+$/.test(env.NOTIFY_CHANNEL_ID)) return;
  try {
    const admin = env.ADMIN_USER_ID && /^\d+$/.test(env.ADMIN_USER_ID) ? env.ADMIN_USER_ID : null;
    await discord(env, "POST", `/channels/${env.NOTIFY_CHANNEL_ID}/messages`, {
      content: admin ? `<@${admin}>` : undefined,
      embeds: [card(o)],
      allowed_mentions: { users: admin ? [admin] : [], parse: [] },
    });
  } catch (e) { /* błąd powiadomienia nigdy nie psuje czatu */ }
}

/* ------------------------------------------------------------------ endpointy strony */
async function start(request, env, json, ctx) {
  const b = await request.json().catch(() => ({}));
  const name = clean(b.name, MAX_NAME) || "Gość";
  const text = clean(b.message, MAX_MSG);
  if (text.length < 2) return json({ error: "empty" }, 400);
  if (!(await turnstileOk(env, b.turnstile, request.headers.get("CF-Connecting-IP")))) return json({ error: "captcha" }, 403);

  const topic = TOPICS[b.topic] || TOPICS.other;
  const stamp = new Date().toISOString().slice(5, 16).replace("T", " ");
  const tname = ("Czat · " + topic + " · " + name.replace(/[^\p{L}\p{N} _.-]/gu, "") + " · " + stamp).slice(0, 100);
  /* wątek PRYWATNY: Discord nie pokazuje wtedy w kanale wpisu „... started a thread" ani podglądu wątku */
  let thread;
  try {
    thread = await discord(env, "POST", `/channels/${env.DISCORD_CHANNEL_ID}/threads`, { name: tname, auto_archive_duration: 1440, type: 12, invitable: false });
    if (env.ADMIN_USER_ID && /^\d+$/.test(env.ADMIN_USER_ID)) await discord(env, "PUT", `/channels/${thread.id}/thread-members/${env.ADMIN_USER_ID}`).catch(() => {});
  } catch (e) {
    /* brak uprawnienia „Create Private Threads": zwykły wątek, a wpis „started a thread" usuwamy */
    thread = await discord(env, "POST", `/channels/${env.DISCORD_CHANNEL_ID}/threads`, { name: tname, auto_archive_duration: 1440, type: 11 });
    try {
      const recent = await discord(env, "GET", `/channels/${env.DISCORD_CHANNEL_ID}/messages?limit=10`);
      for (const m of recent) if (m.type === 18 && m.message_reference && m.message_reference.channel_id === thread.id) await discord(env, "DELETE", `/channels/${env.DISCORD_CHANNEL_ID}/messages/${m.id}`).catch(() => {});
    } catch (e2) { /* sprzątanie nie jest krytyczne */ }
  }
  const openedAt = Math.floor(Date.now() / 1000), langTag = ["pl", "en", "ja"].includes(b.lang) ? b.lang.toUpperCase() : "?", country = (request.cf && request.cf.country) || "";
  const admin = env.ADMIN_USER_ID && /^\d+$/.test(env.ADMIN_USER_ID) ? env.ADMIN_USER_ID : null;
  await discord(env, "POST", `/channels/${thread.id}/messages`, {
    content: admin ? `<@${admin}>` : undefined,
    embeds: [{
      title: "💬 Nowy czat: " + topic, color: 0x5cc3e8,
      description: "Pisz w tym wątku, a odpowiedź pojawi się na stronie u gościa.",
      fields: [
        { name: "Gość", value: mdSafe(name), inline: true },
        { name: "Temat", value: topic, inline: true },
        { name: "Język / kraj", value: langTag + (country ? " · " + country : ""), inline: true },
        { name: "Otwarto", value: `<t:${openedAt}:R>`, inline: true },
      ],
      footer: { text: "Notatka tylko dla Ciebie: przycisk 📝 albo wiadomość zaczynająca się od //" },
    }],
    components: await threadComponents(env),
    allowed_mentions: { users: admin ? [admin] : [] },
  });
  const first = await discord(env, "POST", `/channels/${thread.id}/messages`, { content: `**${name}:** ${text}`, allowed_mentions: { parse: [] } });
  const fbLang = ["pl", "en", "ja"].includes(b.lang) ? b.lang : "pl";
  if (ctx) ctx.waitUntil(autoReply(env, thread.id, text, fbLang)); else await autoReply(env, thread.id, text, fbLang);
  await notifyOpen(env, {
    topic, name, thread: thread.id, guild: thread.guild_id || "@me",
    lang: langTag, country, openedAt,
  });
  return json({ thread: thread.id, token: await sign(env, thread.id), after: first.id });
}

async function send(request, env, json, ctx) {
  const b = await request.json().catch(() => ({}));
  if (!(await authed(env, b.thread, b.token))) return json({ error: "auth" }, 401);
  const text = clean(b.message, MAX_MSG), name = clean(b.name, MAX_NAME) || "Gość";
  if (text.length < 1) return json({ error: "empty" }, 400);
  try {
    const m = await discord(env, "POST", `/channels/${b.thread}/messages`, { content: `**${name}:** ${text}`, allowed_mentions: { parse: [] } });
    if (ctx) ctx.waitUntil(autoReply(env, b.thread, text, ["pl", "en", "ja"].includes(b.lang) ? b.lang : "pl"));
    return json({ id: m.id });
  } catch (e) {
    if (e.status === 403 || e.status === 400) return json({ error: "closed" }, 409); /* wątek zamknięty i zablokowany */
    throw e;
  }
}

async function messages(url, env, json) {
  const thread = url.searchParams.get("thread"), token = url.searchParams.get("token"), after = url.searchParams.get("after");
  if (!(await authed(env, thread, token))) return json({ error: "auth" }, 401);
  const q = "?limit=50" + (/^\d+$/.test(after || "") ? "&after=" + after : "");
  const list = await discord(env, "GET", `/channels/${thread}/messages${q}`);
  const withHistory = url.searchParams.get("history") === "1";
  const out = []; let closed = false, last = after || "0";
  for (const m of list.slice().reverse()) {
    if (BigInt(m.id) > BigInt(last)) last = m.id;
    if (m.author && m.author.bot) {
      if ((m.content || "").startsWith(CLOSED_MARK)) { closed = true; continue; }
      if ((m.content || "").startsWith(AUTO_MARK)) { out.push({ id: m.id, text: m.content.slice(AUTO_MARK.length).slice(0, 2000), ts: Date.parse(m.timestamp), auto: true }); continue; }
      if ((m.content || "").startsWith(REPLY_MARK)) { out.push({ id: m.id, text: m.content.slice(REPLY_MARK.length).slice(0, 2000), ts: Date.parse(m.timestamp) }); continue; }
      const mm = withHistory && /^\*\*[^\n]{1,60}?:\*\* ([\s\S]*)$/.exec(m.content || "");
      if (mm) out.push({ id: m.id, text: mm[1].slice(0, 2000), ts: Date.parse(m.timestamp), mine: true });
      continue;
    }
    const c = (m.content || "").trim();
    if (!c || c.startsWith("//")) continue;
    if (c.toLowerCase() === "!close") { closed = true; continue; }
    out.push({ id: m.id, text: c.slice(0, 2000), ts: Date.parse(m.timestamp) });
  }
  return json({ messages: out, last, closed });
}

/* ------------------------------------------------------------------ komenda /zamknij (Discord Interactions) */
const hexBytes = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
async function verifyDiscord(request, body, env) {
  const sig = request.headers.get("X-Signature-Ed25519"), ts = request.headers.get("X-Signature-Timestamp");
  if (!sig || !ts || !env.DISCORD_PUBLIC_KEY) return false;
  const data = new TextEncoder().encode(ts + body), raw = hexBytes(env.DISCORD_PUBLIC_KEY), s = hexBytes(sig);
  for (const alg of [{ name: "Ed25519" }, { name: "NODE-ED25519", namedCurve: "NODE-ED25519" }]) {
    try {
      const key = await crypto.subtle.importKey("raw", raw, alg, false, ["verify"]);
      return await crypto.subtle.verify(alg.name, key, s, data);
    } catch (e) { /* próbujemy następną nazwę algorytmu */ }
  }
  return false;
}

/* przyciski i lista gotowych odpowiedzi pod nagłówkiem wątku */
async function threadComponents(env) {
  const rows = [{ type: 1, components: [
    { type: 2, style: 4, label: "Zamknij rozmowę", emoji: { name: "🔒" }, custom_id: "close" },
    { type: 2, style: 2, label: "Notatka", emoji: { name: "📝" }, custom_id: "note" },
  ] }];
  try {
    const names = Object.keys(await loadReplies(env)).slice(0, 25);
    if (names.length) rows.push({ type: 1, components: [{ type: 3, custom_id: "odp_sel", placeholder: "💬 Wstaw gotową odpowiedź…", options: names.map((n) => ({ label: n.slice(0, 100), value: n.slice(0, 100) })) }] });
  } catch (e) { /* bez listy odpowiedzi też działa */ }
  return rows;
}

async function interaction(request, env, ctx) {
  const body = await request.text();
  if (!(await verifyDiscord(request, body, env))) return new Response("bad signature", { status: 401 });
  const i = JSON.parse(body);
  const reply = (content, flags) => new Response(JSON.stringify({ type: 4, data: { content, flags: flags === undefined ? 64 : flags } }), { headers: { "Content-Type": "application/json" } });
  if (i.type === 1) return new Response(JSON.stringify({ type: 1 }), { headers: { "Content-Type": "application/json" } });
  const who = (i.member && i.member.user) || i.user || {};
  const isAdmin = !env.ADMIN_USER_ID || who.id === env.ADMIN_USER_ID;
  if (i.type === 4 && i.data && (i.data.name === "odp" || i.data.name === "odp-usun")) { /* podpowiedzi (autocomplete) */
    const typed = (((i.data.options || []).find((o) => o.focused) || {}).value || "").toString().toLowerCase();
    const list = isAdmin ? Object.keys(await loadReplies(env)).filter((n) => n.toLowerCase().includes(typed)).slice(0, 25) : [];
    return new Response(JSON.stringify({ type: 8, data: { choices: list.map((n) => ({ name: n.slice(0, 100), value: n.slice(0, 100) })) } }), { headers: { "Content-Type": "application/json" } });
  }
  if (i.type === 3 || i.type === 5) { /* przyciski, lista i okienka (modale) w wątku */
    if (!isAdmin) return reply("Tylko administrator może używać tych przycisków.");
    const ch1 = i.channel || {};
    if (ch1.parent_id !== env.DISCORD_CHANNEL_ID) return reply("To działa tylko w wątku rozmowy ze strony.");
    const J = (o) => new Response(JSON.stringify(o), { headers: { "Content-Type": "application/json" } });
    const field = () => { const r = (((i.data.components || [])[0] || {}).components || [])[0]; return ((r && r.value) || "").trim(); };
    const patchOriginal = (msg) => fetch(`${API}/webhooks/${i.application_id}/${i.token}/messages/@original`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: msg }) }).catch(() => {});
    if (i.type === 3 && i.data.custom_id === "close") {
      return J({ type: 9, data: { custom_id: "close_modal", title: "Zamknij rozmowę", components: [{ type: 1, components: [{ type: 4, custom_id: "reason", label: "Powód (opcjonalnie, widzisz go tylko Ty)", style: 2, required: false, max_length: 500, placeholder: "np. pytanie rozwiązane, spam, brak odpowiedzi gościa" }] }] } });
    }
    if (i.type === 3 && i.data.custom_id === "note") {
      return J({ type: 9, data: { custom_id: "note_modal", title: "Notatka prywatna", components: [{ type: 1, components: [{ type: 4, custom_id: "text", label: "Treść (gość jej nie zobaczy)", style: 2, required: true, max_length: 1500 }] }] } });
    }
    if (i.type === 3 && i.data.custom_id === "odp_sel") {
      const t = (await loadReplies(env))[(i.data.values || [])[0]];
      if (!t) return reply("Nie ma takiej odpowiedzi. Dodasz ją przez /odp-zapisz.");
      ctx.waitUntil((async () => { /* odświeżamy listę, żeby wybór nie został „zaznaczony" */
        try { await discord(env, "PATCH", `/channels/${ch1.id}/messages/${i.message.id}`, { components: await threadComponents(env) }); } catch (e) {}
      })());
      return reply(REPLY_MARK + t, 0);
    }
    if (i.type === 5 && i.data.custom_id === "note_modal") {
      const t = field(); if (!t) return reply("Pusta notatka.");
      return reply(NOTE_MARK + "**Notatka** (tylko dla Ciebie): " + t.slice(0, 1500), 0);
    }
    if (i.type === 5 && i.data.custom_id === "close_modal") {
      const reason = field();
      ctx.waitUntil((async () => {
        let msg;
        try { await closeChat(env, ch1.id, who.global_name || who.username || "administrator", reason); msg = "✅ Rozmowa zamknięta. Zapis HTML trafił na kanał powiadomień, a wątek został schowany."; }
        catch (e) { msg = "⚠️ Nie udało się w pełni zamknąć rozmowy (" + (e && e.message) + "). Sprawdź uprawnienia bota (Manage Threads, Attach Files)."; }
        await patchOriginal(msg);
      })());
      return J({ type: 5, data: { flags: 64 } });
    }
    return reply("Nieznany przycisk.");
  }
  if (i.type !== 2 || !i.data || !["zamknij", "ranga", "odp", "odp-zapisz", "odp-usun"].includes(i.data.name)) return reply("Nieznana komenda.");
  if (!isAdmin) return reply("Tylko administrator może używać tej komendy.");
  if (i.data.name === "odp-zapisz" || i.data.name === "odp-usun" || i.data.name === "odp") {
    const o = {}; for (const x of i.data.options || []) o[x.name] = x.value;
    const all = await loadReplies(env);
    if (i.data.name === "odp") {
      const ch0 = i.channel || {};
      if (ch0.parent_id !== env.DISCORD_CHANNEL_ID) return reply("Użyj tej komendy wewnątrz wątku rozmowy ze strony.");
      const t = all[o.nazwa];
      if (!t) return reply("Nie ma takiej odpowiedzi. Dodasz ją przez /odp-zapisz.");
      return reply(REPLY_MARK + t, 0);
    }
    if (!env.KV) return reply("⚠️ Brakuje przestrzeni KV (instrukcja, Część 5).");
    const name = String(o.nazwa || "").trim().slice(0, 100);
    if (!name) return reply("Podaj nazwę.");
    if (i.data.name === "odp-usun") {
      if (!(name in all)) return reply("Nie ma takiej odpowiedzi.");
      delete all[name]; await env.KV.put("replies", JSON.stringify(all));
      try { const kw = await loadKeywords(env); if (kw[name]) { delete kw[name]; await env.KV.put("kw", JSON.stringify(kw)); } const rl = (await env.KV.get("rl", "json")) || {}; if (rl[name]) { delete rl[name]; await env.KV.put("rl", JSON.stringify(rl)); } } catch (e) {}
      return reply("🗑️ Usunięto: **" + name + "**");
    }
    const text = String(o.tekst || "").trim().slice(0, 1500);
    if (!text) return reply("Podaj treść.");
    if (!(name in all) && Object.keys(all).length >= 25) return reply("Limit to 25 gotowych odpowiedzi. Usuń którąś przez /odp-usun.");
    all[name] = text; await env.KV.put("replies", JSON.stringify(all));
    const kw = await loadKeywords(env), words = String(o.slowa || "").split(",").map((w) => w.trim().toLowerCase()).filter((w) => w.length >= 2).slice(0, 15);
    if (words.length) kw[name] = words; else if (o.slowa !== undefined) delete kw[name];
    await env.KV.put("kw", JSON.stringify(kw));
    const rl = (await env.KV.get("rl", "json")) || {}, tr = {};
    if (o.tekst_en) tr.en = String(o.tekst_en).trim().slice(0, 1500);
    if (o.tekst_ja) tr.ja = String(o.tekst_ja).trim().slice(0, 1500);
    if (Object.keys(tr).length) rl[name] = tr; else delete rl[name];
    await env.KV.put("rl", JSON.stringify(rl));
    return reply("✅ Zapisano gotową odpowiedź **" + name + "**." + (kw[name] ? "\n🤖 Odpowie **automatycznie**, gdy gość napisze: " + kw[name].map((w) => "`" + w + "`").join(", ") + "." : " Użyj jej w wątku przez /odp (albo dodaj `slowa`, żeby odpowiadała sama)."));
  }
  if (i.data.name === "ranga") {
    ctx.waitUntil((async () => {
      let msg;
      try { msg = await setRank(env, i.data); } catch (e) { msg = "⚠️ Nie udało się zapisać rangi (" + (e && e.message) + ")."; }
      await fetch(`${API}/webhooks/${i.application_id}/${i.token}/messages/@original`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: msg }),
      }).catch(() => {});
    })());
    return new Response(JSON.stringify({ type: 5, data: { flags: 64 } }), { headers: { "Content-Type": "application/json" } });
  }
  const ch = i.channel || {};
  if (ch.parent_id !== env.DISCORD_CHANNEL_ID) return reply("Użyj tej komendy wewnątrz wątku rozmowy ze strony.");
  /* odpowiadamy od razu, a pracę robimy w tle (Discord daje tylko 3 sekundy) */
  ctx.waitUntil((async () => {
    let msg;
    try { await closeChat(env, ch.id, who.global_name || who.username || "administrator", String((((i.data.options || []).find((o) => o.name === "powod")) || {}).value || "").trim()); msg = "✅ Rozmowa zamknięta. Zapis HTML trafił na kanał powiadomień, a wątek został schowany."; }
    catch (e) { msg = "⚠️ Nie udało się w pełni zamknąć rozmowy (" + (e && e.message) + "). Sprawdź uprawnienia bota (Manage Threads, Attach Files)."; }
    await fetch(`${API}/webhooks/${i.application_id}/${i.token}/messages/@original`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: msg }),
    }).catch(() => {});
  })());
  return new Response(JSON.stringify({ type: 5, data: { flags: 64 } }), { headers: { "Content-Type": "application/json" } });
}

async function fetchAll(env, thread) {
  let all = [], before = "";
  for (let p = 0; p < 6; p++) {
    const part = await discord(env, "GET", `/channels/${thread}/messages?limit=100${before ? "&before=" + before : ""}`);
    all = all.concat(part);
    if (part.length < 100) break;
    before = part[part.length - 1].id;
  }
  return all.reverse();
}

function transcript(info, msgs) {
  const rows = [];
  let visitor = info.name || "Gość";
  for (const m of msgs) {
    const when = new Date(m.timestamp).toLocaleString("pl-PL", { timeZone: "Europe/Warsaw" });
    const c = (m.content || "").trim();
    if (m.author && m.author.bot) {
      if (c.startsWith(AUTO_MARK)) { rows.push({ cls: "a", who: "Bot (odpowiedź automatyczna)", text: c.slice(AUTO_MARK.length), when }); continue; }
      if (c.startsWith(REPLY_MARK)) { rows.push({ cls: "a", who: "MrDefeat_ (gotowa odpowiedź)", text: c.slice(REPLY_MARK.length), when }); continue; }
      if (c.startsWith(NOTE_MARK)) { rows.push({ cls: "n", who: "MrDefeat_ (notatka prywatna)", text: c.slice(NOTE_MARK.length).replace(/^\*\*Notatka\*\* \(tylko dla Ciebie\): /, ""), when }); continue; }
      if (CLOSED_MARK && c.startsWith(CLOSED_MARK)) { const rm = /\n> Powód: ([\s\S]*)$/.exec(c); if (rm) rows.push({ cls: "n", who: "Zamknięcie rozmowy (powód, tylko dla Ciebie)", text: rm[1], when }); continue; }
      const mm = /^\*\*([^\n]{1,60}?):\*\* ([\s\S]*)$/.exec(c);
      if (mm) { visitor = mm[1]; rows.push({ cls: "v", who: mm[1], text: mm[2], when }); }
      continue;
    }
    const files = (m.attachments || []).map((a) => "[załącznik: " + a.filename + "]").join(" ");
    const text = (c + " " + files).trim();
    if (!text) continue;
    const who = (m.author && (m.author.global_name || m.author.username)) || "MrDefeat_";
    if (c.startsWith("//")) rows.push({ cls: "n", who: who + " (notatka prywatna)", text: c.replace(/^\/\/\s?/, ""), when });
    else rows.push({ cls: "a", who, text, when });
  }
  if (info.reason) rows.push({ cls: "n", who: "Zamknięcie rozmowy (powód, tylko dla Ciebie)", text: info.reason, when: new Date().toLocaleString("pl-PL", { timeZone: "Europe/Warsaw" }) });
  const body = rows.map((r) => `<div class="m ${r.cls}"><div class="h"><b>${esc(r.who)}</b><span>${esc(r.when)}</span></div><div class="t">${esc(r.text)}</div></div>`).join("\n");
  return `<!doctype html><html lang="pl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Rozmowa: ${esc(visitor)}</title>
<style>body{margin:0;background:#c9ecfa;font:16px/1.5 system-ui,Segoe UI,Arial,sans-serif;color:#12352f}main{max-width:720px;margin:0 auto;padding:24px 16px 48px}
h1{margin:0 0 4px;font-size:1.4rem}.meta{color:#3d6b5f;margin:0 0 20px}.m{margin:10px 0;padding:8px 12px;border:3px solid #1c5a49;background:#fff;max-width:85%}
.m.v{margin-left:auto;background:#98d9a8}.m.n{background:#fff4c2;border-style:dashed;max-width:100%}.h{display:flex;justify-content:space-between;gap:12px;font-size:.8rem;color:#3d6b5f}
.t{white-space:pre-wrap;overflow-wrap:anywhere}footer{margin-top:24px;color:#3d6b5f;font-size:.85rem}</style></head><body><main>
<h1>Rozmowa ze strony: ${esc(info.topic)}</h1><p class="meta">Gość: <b>${esc(visitor)}</b> · Wątek: ${esc(info.threadName)} · Wiadomości: ${rows.length} · Zamknięto: ${esc(new Date().toLocaleString("pl-PL", { timeZone: "Europe/Warsaw" }))}</p>
${body}
<footer>Zapis wygenerowany automatycznie przy zamknięciu rozmowy. Notatki prywatne (żółte) widzisz tylko Ty.</footer></main></body></html>`;
}

async function closeChat(env, threadId, closer, reason) {
  reason = String(reason || "").trim().slice(0, 500);
  const th = await discord(env, "GET", `/channels/${threadId}`);
  const parts = (th.name || "").split(" · ");
  const info = { topic: parts[1] || "Inne", name: parts[2] || "Gość", threadName: th.name || "", reason };
  const msgs = await fetchAll(env, threadId);
  const html = transcript(info, msgs);
  const file = "rozmowa-" + (info.name || "gosc").replace(/[^\p{L}\p{N}_-]/gu, "") + "-" + new Date().toISOString().slice(0, 10) + ".html";

  /* 1. gość widzi, że rozmowa jest zamknięta */
  await discord(env, "POST", `/channels/${threadId}/messages`, { content: `${CLOSED_MARK} przez ${mdSafe(closer)}.** Możesz zacząć nową rozmowę na stronie.` + (reason ? `\n> Powód: ${reason.replace(/\n+/g, " ")}` : ""), allowed_mentions: { parse: [] } });
  /* nagłówek wątku traci przyciski, bo rozmowa jest zamknięta */
  try { const hd = msgs.find((m) => m.author && m.author.bot && (m.embeds || []).some((e) => (e.title || "").startsWith("💬 Nowy czat"))); if (hd) await discord(env, "PATCH", `/channels/${threadId}/messages/${hd.id}`, { components: [] }); } catch (e) {}

  /* 2. karta na kanale powiadomień: status "Zamknięty" + plik HTML z całą rozmową */
  const now = Math.floor(Date.now() / 1000);
  let done = false;
  if (env.NOTIFY_CHANNEL_ID && /^\d+$/.test(env.NOTIFY_CHANNEL_ID)) {
    const recent = await discord(env, "GET", `/channels/${env.NOTIFY_CHANNEL_ID}/messages?limit=100`);
    const cardMsg = recent.find((m) => (m.embeds || []).some((e) => (e.description || "").includes("/" + threadId + ")")));
    if (cardMsg) {
      const e = cardMsg.embeds[0];
      const desc = (e.description || "").replace("🔴 Otwarty", "⚫ Zamknięty").replace(/\n\[Otwórz rozmowę\]/, () => `\n**Zamknięto:** <t:${now}:R>\n` + (reason ? `**Powód:** ${mdSafe(reason)}\n` : "") + `[Otwórz rozmowę]`);
      await discordFile(env, "PATCH", `/channels/${env.NOTIFY_CHANNEL_ID}/messages/${cardMsg.id}`, { embeds: [{ title: e.title, color: 0x6b7280, description: desc }] }, file, html);
      done = true;
    } else {
      await discordFile(env, "POST", `/channels/${env.NOTIFY_CHANNEL_ID}/messages`, { embeds: [{ title: "💬 Czat zamknięty: " + info.topic, color: 0x6b7280, description: `🧵 **${mdSafe(info.name)}**\n**Status:** ⚫ Zamknięty\n**Zamknięto:** <t:${now}:R>` }] }, file, html);
      done = true;
    }
  }
  if (!done) await discordFile(env, "POST", `/channels/${threadId}/messages`, { content: "📎 Zapis rozmowy:" }, file, html);

  /* 3. chowamy wątek: archiwizacja + blokada (znika z listy) */
  await discord(env, "PATCH", `/channels/${threadId}`, { archived: true, locked: true });
}

/* ------------------------------------------------------------------ jednorazowa rejestracja komendy /zamknij */
async function setup(url, env) {
  const out = (obj, status = 200) => new Response(JSON.stringify(obj, null, 2), { status, headers: { "Content-Type": "application/json" } });
  if (!env.ADMIN_USER_ID || url.searchParams.get("id") !== env.ADMIN_USER_ID) return out({ error: "dodaj ?id=TWOJE_ID_DISCORD na końcu adresu" }, 403);
  try {
    const app = await discord(env, "GET", "/oauth2/applications/@me");
    const ch = await discord(env, "GET", `/channels/${env.DISCORD_CHANNEL_ID}`);
    await discord(env, "PUT", `/applications/${app.id}/guilds/${ch.guild_id}/commands`, [
      { name: "zamknij", description: "Zamknij ten czat, zapisz rozmowę do pliku HTML i schowaj wątek", type: 1, options: [{ type: 3, name: "powod", description: "Powód zamknięcia (widzisz go tylko Ty)", required: false }] },
      {
        name: "ranga", description: "Ustaw rangę w Rocket League widoczną na stronie", type: 1,
        options: [
          { type: 3, name: "tryb", description: "Którego trybu dotyczy ranga", required: true, choices: [{ name: "Solo", value: "solo" }, { name: "Duo", value: "duo" }] },
          { type: 3, name: "ranga", description: "Ranga", required: true, choices: RANK_CHOICES },
          { type: 4, name: "dywizja", description: "Dywizja 1-4 (pomiń dla Supersonic Legend)", required: false, choices: [1, 2, 3, 4].map((n) => ({ name: String(n), value: n })) },
          { type: 11, name: "obrazek", description: "(opcjonalnie) ikona tej rangi z gry; wystarczy wgrać raz dla każdej rangi", required: false },
        ],
      },
      { name: "odp", description: "Wstaw w tym wątku gotową odpowiedź", type: 1, options: [{ type: 3, name: "nazwa", description: "Którą odpowiedź wstawić", required: true, autocomplete: true }] },
      { name: "odp-zapisz", description: "Zapisz (lub nadpisz) gotową odpowiedź", type: 1, options: [
        { type: 3, name: "nazwa", description: "Krótka nazwa, np. Zgłoszenie gracza", required: true, max_length: 100 },
        { type: 3, name: "tekst", description: "Treść, którą zobaczy gość", required: true, max_length: 1500 },
        { type: 3, name: "tekst_en", description: "(opcjonalnie) ta sama odpowiedź po angielsku, dla gości piszących po angielsku", required: false, max_length: 1500 },
        { type: 3, name: "tekst_ja", description: "(opcjonalnie) ta sama odpowiedź po japońsku", required: false, max_length: 1500 },
        { type: 3, name: "slowa", description: "(opcjonalnie) słowa kluczowe po przecinku: gdy gość je napisze, bot odpowie sam. Np. ip, adres", required: false, max_length: 200 } ] },
      { name: "odp-usun", description: "Usuń gotową odpowiedź", type: 1, options: [{ type: 3, name: "nazwa", description: "Którą usunąć", required: true, autocomplete: true }] },
    ]);
    return out({ ok: true, info: "Komendy /zamknij, /ranga, /odp, /odp-zapisz i /odp-usun zarejestrowane na Twoim serwerze. Za chwilę będą dostępne w Discordzie." });
  } catch (e) {
    return out({ ok: false, error: String(e && e.message) }, 500);
  }
}


/* ------------------------------------------------------------------ rangi w grach (komenda /ranga + KV) */
const TIER_NAMES = [["bronze", "Bronze"], ["silver", "Silver"], ["gold", "Gold"], ["platinum", "Platinum"], ["diamond", "Diamond"], ["champion", "Champion"], ["gc", "Grand Champion"]];
const ROMAN = ["I", "II", "III"];
const RANK_CHOICES = [].concat(...TIER_NAMES.map(([k, n]) => [1, 2, 3].map((d) => ({ name: n + " " + ROMAN[d - 1], value: k + d }))), [{ name: "Supersonic Legend", value: "ssl" }]);
const RANK_KEYS = new Set(RANK_CHOICES.map((c) => c.value));
const DEFAULT_RANKS = { solo: { rank: "gold2", div: 1 }, duo: { rank: "gold2", div: 2 } };

async function loadRanks(env) {
  if (!env.KV) return { ranks: DEFAULT_RANKS, imgs: {} };
  const [r, imgs] = await Promise.all([env.KV.get("ranks", "json"), env.KV.get("imgs", "json")]);
  return { ranks: { ...DEFAULT_RANKS, ...(r || {}) }, imgs: imgs || {} };
}

async function setRank(env, data) {
  if (!env.KV) return "⚠️ Brakuje przestrzeni KV. Dodaj binding `KV` w Cloudflare (instrukcja, Część 5).";
  const opt = {}; for (const o of data.options || []) opt[o.name] = o.value;
  if (!["solo", "duo"].includes(opt.tryb) || !RANK_KEYS.has(opt.ranga)) return "Niepoprawna ranga lub tryb.";
  const cur = await loadRanks(env);
  const div = opt.ranga === "ssl" ? 0 : Math.min(4, Math.max(1, Number(opt.dywizja) || 1));
  const ranks = { ...cur.ranks, [opt.tryb]: { rank: opt.ranga, div } };
  await env.KV.put("ranks", JSON.stringify(ranks));
  let note = "";
  const att = opt.obrazek && data.resolved && data.resolved.attachments && data.resolved.attachments[opt.obrazek];
  if (att) {
    if (!/^image\/(png|webp|jpeg|gif)$/.test(att.content_type || "") || (att.size || 0) > 2 * 1024 * 1024) note = "\n⚠️ Obrazek pominięty (potrzebny PNG/WebP/JPG do 2 MB).";
    else {
      const r = await fetch(att.url);
      if (!r.ok) note = "\n⚠️ Nie udało się pobrać obrazka.";
      else {
        await env.KV.put("img:" + opt.ranga, await r.arrayBuffer(), { metadata: { type: att.content_type } });
        const imgs = { ...cur.imgs, [opt.ranga]: Date.now() };
        await env.KV.put("imgs", JSON.stringify(imgs));
        note = "\n🖼️ Ikona rangi zapisana.";
      }
    }
  } else if (opt.ranga !== "ssl" && !cur.imgs[opt.ranga]) note = "\nℹ️ Dla tej rangi nie ma jeszcze ikony. Użyj opcji `obrazek`, aby ją wgrać (raz).";
  const name = (RANK_CHOICES.find((c) => c.value === opt.ranga) || {}).name || opt.ranga;
  return `✅ ${opt.tryb === "solo" ? "Solo" : "Duo"}: **${name}**${div ? ", dywizja " + div : ""}. Strona odświeży to w ciągu ok. minuty.${note}`;
}

async function config(env, json) {
  const c = await loadRanks(env);
  const res = json(c);
  res.headers.set("Cache-Control", "public, max-age=60");
  return res;
}

async function rankImage(url, env) {
  const key = url.pathname.slice(6).replace(/\.(png|webp|jpe?g|gif)$/i, "");
  if (!env.KV || !RANK_KEYS.has(key)) return new Response("not found", { status: 404 });
  const { value, metadata } = await env.KV.getWithMetadata("img:" + key, "arrayBuffer");
  if (!value) return new Response("not found", { status: 404 });
  return new Response(value, { headers: { "Content-Type": (metadata && metadata.type) || "image/png", "Cache-Control": "public, max-age=86400", "Access-Control-Allow-Origin": "*" } });
}

/* ------------------------------------------------------------------ licznik graczy Minecraft */
async function mcStatus(url, env, json) {
  const host = (env.MC_ADDRESS || url.searchParams.get("host") || "").toLowerCase();
  if (!/^[a-z0-9]([a-z0-9.-]{1,60})[a-z0-9](:\d{2,5})?$/.test(host)) return json({ error: "bad_host" }, 400);
  const cache = caches.default, key = new Request("https://mc.cache/" + host);
  let hit = await cache.match(key);
  if (!hit) {
    let body = { online: false };
    try {
      const r = await fetch("https://api.mcstatus.io/v2/status/java/" + encodeURIComponent(host), { headers: { "User-Agent": UA } });
      const j = await r.json();
      body = { online: !!j.online, players: j.players && typeof j.players.online === "number" ? j.players.online : null, max: j.players && typeof j.players.max === "number" ? j.players.max : null };
    } catch (e) { return json({ error: "upstream" }, 502); }
    hit = new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=60" } });
    await cache.put(key, hit.clone());
  }
  return json(await hit.json());
}

/* ------------------------------------------------------------------ ocena rozmowy przez gościa */
async function rate(request, env, json) {
  const b = await request.json().catch(() => ({}));
  if (!(await authed(env, b.thread, b.token))) return json({ error: "auth" }, 401);
  const up = b.value === "up";
  if (!up && b.value !== "down") return json({ error: "bad" }, 400);
  if (env.NOTIFY_CHANNEL_ID && /^\d+$/.test(env.NOTIFY_CHANNEL_ID)) {
    try {
      const recent = await discord(env, "GET", `/channels/${env.NOTIFY_CHANNEL_ID}/messages?limit=100`);
      const cardMsg = recent.find((m) => (m.embeds || []).some((e) => (e.description || "").includes("/" + b.thread + ")")));
      if (cardMsg) {
        const e = cardMsg.embeds[0];
        const line = `**Ocena gościa:** ${up ? "👍 Pomocna rozmowa" : "👎 Nie pomogło"}\n`;
        let desc = (e.description || "").replace(/\*\*Ocena gościa:\*\*[^\n]*\n/, "");
        desc = desc.replace(/\n\[Otwórz rozmowę\]/, `\n${line}[Otwórz rozmowę]`);
        await discord(env, "PATCH", `/channels/${env.NOTIFY_CHANNEL_ID}/messages/${cardMsg.id}`, { embeds: [{ title: e.title, color: e.color, description: desc }] });
      }
    } catch (e) { /* ocena nigdy nie psuje czatu */ }
  }
  if (env.KV) {
    try { const st = (await env.KV.get("rating", "json")) || { up: 0, down: 0 }; st[up ? "up" : "down"]++; await env.KV.put("rating", JSON.stringify(st)); } catch (e) {}
  }
  return json({ ok: true });
}

/* ------------------------------------------------------------------ gotowe odpowiedzi (/odp) */
const DEFAULT_REPLIES = {
  "Dzięki za wiadomość": "Cześć! Dzięki za wiadomość, zaraz się tym zajmę.",
  "Zgłoszenie gracza": "Dziękuję za zgłoszenie. Napisz proszę nick gracza, co zrobił, kiedy i na jakim trybie. Jeśli masz screen, wklej link.",
};
async function loadReplies(env) {
  if (!env.KV) return DEFAULT_REPLIES;
  return (await env.KV.get("replies", "json")) || DEFAULT_REPLIES;
}

/* ------------------------------------------------------------------ automatyczne odpowiedzi na słowa kluczowe */
async function loadKeywords(env) { return env.KV ? (await env.KV.get("kw", "json")) || {} : {}; }
const fold = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ł/g, "l");

async function autoReply(env, thread, text, fbLang) {
  try {
    if (!env.KV) return;
    const kw = await loadKeywords(env), names = Object.keys(kw);
    if (!names.length) return;
    const hay = " " + fold(text) + " ";
    const hit = names.find((n) => (kw[n] || []).some((w) => hay.includes(fold(w))));
    if (!hit) return;
    const base = (await loadReplies(env))[hit]; if (!base) return;
    const t = await inLanguage(env, hit, base, detectLang(text) || fbLang || "pl");
    const recent = await discord(env, "GET", `/channels/${thread}/messages?limit=50`);
    if (recent.some((m) => !(m.author && m.author.bot) && (m.content || "").trim() && !(m.content || "").startsWith("//"))) return; /* Ty już piszesz w tej rozmowie */
    if (recent.some((m) => m.author && m.author.bot && (m.content || "").startsWith(AUTO_MARK) && [base, t].includes(m.content.slice(AUTO_MARK.length)))) return; /* tę odpowiedź gość już dostał */
    await discord(env, "POST", `/channels/${thread}/messages`, { content: AUTO_MARK + t, allowed_mentions: { parse: [] } });
  } catch (e) { /* automat nigdy nie psuje czatu */ }
}

/* ------------------------------------------------------------------ język gościa */
function detectLang(text) {
  const t = String(text || "");
  if (/[\u3040-\u30ff\u3400-\u9fff]/.test(t)) return "ja";
  const f = " " + fold(t).replace(/[^a-z0-9 ]/g, " ") + " ";
  if (/[ąćęłńóśźż]/i.test(t)) return "pl";
  const pl = [" jak ", " jest ", " czy ", " sie ", " nie ", " tak ", " dzieki ", " prosze ", " czesc ", " witam ", " gdzie ", " kiedy ", " mam ", " bardzo ", " na ", " jaki ", " jaka ", " co ", " moge ", " chce ", " mozna ", " dla ", " ale ", " ten "];
  const en = [" the ", " is ", " what ", " how ", " can ", " do ", " you ", " i ", " hi ", " hello ", " my ", " with ", " are ", " please ", " thanks ", " where ", " when ", " to ", " for ", " this "];
  const sc = (a) => a.filter((w) => f.includes(w)).length, p = sc(pl), e = sc(en);
  if (p > e) return "pl";
  if (e > p) return "en";
  return "";
}
const LANG_NAME = { en: "english", ja: "japanese", pl: "polish" };
async function inLanguage(env, name, base, lang) {
  if (lang === "pl") return base;
  try {
    const rl = env.KV ? (await env.KV.get("rl", "json")) || {} : {};
    if (rl[name] && rl[name][lang]) return rl[name][lang]; /* Twoje własne tłumaczenie */
    if (!env.AI || !LANG_NAME[lang]) return base;
    let h = 0; for (const c of base) h = (h * 31 + c.charCodeAt(0)) | 0;
    const ck = "tr:" + lang + ":" + h + ":" + name.slice(0, 40);
    const cached = env.KV ? await env.KV.get(ck) : null; if (cached) return cached;
    const r = await env.AI.run("@cf/meta/m2m100-1.2b", { text: base, source_lang: "polish", target_lang: LANG_NAME[lang] });
    const out = r && r.translated_text ? String(r.translated_text).trim().slice(0, 1800) : "";
    if (!out) return base;
    if (env.KV) await env.KV.put(ck, out);
    return out;
  } catch (e) { return base; }
}
