import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import pg from "pg";

const {
  DISCORD_TOKEN,
  DISCORD_CLIENT_ID,
  DISCORD_CLIENT_SECRET,
  DATABASE_URL,
  PORT = "3000",
} = process.env;
const BASE = (process.env.DASHBOARD_URL ?? "").replace(/\/+$/, "");
const OWNERS = new Set(
  (process.env.OWNER_USER_IDS ?? "1439638560897630353").split(",").map((x) => x.trim()).filter(Boolean),
);
const GIVEAWAY_GUILDS = new Set(
  (process.env.GIVEAWAY_GUILD_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
);

for (const [k, v] of Object.entries({
  DISCORD_TOKEN, DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, DATABASE_URL, DASHBOARD_URL: BASE,
})) {
  if (!v) { console.error(`Missing environment variable: ${k}`); process.exit(1); }
}

const API = "https://discord.com/api/v10";
const REDIRECT = `${BASE}/api/callback`;
const COOKIE = "hissabeth_session";
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const MANAGE = 0x8n | 0x20n; // Administrator | Manage Server

const pool = new pg.Pool({ connectionString: DATABASE_URL });
await pool.query(`CREATE TABLE IF NOT EXISTS giveaway_settings (
  guild_id text PRIMARY KEY,
  log_channel_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
)`);
await pool.query(`CREATE TABLE IF NOT EXISTS bot_config (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`);
const getConfig = async (key) =>
  (await pool.query("SELECT value FROM bot_config WHERE key = $1", [key])).rows[0]?.value;
const setConfig = (key, value) =>
  pool.query(
    `INSERT INTO bot_config (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = $2::jsonb, updated_at = now()`,
    [key, JSON.stringify(value)],
  );

const sessions = new Map();
const states = new Map();

// ---- Discord helpers ----
async function botApi(p) {
  // Retries when Discord rate-limits us (429) instead of silently returning nothing.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const r = await fetch(API + p, { headers: { Authorization: `Bot ${DISCORD_TOKEN}` } });
    if (r.status === 429) {
      const j = await r.json().catch(() => ({}));
      await new Promise((ok) => setTimeout(ok, Math.min((Number(j.retry_after) || 1) * 1000, 4000)));
      continue;
    }
    return r.ok ? r.json() : null;
  }
  return null;
}
async function botRequest(method, p, body) {
  const headers = { Authorization: `Bot ${DISCORD_TOKEN}` };
  if (typeof body === "string") headers["Content-Type"] = "application/json";
  // Never hang forever: 15s timeout, and one retry when Discord rate-limits us.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const r = await fetch(API + p, { method, headers, body, signal: AbortSignal.timeout(15_000) });
    const json = await r.json().catch(() => null);
    if (r.status === 429 && attempt === 0) {
      await new Promise((ok) => setTimeout(ok, Math.min((Number(json?.retry_after) || 1) * 1000, 4000)));
      continue;
    }
    return { ok: r.ok, status: r.status, json };
  }
}
async function userApi(p, token) {
  const r = await fetch(API + p, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`${p} -> ${r.status}`);
  return r.json();
}

let botGuildCache = { at: 0, ids: new Set(), list: [] };
async function botGuildIds() {
  if (Date.now() - botGuildCache.at < 60_000) return botGuildCache.ids;
  const ids = new Set();
  const list = [];
  let after = "0";
  for (let i = 0; i < 10; i++) {
    const page = await botApi(`/users/@me/guilds?limit=200&after=${after}`);
    if (!page?.length) break;
    page.forEach((g) => { ids.add(g.id); list.push({ id: g.id, name: g.name, icon: g.icon }); });
    after = page[page.length - 1].id;
    if (page.length < 200) break;
  }
  botGuildCache = { at: Date.now(), ids, list };
  return ids;
}

const botGuildList = async () => (await botGuildIds(), botGuildCache.list);

async function textChannels(guildId) {
  const all = (await botApi(`/guilds/${guildId}/channels`)) ?? [];
  return all
    .filter((c) => c.type === 0 || c.type === 5)
    .sort((a, b) => a.position - b.position)
    .map((c) => ({ id: c.id, name: c.name }));
}

// ---- session helpers ----
function cookie(req) {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return decodeURIComponent(v.join("="));
  }
}
function setCookie(res, value, ms) {
  res.append("Set-Cookie",
    `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ms / 1000)}${BASE.startsWith("https://") ? "; Secure" : ""}`);
}
function session(req, res) {
  const id = cookie(req);
  const s = id && sessions.get(id);
  if (!s || s.expires < Date.now()) {
    if (id) sessions.delete(id);
    res.status(401).json({ error: "Not logged in" });
    return null;
  }
  return s;
}
async function guildAccess(req, res) {
  const s = session(req, res);
  if (!s) return null;
  const id = req.params.guildId;
  if (!s.guilds.some((g) => g.id === id)) {
    res.status(403).json({ error: "You cannot manage this server" });
    return null;
  }
  if (!(await botGuildIds()).has(id)) {
    res.status(404).json({ error: "The bot is not in this server" });
    return null;
  }
  return id;
}

// ---- app ----
const app = express();
app.use(express.json({ limit: "35mb" }));

app.get("/api/login", (_req, res) => {
  const state = randomBytes(16).toString("hex");
  states.set(state, Date.now() + 10 * 60 * 1000);
  res.redirect("https://discord.com/oauth2/authorize?" + new URLSearchParams({
    client_id: DISCORD_CLIENT_ID, redirect_uri: REDIRECT, response_type: "code",
    scope: "identify guilds", state, prompt: "none",
  }));
});

app.get("/api/callback", async (req, res) => {
  const { code, state } = req.query;
  const exp = states.get(String(state));
  states.delete(String(state));
  if (!code || !exp || exp < Date.now()) return res.redirect("/?error=login");
  try {
    const t = await fetch(`${API}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: DISCORD_CLIENT_ID, client_secret: DISCORD_CLIENT_SECRET,
        grant_type: "authorization_code", code: String(code), redirect_uri: REDIRECT,
      }),
    });
    if (!t.ok) throw new Error("token");
    const { access_token } = await t.json();
    const user = await userApi("/users/@me", access_token);
    const guilds = await userApi("/users/@me/guilds", access_token);
    const sid = randomBytes(32).toString("hex");
    sessions.set(sid, {
      userId: user.id, username: user.username, avatar: user.avatar,
      guilds: guilds
        .filter((g) => g.owner || (BigInt(g.permissions) & MANAGE) !== 0n)
        .map((g) => ({ id: g.id, name: g.name, icon: g.icon })),
      expires: Date.now() + SESSION_MS,
    });
    setCookie(res, sid, SESSION_MS);
    res.redirect("/");
  } catch {
    res.redirect("/?error=login");
  }
});

app.post("/api/logout", (req, res) => {
  const id = cookie(req);
  if (id) sessions.delete(id);
  setCookie(res, "", 0);
  res.json({ ok: true });
});

app.get("/api/me", async (req, res) => {
  const s = session(req, res);
  if (!s) return;
  const inBot = await botGuildIds();
  res.json({
    user: {
      id: s.userId, username: s.username,
      avatar: s.avatar ? `https://cdn.discordapp.com/avatars/${s.userId}/${s.avatar}.png?size=64` : null,
    },
    guilds: s.guilds.map((g) => ({
      id: g.id, name: g.name,
      icon: g.icon ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.${g.icon.startsWith("a_") ? "gif" : "png"}?size=128` : null,
      botIn: inBot.has(g.id),
    })),
    isOwner: OWNERS.has(s.userId),
    inviteUrl: `https://discord.com/oauth2/authorize?client_id=${DISCORD_CLIENT_ID}&scope=bot%20applications.commands&permissions=8`,
  });
});

const guildDataCache = new Map();
app.get("/api/guilds/:guildId", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const [info, channels, emojis, rolesRaw, row] = await Promise.all([
    botApi(`/guilds/${id}?with_counts=true`),
    textChannels(id),
    botApi(`/guilds/${id}/emojis`),
    botApi(`/guilds/${id}/roles`),
    pool.query("SELECT log_channel_id FROM giveaway_settings WHERE guild_id = $1", [id]),
  ]);
  const last = guildDataCache.get(id) ?? {};
  const roles = rolesRaw
    ? rolesRaw.filter((r) => r.id !== id && !r.managed).sort((a, b) => b.position - a.position).map((r) => ({ id: r.id, name: r.name }))
    : last.roles ?? [];
  const emojiList = emojis
    ? emojis.filter((e) => e.available !== false).map((e) => ({ id: e.id, name: e.name, animated: !!e.animated }))
    : last.emojis ?? [];
  const chanList = channels?.length ? channels : last.channels ?? [];
  guildDataCache.set(id, { roles, emojis: emojiList, channels: chanList });
  res.json({
    id, name: info?.name ?? last.name ?? id,
    memberCount: info?.approximate_member_count ?? 0,
    giveawayEnabled: GIVEAWAY_GUILDS.has(id),
    giveawayLogChannelId: row.rows[0]?.log_channel_id ?? null,
    channels: chanList,
    roles,
    emojis: emojiList,
    rolesLoaded: Boolean(rolesRaw) || roles.length > 0,
  });
});

app.put("/api/guilds/:guildId/giveaway-log", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  if (!req.is("application/json")) return res.status(415).json({ error: "JSON only" });
  const channelId = req.body?.channelId ? String(req.body.channelId) : null;
  if (channelId && !(await textChannels(id)).some((c) => c.id === channelId)) {
    return res.status(400).json({ error: "Pick a text channel from this server" });
  }
  await pool.query(
    `INSERT INTO giveaway_settings (guild_id, log_channel_id) VALUES ($1, $2)
     ON CONFLICT (guild_id) DO UPDATE SET log_channel_id = $2, updated_at = now()`,
    [id, channelId],
  );
  res.json({ ok: true, persisted: true, giveawayLogChannelId: channelId });
});

// ---- observe + chat as the bot ----
async function channelAccess(req, res) {
  const id = await guildAccess(req, res);
  if (!id) return null;
  const channelId = req.params.channelId;
  if (!(await textChannels(id)).some((c) => c.id === channelId)) {
    res.status(404).json({ error: "Channel not found" });
    return null;
  }
  return channelId;
}

app.get("/api/guilds/:guildId/channels/:channelId/messages", async (req, res) => {
  const channelId = await channelAccess(req, res);
  if (!channelId) return;
  const after = String(req.query.after ?? "").replace(/\D/g, "");
  const r = await botRequest("GET", `/channels/${channelId}/messages?limit=50${after ? `&after=${after}` : ""}`);
  if (!r.ok) return res.status(403).json({ error: "The bot cannot read this channel" });
  const img = (o) => o?.url ?? o?.proxy_url ?? null;
  const user = (u) => ({
    id: u.id, bot: !!u.bot, username: u.global_name || u.username,
    avatar: u.avatar ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=64` : `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(u.id) >> 22n) % 6n)}.png`,
  });
  // After a full load the list is oldest-first; Discord returns newest-first.
  const list = after ? r.json.sort((x, y) => (BigInt(x.id) < BigInt(y.id) ? -1 : 1)) : r.json.reverse();
  res.json(list.map((m) => ({
    id: m.id, content: m.content, timestamp: m.timestamp, type: m.type,
    embeds: (m.embeds ?? []).map((e) => ({
      type: e.type, url: e.url ?? null, title: e.title ?? null, description: e.description ?? null,
      color: e.color != null ? `#${e.color.toString(16).padStart(6, "0")}` : null,
      author: e.author ? { name: e.author.name, icon: img({ url: e.author.icon_url, proxy_url: e.author.proxy_icon_url }) } : null,
      footer: e.footer?.text ?? null, provider: e.provider?.name ?? null,
      image: img(e.image), thumbnail: img(e.thumbnail), video: e.video?.url ?? null,
      fields: (e.fields ?? []).map((f) => ({ name: f.name, value: f.value, inline: !!f.inline })),
    })),
    stickers: (m.sticker_items ?? []).map((x) => ({ id: x.id, name: x.name, format: x.format_type })),
    mentions: Object.fromEntries((m.mentions ?? []).map((u) => [u.id, u.global_name || u.username])),
    reply: m.referenced_message
      ? { author: m.referenced_message.author?.global_name || m.referenced_message.author?.username || "unknown", content: m.referenced_message.content ?? "" }
      : null,
    reactions: (m.reactions ?? []).map((x) => ({
      emoji: { id: x.emoji.id, name: x.emoji.name, animated: !!x.emoji.animated },
      count: x.count, me: !!x.me,
    })),
    poll: m.poll ? { question: m.poll.question?.text ?? "", answers: (m.poll.answers ?? []).map((a) => a.poll_media?.text ?? ""), expiry: m.poll.expiry } : null,
    author: user(m.author),
    attachments: (m.attachments ?? []).map((a) => ({ url: a.url, name: a.filename, type: a.content_type ?? "", width: a.width ?? null, height: a.height ?? null })),
  })));
});

app.post("/api/guilds/:guildId/channels/:channelId/messages", async (req, res) => {
  const channelId = await channelAccess(req, res);
  if (!channelId) return;
  const content = String(req.body?.content ?? "").slice(0, 2000);
  const files = Array.isArray(req.body?.files) ? req.body.files.slice(0, 10) : [];
  const stickerIds = (Array.isArray(req.body?.stickerIds) ? req.body.stickerIds : []).map(String).filter((x) => /^\d{15,22}$/.test(x)).slice(0, 3);
  if (!content.trim() && !files.length && !req.body?.payload && !stickerIds.length) return res.status(400).json({ error: "Empty message" });

  // @everyone / @here are never allowed.
  let payload = { content, allowed_mentions: { parse: ["users", "roles"] } };
  if (req.body?.payload && typeof req.body.payload === "object") {
    try {
      payload = { ...sanitizePayload(req.body.payload), allowed_mentions: { parse: ["users", "roles"] } };
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  }
  if (stickerIds.length) payload.sticker_ids = stickerIds;
  const replyTo = String(req.body?.replyTo ?? "");
  if (/^\d{15,22}$/.test(replyTo)) {
    payload.message_reference = { message_id: replyTo, fail_if_not_exists: false };
  }
  let body;
  if (files.length) {
    body = new FormData();
    body.append("payload_json", JSON.stringify(payload));
    files.forEach((f, i) =>
      body.append(
        `files[${i}]`,
        new Blob([Buffer.from(String(f.data ?? ""), "base64")], { type: String(f.type || "application/octet-stream") }),
        String(f.name || `file${i}`).replace(/[^\w.\-]/g, "_"),
      ));
  } else body = JSON.stringify(payload);

  const r = await botRequest("POST", `/channels/${channelId}/messages`, body);
  if (!r.ok) return res.status(400).json({ error: r.json?.message ?? "Discord rejected the message" });
  res.json({ ok: true });
});

// ---- moderation rules per server ----
const MOD_RULES = [
  ["scam", "Scam / Phishing", 40320], ["nazi_symbol", "Nazi Imagery / Hitler", 20160],
  ["nazi_text", "Nazi Related Text", 10080], ["adult_18", "18+ Content", 720],
  ["gore", "Graphic Violence", 720], ["suggestive_16", "16+ Suggestive Content", 240],
  ["sensitive_text", "Sensitive Text", 180], ["femboy", "Sensitive Content", 60],
  ["expression", "Sensitive Emoji / Sticker / GIF", 60],
  ["roblox_exploit", "Roblox Hack / Exploit Software", 30], ["blacklist", "Blacklisted Image", 20],
];

app.get("/api/guilds/:guildId/moderation", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const saved = (await getConfig(`mod:${id}`))?.rules ?? {};
  res.json({
    rules: MOD_RULES.map(([name, label, def]) => ({
      name, defaultMinutes: def,
      defaultLabel: label,
      label: saved[name]?.label || label,
      enabled: saved[name]?.enabled !== false,
      minutes: saved[name]?.minutes ?? def,
    })),
  });
});

app.put("/api/guilds/:guildId/moderation", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const input = req.body?.rules ?? {};
  const rules = {};
  for (const [name, label, def] of MOD_RULES) {
    const r = input[name];
    if (!r) continue;
    const minutes = Math.min(Math.max(Math.floor(Number(r.minutes) || def), 1), 40320);
    const custom = String(r.label ?? "").trim().slice(0, 60);
    rules[name] = { enabled: r.enabled !== false, minutes, label: custom === label ? "" : custom };
  }
  await setConfig(`mod:${id}`, { rules });
  res.json({ ok: true });
});

// ---- servers allowed to use /giveaway (owner only) ----
function ownerOnly(req, res) {
  const s = session(req, res);
  if (!s) return null;
  if (!OWNERS.has(s.userId)) {
    res.status(403).json({ error: "Only the bot owner can change this" });
    return null;
  }
  return s;
}

app.get("/api/giveaway-guilds", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  const stored = await getConfig("giveaway_guilds");
  const enabled = new Set(Array.isArray(stored) ? stored : [...GIVEAWAY_GUILDS]);
  res.json({ guilds: (await botGuildList()).map((g) => ({ ...g, enabled: enabled.has(g.id) })) });
});

app.put("/api/giveaway-guilds", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  const known = new Set((await botGuildList()).map((g) => g.id));
  const ids = (Array.isArray(req.body?.guildIds) ? req.body.guildIds : []).map(String).filter((i) => known.has(i));
  await setConfig("giveaway_guilds", ids);
  res.json({ ok: true, guildIds: ids });
});

// ---- editable "Content Removed" notice (Components V2 container) ----
const NOTICE_DEFAULT = {
  title: "Content Removed",
  description: "**Violation:** {rule}\n**Member:** {usermention}\n**Channel:** {channel}\n**Timeout:** {Timeout}",
  buttonLabel: "View Evidence",
};
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

const publicImage = (img) =>
  !img?.mode ? { mode: null }
  : img.mode === "default" ? { mode: "default" }
  : img.mode === "avatar" ? { mode: "avatar" }
  : img.mode === "url" ? { mode: "url", url: img.url }
  : { mode: "file", name: img.name, type: img.type, hasFile: !!img.data,
      preview: img.data ? `data:${img.type};base64,${img.data}` : null };

function cleanImage(input, old, label) {
  if (!input?.mode) return null;
  if (input.mode === "default") return { mode: "default" };
  if (input.mode === "url") {
    const url = String(input.url ?? "").trim();
    if (!/^https:\/\/\S+$/i.test(url)) throw new Error(`${label}: link must start with https://`);
    return { mode: "url", url: url.slice(0, 1000) };
  }
  if (input.mode === "file") {
    let type = old?.type, data = old?.data;
    if (input.data) {
      if (!IMAGE_TYPES.includes(input.type)) throw new Error(`${label}: use PNG, JPG, GIF or WEBP`);
      type = input.type;
      data = String(input.data);
    }
    if (!data || !type) throw new Error(`${label}: choose an image file`);
    if (data.length > 2_800_000) throw new Error(`${label}: image is over 2MB`);
    const name = String(input.name || old?.name || "image").replace(/[^\w.\-]/g, "_").slice(0, 80);
    return { mode: "file", name, type, data };
  }
  return null;
}

app.get("/api/guilds/:guildId/notice", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const t = (await getConfig(`modtpl:${id}`)) ?? {};
  res.json({
    defaults: NOTICE_DEFAULT,
    template: {
      title: t.title ?? NOTICE_DEFAULT.title,
      description: t.description ?? NOTICE_DEFAULT.description,
      accent: t.accent ?? "",
      buttonLabel: t.buttonLabel ?? NOTICE_DEFAULT.buttonLabel,
      buttonEmoji: t.buttonEmoji ?? "",
      banner: publicImage(t.banner),
      thumbnail: publicImage(t.thumbnail),
    },
  });
});

app.put("/api/guilds/:guildId/notice", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const key = `modtpl:${id}`;
  try {
    if (req.body?.reset) {
      await setConfig(key, {});
      return res.json({ ok: true });
    }
    const b = req.body ?? {};
    const old = (await getConfig(key)) ?? {};
    const text = (v, max) => String(v ?? "").slice(0, max);
    await setConfig(key, {
      title: text(b.title, 100),
      description: text(b.description, 1500),
      accent: /^#[0-9a-f]{6}$/i.test(b.accent ?? "") ? b.accent : "",
      buttonLabel: text(b.buttonLabel, 80),
      buttonEmoji: text(b.buttonEmoji, 80).trim(),
      banner: cleanImage(b.banner, old.banner, "Banner"),
      thumbnail: cleanImage(b.thumbnail, old.thumbnail, "Thumbnail"),
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---- reactions (add / remove the bot's own reaction) ----
function emojiPath(raw) {
  const e = String(raw ?? "").trim();
  if (/^\w{2,32}:\d{15,22}$/.test(e)) return encodeURIComponent(e); // custom emoji: name:id
  if (e && e.length <= 16 && !/[\/\\?#%]/.test(e)) return encodeURIComponent(e); // unicode emoji
  return null;
}

for (const [method, verb] of [["PUT", "put"], ["DELETE", "delete"]]) {
  app[verb]("/api/guilds/:guildId/channels/:channelId/messages/:messageId/reactions", async (req, res) => {
    const channelId = await channelAccess(req, res);
    if (!channelId) return;
    const messageId = req.params.messageId;
    const emoji = emojiPath(req.body?.emoji);
    if (!/^\d{15,22}$/.test(messageId) || !emoji) return res.status(400).json({ error: "Bad message or emoji" });
    const r = await botRequest(method, `/channels/${channelId}/messages/${messageId}/reactions/${emoji}/@me`);
    if (!r.ok) return res.status(400).json({ error: r.json?.message ?? "Discord rejected the reaction" });
    res.json({ ok: true });
  });
}

// ---- welcome / goodbye cards and join roles ----
const PLACEMENTS = ["inside", "above", "below"];
const CARD_DEFAULTS = {
  welcome: { outside: "Welcome {usermention}!", description: "Hey {usermention}, you are member **#{membercount}**. Enjoy your stay!", caption: "MEMBER #{membercount}", accent: "#b9a8ff" },
  goodbye: { outside: "Goodbye **{username}**.", description: "**{username}** has left the server. We are now {membercount} members.", caption: "MEMBER #{membercount}", accent: "#9fb7ff" },
};

// ---- block layout (Discohook / Sapphire style builder) ----
// Block types: text, image, section (text + thumbnail), separator, buttons (link buttons), container (color + children).
const BLOCK_TYPES = ["text", "image", "section", "separator", "buttons", "container"];
const MAX_TOP = 20, MAX_COMPONENTS = 40, MAX_TEXT = 3800, MAX_FILES = 4;

function legacyToLayout(kind, t) {
  const d = CARD_DEFAULTS[kind];
  // Nothing saved yet: text outside the container (above) plus a container with banner and description.
  if (!t || !Object.keys(t).length) {
    return [
      { type: "text", content: d.outside },
      { type: "container", accent: "", noColor: false, children: [
        { type: "image", id: "banner", source: { mode: "default" }, nameplate: true, caption: "" },
        { type: "text", content: d.description },
      ] },
    ];
  }
  const banner = t.banner === undefined ? { mode: "default" } : t.banner;
  const hasBanner = !!banner?.mode;
  const desc = t.description ?? d.description;
  const place = PLACEMENTS.includes(t.descriptionPlacement) ? t.descriptionPlacement : "inside";
  const text = !hasBanner && t.avatar !== false
    ? { type: "section", id: "legacythumb", content: desc, thumb: { mode: "avatar" } }
    : { type: "text", content: desc };
  const children = [];
  if (hasBanner) children.push({ type: "image", id: "banner", source: banner, nameplate: t.nameplate !== false, caption: t.caption ?? "" });
  if (place === "inside") children.push(text);
  const out = [];
  if (place === "above") out.push(text);
  if (children.length) out.push({ type: "container", accent: t.accent ?? "", noColor: t.noColor === true, children });
  if (place === "below") out.push(text);
  return out;
}

function publicBlock(b) {
  const o = { type: b.type };
  if (b.id) o.id = b.id;
  if (b.type === "text") o.content = b.content ?? "";
  else if (b.type === "image") Object.assign(o, { source: publicImage(b.source), nameplate: b.nameplate !== false, caption: b.caption ?? "" });
  else if (b.type === "section") Object.assign(o, { content: b.content ?? "", thumb: publicImage(b.thumb) });
  else if (b.type === "separator") Object.assign(o, { divider: b.divider !== false, spacing: b.spacing === "large" ? "large" : "small" });
  else if (b.type === "buttons") o.buttons = (b.buttons ?? []).map((x) => ({ label: x.label ?? "", url: x.url ?? "", emoji: x.emoji ?? "" }));
  else if (b.type === "container") Object.assign(o, { accent: b.accent ?? "", noColor: b.noColor === true, children: (b.children ?? []).map(publicBlock) });
  return o;
}

function flattenBlocks(list, out = []) {
  for (const b of Array.isArray(list) ? list : []) {
    out.push(b);
    if (b?.type === "container") flattenBlocks(b.children, out);
  }
  return out;
}

function cleanLayout(input, oldLayout) {
  if (!Array.isArray(input)) throw new Error("Invalid layout");
  if (input.length > MAX_TOP) throw new Error(`Too many blocks (max ${MAX_TOP})`);
  const olds = new Map(flattenBlocks(oldLayout).filter((b) => b?.id).map((b) => [b.id, b]));
  let components = 0, chars = 0, files = 0, bytes = 0;

  const id = (b) => (/^[\w-]{1,24}$/.test(String(b.id ?? "")) ? String(b.id) : Math.random().toString(36).slice(2, 10));
  const hex = (v) => (/^#[0-9a-f]{6}$/i.test(v ?? "") ? v : "");
  const img = (src, old, label, allowAvatar) => {
    if (allowAvatar && src?.mode === "avatar") return { mode: "avatar" };
    const r = cleanImage(src, old, label);
    if (!r) throw new Error(`${label}: choose an image`);
    if (r.mode === "file") { files++; bytes += r.data.length; }
    return r;
  };
  const text = (v) => { const t = String(v ?? "").slice(0, 1500); chars += t.length; return t; };

  const clean = (b, nested) => {
    if (!b || !BLOCK_TYPES.includes(b.type)) throw new Error("Unknown block type");
    if (b.type === "container" && nested) throw new Error("A container cannot be inside another container");
    const old = olds.get(String(b.id ?? ""));
    const o = { type: b.type };
    if (b.type === "text") { components += 1; o.content = text(b.content); }
    else if (b.type === "image") {
      components += 2; o.id = id(b);
      o.source = img(b.source, old?.source, "Image");
      o.nameplate = b.nameplate !== false;
      o.caption = String(b.caption ?? "").slice(0, 60);
    } else if (b.type === "section") {
      components += 3; o.id = id(b); o.content = text(b.content);
      o.thumb = img(b.thumb, old?.thumb, "Thumbnail", true);
    } else if (b.type === "separator") {
      components += 1; o.divider = b.divider !== false; o.spacing = b.spacing === "large" ? "large" : "small";
    } else if (b.type === "buttons") {
      const list = (Array.isArray(b.buttons) ? b.buttons : []).slice(0, 5);
      components += 1 + list.length;
      o.buttons = list.map((x) => {
        const url = String(x?.url ?? "").trim();
        if (url && !/^https:\/\/\S+$/i.test(url)) throw new Error("Button links must start with https://");
        const label = String(x?.label ?? "").slice(0, 80); chars += label.length;
        return { label, url: url.slice(0, 500), emoji: String(x?.emoji ?? "").trim().slice(0, 60) };
      });
    } else if (b.type === "container") {
      components += 1;
      o.accent = hex(b.accent); o.noColor = b.noColor === true;
      const kids = Array.isArray(b.children) ? b.children : [];
      if (kids.length > MAX_TOP) throw new Error(`Too many blocks in a container (max ${MAX_TOP})`);
      o.children = kids.map((k) => clean(k, true));
    }
    return o;
  };

  const out = input.map((b) => clean(b, false));
  if (components > MAX_COMPONENTS) throw new Error(`Too many components (${components}/${MAX_COMPONENTS}). Remove some blocks.`);
  if (chars > MAX_TEXT) throw new Error(`Too much text (${chars}/${MAX_TEXT} characters in total)`);
  if (files > MAX_FILES) throw new Error(`Too many uploaded images (max ${MAX_FILES}). Use image links instead.`);
  if (bytes > 8_000_000) throw new Error("Uploaded images are too large in total");
  return out;
}

app.get("/api/guilds/:guildId/cards/:kind", async (req, res) => {
  const id = await guildAccess(req, res);
  const kind = req.params.kind;
  if (!id) return;
  if (!CARD_DEFAULTS[kind]) return res.status(404).json({ error: "Unknown card" });
  const t = (await getConfig(`${kind}:${id}`)) ?? {};
  const layout = Array.isArray(t.layout) ? t.layout : legacyToLayout(kind, t);
  res.json({
    defaults: CARD_DEFAULTS[kind],
    defaultLayout: legacyToLayout(kind, {}).map(publicBlock),
    template: {
      enabled: !!t.enabled, channelId: t.channelId ?? null,
      layout: layout.map(publicBlock),
    },
  });
});

app.put("/api/guilds/:guildId/cards/:kind", async (req, res) => {
  const id = await guildAccess(req, res);
  const kind = req.params.kind;
  if (!id) return;
  if (!CARD_DEFAULTS[kind]) return res.status(404).json({ error: "Unknown card" });
  try {
    const b = req.body ?? {};
    const old = (await getConfig(`${kind}:${id}`)) ?? {};
    const channelId = b.channelId ? String(b.channelId) : null;
    if (channelId && !(await textChannels(id)).some((c) => c.id === channelId)) {
      throw new Error("Pick a text channel from this server");
    }
    if (b.enabled && !channelId) throw new Error("Pick a channel first");
    const oldLayout = Array.isArray(old.layout) ? old.layout : legacyToLayout(kind, old);
    await setConfig(`${kind}:${id}`, {
      enabled: !!b.enabled, channelId,
      layout: cleanLayout(b.layout, oldLayout),
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get("/api/guilds/:guildId/autorole", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const t = (await getConfig(`autorole:${id}`)) ?? {};
  res.json({ memberRoleIds: t.memberRoleIds ?? [], botRoleIds: t.botRoleIds ?? [] });
});

app.put("/api/guilds/:guildId/autorole", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const rolesRaw = await botApi(`/guilds/${id}/roles`);
  if (!rolesRaw) return res.status(502).json({ error: "Couldn't load roles from Discord right now. Nothing was changed, please try again." });
  const roles = rolesRaw.filter((r) => r.id !== id && !r.managed);
  const valid = new Set(roles.map((r) => r.id));
  const pick = (list) => (Array.isArray(list) ? list : []).map(String).filter((r) => valid.has(r)).slice(0, 20);
  await setConfig(`autorole:${id}`, { memberRoleIds: pick(req.body?.memberRoleIds), botRoleIds: pick(req.body?.botRoleIds) });
  res.json({ ok: true });
});

// ---- servers the bot is in (owner) ----
app.get("/api/bot/servers", async (req, res) => {
  const s = session(req, res);
  if (!s) return;
  if (!OWNERS.has(s.userId)) return res.status(403).json({ error: "Owner only" });
  const out = [];
  let after = "";
  for (let i = 0; i < 10; i += 1) {
    const page = await botApi(`/users/@me/guilds?with_counts=true&limit=200${after}`);
    if (!page?.length) break;
    out.push(...page);
    if (page.length < 200) break;
    after = `&after=${page[page.length - 1].id}`;
  }
  res.json({
    total: out.length,
    servers: out.map((g) => ({
      id: g.id, name: g.name, members: g.approximate_member_count ?? 0, online: g.approximate_presence_count ?? 0,
      icon: g.icon ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.${g.icon.startsWith("a_") ? "gif" : "png"}?size=128` : null,
    })).sort((a, b) => b.members - a.members),
  });
});

// ---- message templates / backups (JSON the bot can read from bot_config "templates:<guildId>") ----
app.get("/api/guilds/:guildId/templates", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  res.json({ templates: (await getConfig(`templates:${id}`)) ?? [] });
});
app.put("/api/guilds/:guildId/templates", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const list = Array.isArray(req.body?.templates) ? req.body.templates.slice(0, 200) : null;
  if (!list) return res.status(400).json({ error: "templates must be an array" });
  const clean = list.map((t) => ({
    id: String(t.id ?? randomBytes(6).toString("hex")).slice(0, 40),
    name: String(t.name ?? "Untitled").slice(0, 80),
    data: t.data && typeof t.data === "object" ? t.data : {},
    updatedAt: new Date().toISOString(),
  }));
  await setConfig(`templates:${id}`, clean);
  res.json({ ok: true, templates: clean });
});

// ---- giveaway appearance (emoji, banners, labels, givelog container) ----
const GA_EMOJI = /^(<a?:\w{2,32}:\d{15,22}>|[^\s<>\w]{1,16})$/u;
app.get("/api/giveaway-ui", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  res.json({ ui: (await getConfig("giveaway_ui")) ?? {} });
});
app.put("/api/giveaway-ui", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  const b = req.body?.ui ?? {};
  const str = (v, n) => String(v ?? "").trim().slice(0, n);
  const url = (v, label) => {
    const u = str(v, 1000);
    if (u && !/^https:\/\/\S+$/i.test(u)) throw new Error(`${label}: link must start with https://`);
    return u;
  };
  try {
    const emojis = {};
    for (const k of ["box", "winner", "happy", "time", "entries", "no", "how"]) {
      const v = str(b.emojis?.[k], 80);
      if (v && !GA_EMOJI.test(v)) throw new Error(`Emoji "${k}" is invalid (use <:name:id> or a normal emoji)`);
      emojis[k] = v;
    }
    const l = b.labels ?? {};
    const accent = str(b.log?.accent, 7);
    if (accent && !/^#?[0-9a-f]{6}$/i.test(accent)) throw new Error("Log color must be a hex color like #5865f2");
    const ui = {
      emojis,
      banner: { active: url(b.banner?.active, "Active banner"), winner: url(b.banner?.winner, "Winner banner") },
      labels: {
        enter: str(l.enter, 40), ended: str(l.ended, 40), entries: str(l.entries, 40),
        entriesEmpty: str(l.entriesEmpty, 200), entriesTitle: str(l.entriesTitle, 200),
        reroll: str(l.reroll, 40), delete: str(l.delete, 40),
      },
      log: {
        accent, banner: url(b.log?.banner, "Log banner"),
        header: str(b.log?.header, 500), footer: str(b.log?.footer, 500),
        showReroll: b.log?.showReroll !== false, showDelete: b.log?.showDelete !== false,
      },
    };
    await setConfig("giveaway_ui", ui);
    res.json({ ok: true, ui });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---- uploaded giveaway banners (served publicly so Discord can load them) ----
await pool.query(`CREATE TABLE IF NOT EXISTS giveaway_media (
  id text PRIMARY KEY, name text NOT NULL, mime text NOT NULL, data bytea NOT NULL, created_at timestamptz DEFAULT now())`);
const MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
app.get("/media/:id", async (req, res) => {
  const r = await pool.query("SELECT mime, data FROM giveaway_media WHERE id = $1", [String(req.params.id).replace(/[^\w]/g, "")]);
  if (!r.rows[0]) return res.status(404).end();
  res.set("Content-Type", r.rows[0].mime).set("Cache-Control", "public, max-age=86400").send(r.rows[0].data);
});
app.get("/api/giveaway-media", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  const r = await pool.query("SELECT id, name FROM giveaway_media ORDER BY created_at DESC LIMIT 60");
  res.json({ media: r.rows.map((m) => ({ id: m.id, name: m.name, url: `${BASE}/media/${m.id}` })) });
});
app.post("/api/giveaway-media", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  const { name, type, data } = req.body ?? {};
  if (!MEDIA_TYPES.has(type)) return res.status(400).json({ error: "Only PNG, JPG, GIF or WEBP images" });
  const buf = Buffer.from(String(data ?? ""), "base64");
  if (!buf.length || buf.length > 8 * 1024 * 1024) return res.status(400).json({ error: "Image must be under 8 MB" });
  const id = randomBytes(8).toString("hex");
  await pool.query("INSERT INTO giveaway_media (id, name, mime, data) VALUES ($1,$2,$3,$4)", [id, String(name ?? "banner").slice(0, 80), type, buf]);
  res.json({ ok: true, id, url: `${BASE}/media/${id}` });
});
app.delete("/api/giveaway-media/:id", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  await pool.query("DELETE FROM giveaway_media WHERE id = $1", [String(req.params.id).replace(/[^\w]/g, "")]);
  res.json({ ok: true });
});

// ---- report texts / container / reaction emoji ----
const REPORT_KEYS = {
  messages: ["ack", "cooldown", "notFound", "invalid", "failed", "resultWarn", "resultMute", "resultDismiss", "dmWarn", "dmMute"],
  container: ["header", "title", "color", "footer", "warnLabel", "dismissLabel", "mutePlaceholder"],
  reactions: ["submitted", "warned", "muted", "dismissed"],
};
app.get("/api/report-ui", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  res.json({ ui: (await getConfig("report_ui")) ?? {} });
});
app.put("/api/report-ui", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  const b = req.body?.ui ?? {};
  try {
    const ui = {};
    for (const [group, keys] of Object.entries(REPORT_KEYS)) {
      ui[group] = {};
      for (const k of keys) {
        const v = String(b[group]?.[k] ?? "").trim().slice(0, 1000);
        if (group === "reactions" && v && !GA_EMOJI.test(v)) throw new Error(`Reaction "${k}" is invalid (use <:name:id> or a normal emoji)`);
        if (k === "color" && v && !/^#?[0-9a-f]{6}$/i.test(v)) throw new Error("Embed color must be hex like #ed4245");
        ui[group][k] = v;
      }
    }
    await setConfig("report_ui", ui);
    res.json({ ok: true, ui });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---- emoji & sticker upload / list / delete ----
async function botCall(method, p, { json, form } = {}) {
  const headers = { Authorization: `Bot ${DISCORD_TOKEN}` };
  let body;
  if (json) { headers["Content-Type"] = "application/json"; body = JSON.stringify(json); }
  if (form) body = form;
  const r = await fetch(API + p, { method, headers, body });
  const data = await r.json().catch(() => null);
  return { ok: r.ok, status: r.status, data };
}
const EXPR_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/apng"]);
const exprError = (res, r) =>
  res.status(r.status === 429 ? 429 : 400).json({
    error: r.status === 429 ? "Discord rate limit: wait a few seconds and try again." :
      (r.data?.message ?? "Discord refused the upload") + (r.status === 403 ? " (the bot needs the Manage Expressions / Create Expressions permission)" : ""),
  });
const cleanName = (v, min, max) => {
  const n = String(v ?? "").replace(/[^\w]/g, "_").slice(0, max);
  return n.length >= min ? n : (n + "__").slice(0, Math.max(min, 2));
};

app.get("/api/guilds/:guildId/expressions", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const [emojis, stickers] = await Promise.all([botApi(`/guilds/${id}/emojis`), botApi(`/guilds/${id}/stickers`)]);
  if (!emojis || !stickers) return res.status(502).json({ error: "Couldn't load emoji/stickers from Discord. Try again." });
  res.json({
    emojis: emojis.map((e) => ({ id: e.id, name: e.name, animated: !!e.animated })),
    stickers: stickers.map((x) => ({ id: x.id, name: x.name, format: x.format_type })),
  });
});

app.post("/api/guilds/:guildId/emojis", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const { name, type, data } = req.body ?? {};
  if (!EXPR_MIME.has(type)) return res.status(400).json({ error: "Use PNG, JPG, GIF or WEBP" });
  const buf = Buffer.from(String(data ?? ""), "base64");
  if (!buf.length) return res.status(400).json({ error: "Empty file" });
  if (buf.length > 256 * 1024) return res.status(400).json({ error: "Emoji must be 256 KB or smaller" });
  const r = await botCall("POST", `/guilds/${id}/emojis`, { json: { name: cleanName(name, 2, 32), image: `data:${type};base64,${buf.toString("base64")}` } });
  if (!r.ok) return exprError(res, r);
  res.json({ ok: true, emoji: { id: r.data.id, name: r.data.name, animated: !!r.data.animated } });
});

app.post("/api/guilds/:guildId/stickers", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const { name, description, tags, type, data } = req.body ?? {};
  if (!EXPR_MIME.has(type)) return res.status(400).json({ error: "Stickers must be PNG, APNG or GIF" });
  const buf = Buffer.from(String(data ?? ""), "base64");
  if (!buf.length) return res.status(400).json({ error: "Empty file" });
  if (buf.length > 512 * 1024) return res.status(400).json({ error: "Sticker must be 512 KB or smaller" });
  const form = new FormData();
  form.set("name", cleanName(name, 2, 30));
  const desc = String(description ?? "").trim().slice(0, 100);
  form.set("description", desc.length >= 2 ? desc : "");
  form.set("tags", String(tags || name || "sticker").trim().slice(0, 200) || "sticker");
  form.set("file", new Blob([buf], { type: type === "image/jpeg" ? "image/png" : type }), "sticker." + (type === "image/gif" ? "gif" : "png"));
  const r = await botCall("POST", `/guilds/${id}/stickers`, { form });
  if (!r.ok) return exprError(res, r);
  res.json({ ok: true, sticker: { id: r.data.id, name: r.data.name, format: r.data.format_type } });
});

app.delete("/api/guilds/:guildId/emojis/:eid", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const r = await botCall("DELETE", `/guilds/${id}/emojis/${String(req.params.eid).replace(/\D/g, "")}`);
  r.ok || r.status === 204 ? res.json({ ok: true }) : exprError(res, r);
});
app.delete("/api/guilds/:guildId/stickers/:sid", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const r = await botCall("DELETE", `/guilds/${id}/stickers/${String(req.params.sid).replace(/\D/g, "")}`);
  r.ok || r.status === 204 ? res.json({ ok: true }) : exprError(res, r);
});

// ---- server boost message ----
app.get("/api/guilds/:guildId/boost", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  res.json({ cfg: (await getConfig(`boost:${id}`)) ?? {} });
});
app.put("/api/guilds/:guildId/boost", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const b = req.body?.cfg ?? {};
  const str = (v, n) => String(v ?? "").slice(0, n);
  try {
    const channelId = String(b.channelId ?? "").replace(/\D/g, "").slice(0, 22);
    const mode = ["container", "embed", "text"].includes(b.mode) ? b.mode : "container";
    const color = str(b.color, 7).trim();
    if (color && !/^#?[0-9a-f]{6}$/i.test(color)) throw new Error("Color must be hex like #f47fff");
    const banner = str(b.banner, 1000).trim();
    if (banner && !/^https:\/\/\S+$/i.test(banner)) throw new Error("Banner link must start with https://");
    const cfg = {
      enabled: !!b.enabled, channelId, mode, color: color || "#f47fff", banner,
      content: str(b.content, 500), title: str(b.title, 256), description: str(b.description, 2000), footer: str(b.footer, 300),
      showAvatar: b.showAvatar !== false, deleteSystem: !!b.deleteSystem,
    };
    await setConfig(`boost:${id}`, cfg);
    res.json({ ok: true, cfg });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---- bot (application) emoji: not tied to any server, referenced by emoji ID ----
app.get("/api/app-emojis", async (req, res) => {
  if (!session(req, res)) return;
  const r = await botCall("GET", `/applications/${DISCORD_CLIENT_ID}/emojis`);
  if (!r.ok) return res.status(502).json({ error: r.data?.message ?? "Couldn't load the bot's emoji" });
  res.json({ emojis: (r.data.items ?? []).map((e) => ({ id: e.id, name: e.name, animated: !!e.animated })) });
});
app.post("/api/app-emojis", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  const { name, type, data } = req.body ?? {};
  if (!EXPR_MIME.has(type)) return res.status(400).json({ error: "Use PNG, JPG, GIF or WEBP" });
  const buf = Buffer.from(String(data ?? ""), "base64");
  if (!buf.length || buf.length > 256 * 1024) return res.status(400).json({ error: "Emoji must be 256 KB or smaller" });
  const r = await botCall("POST", `/applications/${DISCORD_CLIENT_ID}/emojis`, { json: { name: cleanName(name, 2, 32), image: `data:${type};base64,${buf.toString("base64")}` } });
  if (!r.ok) return exprError(res, r);
  res.json({ ok: true, emoji: { id: r.data.id, name: r.data.name, animated: !!r.data.animated } });
});
app.delete("/api/app-emojis/:eid", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  const r = await botCall("DELETE", `/applications/${DISCORD_CLIENT_ID}/emojis/${String(req.params.eid).replace(/\D/g, "")}`);
  r.ok || r.status === 204 ? res.json({ ok: true }) : exprError(res, r);
});

// ---- bot presence / profile ----
const PRESENCE = ["online", "idle", "dnd", "invisible"];
const ACTIVITY = ["none", "playing", "watching", "listening", "competing", "streaming", "custom"];
app.get("/api/bot/status", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  res.json({ status: (await getConfig("bot_status")) ?? {} });
});
app.put("/api/bot/status", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  const b = req.body?.status ?? {};
  const text = String(b.text ?? "").trim().slice(0, 128);
  const url = String(b.url ?? "").trim().slice(0, 300);
  if (b.activity === "streaming" && !/^https:\/\/(www\.)?(twitch\.tv|youtube\.com)\//i.test(url)) {
    return res.status(400).json({ error: "Streaming needs a twitch.tv or youtube.com https link" });
  }
  const status = {
    presence: PRESENCE.includes(b.presence) ? b.presence : "online",
    activity: ACTIVITY.includes(b.activity) ? b.activity : "none", text, url,
    platform: ["vr", "mobile", "embedded", "default"].includes(b.platform) ? b.platform : "vr",
  };
  await setConfig("bot_status", status);
  res.json({ ok: true, status });
});
app.get("/api/bot/profile", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  const r = await botCall("GET", "/users/@me");
  if (!r.ok) return res.status(502).json({ error: r.data?.message ?? "Couldn't load the bot profile" });
  const u = r.data;
  res.json({
    id: u.id, username: u.username,
    avatar: u.avatar ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=256` : null,
    banner: u.banner ? `https://cdn.discordapp.com/banners/${u.id}/${u.banner}.png?size=600` : null,
  });
});
app.patch("/api/bot/profile", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  const b = req.body ?? {};
  const json = {};
  const img = (v) => {
    if (!v || !EXPR_MIME.has(v.type)) throw new Error("Image must be PNG, JPG, GIF or WEBP");
    const buf = Buffer.from(String(v.data ?? ""), "base64");
    if (!buf.length || buf.length > 8 * 1024 * 1024) throw new Error("Image must be under 8 MB");
    return `data:${v.type};base64,${buf.toString("base64")}`;
  };
  try {
    if (b.username) json.username = String(b.username).trim().slice(0, 32);
    if (b.avatar) json.avatar = img(b.avatar);
    if (b.banner) json.banner = img(b.banner);
    if (!Object.keys(json).length) throw new Error("Nothing to change");
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  const r = await botCall("PATCH", "/users/@me", { json });
  if (!r.ok) return res.status(r.status === 429 ? 429 : 400).json({ error: r.data?.message ?? "Discord refused the change (avatar/username changes are rate limited)" });
  res.json({ ok: true });
});

// ---- polls ----
app.post("/api/guilds/:guildId/channels/:channelId/polls", async (req, res) => {
  const channelId = await channelAccess(req, res);
  if (!channelId) return;
  const b = req.body ?? {};
  const question = String(b.question ?? "").trim().slice(0, 300);
  const answers = (Array.isArray(b.answers) ? b.answers : []).map((a) => ({
    text: String(a?.text ?? "").trim().slice(0, 55), emoji: String(a?.emoji ?? "").trim(),
  })).filter((a) => a.text).slice(0, 10);
  if (!question || answers.length < 2) return res.status(400).json({ error: "A poll needs a question and at least 2 answers" });
  const toEmoji = (e) => {
    const m = e.match(/^<(a?):(\w+):(\d+)>$/);
    return m ? { id: m[3], name: m[2], animated: m[1] === "a" } : e && GA_EMOJI.test(e) ? { name: e } : undefined;
  };
  const poll = {
    question: { text: question },
    answers: answers.map((a) => ({ poll_media: { text: a.text, ...(toEmoji(a.emoji) ? { emoji: toEmoji(a.emoji) } : {}) } })),
    duration: Math.min(768, Math.max(1, Math.round(Number(b.hours) || 24))),
    allow_multiselect: !!b.multiselect, layout_type: 1,
  };
  const r = await botCall("POST", `/channels/${channelId}/messages`, { json: { poll } });
  if (!r.ok) return res.status(400).json({ error: r.data?.message ?? "Discord refused the poll" });
  res.json({ ok: true });
});

// ---- members: search + timeout (mute) ----
app.get("/api/guilds/:guildId/members", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const q = String(req.query.q ?? "").trim().slice(0, 32);
  if (!q) return res.json({ members: [] });
  const r = await botApi(`/guilds/${id}/members/search?query=${encodeURIComponent(q)}&limit=20`);
  if (!r) return res.status(502).json({ error: "Couldn't search members (is the bot's Server Members intent on?)" });
  res.json({ members: r.map((m) => ({
    id: m.user.id, bot: !!m.user.bot, username: m.user.username,
    name: m.nick || m.user.global_name || m.user.username, until: m.communication_disabled_until ?? null,
    avatar: m.user.avatar ? `https://cdn.discordapp.com/avatars/${m.user.id}/${m.user.avatar}.png?size=64` : null,
  })) });
});
app.put("/api/guilds/:guildId/members/:uid/timeout", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const minutes = Math.min(40320, Math.max(0, Math.round(Number(req.body?.minutes) || 0)));
  const until = minutes ? new Date(Date.now() + minutes * 60_000).toISOString() : null;
  const r = await botCall("PATCH", `/guilds/${id}/members/${String(req.params.uid).replace(/\D/g, "")}`, { json: { communication_disabled_until: until } });
  if (!r.ok) return res.status(r.status === 403 ? 403 : 400).json({ error: r.status === 403 ? "Can't mute: the bot lacks Moderate Members, or that member's role is higher than the bot's" : r.data?.message ?? "Discord refused" });
  res.json({ ok: true, until });
});

// ---- invite lock: the bot only stays in allowed servers ----
async function liveGuildIds() {
  const ids = [];
  let after = "";
  for (let i = 0; i < 10; i += 1) {
    const page = await botApi(`/users/@me/guilds?limit=200${after}`);
    if (!page?.length) break;
    ids.push(...page.map((g) => g.id));
    if (page.length < 200) break;
    after = `&after=${page[page.length - 1].id}`;
  }
  return ids;
}
app.get("/api/bot/invite-lock", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  const cfg = (await getConfig("invite_lock")) ?? {};
  const app_ = await botCall("GET", "/applications/@me");
  res.json({ locked: !!cfg.locked, allowed: Array.isArray(cfg.allowed) ? cfg.allowed : [], botPublic: app_.ok ? !!app_.data?.bot_public : null });
});
app.put("/api/bot/invite-lock", async (req, res) => {
  if (!ownerOnly(req, res)) return;
  const prev = (await getConfig("invite_lock")) ?? {};
  const locked = !!req.body?.locked;
  const manual = [...new Set((Array.isArray(req.body?.allowed) ? req.body.allowed : []).map(String).filter((x) => /^\d{15,22}$/.test(x)))].slice(0, 500);
  let allowed = manual;
  if (locked && !prev.locked) {
    // Turning the lock on: every server the bot is in right now stays allowed.
    const current = await liveGuildIds();
    if (!current.length) return res.status(502).json({ error: "Couldn't read the bot's server list from Discord, nothing was changed." });
    allowed = [...new Set([...current, ...manual])];
  }
  if (locked && !allowed.length) return res.status(400).json({ error: "The allowed list can't be empty while the lock is on." });
  await setConfig("invite_lock", { locked, allowed });
  // Best effort: also switch Discord's own "Public Bot" setting (stops the invite link at the source).
  const r = await botCall("PATCH", "/applications/@me", { json: { bot_public: !locked } });
  const discord = r.ok && r.data?.bot_public === !locked ? "applied" : "unsupported";
  res.json({ ok: true, locked, allowed, discord });
});

// ---- raw message payloads (Discohook-style editor) ----
const V2_FLAG = 32768;
function sanitizePayload(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("The message must be a JSON object");
  const v2 = (Number(p.flags) & V2_FLAG) === V2_FLAG;
  const out = {};
  if (v2) out.flags = V2_FLAG;
  if (!v2 && typeof p.content === "string" && p.content.trim()) out.content = p.content.slice(0, 2000);
  if (!v2 && Array.isArray(p.embeds) && p.embeds.length) out.embeds = p.embeds.slice(0, 10);
  if (Array.isArray(p.components) && p.components.length) out.components = p.components.slice(0, v2 ? 10 : 5);
  if (JSON.stringify(out).length > 120_000) throw new Error("The message is too large");
  if (!out.content && !out.embeds && !out.components) throw new Error("The message is empty");
  return out;
}

// read one message as raw JSON (to edit it in the editor)
app.get("/api/guilds/:guildId/channels/:channelId/messages/:messageId/raw", async (req, res) => {
  const channelId = await channelAccess(req, res);
  if (!channelId) return;
  const mid = String(req.params.messageId).replace(/\D/g, "");
  const r = await botRequest("GET", `/channels/${channelId}/messages/${mid}`);
  if (!r?.ok) return res.status(404).json({ error: "Message not found (the bot must be able to read that channel)" });
  const m = r.json;
  const me = await botCall("GET", "/users/@me");
  res.json({
    editable: !!me.data?.id && m.author?.id === me.data.id,
    data: { content: m.content ?? "", embeds: m.embeds ?? [], components: m.components ?? [], flags: Number(m.flags ?? 0) & V2_FLAG },
  });
});
// edit a message the bot sent
app.patch("/api/guilds/:guildId/channels/:channelId/messages/:messageId", async (req, res) => {
  const channelId = await channelAccess(req, res);
  if (!channelId) return;
  let clean;
  try { clean = sanitizePayload(req.body?.payload); } catch (e) { return res.status(400).json({ error: e.message }); }
  const body = (clean.flags & V2_FLAG)
    ? { flags: V2_FLAG, components: clean.components ?? [] }
    : { content: clean.content ?? "", embeds: clean.embeds ?? [], components: clean.components ?? [] };
  body.allowed_mentions = { parse: ["users", "roles"] };
  const r = await botCall("PATCH", `/channels/${channelId}/messages/${String(req.params.messageId).replace(/\D/g, "")}`, { json: body });
  if (!r.ok) return res.status(400).json({ error: r.data?.message ?? "Discord refused the edit (only messages sent by the bot can be edited)" });
  res.json({ ok: true });
});

// ---- violation notice (moderation): no default, the server must set it ----
app.get("/api/guilds/:guildId/modnotice", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const cfg = await getConfig(`modnotice:${id}`);
  res.json({ configured: !!cfg?.payload, payload: cfg?.payload ?? null });
});
app.put("/api/guilds/:guildId/modnotice", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  try {
    const payload = sanitizePayload(req.body?.payload);
    await setConfig(`modnotice:${id}`, { payload });
    res.json({ ok: true, configured: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.delete("/api/guilds/:guildId/modnotice", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  await setConfig(`modnotice:${id}`, null);
  res.json({ ok: true, configured: false });
});

// ---- editable bot messages (Discohook-style editor): welcome, goodbye, boost, report ----
const TPL_KINDS = new Set(["welcome", "goodbye", "boost", "report_card", "report_ack", "report_warn", "report_mute", "report_dismiss", "levelup", "rank"]);
app.get("/api/guilds/:guildId/msgtpl/:kind", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  if (!TPL_KINDS.has(req.params.kind)) return res.status(404).json({ error: "Unknown message type" });
  const cfg = await getConfig(`msgtpl:${id}:${req.params.kind}`);
  res.json({ configured: !!cfg?.payload, payload: cfg?.payload ?? null });
});
app.put("/api/guilds/:guildId/msgtpl/:kind", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  if (!TPL_KINDS.has(req.params.kind)) return res.status(404).json({ error: "Unknown message type" });
  try {
    await setConfig(`msgtpl:${id}:${req.params.kind}`, { payload: sanitizePayload(req.body?.payload) });
    res.json({ ok: true, configured: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.delete("/api/guilds/:guildId/msgtpl/:kind", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  if (!TPL_KINDS.has(req.params.kind)) return res.status(404).json({ error: "Unknown message type" });
  await setConfig(`msgtpl:${id}:${req.params.kind}`, null);
  res.json({ ok: true, configured: false });
});

// =====================================================================================
// Leveling + public site ("/s/<serverId>", no login needed)
// =====================================================================================
await pool.query(`CREATE TABLE IF NOT EXISTS member_levels (
  guild_id text NOT NULL, user_id text NOT NULL, xp bigint NOT NULL DEFAULT 0, level int NOT NULL DEFAULT 0,
  messages int NOT NULL DEFAULT 0, name text, avatar text, last_xp timestamptz, PRIMARY KEY (guild_id, user_id))`);
await pool.query("CREATE INDEX IF NOT EXISTS member_levels_rank ON member_levels (guild_id, xp DESC)");
await pool.query("ALTER TABLE giveaway_media ADD COLUMN IF NOT EXISTS guild_id text");

const xpToNext = (level, curve = 1) => Math.max(1, Math.round((5 * level * level + 50 * level + 100) * curve));
function levelFromXp(xp, curve = 1) {
  let level = 0, rest = Math.max(0, Math.floor(xp));
  while (level < 1000 && rest >= xpToNext(level, curve)) { rest -= xpToNext(level, curve); level += 1; }
  return { level, current: rest, needed: xpToNext(level, curve) };
}
const avatarUrl = (id, hash, size = 128) =>
  hash ? `https://cdn.discordapp.com/avatars/${id}/${hash}.${hash.startsWith("a_") ? "gif" : "png"}?size=${size}`
       : `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(id) >> 22n) % 6n)}.png`;

async function topLevels(guildId, limit = 7) {
  const cfg = (await getConfig(`leveling:${guildId}`)) ?? {};
  const curve = Number(cfg.curve) || 1;
  const r = await pool.query(
    "SELECT user_id, name, avatar, xp, level, messages FROM member_levels WHERE guild_id = $1 ORDER BY xp DESC LIMIT $2",
    [guildId, limit],
  );
  return r.rows.map((row, i) => {
    const lv = levelFromXp(Number(row.xp), curve);
    return {
      rank: i + 1, userId: row.user_id, name: row.name || "Unknown", avatar: avatarUrl(row.user_id, row.avatar || ""),
      level: lv.level, xp: Number(row.xp), messages: row.messages, progress: Math.floor((lv.current / lv.needed) * 100),
    };
  });
}

// ---- leveling settings (server admins) ----
const ids = (v, n) => [...new Set((Array.isArray(v) ? v : []).map(String).filter((x) => /^\d{15,22}$/.test(x)))].slice(0, n);
const clampNum = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const httpsOrEmpty = (v, label) => {
  const u = String(v ?? "").trim().slice(0, 1000);
  if (u && !/^https:\/\/\S+$/i.test(u)) throw new Error(`${label}: the link must start with https://`);
  return u;
};
app.get("/api/guilds/:guildId/leveling", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  res.json({ cfg: (await getConfig(`leveling:${id}`)) ?? {}, siteUrl: `${BASE}/s/${id}` });
});
app.put("/api/guilds/:guildId/leveling", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const b = req.body?.cfg ?? {};
  try {
    const xpMin = Math.round(clampNum(b.xpMin, 1, 500, 15));
    const cfg = {
      enabled: !!b.enabled, xpMin, xpMax: Math.max(xpMin, Math.round(clampNum(b.xpMax, 1, 500, 25))),
      cooldown: Math.round(clampNum(b.cooldown, 0, 3600, 60)),
      announce: ["same", "channel", "dm", "off"].includes(b.announce) ? b.announce : "same",
      channelId: String(b.channelId ?? "").replace(/\D/g, "").slice(0, 22),
      banner: httpsOrEmpty(b.banner, "Banner"),
      ignoredChannels: ids(b.ignoredChannels, 50), ignoredRoles: ids(b.ignoredRoles, 50),
      rewards: (Array.isArray(b.rewards) ? b.rewards : []).map((r) => ({ level: Math.round(clampNum(r?.level, 1, 1000, 0)), roleId: String(r?.roleId ?? "") }))
        .filter((r) => r.level >= 1 && /^\d{15,22}$/.test(r.roleId)).sort((x, y) => x.level - y.level).slice(0, 25),
      stackRewards: b.stackRewards !== false, curve: clampNum(b.curve, 0.25, 5, 1),
    };
    await setConfig(`leveling:${id}`, cfg);
    res.json({ ok: true, cfg });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.get("/api/guilds/:guildId/leaderboard", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  res.json({ top: await topLevels(id, 7) });
});
app.delete("/api/guilds/:guildId/levels/:uid", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  await pool.query("DELETE FROM member_levels WHERE guild_id = $1 AND user_id = $2", [id, String(req.params.uid).replace(/\D/g, "")]);
  res.json({ ok: true });
});

// ---- images uploaded by server admins (panels, staff banners, level banner) ----
app.get("/api/guilds/:guildId/media", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const r = await pool.query("SELECT id, name FROM giveaway_media WHERE guild_id = $1 ORDER BY created_at DESC LIMIT 80", [id]);
  res.json({ media: r.rows.map((m) => ({ id: m.id, name: m.name, url: `${BASE}/media/${m.id}` })) });
});
app.post("/api/guilds/:guildId/media", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  const { name, type, data } = req.body ?? {};
  if (!MEDIA_TYPES.has(type)) return res.status(400).json({ error: "Only PNG, JPG, GIF or WEBP images" });
  const buf = Buffer.from(String(data ?? ""), "base64");
  if (!buf.length || buf.length > 6 * 1024 * 1024) return res.status(400).json({ error: "The image must be under 6 MB" });
  const count = Number((await pool.query("SELECT count(*) AS n FROM giveaway_media WHERE guild_id = $1", [id])).rows[0].n);
  if (count >= 80) return res.status(400).json({ error: "This server reached 80 uploaded images, delete some first" });
  const mid = randomBytes(8).toString("hex");
  await pool.query("INSERT INTO giveaway_media (id, name, mime, data, guild_id) VALUES ($1,$2,$3,$4,$5)", [mid, String(name ?? "image").slice(0, 80), type, buf, id]);
  res.json({ ok: true, id: mid, url: `${BASE}/media/${mid}` });
});
app.delete("/api/guilds/:guildId/media/:mid", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  await pool.query("DELETE FROM giveaway_media WHERE id = $1 AND guild_id = $2", [String(req.params.mid).replace(/[^\w]/g, ""), id]);
  res.json({ ok: true });
});

// ---- public site settings (server admins) ----
const SITE_FONTS = ["head", "cond", "body", "mono"];
const SITE_ANIMS = ["none", "shimmer", "wave", "pulse", "rainbow", "glitch", "float"];
const hexOrEmpty = (v) => (/^#[0-9a-f]{6}$/i.test(String(v ?? "")) ? String(v) : "");
function cleanSite(b) {
  const t = b.staffTitle ?? {};
  return {
    enabled: !!b.enabled,
    title: String(b.title ?? "").trim().slice(0, 60), subtitle: String(b.subtitle ?? "").trim().slice(0, 140),
    info: Array.from({ length: 4 }, (_, i) => {
      const x = b.info?.[i] ?? {};
      return { image: httpsOrEmpty(x.image, `Panel ${i + 1} image`), title: String(x.title ?? "").trim().slice(0, 60), text: String(x.text ?? "").trim().slice(0, 600) };
    }),
    staffTitle: {
      text: String(t.text ?? "Staff").trim().slice(0, 40) || "Staff",
      font: SITE_FONTS.includes(t.font) ? t.font : "head", size: Math.round(clampNum(t.size, 20, 96, 44)),
      spacing: clampNum(t.spacing, 0, 0.6, 0.1), weight: [200, 300, 400, 600].includes(Number(t.weight)) ? Number(t.weight) : 300,
      color: hexOrEmpty(t.color) || "#ffffff", color2: hexOrEmpty(t.color2), color3: hexOrEmpty(t.color3), glow: hexOrEmpty(t.glow),
      anim: SITE_ANIMS.includes(t.anim) ? t.anim : "none", speed: clampNum(t.speed, 1, 20, 6),
    },
    staff: Array.from({ length: 4 }, (_, i) => {
      const x = b.staff?.[i] ?? {};
      return {
        userId: String(x.userId ?? "").replace(/\D/g, "").slice(0, 22), role: String(x.role ?? "").trim().slice(0, 40),
        banner: httpsOrEmpty(x.banner, `Staff ${i + 1} banner`), info: String(x.info ?? "").trim().slice(0, 600),
      };
    }),
  };
}
app.get("/api/guilds/:guildId/site", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  res.json({ cfg: cleanSite((await getConfig(`site:${id}`)) ?? {}), url: `${BASE}/s/${id}` });
});
app.put("/api/guilds/:guildId/site", async (req, res) => {
  const id = await guildAccess(req, res);
  if (!id) return;
  try {
    const cfg = cleanSite(req.body?.cfg ?? {});
    await setConfig(`site:${id}`, cfg);
    publicCache.delete(id);
    res.json({ ok: true, cfg });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---- the public page: anyone with the link can read it, nothing here needs a login ----
const publicCache = new Map();
const userCache = new Map();
async function publicUser(guildId, userId) {
  const key = `${guildId}:${userId}`;
  const hit = userCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.v;
  const [u, m] = await Promise.all([botApi(`/users/${userId}`), botApi(`/guilds/${guildId}/members/${userId}`)]);
  const v = u ? {
    name: m?.nick || u.global_name || u.username,
    avatar: avatarUrl(u.id, m?.avatar ? "" : (u.avatar || ""), 256),
    banner: u.banner ? `https://cdn.discordapp.com/banners/${u.id}/${u.banner}.${u.banner.startsWith("a_") ? "gif" : "png"}?size=600` : "",
  } : null;
  userCache.set(key, { at: Date.now(), v });
  return v;
}
async function buildPublic(guildId) {
  const site = cleanSite((await getConfig(`site:${guildId}`)) ?? {});
  if (!site.enabled) return null;
  const [info, lvl] = await Promise.all([botApi(`/guilds/${guildId}`), getConfig(`leveling:${guildId}`)]);
  const staff = await Promise.all(site.staff.map(async (s) => {
    if (!s.userId) return null;
    const u = await publicUser(guildId, s.userId);
    return u ? { userId: s.userId, name: u.name, avatar: u.avatar, banner: s.banner || u.banner, role: s.role, info: s.info } : null;
  }));
  return {
    guild: { id: guildId, name: info?.name ?? "Server", icon: info?.icon ? `https://cdn.discordapp.com/icons/${guildId}/${info.icon}.png?size=256` : "" },
    title: site.title, subtitle: site.subtitle,
    banner: lvl?.banner || "/assets/level-banner.jpg",
    level: { enabled: !!lvl?.enabled, top: lvl?.enabled ? await topLevels(guildId, 7) : [] },
    info: site.info.map((x) => ({ image: x.image, title: x.title, text: x.text })),
    staffTitle: site.staffTitle, staff,
  };
}
app.get("/api/public/:guildId", async (req, res) => {
  const id = String(req.params.guildId).replace(/\D/g, "");
  if (!id || id.length > 22) return res.status(404).json({ error: "Not found" });
  if (publicCache.size > 2000) publicCache.clear(); // bounded memory against random ids
  const hit = publicCache.get(id);
  if (hit && Date.now() - hit.at < 20_000) return hit.v ? res.json(hit.v) : res.status(404).json({ error: "This page is not available" });
  let v = null;
  try { v = await buildPublic(id); } catch { return res.status(502).json({ error: "Try again in a moment" }); }
  publicCache.set(id, { at: Date.now(), v });
  v ? res.json(v) : res.status(404).json({ error: "This page is not available" });
});
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
app.get("/s/:guildId", (_req, res) => res.sendFile(path.join(PUBLIC_DIR, "site.html")));

app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), "public")));

app.listen(Number(PORT), () => console.log(`Hissabeth Dashboard listening on ${PORT}`));
