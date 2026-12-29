const seenRam = new Set();
const historyRam = new Map();
const toneRam = new Map();
const trackModeRam = new Map();
const sellerAddRam = new Map();
const modelCooldown = new Map();
let recentIdsRam = null;
let migrated = false;
let commandsSet = false;
let resetInProgress = false;

const NAMED_SELLERS = ["HARDIK", "MANISH", "ANUJ", "RAKESH"];
const SELLERS_LIST = ["HARDIK", "MANISH", "ANUJ", "RAKESH", "UNKNOWN"];

const FX_FIRE = "5104841245755180586";
const FX_CONFETTI = "5046509860389126442";
const FX_THUMBS = "5107584321108051014";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET") {
      return new Response("JarviisX Live!", { status: 200 });
    }

    if (request.method === "POST" && url.pathname === "/otp") {
      return handleIncomingOtp(request, env);
    }

    if (request.method === "POST") {
      try {
        const update = await request.json();
        ctx.waitUntil(handleUpdate(update, env));
        return new Response("OK", { status: 200 });
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
    }

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runMorningAlert(env));
  },
};

// ===================== OTP SMART ROUTER (ADMIN + SELLER) =====================
async function handleIncomingOtp(request, env) {
  try {
    const expected = String(env.OTP_WEBHOOK_SECRET || env.TELEGRAM_TOKEN || "").trim();
    const provided = String(request.headers.get("x-otp-secret") || "").trim();
    if (!expected || !timingSafeEqual(provided, expected)) {
      return new Response("Forbidden", { status: 403 });
    }

    if (!migrated) {
      await ensureSchema(env);
      migrated = true;
    }

    const body = await request.json().catch(() => null);
    if (!body || (!body.otp && !body.email)) {
      return new Response("Bad Request", { status: 400 });
    }

    const otp = String(body.otp || "").trim();
    const type = String(body.type || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const name = String(body.name || "").trim();

    const row = email
      ? await env.DB.prepare("SELECT * FROM accounts WHERE LOWER(email) = ? ORDER BY id DESC LIMIT 1").bind(email).first()
      : null;

    const roles = getRoles(env);
    const seller = row ? normalizeSeller(row.supplier) : "UNKNOWN";
    const bucket = row ? resolveBucket(row) : null;

    // Seller ko tabhi bhejo jab ID uske section (not_active / unverified / stock) mein ho — my_personal aur sold sirf Admin ko!
    const sellerCanReceive =
      seller !== "UNKNOWN" &&
      bucket !== "my_personal" &&
      bucket !== "partner_personal" &&
      bucket !== "sold";

    const sellerChatId = sellerCanReceive ? (roles.sellerTgMap[seller] || null) : null;
    const adminChatId = roles.adminId;

    const outlookLine = name
      ? `<code>${escapeHtml(email)}</code> (${escapeHtml(name)})`
      : `<code>${escapeHtml(email || "Unknown")}</code>`;

    let bucketLabel = "";
    if (bucket === "not_active") bucketLabel = "⏳ NOT ACTIVE";
    else if (bucket === "unverified") bucketLabel = "❌ UNVERIFIED";
    else if (bucket === "stock") bucketLabel = "🟢 STOCK";
    else if (bucket === "sold") bucketLabel = "🤝 SOLD";
    else if (bucket === "my_personal" || bucket === "partner_personal") bucketLabel = "👤 PERSONAL";

    const idInfoLine = row
      ? `🆔 <b>#${row.id}</b> (<code>${escapeHtml(row.username)}</code>) • ${bucketLabel}`
      : `🆔 <i>Not in DB yet</i>`;

    const buttons = otp
      ? [[{ text: `📋 COPY OTP (${otp})`, copy_text: { text: otp } }]]
      : null;

    const sends = [];

    if (adminChatId) {
      const routedTag = sellerChatId && sellerChatId !== adminChatId ? `${seller} + Admin` : seller;
      const adminLines = [
        otp ? `🔑 <b>OTP:</b> <code>${escapeHtml(otp)}</code>` : `📧 <b>RAILONE MAIL</b>`,
        `📧 <b>Outlook:</b> ${outlookLine}`,
        `${idInfoLine} • 🏷️ <b>${escapeHtml(routedTag)}</b>`,
        type ? `📌 <b>Type:</b> ${escapeHtml(type)}` : "",
      ].filter(Boolean);
      sends.push(sendTelegram(adminChatId, adminLines.join("\n"), env, buttons));
    }

    if (sellerChatId && sellerChatId !== adminChatId) {
      const sellerLines = [
        otp ? `🔑 <b>OTP:</b> <code>${escapeHtml(otp)}</code>` : `📧 <b>RAILONE MAIL</b>`,
        `📧 <b>Outlook:</b> ${outlookLine}`,
        idInfoLine,
        type ? `📌 <b>Type:</b> ${escapeHtml(type)}` : "",
      ].filter(Boolean);
      sends.push(sendTelegram(sellerChatId, sellerLines.join("\n"), env, buttons));
    }

    await Promise.allSettled(sends);

    return new Response(
      JSON.stringify({ ok: true, seller, sentToSeller: Boolean(sellerChatId) }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (err) {
    console.error("OTP Route Error:", err);
    return new Response("Internal Error", { status: 500 });
  }
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ===================== TIMEOUT FETCH HELPER =====================
async function fetchWithTimeout(url, options, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function isModelOnCooldown(modelName) {
  return Date.now() < (modelCooldown.get(modelName) || 0);
}

function setModelCooldown(modelName, minutes) {
  modelCooldown.set(modelName, Date.now() + minutes * 60000);
}

// ===================== SELLER & SUB-USER PARSER =====================
function detectNamedSeller(str) {
  if (!str) return null;
  const cleaned = str.replace(/[\[\]]/g, " ").replace(/\bby\b/gi, " ").trim();
  for (const sName of NAMED_SELLERS) {
    if (new RegExp(`\\b${sName}\\b`, "i").test(cleaned)) return sName;
  }
  return null;
}

function normalizeSeller(str) {
  return detectNamedSeller(str) || "UNKNOWN";
}

function parseSellerAndSubUser(rawTag) {
  if (!rawTag) return { supplier: "UNKNOWN", sub_user: null };
  const cleaned = rawTag.replace(/[\[\]]/g, " ").trim();
  const slashIdx = cleaned.indexOf("/");
  if (slashIdx !== -1) {
    const left = cleaned.slice(0, slashIdx).trim();
    const right = cleaned.slice(slashIdx + 1).replace(/\s+/g, " ").trim();
    return { supplier: normalizeSeller(left), sub_user: right ? right.toUpperCase() : null };
  }
  return { supplier: normalizeSeller(cleaned), sub_user: null };
}

// ===================== ROLE HELPER =====================
function getRoles(env) {
  const list = String(env.ALLOWED_USER_ID || "").split(",").map((s) => s.trim()).filter(Boolean);
  const sellerMap = {};
  const sellerTgMap = {};
  if (env.HARDIK_TG_ID) { const id = String(env.HARDIK_TG_ID).trim(); sellerMap[id] = "HARDIK"; sellerTgMap["HARDIK"] = id; }
  if (env.MANISH_TG_ID) { const id = String(env.MANISH_TG_ID).trim(); sellerMap[id] = "MANISH"; sellerTgMap["MANISH"] = id; }
  if (env.ANUJ_TG_ID) { const id = String(env.ANUJ_TG_ID).trim(); sellerMap[id] = "ANUJ"; sellerTgMap["ANUJ"] = id; }
  if (env.RAKESH_TG_ID) { const id = String(env.RAKESH_TG_ID).trim(); sellerMap[id] = "RAKESH"; sellerTgMap["RAKESH"] = id; }
  return { allowed: list, adminId: list[0] || null, partnerId: list[1] || null, sellerMap, sellerTgMap };
}

// ===================== SAFE AUTO-MIGRATION =====================
async function ensureSchema(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, password_enc TEXT NOT NULL,
      supplier TEXT DEFAULT 'UNKNOWN', status TEXT DEFAULT 'not_active', guarantee_days REAL DEFAULT 0,
      created_at INTEGER NOT NULL, guarantee_end_at INTEGER, shared_with TEXT, shared_at INTEGER, notes TEXT,
      email TEXT, phone TEXT, category TEXT DEFAULT 'not_active', supplier_guarantee_end_at INTEGER,
      reverify_count INTEGER DEFAULT 0, last_reverified_at INTEGER, added_by TEXT, sub_user TEXT
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS processed_messages (msg_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS chat_history (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, person TEXT NOT NULL, delta REAL NOT NULL, note TEXT, created_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS bot_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`),
  ]);

  await Promise.allSettled([
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN email TEXT").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN phone TEXT").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN category TEXT DEFAULT 'not_active'").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN supplier_guarantee_end_at INTEGER").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN reverify_count INTEGER DEFAULT 0").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN last_reverified_at INTEGER").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN added_by TEXT").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN sub_user TEXT").run(),
    env.DB.prepare("ALTER TABLE chat_history ADD COLUMN user_id TEXT").run(),
  ]);

  await env.DB.prepare(
    "UPDATE accounts SET supplier = 'UNKNOWN' WHERE supplier IS NULL OR TRIM(supplier) = '' OR UPPER(supplier) NOT IN ('HARDIK', 'MANISH', 'ANUJ', 'RAKESH', 'UNKNOWN')"
  ).run().catch(() => {});

  const migFlag = await env.DB.prepare("SELECT v FROM bot_meta WHERE k = 'mig_not_active_v1'").first().catch(() => null);
  if (!migFlag) {
    await env.DB.prepare(
      "UPDATE accounts SET category = 'not_active', status = 'not_active' WHERE status NOT IN ('unverified') AND category NOT IN ('my_personal', 'personal', 'partner_personal', 'sold', 'unverified', 'not_active') AND shared_with IS NULL"
    ).run().catch(() => {});
    await env.DB.prepare("INSERT OR REPLACE INTO bot_meta (k, v) VALUES ('mig_not_active_v1', '1')").run().catch(() => {});
  }
}

// ===================== UNDO ENGINE =====================
async function saveUndoState(fromId, undoObj, env) {
  try {
    await env.DB.prepare("INSERT OR REPLACE INTO bot_meta (k, v) VALUES (?, ?)")
      .bind(`undo_${fromId}`, JSON.stringify(undoObj))
      .run();
  } catch {}
}

async function executeUndoLast(fromId, chatId, env) {
  const row = await env.DB.prepare("SELECT v FROM bot_meta WHERE k = ?").bind(`undo_${fromId}`).first();
  if (!row?.v) return sendTelegram(chatId, "ℹ️ <b>Nothing to undo.</b>", env, [footerRow(false)]);

  let undo;
  try { undo = JSON.parse(row.v); } catch { return; }
  await env.DB.prepare("DELETE FROM bot_meta WHERE k = ?").bind(`undo_${fromId}`).run();
  recentIdsRam = null;

  try {
    if (undo.type === "delete_ids" && undo.ids?.length) {
      await env.DB.batch(undo.ids.map((id) => env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(id)));
    } else if (undo.type === "restore_fields" && undo.rows?.length) {
      await env.DB.batch(
        undo.rows.map((r) =>
          env.DB.prepare(
            "UPDATE accounts SET category = ?, status = ?, shared_with = ?, shared_at = ?, guarantee_days = ?, guarantee_end_at = ? WHERE id = ?"
          ).bind(r.category, r.status, r.shared_with, r.shared_at, r.guarantee_days, r.guarantee_end_at, r.id)
        )
      );
    } else if (undo.type === "restore_seller" && undo.rows?.length) {
      await env.DB.batch(undo.rows.map((r) => env.DB.prepare("UPDATE accounts SET supplier = ? WHERE id = ?").bind(r.supplier, r.id)));
    } else if (undo.type === "reinsert_rows" && undo.rows?.length) {
      await env.DB.batch(
        undo.rows.map((r) =>
          env.DB.prepare(
            `INSERT OR REPLACE INTO accounts (id, username, password_enc, supplier, status, guarantee_days, created_at, guarantee_end_at, shared_with, shared_at, notes, email, phone, category, supplier_guarantee_end_at, reverify_count, last_reverified_at, added_by, sub_user)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            r.id, r.username, r.password_enc, r.supplier, r.status, r.guarantee_days, r.created_at,
            r.guarantee_end_at, r.shared_with, r.shared_at, r.notes, r.email, r.phone, r.category,
            r.supplier_guarantee_end_at, r.reverify_count, r.last_reverified_at, r.added_by, r.sub_user
          )
        )
      );
    }

    await sendTelegram(chatId, `↩️ <b>UNDONE!</b>\n${escapeHtml(undo.desc || "Last action reversed.")}`, env, [footerRow(false)], FX_THUMBS);
  } catch (err) {
    console.error("Undo Error:", err);
    await sendTelegram(chatId, "⚠️ Could not undo last action.", env, [footerRow(false)]);
  }
}

// ===================== CLEAR ALL CHAT =====================
async function executeClearChat(chatId, anchorMsgId, isAdmin, env) {
  const { msg, buttons } = await buildMainMenu(env, isAdmin);
  const freshMenuId = await sendTelegram(chatId, `✨ <b>Chat Cleared!</b>\n\n${msg}`, env, buttons, FX_CONFETTI);

  const deleteFrom = freshMenuId ? freshMenuId - 1 : (anchorMsgId || 0);
  if (deleteFrom > 0) {
    const startId = Math.max(1, deleteFrom - 499);
    const batches = [];
    let current = [];
    for (let id = deleteFrom; id >= startId; id--) {
      current.push(id);
      if (current.length === 100) { batches.push(deleteMessagesBatch(chatId, current, env)); current = []; }
    }
    if (current.length) batches.push(deleteMessagesBatch(chatId, current, env));
    await Promise.allSettled(batches);
  }
}

async function executeSellerClearChat(chatId, anchorMsgId, sellerName, env) {
  const freshMenuId = await sendSellerQuotaMenu(sellerName, chatId, env, "✨ <b>Chat Cleared!</b>\n\n");
  const deleteFrom = freshMenuId ? freshMenuId - 1 : (anchorMsgId || 0);
  if (deleteFrom > 0) {
    const startId = Math.max(1, deleteFrom - 399);
    const batches = [];
    let current = [];
    for (let id = deleteFrom; id >= startId; id--) {
      current.push(id);
      if (current.length === 100) { batches.push(deleteMessagesBatch(chatId, current, env)); current = []; }
    }
    if (current.length) batches.push(deleteMessagesBatch(chatId, current, env));
    await Promise.allSettled(batches);
  }
}

function footerRow(includeUndo = false) {
  return includeUndo
    ? [{ text: "↩️ UNDO", callback_data: "undo:last" }, { text: "🧹 CLEAR", callback_data: "chat:clear" }, { text: "🏠 MENU", callback_data: "menu:main" }]
    : [{ text: "🧹 CLEAR CHAT", callback_data: "chat:clear" }, { text: "🏠 MENU", callback_data: "menu:main" }];
}

// ===================== UNIVERSAL ALIGNED LINES =====================
function formatAlignedLines(r, plainPass) {
  const F = "\u2007";
  const NB = "\u00A0";
  const L_USER   = `<code>USERNAME -</code>${NB}`;
  const L_PASS   = `<code>PASSWORD -</code>${NB}`;
  const L_MAIL   = `<code>MAIL${F}${F}${F}${F}${NB}-</code>${NB}`;
  const L_MNO    = `<code>M-NO${F}${F}${F}${F}${NB}-</code>${NB}`;
  const L_SELLER = `<code>SELLER${F}${F}${NB}-</code>${NB}`;

  const mailVal = r.email ? `<code>${escapeHtml(r.email)}</code>` : "—";
  const phoneVal = r.phone ? `<code>${escapeHtml(r.phone)}</code>` : "—";
  const subTxt = r.sub_user ? `${NB}${NB}<b>USER - ${escapeHtml(r.sub_user)}</b>` : "";

  return [
    `${L_USER}<code>${escapeHtml(r.username)}</code>`,
    `${L_PASS}<code>${escapeHtml(plainPass)}</code>`,
    `${L_MAIL}${mailVal}`,
    `${L_MNO}${phoneVal}${subTxt}`,
    `${L_SELLER}<code>${escapeHtml(normalizeSeller(r.supplier))}</code>`,
  ];
}

function formatMenuStatsLines(entries) {
  const F = "\u2007";
  const NB = "\u00A0";
  const maxLen = Math.max(...entries.map(([k]) => k.length));
  return entries.map(([label, val]) => {
    const pad = F.repeat(Math.max(0, maxLen - label.length));
    return `<code>${escapeHtml(label)}${pad}${NB}-</code>${NB}<b>${val}</b>`;
  });
}

function formatSellerQuotaCard(r, plainPass) {
  const b = resolveBucket(r);
  let badge = "⏳ NOT ACTIVE";
  if (b === "unverified") badge = "❌ UNVERIFIED";
  else if (b === "stock") badge = "🟢 STOCK";
  else if (b === "sold") badge = "🤝 SOLD";
  return [`🆔 <b>#${r.id}</b> • <b>${badge}</b>`, ...formatAlignedLines(r, plainPass)].join("\n");
}

function formatIdCard(r, plainPass, now, isAdmin) {
  const bucket = resolveBucket(r);
  let badge = "⏳ NOT ACTIVE";
  if (bucket === "my_personal") badge = "👤 MY PERSONAL";
  else if (bucket === "partner_personal") badge = isAdmin ? "👥 PARTNER PERSONAL" : "👤 PERSONAL";
  else if (bucket === "stock") badge = "🟢 STOCK";
  else if (bucket === "unverified") badge = "❌ UNVERIFIED";
  else if (bucket === "sold") {
    const gTxt = r.guarantee_end_at
      ? (r.guarantee_end_at > now ? `⏳ ${timeLeft(r.guarantee_end_at, now)}` : "🔴 Exp")
      : (r.guarantee_days > 0 ? `${r.guarantee_days}d` : "No G.");
    badge = `🤝 SOLD (${gTxt})`;
  }
  return [`🆔 <b>#${r.id}</b> • <b>${badge}</b>`, ...formatAlignedLines(r, plainPass)].join("\n");
}

// ===================== MAIN UPDATE ROUTER =====================
async function handleUpdate(update, env) {
  const bgTasks = [];
  let chatIdForErr = null;
  try {
    if (!migrated) {
      await ensureSchema(env);
      migrated = true;
    }

    const roles = getRoles(env);

    if (update?.callback_query) {
      await handleCallback(update.callback_query, env, roles);
      return;
    }

    const msg = update?.message || update?.edited_message;
    if (!msg) return;

    const fromId = String(msg.from?.id || "");
    const chatId = msg.chat?.id;
    const userMsgId = msg.message_id;
    chatIdForErr = chatId;
    const dedupId = `m_${userMsgId}`;

    const isCoreUser = !roles.allowed.length || roles.allowed.includes(fromId);
    const sellerScope = !isCoreUser ? (roles.sellerMap[fromId] || null) : null;

    if (!isCoreUser && !sellerScope) {
      await sendTelegram(chatId, "⛔ <b>Access Denied.</b> This is a private bot.", env);
      return;
    }

    if (seenRam.has(dedupId)) return;
    seenRam.add(dedupId);
    if (seenRam.size > 500) seenRam.clear();

    bgTasks.push(
      env.DB.prepare("INSERT OR IGNORE INTO processed_messages (msg_id, created_at) VALUES (?, ?)").bind(dedupId, Date.now()).run(),
      env.DB.prepare("DELETE FROM processed_messages WHERE created_at < ?").bind(Date.now() - 86400000).run()
    );

    const text = (msg.text || msg.caption || "").trim();

    if (sellerScope) {
      if (!text) return;
      await handleSellerScopedMessage(text, sellerScope, chatId, userMsgId, env);
      await Promise.allSettled(bgTasks);
      return;
    }

    const isAdmin = !roles.adminId || fromId === roles.adminId;

    if (!commandsSet) {
      commandsSet = true;
      bgTasks.push(registerCommands(env));
    }

    let finalText = text;
    if (!finalText && (msg.voice || msg.audio)) {
      bgTasks.push(sendTyping(chatId, env));
      const transcript = await transcribeVoice(msg.voice?.file_id || msg.audio?.file_id, env);
      if (!transcript) {
        await sendTelegram(chatId, "⚠️ Could not transcribe voice note.", env);
        await Promise.allSettled(bgTasks);
        return;
      }
      bgTasks.push(sendTelegram(chatId, `🎙️ <i>"${escapeHtml(transcript)}"</i>`, env));
      finalText = transcript;
    }

    if (!finalText) return;

    if (/^(\/clear|🧹\s*clear\s*chat|clear\s*chat|clear\s*all\s*chat)$/i.test(finalText)) {
      await executeClearChat(chatId, userMsgId, isAdmin, env);
      await Promise.allSettled(bgTasks);
      return;
    }
    if (/^(\/undo|↩️\s*undo|undo)$/i.test(finalText)) {
      await executeUndoLast(fromId, chatId, env);
      await Promise.allSettled(bgTasks);
      return;
    }

    if (/^(\/start|\/menu|⚡\s*menu|menu|home|dashboard|cancel)$/i.test(finalText)) {
      trackModeRam.set(fromId, null);
      sellerAddRam.set(fromId, null);
      if (/^(\/start|\/menu)$/i.test(finalText)) await sendBottomKeyboard(chatId, isAdmin, env);
      const { msg: menuMsg, buttons } = await buildMainMenu(env, isAdmin);
      await sendTelegram(chatId, menuMsg, env, buttons, /^\/start$/i.test(finalText) ? FX_CONFETTI : null);
      await Promise.allSettled(bgTasks);
      return;
    }

    const pendingSeller = sellerAddRam.get(fromId);
    if (pendingSeller) {
      if (!/^(\/|👤|👥|⏳|🟢|🤝|❌|🏷️|📱|📧|⚡|⚠️|🧹|↩️)/.test(finalText)) {
        const parsedBatch = parseManualSellerBatch(finalText, pendingSeller, isAdmin);
        if (parsedBatch) {
          sellerAddRam.set(fromId, null);
          await executeIntent(parsedBatch, chatId, fromId, isAdmin, roles, env, finalText, bgTasks);
          await deleteTelegramMessage(chatId, userMsgId, env);
          await Promise.allSettled(bgTasks);
          return;
        }
      }
      sellerAddRam.set(fromId, null);
    }

    if (/^(\/reset|reset\s*all|⚠️\s*reset\s*all)$/i.test(finalText)) {
      if (!isAdmin) await sendTelegram(chatId, "⛔ Only Admin can reset the database.", env);
      else await sendResetStep1(chatId, null, env);
      await Promise.allSettled(bgTasks);
      return;
    }

    const blockResult = parseSmartBlocks(finalText, isAdmin);
    if (blockResult) {
      trackModeRam.set(fromId, null);
      await stagePendingBatch(blockResult, fromId, chatId, userMsgId, isAdmin, env);
      await Promise.allSettled(bgTasks);
      return;
    }

    const local = tryLocalRegex(finalText, isAdmin);
    if (local) {
      trackModeRam.set(fromId, null);
      await executeIntent(local, chatId, fromId, isAdmin, roles, env, finalText, bgTasks);
      await Promise.allSettled(bgTasks);
      return;
    }

    if (trackModeRam.get(fromId) && !/\s/.test(finalText)) {
      trackModeRam.set(fromId, null);
      await executeIntent({ action: "SEARCH_ID", query: finalText }, chatId, fromId, isAdmin, roles, env, finalText, bgTasks);
      await Promise.allSettled(bgTasks);
      return;
    }

    if (!/\s/.test(finalText) && finalText.length >= 3 && !/^(hi|hii|hello|hey|ok|okay|yes|no|bye|thanks|thank|how|what|who|bhai|kya|haan)$/i.test(finalText)) {
      const privacySql = isAdmin ? "" : " AND category NOT IN ('my_personal', 'personal')";
      const hit = await env.DB.prepare(
        `SELECT id FROM accounts WHERE (LOWER(username) = ? OR phone LIKE ? OR LOWER(email) = ?)${privacySql} LIMIT 1`
      ).bind(finalText.toLowerCase(), `${finalText}%`, finalText.toLowerCase()).first();
      if (hit) {
        await executeIntent({ action: "SEARCH_ID", query: finalText }, chatId, fromId, isAdmin, roles, env, finalText, bgTasks);
        await Promise.allSettled(bgTasks);
        return;
      }
    }

    trackModeRam.set(fromId, null);

    bgTasks.push(sendTyping(chatId, env));
    const intent = await askSmartBrain(finalText, fromId, isAdmin, env);
    if (intent.action === "ADD_BULK") {
      await stagePendingBatch(intent, fromId, chatId, userMsgId, isAdmin, env);
    } else {
      await executeIntent(intent, chatId, fromId, isAdmin, roles, env, finalText, bgTasks);
    }
    await Promise.allSettled(bgTasks);
  } catch (err) {
    if (String(err?.message || "").includes("no such")) {
      migrated = false;
      await ensureSchema(env);
    }
    if (chatIdForErr) {
      await sendTelegram(chatIdForErr, "⚠️ Something glitched, please try once more.", env).catch(() => {});
    }
    console.error("Update Error:", err);
  }
}

// ===================== SELLER QUOTA PANEL =====================
async function handleSellerScopedMessage(text, sellerName, chatId, userMsgId, env) {
  if (/^(\/clear|clear\s*chat)$/i.test(text)) return executeSellerClearChat(chatId, userMsgId, sellerName, env);
  if (/^(\/start|\/menu|menu|home|dashboard)$/i.test(text)) return sendSellerQuotaMenu(sellerName, chatId, env, "", FX_CONFETTI);
  if (/^(\/all|all|all list)$/i.test(text)) return sendSellerQuotaList(sellerName, "all", 0, chatId, env);
  if (/^(\/notactive|not\s*active)$/i.test(text)) return sendSellerQuotaList(sellerName, "not_active", 0, chatId, env);
  if (/^(\/stock|stock|\/verified|verified)$/i.test(text)) return sendSellerQuotaList(sellerName, "stock", 0, chatId, env);
  if (/^(\/unverified|unverified)$/i.test(text)) return sendSellerQuotaList(sellerName, "unverified", 0, chatId, env);

  const lines = text.split(/\r?\n/).map((l) =>
    l.replace(/^(?:USERNAME|USER|PASSWORD|PASS|MAIL|EMAIL|GMAIL|M-NO|MNO|NOM|NO|NUMBER|MOBILE|SELLER)\s*[-:]\s*/i, "").trim()
  ).filter(Boolean);

  let candUser = null, candPass = null;
  if (lines.length >= 2 && !/\s/.test(lines[0]) && !/\s/.test(lines[1])) {
    candUser = lines[0]; candPass = lines[1];
  } else if (lines.length === 1) {
    const toks = lines[0].split(/\s+/);
    if (toks.length === 2 && !/^(?:no|num|number|phone|mail|email|search|find)$/i.test(toks[0])) {
      candUser = toks[0]; candPass = toks[1];
    }
  }

  if (candUser && candPass) {
    const row = await env.DB.prepare(
      "SELECT * FROM accounts WHERE LOWER(username) = ? AND UPPER(supplier) = ? AND category NOT IN ('my_personal', 'personal') LIMIT 1"
    ).bind(candUser.toLowerCase(), sellerName).first();

    if (row) {
      if (resolveBucket(row) === "sold") {
        return sendTelegram(chatId, `⚠️ <b>ID #${row.id}</b> (<code>${escapeHtml(row.username)}</code>) is already <b>SOLD</b>.`, env, [[{ text: "🏠 MENU", callback_data: "qmenu:main" }]]);
      }
      await env.DB.prepare("INSERT OR REPLACE INTO bot_meta (k, v) VALUES (?, ?)")
        .bind(`qpw_${sellerName}_${row.id}`, candPass)
        .run();

      const card = formatSellerQuotaCard(row, candPass);
      return sendTelegram(
        chatId,
        `🔐 <b>UPDATE STATUS FOR #${row.id}</b>\n\n${card}\n\n<i>Tap below after verification:</i>`,
        env,
        [
          [{ text: "🟢 STOCK", callback_data: `qset:stock:${row.id}` }, { text: "❌ UNVERIFIED", callback_data: `qset:unverified:${row.id}` }],
          [{ text: "🏠 MENU", callback_data: "qmenu:main" }],
        ]
      );
    }
    return sendTelegram(chatId, `📭 Username <code>${escapeHtml(candUser)}</code> not found in your <b>${sellerName}</b> quota.`, env, [[{ text: "🏠 MENU", callback_data: "qmenu:main" }]]);
  }

  const q = text.replace(/^(?:no|num|number|phone|mail|email|search|find)\s+/i, "").trim();
  const res = /^\d{4,6}$/.test(q)
    ? await env.DB.prepare(
        "SELECT * FROM accounts WHERE UPPER(supplier) = ? AND category NOT IN ('my_personal', 'personal') AND (phone LIKE ? OR LOWER(username) LIKE ?) ORDER BY id DESC LIMIT 20"
      ).bind(sellerName, `${q}%`, `%${q.toLowerCase()}%`).all()
    : await env.DB.prepare(
        "SELECT * FROM accounts WHERE UPPER(supplier) = ? AND category NOT IN ('my_personal', 'personal') AND (phone LIKE ? OR LOWER(email) LIKE ? OR LOWER(username) LIKE ? OR LOWER(COALESCE(sub_user,'')) LIKE ?) ORDER BY id DESC LIMIT 20"
      ).bind(sellerName, `%${q}%`, `%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`).all();

  const rows = res.results || [];
  if (!rows.length) return sendTelegram(chatId, `📭 No IDs found in your quota for <code>${escapeHtml(q)}</code>.`, env, [[{ text: "🏠 MENU", callback_data: "qmenu:main" }]]);

  const passes = await Promise.all(rows.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
  if (rows.length === 1) {
    const r = rows[0];
    const btns = resolveBucket(r) === "sold"
      ? [[{ text: "🧹 CLEAR", callback_data: "qclear:all" }, { text: "🏠 MENU", callback_data: "qmenu:main" }]]
      : [
          [{ text: "🟢 STOCK", callback_data: `qset:stock:${r.id}` }, { text: "❌ UNVERIFIED", callback_data: `qset:unverified:${r.id}` }],
          [{ text: "🧹 CLEAR", callback_data: "qclear:all" }, { text: "🏠 MENU", callback_data: "qmenu:main" }],
        ];
    return sendTelegram(chatId, formatSellerQuotaCard(r, passes[0]), env, btns);
  }

  await sendChunkedCards(
    chatId,
    `🔍 <b>${sellerName} SEARCH (${rows.length})</b>\n━━━━━━━━━━━━━━━━━━\n\n`,
    rows.map((r, i) => formatSellerQuotaCard(r, passes[i])),
    [[{ text: "🧹 CLEAR CHAT", callback_data: "qclear:all" }, { text: "🏠 MENU", callback_data: "qmenu:main" }]],
    env
  );
}

async function applySellerStatusUpdate(sellerName, targetBucket, id, chatId, msgId, roles, env) {
  const row = await env.DB.prepare(
    "SELECT * FROM accounts WHERE id = ? AND UPPER(supplier) = ? AND category NOT IN ('my_personal', 'personal')"
  ).bind(id, sellerName).first();

  if (!row) return sendTelegram(chatId, "❌ ID not found in your quota.", env);
  if (resolveBucket(row) === "sold") {
    return editTelegramText(chatId, msgId, `⚠️ <b>ID #${row.id}</b> is already <b>SOLD</b> and cannot be changed.`, [[{ text: "🏠 MENU", callback_data: "qmenu:main" }]], env);
  }

  recentIdsRam = null;
  const pwMeta = await env.DB.prepare("SELECT v FROM bot_meta WHERE k = ?").bind(`qpw_${sellerName}_${row.id}`).first();
  let newEncPass = row.password_enc;
  let plainPass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);

  if (pwMeta?.v) {
    plainPass = pwMeta.v;
    newEncPass = await encryptText(plainPass, env.ENCRYPTION_KEY);
    await env.DB.prepare("DELETE FROM bot_meta WHERE k = ?").bind(`qpw_${sellerName}_${row.id}`).run();
  }

  const now = Date.now();
  if (targetBucket === "stock") {
    await env.DB.prepare(
      "UPDATE accounts SET password_enc = ?, category = 'stock', status = 'verified', shared_with = NULL, shared_at = NULL, guarantee_days = 0, guarantee_end_at = NULL WHERE id = ?"
    ).bind(newEncPass, row.id).run();
  } else {
    await env.DB.prepare(
      "UPDATE accounts SET password_enc = ?, category = 'unverified', status = 'unverified' WHERE id = ?"
    ).bind(newEncPass, row.id).run();
  }

  const updated = await findAccount(row.id, null, env);
  const card = formatSellerQuotaCard(updated, plainPass);
  const doneLabel = targetBucket === "stock" ? "✅ <b>MOVED TO STOCK!</b> <i>(Admin notified)</i>" : "❌ <b>MARKED AS UNVERIFIED!</b>";

  await editTelegramText(chatId, msgId, `${doneLabel}\n\n${card}`, [[{ text: "🧹 CLEAR CHAT", callback_data: "qclear:all" }, { text: "🏠 MENU", callback_data: "qmenu:main" }]], env);

  if (targetBucket === "stock" && roles.adminId) {
    const adminCard = formatIdCard(updated, plainPass, now, true);
    await sendTelegram(
      roles.adminId,
      `🟢 <b>SELLER STOCK UPDATE!</b>\n<b>${sellerName}</b> verified &amp; moved ID #${updated.id} to <b>STOCK</b>:\n\n${adminCard}`,
      env,
      buildIdCardButtons(String(updated.id), true, false),
      FX_CONFETTI
    );
  }
}

async function sendSellerQuotaMenu(sellerName, chatId, env, prefix = "", effectId = null) {
  const { results } = await env.DB.prepare(
    "SELECT status, category, shared_with FROM accounts WHERE UPPER(supplier) = ? AND category NOT IN ('my_personal', 'personal')"
  ).bind(sellerName).all();
  const rows = results || [];
  let notAct = 0, stock = 0, unv = 0;
  for (const r of rows) {
    const b = resolveBucket(r);
    if (b === "not_active") notAct++;
    else if (b === "unverified") unv++;
    else if (b === "stock" || b === "sold") stock++;
  }

  const statsLines = formatMenuStatsLines([
    ["ALL LIST", rows.length],
    ["NOT ACTIVE", notAct],
    ["STOCK", stock],
    ["UNVERIFIED", unv],
  ]);

  return sendTelegram(chatId, `${prefix}` + [
    `⚡ <b>${sellerName} QUOTA PANEL</b>`,
    `━━━━━━━━━━━━━━━━━━`,
    ...statsLines,
    `━━━━━━━━━━━━━━━━━━`,
    `<i>Send <b>username + password</b> to verify &amp; move to STOCK:</i>`,
  ].join("\n"), env, [
    [{ text: `📋 ALL LIST (${rows.length})`, callback_data: "qlist:all:0" }, { text: `⏳ NOT ACTIVE (${notAct})`, callback_data: "qlist:not_active:0" }],
    [{ text: `🟢 STOCK (${stock})`, callback_data: "qlist:stock:0" }, { text: `❌ UNVERIFIED (${unv})`, callback_data: "qlist:unverified:0" }],
    [{ text: "🧹 CLEAR CHAT", callback_data: "qclear:all" }],
  ], effectId || (prefix ? FX_CONFETTI : null));
}

async function sendSellerQuotaList(sellerName, mode, offset, chatId, env) {
  const limit = 10;
  let filterSql = "", title = `📋 ${sellerName} — ALL LIST`;
  if (mode === "not_active") {
    filterSql = " AND (category = 'not_active' OR status = 'not_active') AND status != 'unverified' AND category NOT IN ('sold', 'unverified') AND shared_with IS NULL";
    title = `⏳ ${sellerName} — NOT ACTIVE`;
  } else if (mode === "stock") {
    filterSql = " AND status NOT IN ('unverified', 'not_active') AND category NOT IN ('unverified', 'not_active')";
    title = `🟢 ${sellerName} — STOCK`;
  } else if (mode === "unverified") {
    filterSql = " AND (status = 'unverified' OR category = 'unverified')";
    title = `❌ ${sellerName} — UNVERIFIED`;
  }

  const [countRes, rowsRes] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) as c FROM accounts WHERE UPPER(supplier) = ? AND category NOT IN ('my_personal', 'personal')${filterSql}`).bind(sellerName),
    env.DB.prepare(`SELECT * FROM accounts WHERE UPPER(supplier) = ? AND category NOT IN ('my_personal', 'personal')${filterSql} ORDER BY id DESC LIMIT ? OFFSET ?`).bind(sellerName, limit, offset),
  ]);

  const total = Number(countRes?.results?.[0]?.c || 0);
  const results = rowsRes?.results || [];
  if (!results.length) return sendTelegram(chatId, `<b>${title}</b>\n━━━━━━━━━━━━━━━━━━\n📭 No IDs in this list.`, env, [[{ text: "🏠 MENU", callback_data: "qmenu:main" }]]);

  const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
  const navRow = [];
  if (offset > 0) navRow.push({ text: "⬅️ Prev", callback_data: `qlist:${mode}:${Math.max(0, offset - limit)}` });
  if (offset + limit < total) navRow.push({ text: "Next ➡️", callback_data: `qlist:${mode}:${offset + limit}` });
  navRow.push({ text: "🏠 MENU", callback_data: "qmenu:main" });

  await sendChunkedCards(
    chatId,
    `<b>${title} (${total})</b>\n━━━━━━━━━━━━━━━━━━\n\n`,
    results.map((r, i) => formatSellerQuotaCard(r, passes[i])),
    [navRow, [{ text: "🧹 CLEAR CHAT", callback_data: "qclear:all" }]],
    env
  );
}

// ===================== PENDING BATCH STAGING =====================
async function stagePendingBatch(batch, fromId, chatId, userMsgId, isAdmin, env) {
  const items = (batch.items || []).slice(0, 30);
  if (!items.length) return;

  const tok = Date.now().toString(36).slice(-6);
  await env.DB.prepare("INSERT OR REPLACE INTO bot_meta (k, v) VALUES (?, ?)")
    .bind(`pend_${fromId}`, JSON.stringify({ tok, userMsgId, items, soldDays: Number(batch.soldDays) || 0 }))
    .run();

  const counts = {};
  for (const it of items) counts[normalizeSeller(it.supplier)] = (counts[normalizeSeller(it.supplier)] || 0) + 1;
  const breakdown = Object.entries(counts).map(([k, v]) => `• ${k === "UNKNOWN" ? "❓" : "🏷️"} <b>${k}:</b> ${v} ID(s)`).join("\n");

  const subPreview = items.filter((it) => it.sub_user).slice(0, 3)
    .map((it) => `<code>${escapeHtml(it.username)}</code> → USER: <b>${escapeHtml(it.sub_user)}</b>`)
    .join("\n");

  const msg = [
    `📥 <b>${items.length} ID${items.length > 1 ? "s" : ""} DETECTED — READY TO SAVE</b>`,
    `━━━━━━━━━━━━━━━━━━`,
    breakdown,
    subPreview ? `\n${subPreview}` : "",
    batch.soldDays > 0 ? `\n⏳ Detected Days: <b>${batch.soldDays}d</b>` : "",
    `━━━━━━━━━━━━━━━━━━`,
    `<i>Auto-Sort saves under each Seller in <b>⏳ NOT ACTIVE</b> &amp; erases raw message:</i>`,
  ].filter(Boolean).join("\n");

  const buttons = isAdmin
    ? [
        [{ text: "🏷️ SELLERS → NOT ACTIVE (Auto-Sort)", callback_data: `pb:auto:${tok}` }],
        [{ text: "👤 MY PERSONAL", callback_data: `pb:my_personal:${tok}` }, { text: "👥 PARTNER PERSONAL", callback_data: `pb:partner_personal:${tok}` }],
        [{ text: "🟢 STOCK", callback_data: `pb:stock:${tok}` }, { text: "🤝 SOLD", callback_data: `pb:askdays:${tok}` }],
        [{ text: "❌ UNVERIFIED", callback_data: `pb:unverified:${tok}` }, { text: "🗑️ Cancel", callback_data: `pb:cancel:${tok}` }],
      ]
    : [
        [{ text: "🏷️ SELLERS → NOT ACTIVE (Auto-Sort)", callback_data: `pb:auto:${tok}` }],
        [{ text: "🟢 STOCK", callback_data: `pb:stock:${tok}` }, { text: "🤝 SOLD", callback_data: `pb:askdays:${tok}` }],
        [{ text: "❌ UNVERIFIED", callback_data: `pb:unverified:${tok}` }, { text: "🗑️ Cancel", callback_data: `pb:cancel:${tok}` }],
      ];

  await sendTelegram(chatId, msg, env, buttons);
}

async function commitPendingBatch(fromId, chatId, menuMsgId, tok, mode, days, isAdmin, roles, env, bgTasks) {
  const meta = await env.DB.prepare("SELECT v FROM bot_meta WHERE k = ?").bind(`pend_${fromId}`).first();
  if (!meta?.v) return editTelegramText(chatId, menuMsgId, "⚠️ This batch was already saved or replaced.", [footerRow(false)], env);

  let pending;
  try { pending = JSON.parse(meta.v); } catch { return; }
  if (pending.tok !== tok) return editTelegramText(chatId, menuMsgId, "⚠️ This menu expired (a newer batch was sent).", [footerRow(false)], env);

  await env.DB.prepare("DELETE FROM bot_meta WHERE k = ?").bind(`pend_${fromId}`).run();

  if (mode === "cancel") {
    await deleteTelegramMessage(chatId, pending.userMsgId, env);
    return editTelegramText(chatId, menuMsgId, "🗑️ <b>Batch Cancelled.</b> Nothing saved.", [footerRow(false)], env);
  }

  const items = pending.items.map((it) => {
    let cat = mode === "auto" ? (it.category || "not_active") : mode;
    if (!isAdmin && (cat === "my_personal" || cat === "partner_personal")) cat = "not_active";
    return { ...it, category: cat };
  });

  const soldDays = mode === "sold" ? (days || pending.soldDays || 0) : (mode === "auto" ? (pending.soldDays || 0) : 0);
  const { saved, duplicates, sellerCount } = await saveBulkItemsToDb(items, soldDays, fromId, isAdmin, roles, env, bgTasks);
  await deleteTelegramMessage(chatId, pending.userMsgId, env);

  const lines = [];
  if (saved.length > 0) {
    await saveUndoState(fromId, {
      type: "delete_ids",
      ids: saved.map((s) => s.id),
      desc: `Removed ${saved.length} newly saved ID(s) (#${saved[0].id}${saved.length > 1 ? `-#${saved[saved.length - 1].id}` : ""}).`,
    }, env);

    const destLabel = mode === "auto" ? "NOT ACTIVE (Auto-Sorted)" : mode.replace("_", " ").toUpperCase() + (soldDays > 0 ? ` (${soldDays}d)` : "");
    lines.push(`✅ <b>${saved.length} ID${saved.length > 1 ? "s" : ""} Saved → ${escapeHtml(destLabel)}!</b>`);
    lines.push(`<i>Raw message above erased automatically.</i>`);
    lines.push(`━━━━━━━━━━━━━━━━━━`);
    for (const [sName, cnt] of Object.entries(sellerCount)) {
      lines.push(`• ${sName === "UNKNOWN" ? "❓" : "🏷️"} <b>${sName}:</b> ${cnt} ID(s)`);
    }
  } else {
    lines.push(`⚠️ <b>No new IDs saved.</b>`);
  }

  if (duplicates.length > 0) {
    lines.push(`\n⚠️ <b>${duplicates.length} Duplicate(s) Skipped:</b>`);
    for (const d of duplicates.slice(0, 10)) {
      if (!d.existing) lines.push(`• <code>${escapeHtml(d.username)}</code> (dup in message)`);
      else if (!isAdmin && isAdminPrivate(d.existing)) lines.push(`• <code>${escapeHtml(d.existing.username)}</code> (reserved)`);
      else lines.push(`• <b>#${d.existing.id}</b> <code>${escapeHtml(d.existing.username)}</code> (${resolveBucket(d.existing).toUpperCase()})`);
    }
  }

  const sellerNames = Object.keys(sellerCount);
  const jumpBtns = [];
  for (let i = 0; i < sellerNames.length; i += 2) {
    const row = [{ text: `${sellerNames[i] === "UNKNOWN" ? "❓" : "🏷️"} ${sellerNames[i]} (${sellerCount[sellerNames[i]]})`, callback_data: `sview:${sellerNames[i]}` }];
    if (sellerNames[i + 1]) row.push({ text: `${sellerNames[i + 1] === "UNKNOWN" ? "❓" : "🏷️"} ${sellerNames[i + 1]} (${sellerCount[sellerNames[i + 1]]})`, callback_data: `sview:${sellerNames[i + 1]}` });
    jumpBtns.push(row);
  }
  jumpBtns.push(footerRow(saved.length > 0));

  await editTelegramText(chatId, menuMsgId, lines.join("\n").slice(0, 4000), jumpBtns, env);
}

// ===================== CLICKABLE BUTTONS HANDLER =====================
async function handleCallback(cb, env, roles) {
  const fromId = String(cb.from?.id || "");
  const chatId = cb.message?.chat?.id;
  const msgId = cb.message?.message_id;

  const isCoreUser = !roles.allowed.length || roles.allowed.includes(fromId);
  const sellerScope = !isCoreUser ? (roles.sellerMap[fromId] || null) : null;

  if (!isCoreUser && !sellerScope) {
    await answerCallback(cb.id, "Access Denied!", env);
    return;
  }

  const parts = (cb.data || "").split(":");
  const cmd = parts[0];

  if (sellerScope) {
    if (cmd === "qmenu") { await answerCallback(cb.id, "Menu", env); await sendSellerQuotaMenu(sellerScope, chatId, env); }
    else if (cmd === "qlist") { await answerCallback(cb.id, "Loading...", env); await sendSellerQuotaList(sellerScope, parts[1] || "all", Number(parts[2]) || 0, chatId, env); }
    else if (cmd === "qset") {
      await answerCallback(cb.id, parts[1] === "stock" ? "Moving to STOCK..." : "Marking Unverified...", env);
      await applySellerStatusUpdate(sellerScope, parts[1], Number(parts[2]), chatId, msgId, roles, env);
    } else if (cmd === "qclear") {
      await answerCallback(cb.id, "Clearing...", env);
      await executeSellerClearChat(chatId, msgId, sellerScope, env);
    } else {
      await answerCallback(cb.id, "⛔ Read-only quota access.", env, true);
    }
    return;
  }

  const isAdmin = !roles.adminId || fromId === roles.adminId;
  const bgTasks = [];

  switch (cmd) {
    case "chat": {
      if (parts[1] === "clear") { await answerCallback(cb.id, "Clearing...", env); await executeClearChat(chatId, msgId, isAdmin, env); }
      break;
    }

    case "undo": {
      await answerCallback(cb.id, "Undoing...", env);
      await executeUndoLast(fromId, chatId, env);
      break;
    }

    case "pb": {
      const action = parts[1];
      if (action === "sold") {
        await answerCallback(cb.id, `Saving as SOLD (${parts[2]}d)...`, env);
        await commitPendingBatch(fromId, chatId, msgId, parts[3], "sold", Number(parts[2]) || 1, isAdmin, roles, env, bgTasks);
      } else if (action === "askdays") {
        const tok = parts[2];
        await answerCallback(cb.id, "Select Days", env);
        await editTelegramMarkup(chatId, msgId, [
          [
            { text: "1 Day", callback_data: `pb:sold:1:${tok}` },
            { text: "2 Days", callback_data: `pb:sold:2:${tok}` },
            { text: "4 Days", callback_data: `pb:sold:4:${tok}` },
            { text: "6 Days", callback_data: `pb:sold:6:${tok}` },
          ],
          [{ text: "⬅️ Back", callback_data: `pb:back:${tok}` }],
        ], env);
      } else if (action === "back") {
        const tok = parts[2];
        await answerCallback(cb.id, "Back", env);
        const backBtns = isAdmin
          ? [
              [{ text: "🏷️ SELLERS → NOT ACTIVE (Auto-Sort)", callback_data: `pb:auto:${tok}` }],
              [{ text: "👤 MY PERSONAL", callback_data: `pb:my_personal:${tok}` }, { text: "👥 PARTNER PERSONAL", callback_data: `pb:partner_personal:${tok}` }],
              [{ text: "🟢 STOCK", callback_data: `pb:stock:${tok}` }, { text: "🤝 SOLD", callback_data: `pb:askdays:${tok}` }],
              [{ text: "❌ UNVERIFIED", callback_data: `pb:unverified:${tok}` }, { text: "🗑️ Cancel", callback_data: `pb:cancel:${tok}` }],
            ]
          : [
              [{ text: "🏷️ SELLERS → NOT ACTIVE (Auto-Sort)", callback_data: `pb:auto:${tok}` }],
              [{ text: "🟢 STOCK", callback_data: `pb:stock:${tok}` }, { text: "🤝 SOLD", callback_data: `pb:askdays:${tok}` }],
              [{ text: "❌ UNVERIFIED", callback_data: `pb:unverified:${tok}` }, { text: "🗑️ Cancel", callback_data: `pb:cancel:${tok}` }],
            ];
        await editTelegramMarkup(chatId, msgId, backBtns, env);
      } else {
        const tok = parts[2];
        if (!isAdmin && (action === "my_personal" || action === "partner_personal")) {
          await answerCallback(cb.id, "⛔ Only Admin can manage Personal lists!", env, true);
          break;
        }
        await answerCallback(cb.id, action === "cancel" ? "Cancelled" : "Saving & Sorting...", env);
        await commitPendingBatch(fromId, chatId, msgId, tok, action, 0, isAdmin, roles, env, bgTasks);
      }
      break;
    }

    case "menu": {
      await answerCallback(cb.id, "Menu", env);
      trackModeRam.set(fromId, null);
      sellerAddRam.set(fromId, null);
      const { msg, buttons } = await buildMainMenu(env, isAdmin);
      await sendTelegram(chatId, msg, env, buttons);
      break;
    }

    case "smenu": {
      const idArg = parts[1];
      await answerCallback(cb.id, "Select Seller", env);
      await editTelegramMarkup(chatId, msgId, [
        [{ text: "HARDIK", callback_data: `sset:HARDIK:${idArg}` }, { text: "MANISH", callback_data: `sset:MANISH:${idArg}` }],
        [{ text: "ANUJ", callback_data: `sset:ANUJ:${idArg}` }, { text: "RAKESH", callback_data: `sset:RAKESH:${idArg}` }],
        [{ text: "❓ UNKNOWN", callback_data: `sset:UNKNOWN:${idArg}` }, { text: "📂 Sellers Menu", callback_data: "sellers:menu" }],
        [{ text: "⬅️ Back", callback_data: `backcard:${idArg}` }],
      ], env);
      break;
    }

    case "sset": {
      const seller = normalizeSeller(parts[1]);
      await answerCallback(cb.id, `Moved to ${seller}`, env);
      await applySellerChange(parseIdRange(parts[2]), seller, chatId, msgId, fromId, isAdmin, env);
      break;
    }

    case "reset": {
      if (!isAdmin) { await answerCallback(cb.id, "⛔ Only Admin can reset!", env, true); break; }
      const step = parts[1];
      if (step === "step1") { await answerCallback(cb.id, "Check 1 / 3", env); await sendResetStep1(chatId, msgId, env); }
      else if (step === "step2") {
        await answerCallback(cb.id, "Check 2 / 3", env);
        await editTelegramText(chatId, msgId, [
          `🚨 <b>RESET ALL — CHECK 2 / 3</b>`,
          `━━━━━━━━━━━━━━━━━━`,
          `Are you 100% sure?`,
          `All IDs and history will be wiped and restarted from <b>#1</b>.`,
          `\n<i>A full Excel (.csv) backup file will be sent right before deletion.</i>`,
        ].join("\n"), [[{ text: "⚠️ Yes, I am Sure (2/3)", callback_data: "reset:step3" }], [{ text: "❌ Cancel", callback_data: "reset:cancel" }]], env);
      } else if (step === "step3") {
        await answerCallback(cb.id, "Final Check 3 / 3", env);
        await editTelegramText(chatId, msgId, [
          `💣 <b>RESET ALL — FINAL CHECK (3 / 3)</b>`,
          `━━━━━━━━━━━━━━━━━━`,
          `1️⃣ Generate &amp; send full backup file (.csv)`,
          `2️⃣ Permanently DELETE ALL data &amp; reset IDs to #1`,
        ].join("\n"), [[{ text: "🗑️ CONFIRM & DELETE ALL (3/3)", callback_data: "reset:confirm" }], [{ text: "❌ Cancel", callback_data: "reset:cancel" }]], env);
      } else if (step === "cancel") {
        await answerCallback(cb.id, "Cancelled", env);
        await editTelegramText(chatId, msgId, "✅ <b>Reset Cancelled.</b> All data is safe!", [footerRow(false)], env);
      } else if (step === "confirm") {
        if (resetInProgress) { await answerCallback(cb.id, "Reset already running...", env, true); break; }
        await answerCallback(cb.id, "Creating backup & resetting...", env);
        await executeFullBackupAndReset(chatId, msgId, env);
      }
      break;
    }

    case "sellers": {
      await answerCallback(cb.id, "Sellers", env);
      sellerAddRam.set(fromId, null);
      const { msg, buttons } = await buildSellersMenu(env, isAdmin);
      await sendTelegram(chatId, msg, env, buttons);
      break;
    }

    case "sview": {
      await answerCallback(cb.id, parts[1], env);
      sellerAddRam.set(fromId, null);
      await sendSellerHub(parts[1], chatId, isAdmin, env);
      break;
    }

    case "slist": {
      await answerCallback(cb.id, "Loading...", env);
      await sendSellerBucketList(parts[1], parts[2] || "all", Number(parts[3]) || 0, chatId, isAdmin, env);
      break;
    }

    case "sadd": {
      const seller = normalizeSeller(parts[1]);
      await answerCallback(cb.id, `Add to ${seller}`, env);
      sellerAddRam.set(fromId, seller);
      trackModeRam.set(fromId, null);
      await sendTelegram(chatId, [
        `➕ <b>ADD IDs TO ${escapeHtml(seller)}</b>`,
        `━━━━━━━━━━━━━━━━━━`,
        `Paste up to <b>20+ IDs</b> now (saved in <b>⏳ NOT ACTIVE</b> under <b>${escapeHtml(seller)}</b> &amp; raw message deleted):`,
        ``,
        `• 4-line blocks (e.g. <code>8175887878 BY ${seller}/SEETARAM</code>)`,
        `• Single lines: <code>user1 pass1</code> or <code>user1 pass1 mail@gmail.com 9876543210</code>`,
      ].join("\n"), env, [[{ text: `⬅️ Back to ${seller}`, callback_data: `sview:${seller}` }, { text: "🏠 MENU", callback_data: "menu:main" }]]);
      break;
    }

    case "list": {
      await answerCallback(cb.id, "Loading...", env);
      await sendBucketList(parts[1] || "stock", Number(parts[2]) || 0, chatId, isAdmin, env);
      break;
    }

    case "track": {
      await answerCallback(cb.id, "Tracker", env);
      await openTracker(parts[1] || "number", chatId, fromId, isAdmin, env);
      break;
    }

    case "tn": {
      await answerCallback(cb.id, "Searching...", env);
      const row = await findAccount(Number(parts[1]), null, env);
      if (!row || (!isAdmin && isAdminPrivate(row))) await sendTelegram(chatId, "❌ Number not found.", env);
      else if (row.phone) await executeIntent({ action: "SEARCH_ID", query: row.phone }, chatId, fromId, isAdmin, roles, env, null, bgTasks);
      break;
    }

    case "tm": {
      await answerCallback(cb.id, "Searching...", env);
      const row = await findAccount(Number(parts[1]), null, env);
      if (!row || (!isAdmin && isAdminPrivate(row))) await sendTelegram(chatId, "❌ Email not found.", env);
      else if (row.email) await executeIntent({ action: "SEARCH_ID", query: row.email }, chatId, fromId, isAdmin, roles, env, null, bgTasks);
      break;
    }

    case "askdays": {
      const idArg = parts[1];
      const rows = (await Promise.all(parseIdRange(idArg).map((id) => findAccount(id, null, env)))).filter(Boolean);
      if (!rows.length) { await answerCallback(cb.id, "ID not found!", env); break; }
      if (!isAdmin && rows.some(isAdminPrivate)) { await answerCallback(cb.id, "Access Denied!", env); break; }
      const alreadySold = rows.find((r) => resolveBucket(r) === "sold");
      if (alreadySold && rows.length === 1) { await answerCallback(cb.id, `Already SOLD (#${alreadySold.id})!`, env, true); break; }

      await answerCallback(cb.id, "Select Days", env);
      await editTelegramMarkup(chatId, msgId, [
        [
          { text: "1 Day", callback_data: `solddays:1:${idArg}` },
          { text: "2 Days", callback_data: `solddays:2:${idArg}` },
          { text: "4 Days", callback_data: `solddays:4:${idArg}` },
          { text: "6 Days", callback_data: `solddays:6:${idArg}` },
        ],
        [{ text: "⬅️ Back", callback_data: `backcard:${idArg}` }],
      ], env);
      break;
    }

    case "backcard": {
      await answerCallback(cb.id, "Back", env);
      await editTelegramMarkup(chatId, msgId, buildIdCardButtons(parts[1], isAdmin, false), env);
      break;
    }

    case "solddays": {
      const days = Number(parts[1]) || 1;
      await answerCallback(cb.id, `Marking Sold (${days}d)...`, env);
      await applySellDays(parseIdRange(parts[2]), days, chatId, msgId, fromId, isAdmin, roles, env, bgTasks);
      break;
    }

    case "sb": {
      const bucket = parts[1];
      if (!isAdmin && (bucket === "my_personal" || bucket === "partner_personal")) {
        await answerCallback(cb.id, "⛔ Only Admin can manage Personal lists!", env, true);
        break;
      }
      await answerCallback(cb.id, "Updating...", env);
      await applyBucketChange(parseIdRange(parts[2]), bucket, chatId, msgId, fromId, isAdmin, roles, env, bgTasks);
      break;
    }
  }

  await Promise.allSettled(bgTasks);
}

// ===================== CORE DB BULK SAVE =====================
async function saveBulkItemsToDb(items, days, fromId, isAdmin, roles, env, bgTasks) {
  recentIdsRam = null;
  const now = Date.now();
  const endAt = days > 0 ? now + Math.round(days * 86400000) : null;

  const uniqueLowerNames = [...new Set(items.map((it) => it.username.toLowerCase()))];
  const placeholders = uniqueLowerNames.map(() => "?").join(",");
  const existRes = await env.DB.prepare(
    `SELECT id, username, category, status, shared_with, supplier FROM accounts WHERE LOWER(username) IN (${placeholders})`
  ).bind(...uniqueLowerNames).all();

  const existingMap = new Map();
  for (const r of (existRes.results || [])) existingMap.set(r.username.toLowerCase(), r);

  const batchSeen = new Set();
  const toInsert = [];
  const duplicates = [];

  for (const it of items) {
    const key = it.username.toLowerCase();
    if (existingMap.has(key)) { duplicates.push({ username: it.username, existing: existingMap.get(key) }); continue; }
    if (batchSeen.has(key)) { duplicates.push({ username: it.username, existing: null }); continue; }
    batchSeen.add(key);

    let cat = it.category || "not_active";
    if (!isAdmin && (cat === "my_personal" || cat === "partner_personal" || cat === "personal")) cat = "not_active";

    let st = "not_active";
    if (cat === "unverified") st = "unverified";
    else if (cat === "stock" || cat === "sold" || cat === "my_personal" || cat === "partner_personal") st = "verified";

    toInsert.push({
      ...it,
      supplier: normalizeSeller(it.supplier),
      sub_user: it.sub_user ? String(it.sub_user).trim().toUpperCase() : null,
      category: cat,
      status: st,
    });
  }

  let saved = [];
  if (toInsert.length > 0) {
    const encList = await Promise.all(toInsert.map((it) => encryptText(it.password, env.ENCRYPTION_KEY)));
    const stmts = toInsert.map((it, idx) => {
      const isSold = it.category === "sold";
      return env.DB.prepare(
        `INSERT INTO accounts (username, password_enc, supplier, status, guarantee_days, created_at, guarantee_end_at, email, phone, category, shared_with, shared_at, added_by, sub_user)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        it.username, encList[idx], it.supplier, it.status, isSold ? days : 0, now,
        isSold ? endAt : null, it.email || null, it.phone || null, it.category,
        isSold ? (isAdmin ? "Admin" : "Partner") : null, isSold ? now : null,
        isAdmin ? "Admin" : "Partner", it.sub_user
      );
    });

    const batchRes = await env.DB.batch(stmts);
    saved = toInsert.map((it, idx) => ({
      id: batchRes[idx]?.meta?.last_row_id,
      username: it.username, password: it.password, email: it.email, phone: it.phone,
      supplier: it.supplier, sub_user: it.sub_user, category: it.category, status: it.status,
      guarantee_end_at: it.category === "sold" ? endAt : null,
      shared_with: it.category === "sold" ? (isAdmin ? "Admin" : "Partner") : null,
    }));
  }

  const sellerCount = {};
  for (const s of saved) sellerCount[s.supplier] = (sellerCount[s.supplier] || 0) + 1;

  if (saved.length > 0) {
    const soldByPartner = !isAdmin ? saved.filter((s) => s.category === "sold") : [];
    const addedToPartnerPers = isAdmin ? saved.filter((s) => s.category === "partner_personal") : [];

    if (soldByPartner.length > 0 && roles.adminId) {
      const listTxt = soldByPartner.slice(0, 20).map((s) => `• <b>#${s.id}</b> <code>${escapeHtml(s.username)}</code> (${days > 0 ? `${days}d` : "No G."})`).join("\n");
      bgTasks.push(sendTelegram(roles.adminId, `🤝 <b>Partner Sold Alert! (${soldByPartner.length})</b>\n${listTxt}`, env, null, FX_FIRE));
    }
    if (addedToPartnerPers.length > 0 && roles.partnerId) {
      await sendChunkedCards(
        roles.partnerId,
        `👤 <b>Personal List Updated!</b>\nAdmin added ${addedToPartnerPers.length} ID(s) to your Personal list:\n\n`,
        addedToPartnerPers.map((s) => formatIdCard(s, s.password, now, false)),
        [footerRow(false)],
        env,
        FX_CONFETTI
      );
    }
  }

  return { saved, duplicates, sellerCount };
}

// ===================== RESET & BACKUP ENGINE =====================
async function sendResetStep1(chatId, msgId, env) {
  const countRes = await env.DB.prepare("SELECT COUNT(*) as c FROM accounts").first();
  const msg = [
    `⚠️ <b>RESET ALL — CHECK 1 / 3</b>`,
    `━━━━━━━━━━━━━━━━━━`,
    `This will permanently delete ALL data:`,
    `• Total IDs: <b>${Number(countRes?.c || 0)}</b>`,
    `• Backup: Full <b>.csv (Excel)</b> file sent before wiping.`,
    `\nDo you want to proceed?`,
  ].join("\n");
  const btns = [[{ text: "✅ Yes, Continue (1/3)", callback_data: "reset:step2" }], [{ text: "❌ Cancel", callback_data: "reset:cancel" }]];
  if (msgId) await editTelegramText(chatId, msgId, msg, btns, env);
  else await sendTelegram(chatId, msg, env, btns);
}

async function executeFullBackupAndReset(chatId, msgId, env) {
  resetInProgress = true;
  try {
    await editTelegramText(chatId, msgId, "⏳ <b>Generating full backup &amp; resetting database...</b>", [], env);
    const [accRes, ledRes] = await env.DB.batch([
      env.DB.prepare("SELECT * FROM accounts ORDER BY id ASC"),
      env.DB.prepare("SELECT * FROM ledger ORDER BY id ASC"),
    ]);
    const accounts = accRes?.results || [];
    const ledgerRows = ledRes?.results || [];

    if (accounts.length > 0 || ledgerRows.length > 0) {
      const csvEsc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const passes = await Promise.all(accounts.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
      const lines = [["ID", "USERNAME", "PASSWORD", "MAIL", "M-NO", "USER (SUB-NAME)", "BUCKET", "SELLER/SOURCE", "STATUS", "SOLD DAYS", "ADDED TIME (IST)", "GUARANTEE END (IST)", "ADDED BY"].map(csvEsc).join(",")];
      accounts.forEach((r, i) => {
        lines.push([
          r.id, r.username, passes[i], r.email || "", r.phone || "", r.sub_user || "",
          resolveBucket(r).toUpperCase(), normalizeSeller(r.supplier), r.status || "not_active",
          r.guarantee_days || 0, formatIST(r.created_at), r.guarantee_end_at ? formatIST(r.guarantee_end_at) : "", r.added_by || "",
        ].map(csvEsc).join(","));
      });
      if (ledgerRows.length > 0) {
        lines.push("", ["LEDGER_ID", "PERSON", "DELTA", "NOTE", "TIME (IST)"].map(csvEsc).join(","));
        for (const l of ledgerRows) lines.push([l.id, l.person, l.delta, l.note || "", formatIST(l.created_at)].map(csvEsc).join(","));
      }
      const uploaded = await sendDocument(chatId, "\uFEFF" + lines.join("\n"), `JarviisX_FULL_BACKUP_${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.csv`, `📦 Full Backup Before Reset (${accounts.length} IDs)`, env);
      if (!uploaded) {
        await editTelegramText(chatId, msgId, "❌ <b>Backup upload failed!</b> Reset aborted.", [footerRow(false)], env);
        return;
      }
    }

    await env.DB.batch([
      env.DB.prepare("DELETE FROM accounts"),
      env.DB.prepare("DELETE FROM ledger"),
      env.DB.prepare("DELETE FROM chat_history"),
      env.DB.prepare("DELETE FROM processed_messages"),
    ]);
    await env.DB.prepare("DELETE FROM sqlite_sequence").run().catch(() => {});

    seenRam.clear();
    historyRam.clear();
    trackModeRam.clear();
    sellerAddRam.clear();
    recentIdsRam = null;

    await editTelegramText(chatId, msgId, [
      `✅ <b>RESET ALL COMPLETE!</b>`,
      `━━━━━━━━━━━━━━━━━━`,
      accounts.length > 0 ? `📦 Backup sent above (<b>${accounts.length} IDs</b>)` : `📦 Database was already empty.`,
      `🗑️ All data deleted. Next ID starts at <b>#1</b>.`,
    ].join("\n"), [footerRow(false)], env);
  } catch (err) {
    console.error("Reset Error:", err);
    await editTelegramText(chatId, msgId, "⚠️ <b>Reset encountered an error.</b>", [footerRow(false)], env);
  } finally {
    resetInProgress = false;
  }
}

// ===================== VOICE TRANSCRIPTION =====================
async function transcribeVoice(fileId, env) {
  if (!fileId || !env.GROQ_API_KEY) return null;
  try {
    const fRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/getFile?file_id=${fileId}`);
    const filePath = (await fRes.json())?.result?.file_path;
    if (!filePath) return null;
    const audioBuf = await (await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_TOKEN}/${filePath}`)).arrayBuffer();
    const form = new FormData();
    form.append("file", new Blob([audioBuf], { type: "audio/ogg" }), "voice.ogg");
    form.append("model", "whisper-large-v3-turbo");
    form.append("prompt", "English, Hinglish, username, password, mail, mobile number, personal, not active, stock, sold, unverified, seller, Hardik, Manish, Anuj, Rakesh, unknown, undo, clear");
    const gRes = await fetchWithTimeout("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST", headers: { Authorization: `Bearer ${env.GROQ_API_KEY}` }, body: form,
    }, 8000);
    if (!gRes.ok) return null;
    return ((await gRes.json())?.text || "").trim();
  } catch {
    return null;
  }
}

// ===================== MANUAL SELLER BATCH PARSER =====================
function parseManualSellerBatch(text, sellerName, isAdmin) {
  const smart = parseSmartBlocks(text, isAdmin);
  if (smart && smart.items?.length) {
    smart.items.forEach((it) => { it.supplier = sellerName; });
    smart.fromSellerAdd = sellerName;
    return smart;
  }

  const rawLines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];
  const singleTokens = [];

  for (const raw of rawLines) {
    const line = raw
      .replace(/^[\d.)•\-*\s]+/, "")
      .replace(/^(?:USERNAME|USER|PASSWORD|PASS|MAIL|EMAIL|GMAIL|M-NO|MNO|NOM|NO|NUMBER|MOBILE|SELLER)\s*[-:]\s*/i, "")
      .trim();
    if (!line) continue;

    let sub_user = null;
    const slashTag = line.match(/\b(?:by\s+)?([a-zA-Z]+)\/([^\s|]+)/i);
    if (slashTag) sub_user = slashTag[2].toUpperCase();

    const cleanedLine = slashTag ? line.replace(slashTag[0], " ").trim() : line;
    const tokens = cleanedLine.includes("|") ? cleanedLine.split("|").map((s) => s.trim()).filter(Boolean) : cleanedLine.split(/\s+/);

    if (tokens.length >= 2) {
      let email = null, phone = null;
      const creds = [];
      for (const tok of tokens) {
        if (!email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(tok)) email = tok;
        else if (!phone && /^(?:\+?91)?(\d{7,12})$/.test(tok)) phone = tok.replace(/^\+?91(?=\d{10}$)/, "");
        else if (!/^(?:by|free|adhar|aadhar|unknown)$/i.test(tok)) creds.push(tok);
      }
      if (creds.length >= 2) items.push({ username: creds[0], password: creds[1], email, phone, supplier: sellerName, sub_user, status: "not_active", category: "not_active" });
    } else if (tokens.length === 1) singleTokens.push(tokens[0]);
  }

  if (!items.length && singleTokens.length >= 2 && singleTokens.length % 2 === 0) {
    for (let i = 0; i < singleTokens.length; i += 2) {
      items.push({ username: singleTokens[i], password: singleTokens[i + 1], email: null, phone: null, supplier: sellerName, sub_user: null, status: "not_active", category: "not_active" });
    }
  }

  if (!items.length) return null;
  return { action: "ADD_BULK", items: items.slice(0, 30), soldDays: 0, fromSellerAdd: sellerName };
}

// ===================== SMART BLOCK PARSER =====================
function parseSmartBlocks(text, isAdmin) {
  const rawLines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!rawLines.length) return null;

  const lines = rawLines.map((l) =>
    l.replace(/^(?:USERNAME|USER|PASSWORD|PASS|MAIL|EMAIL|GMAIL|M-NO|MNO|NOM|NO|NUMBER|MOBILE|SELLER)\s*[-:]\s*/i, "").trim()
  );

  const items = [];
  const used = new Set();

  const isEmailLine = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(s);
  const isDashEmailLine = (s) => /^(-|—|none|na|no)$/i.test(s);
  const matchPhoneLine = (s) => s.match(/^(?:\+?91[\s-]?)?(\d{7,12})(?:\s+(.*)|(?=[a-zA-Z])(.*))?$/);

  if (lines.length >= 4) {
    for (let i = 0; i <= lines.length - 4; i++) {
      if (used.has(i)) continue;
      const u = lines[i];
      const pMatch = lines[i + 1].match(/^(\S+)(?:\s*(?:>>|->|—|\|)\s*(reverified|reverify|verified|unverified)\b.*)?$/i);
      const l3 = lines[i + 2];
      const l4 = lines[i + 3];
      if (!u || /\s/.test(u) || isEmailLine(u) || !pMatch) continue;

      let email = null, phoneMatch = null;
      if ((isEmailLine(l3) || isDashEmailLine(l3)) && matchPhoneLine(l4)) {
        email = isEmailLine(l3) ? l3 : null;
        phoneMatch = matchPhoneLine(l4);
      } else if (matchPhoneLine(l3) && (isEmailLine(l4) || isDashEmailLine(l4))) {
        phoneMatch = matchPhoneLine(l3);
        email = isEmailLine(l4) ? l4 : null;
      }

      if (phoneMatch) {
        used.add(i); used.add(i + 1); used.add(i + 2); used.add(i + 3);
        const rawTag = ((phoneMatch[2] || phoneMatch[3] || "")).trim();
        const inlineTag = (pMatch[2] || "").toLowerCase();
        const isUnv = /^unv/i.test(inlineTag);
        const isVer = /^(?:ver|rev)/i.test(inlineTag) || /reverify|reverified/i.test(rawTag);
        const { supplier, sub_user } = parseSellerAndSubUser(rawTag);
        items.push({ username: u, password: pMatch[1], email, phone: phoneMatch[1], supplier, sub_user, status: isUnv ? "unverified" : (isVer ? "verified" : "not_active"), category: isUnv ? "unverified" : (isVer ? "stock" : "not_active") });
        i += 3;
      }
    }
  }

  if (lines.length >= 3) {
    for (let i = 0; i <= lines.length - 3; i++) {
      if (used.has(i) || used.has(i + 1) || used.has(i + 2)) continue;
      const u = lines[i];
      const pMatch = lines[i + 1].match(/^(\S+)(?:\s*(?:>>|->|—|\|)\s*(reverified|reverify|verified|unverified)\b.*)?$/i);
      const l3 = lines[i + 2];
      const phoneMatch = matchPhoneLine(l3);
      const isNamedTag = !phoneMatch && detectNamedSeller(l3) && /^\s*(?:by\s+)?[a-zA-Z]+(?:\/[^\s]+)?\s*$/i.test(l3);
      const isFreeTag = !phoneMatch && /^\s*(?:by\s+)?(?:free\s*a+d+h+a+r+|a+d+h+a+r+\s*free|unknown)(?:\/[^\s]+)?\s*$/i.test(l3);

      if (u && !/\s/.test(u) && !isEmailLine(u) && pMatch && (phoneMatch || isNamedTag || isFreeTag)) {
        used.add(i); used.add(i + 1); used.add(i + 2);
        const rawTag = phoneMatch ? ((phoneMatch[2] || phoneMatch[3] || "")).trim() : l3;
        const inlineTag = (pMatch[2] || "").toLowerCase();
        const isUnv = /^unv/i.test(inlineTag);
        const isVer = /^(?:ver|rev)/i.test(inlineTag) || /reverify|reverified/i.test(rawTag);
        const { supplier, sub_user } = parseSellerAndSubUser(rawTag);
        items.push({ username: u, password: pMatch[1], email: null, phone: phoneMatch ? phoneMatch[1] : null, supplier, sub_user, status: isUnv ? "unverified" : (isVer ? "verified" : "not_active"), category: isUnv ? "unverified" : (isVer ? "stock" : "not_active") });
        i += 2;
      }
    }
  }

  if (lines.length >= 2) {
    for (let i = 0; i <= lines.length - 2; i++) {
      if (used.has(i) || used.has(i + 1)) continue;
      const u = lines[i], l2 = lines[i + 1];
      const pMatch = l2.match(/^(\S+)\s*(?:>>|->|—|\|)\s*(reverified|reverify|verified|unverified)\b(.*)$/i) ||
                     l2.match(/^(\S+)\s+(reverified|reverify)\b(.*)$/i) ||
                     l2.match(/^(\S+)\s+(by\s+.+)$/i);
      if (u && !/\s/.test(u) && !isEmailLine(u) && pMatch) {
        const { supplier, sub_user } = parseSellerAndSubUser(pMatch[3] || pMatch[2] || "");
        const isStatus = /reverify|reverified|verified|unverified/i.test(pMatch[2]);
        const isFree = /(?:free\s*a+d+h+a+r+|a+d+h+a+r+\s*free|unknown)/i.test(l2);
        if (isStatus || supplier !== "UNKNOWN" || isFree) {
          used.add(i); used.add(i + 1);
          const stRaw = pMatch[2].toLowerCase();
          const isUnv = stRaw.startsWith("unv");
          const isVer = stRaw.startsWith("ver") || stRaw.startsWith("rev");
          items.push({ username: u, password: pMatch[1], email: null, phone: null, supplier, sub_user, status: isUnv ? "unverified" : (isVer ? "verified" : "not_active"), category: isUnv ? "unverified" : (isVer ? "stock" : "not_active") });
          i += 1;
        }
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    if (used.has(i)) continue;
    const rawLine = lines[i].replace(/^[\d.)•\-*\s]+/, "").trim();
    const hasEmail = /[^\s@]+@[^\s@]+\.[^\s@]+/.test(rawLine);
    const hasPhone = /(?:\+?91[\s-]?)?\b\d{7,12}\b/.test(rawLine);
    const byMatch = rawLine.match(/\bby\s+([^\s|]+(?:\s+free|\s+adhar|\s+aadhar)?)/i);
    const hasFreeAdhar = /\b(?:free\s*a+d+h+a+r+|a+d+h+a+r+\s*free)\b/i.test(rawLine);

    if (hasEmail || hasPhone || byMatch || hasFreeAdhar) {
      let supplier = "UNKNOWN", sub_user = null, stripped = rawLine;
      if (byMatch) {
        const parsed = parseSellerAndSubUser(byMatch[1]);
        supplier = parsed.supplier; sub_user = parsed.sub_user; stripped = stripped.replace(byMatch[0], " ");
      } else {
        const slashTok = stripped.match(/\b([a-zA-Z]+)\/([^\s|]+)/);
        if (slashTok) { supplier = normalizeSeller(slashTok[1]); sub_user = slashTok[2].toUpperCase(); stripped = stripped.replace(slashTok[0], " "); }
        else supplier = normalizeSeller(rawLine);
      }

      const tokens = stripped.includes("|") ? stripped.split("|").map((s) => s.trim()).filter(Boolean) : stripped.split(/\s+/);
      let email = null, phone = null;
      const creds = [];
      for (const tok of tokens) {
        if (!email && isEmailLine(tok)) email = tok;
        else if (!phone && /^(?:\+?91)?(\d{7,12})$/.test(tok)) phone = tok.replace(/^\+?91(?=\d{10}$)/, "");
        else if (!/^(?:by|free|adhar|aadhar|unknown|hardik|manish|anuj|rakesh|reverified|verified|unverified|>>)$/i.test(tok)) creds.push(tok);
      }

      if (creds.length >= 2) {
        used.add(i);
        const isUnv = /\bunverified\b/i.test(rawLine);
        const isVer = /\b(?:reverified|verified)\b/i.test(rawLine);
        items.push({ username: creds[0], password: creds[1], email, phone, supplier, sub_user, status: isUnv ? "unverified" : (isVer ? "verified" : "not_active"), category: isUnv ? "unverified" : (isVer ? "stock" : "not_active") });
      }
    }
  }

  if (!items.length) return null;

  const extraText = lines.filter((_, idx) => !used.has(idx)).join(" ").trim();
  const daysMatch = extraText.match(/(\d+)\s*(?:din|day|days|d)\b/i);
  const days = daysMatch ? Number(daysMatch[1]) : 0;

  let soldDays = 0;
  if (isAdmin && /\b(?:partner|dost)\s*personal\b/i.test(extraText)) items.forEach((it) => { it.category = "partner_personal"; it.status = "verified"; });
  else if (isAdmin && /\bpersonal\b/i.test(extraText)) items.forEach((it) => { it.category = "my_personal"; it.status = "verified"; });
  else if (/\b(?:unverified|kharab)\b/i.test(extraText)) items.forEach((it) => { it.category = "unverified"; it.status = "unverified"; });
  else if (/\bstock\b/i.test(extraText)) items.forEach((it) => { it.category = "stock"; it.status = "verified"; });
  else if (/\b(?:sell|sold)\b/i.test(extraText) || days > 0) {
    items.forEach((it) => { it.category = "sold"; it.status = "verified"; });
    soldDays = days;
  }

  const extraParsed = parseSellerAndSubUser(extraText);
  if (extraParsed.supplier !== "UNKNOWN") {
    items.forEach((it) => {
      if (it.supplier === "UNKNOWN") it.supplier = extraParsed.supplier;
      if (!it.sub_user && extraParsed.sub_user) it.sub_user = extraParsed.sub_user;
    });
  }

  return { action: "ADD_BULK", items: items.slice(0, 30), soldDays };
}

// ===================== INSTANT LOCAL SHORTCUTS =====================
function tryLocalRegex(text, isAdmin) {
  if (/^(\/sellers?|🏷️\s*sellers?|sellers?)$/i.test(text)) return { action: "SELLERS_MENU" };
  if (isAdmin && /^(👤\s*my\s*personal|my personal)$/i.test(text)) return { action: "LIST_IDS", bucket: "my_personal" };
  if (isAdmin && /^(👥\s*partner\s*personal|partner personal|dost personal)$/i.test(text)) return { action: "LIST_IDS", bucket: "partner_personal" };
  if (/^(\/personal|👤\s*personal|personal|personal list)$/i.test(text)) return { action: "LIST_IDS", bucket: isAdmin ? "my_personal" : "partner_personal" };
  if (/^(\/notactive|⏳\s*not\s*active|not\s*active|inactive)$/i.test(text)) return { action: "LIST_IDS", bucket: "not_active" };
  if (/^(\/stock|🟢\s*stock|stock|available)$/i.test(text)) return { action: "LIST_IDS", bucket: "stock" };
  if (/^(\/solds?|🤝\s*solds?|solds?|sold list)$/i.test(text)) return { action: "LIST_IDS", bucket: "sold" };
  if (/^(\/unverified|❌\s*unverified|unverified|kharab)$/i.test(text)) return { action: "LIST_IDS", bucket: "unverified" };
  if (/^(\/number|📱\s*number\s*track|number track|number|no track)$/i.test(text)) return { action: "OPEN_TRACK", mode: "number" };
  if (/^(\/gmail|📧\s*gmail\s*track|gmail track|gmail|mail track)$/i.test(text)) return { action: "OPEN_TRACK", mode: "gmail" };

  if (/^(free\s*a+d+h+a+r+|a+d+h+a+r+\s*free)$/i.test(text)) return { action: "SELLER_VIEW", seller: "UNKNOWN" };
  const sMatch = text.match(new RegExp(`^(${SELLERS_LIST.join("|")})(?:\\s+(not\\s*active|stock|sold|solds|unverified|all|total|list|ids|accounts?))?$`, "i"));
  if (sMatch) {
    const sName = sMatch[1].toUpperCase();
    const sub = (sMatch[2] || "").toLowerCase().replace(/\s+/g, "");
    if (!sub || sub === "total" || sub === "accounts" || sub === "account") return { action: "SELLER_VIEW", seller: sName };
    if (sub === "notactive") return { action: "SELLER_LIST", seller: sName, bucket: "not_active" };
    return { action: "SELLER_LIST", seller: sName, bucket: sub === "solds" ? "sold" : (sub === "list" || sub === "ids" ? "all" : sub) };
  }

  if (/^\d{4,13}$/.test(text) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return { action: "SEARCH_ID", query: text };
  const searchMatch = text.match(/^(?:no|num|number|phone|mail|email|gmail|search|find|track)\s+(\S+)$/i);
  if (searchMatch) return { action: "SEARCH_ID", query: searchMatch[1] };

  const getMatch = text.match(/^(?:id\s*#?|#)(\d+)$/i);
  if (getMatch) return { action: "GET_ID", ids: [Number(getMatch[1])] };

  const naMatch = text.match(/^(?:not\s*active|na)\s*#?(\d+)$/i) || text.match(/^(?:id\s*#?|#)(\d+)\s+(?:not\s*active|na)$/i);
  if (naMatch) return { action: "SET_BUCKET", ids: [Number(naMatch[1])], bucket: "not_active" };

  const stockMatch = text.match(/^stock\s*#?(\d+)$/i) || text.match(/^(?:id\s*#?|#)(\d+)\s+stock$/i);
  if (stockMatch) return { action: "SET_BUCKET", ids: [Number(stockMatch[1])], bucket: "stock" };

  const unvMatch = text.match(/^(?:unv|unverified|kharab)\s*#?(\d+)$/i) || text.match(/^(?:id\s*#?|#)(\d+)\s+(?:unv|unverified|kharab)$/i);
  if (unvMatch) return { action: "SET_BUCKET", ids: [Number(unvMatch[1])], bucket: "unverified" };

  const sellMatch = text.match(/^(?:sell|sold)\s+#?(\d+)(?:\s+(\d+)\s*(?:din|days?|d)?)?$/i);
  if (sellMatch) return { action: "SELL_ID", ids: [Number(sellMatch[1])], days: Number(sellMatch[2]) || 0 };

  if (isAdmin) {
    const persMatch = text.match(/^(?:personal|pers)\s*#?(\d+)$/i) || text.match(/^(?:id\s*#?|#)(\d+)\s+personal$/i);
    if (persMatch) return { action: "SET_BUCKET", ids: [Number(persMatch[1])], bucket: "my_personal" };
    const partnerPersMatch = text.match(/^(?:partner|dost)\s*#?(\d+)$/i);
    if (partnerPersMatch) return { action: "SET_BUCKET", ids: [Number(partnerPersMatch[1])], bucket: "partner_personal" };
  }

  const delMatch = text.match(/^(?:del|delete)\s*#?(\d+)$/i);
  if (delMatch) return { action: "DELETE_ID", ids: [Number(delMatch[1])] };
  return null;
}

// ===================== ANTI-HANG MULTI-ENGINE AI BRAIN =====================
async function getRecentDbSnapshot(env, isAdmin) {
  try {
    const now = Date.now();
    const privacyWhere = isAdmin ? "" : "WHERE category NOT IN ('my_personal', 'personal')";
    const { results } = await env.DB.prepare(
      `SELECT id, username, email, phone, supplier, sub_user, status, category, shared_with, guarantee_days, created_at FROM accounts ${privacyWhere} ORDER BY id DESC LIMIT 15`
    ).all();
    if (!results?.length) return "Database is empty.";
    return results.map((r) => `#${r.id} | user:${r.username} | no:${r.phone || "-"}${r.sub_user ? `(USER:${r.sub_user})` : ""} | seller:${normalizeSeller(r.supplier)} | bucket:${resolveBucket(r)} | g:${r.guarantee_days}d | ${timeAgo(r.created_at, now)}`).join("\n");
  } catch {
    return "Unavailable";
  }
}

async function getUserTone(fromId, env) {
  if (toneRam.has(fromId)) return toneRam.get(fromId);
  try {
    const row = await env.DB.prepare("SELECT v FROM bot_meta WHERE k = ?").bind(`tone_${fromId}`).first();
    const tone = row?.v || "Smart, witty, adaptable — match whatever language & tone the user uses";
    toneRam.set(fromId, tone);
    return tone;
  } catch {
    return "Smart, adaptable — match user's language and tone";
  }
}

async function askSmartBrain(userMessage, fromId, isAdmin, env) {
  let hist = historyRam.get(fromId);
  if (!hist) {
    try {
      const hRows = await env.DB.prepare("SELECT role, content FROM chat_history WHERE user_id = ? ORDER BY id DESC LIMIT 8").bind(fromId).all();
      hist = (hRows.results || []).reverse().map((h) => ({ role: h.role, content: h.content }));
    } catch { hist = []; }
    historyRam.set(fromId, hist);
  }

  const [dbSnapshot, userTone] = await Promise.all([getRecentDbSnapshot(env, isAdmin), getUserTone(fromId, env)]);
  const allowedBuckets = isAdmin ? "not_active/stock/my_personal/partner_personal/sold/unverified" : "not_active/stock/sold/unverified";

  const systemPrompt = `You are Jarviis, an ultra-intelligent AI companion & ID Manager.
ACTIVE PERSONA / TONE SETTING: ${userTone}

Sellers: HARDIK, MANISH, ANUJ, RAKESH, UNKNOWN.
Default bucket for new IDs is "not_active" (unless user explicitly says stock/sold/personal/unverified).
"BY HARDIK/SEETARAM" => SELLER=HARDIK, SUB_USER=SEETARAM. Otherwise UNKNOWN.

LIVE DATABASE SNAPSHOT:
${dbSnapshot}

Reply using ONE exact plain-text format (NO ** bold around keys):
1. ACTION: SELLERS_MENU
2. ACTION: SELLER_VIEW\nSELLER: <HARDIK/MANISH/ANUJ/RAKESH/UNKNOWN>
3. ACTION: SELLER_LIST\nSELLER: <...>\nBUCKET: <not_active/stock/all/sold/unverified>
4. ACTION: ADD_BULK\nBUCKET: <${allowedBuckets}>\nDAYS: <num or 0>\nITEMS:\n<user> | <pass> | <email or NONE> | <phone or NONE> | <SELLER> | <SUB_USER or NONE>
5. ACTION: SELL_ID\nIDS: <comma IDs>\nDAYS: <num or 0>
6. ACTION: SET_BUCKET\nIDS: <comma IDs>\nBUCKET: <${allowedBuckets}>
7. ACTION: SEARCH_ID\nQUERY: <query>
8. ACTION: LIST_IDS\nBUCKET: <${allowedBuckets}>
9. ACTION: DELETE_ID\nIDS: <comma IDs>
10. ACTION: SET_TONE\nTONE: <desc>\nREPLY: <confirm in new tone>
11. REPLY: <natural reply matching user's tone without "CHAT:" prefix>`;

  let lastErr = "";

  if (env.GEMINI_API_KEY) {
    const geminiPlan = [
      { id: "gemini-4-hydrogen", thinking: "LOW", timeout: 4500 },
      { id: "gemini-helium", thinking: "MINIMAL", timeout: 4500 },
      { id: "gemini-3.8-flash", thinking: "LOW", timeout: 4000 },
      { id: "gemini-3.5-flash-lite", thinking: "MINIMAL", timeout: 4000 },
    ];
    const fullPrompt = `${systemPrompt}\n\nRecent Chat:\n${hist.map((h) => `${h.role}: ${h.content}`).join("\n")}\n\nUser: "${userMessage}"`;

    for (const m of geminiPlan) {
      if (isModelOnCooldown(m.id)) continue;
      try {
        const res = await fetchWithTimeout(
          `https://generativelanguage.googleapis.com/v1beta/models/${m.id}:generateContent?key=${env.GEMINI_API_KEY}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: fullPrompt }] }],
              generationConfig: { thinkingConfig: { thinkingLevel: m.thinking }, maxOutputTokens: 2048 },
            }),
          },
          m.timeout
        );
        if (res.ok) {
          const raw = (await res.json())?.candidates?.[0]?.content?.parts?.[0]?.text || "";
          if (raw) return parseTextBrainOutput(raw);
          setModelCooldown(m.id, 3);
        } else { lastErr = `${m.id} (${res.status})`; setModelCooldown(m.id, res.status === 404 ? 60 : 3); }
      } catch { lastErr = `${m.id} (timeout)`; setModelCooldown(m.id, 3); }
    }
  }

  if (env.GROQ_API_KEY) {
    const groqModels = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
    const messages = [{ role: "system", content: systemPrompt }, ...hist, { role: "user", content: userMessage }];
    for (const model of groqModels) {
      if (isModelOnCooldown(model)) continue;
      try {
        const body = { model, messages, temperature: 0.4, max_completion_tokens: 1400 };
        if (model.includes("gpt-oss")) body.reasoning_effort = "low";
        else if (model.includes("qwen")) body.reasoning_effort = "none";
        const res = await fetchWithTimeout("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST", headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
        }, 5000);
        if (res.ok) {
          const raw = (await res.json())?.choices?.[0]?.message?.content || "";
          if (raw) return parseTextBrainOutput(raw);
        } else { lastErr = `Groq ${model} (${res.status})`; setModelCooldown(model, 2); }
      } catch { lastErr = `Groq ${model} (timeout)`; setModelCooldown(model, 2); }
    }
  }

  return { action: "CHAT", reply: `⚠️ AI temporarily busy (${lastErr}). Type /menu to use quick buttons.` };
}

function parseTextBrainOutput(rawText) {
  const clean = rawText.replace(/\*\*/g, "").trim();
  if (/ACTION:\s*SET_TONE/i.test(clean)) {
    const tone = clean.match(/TONE:\s*([^\n]+)/i)?.[1]?.trim();
    const reply = clean.match(/REPLY:\s*([\s\S]+)/i)?.[1]?.trim() || "Style updated!";
    if (tone) return { action: "SET_TONE", tone, reply };
  }
  if (/ACTION:\s*SELLERS_MENU/i.test(clean)) return { action: "SELLERS_MENU" };
  if (/ACTION:\s*SELLER_VIEW/i.test(clean)) return { action: "SELLER_VIEW", seller: normalizeSeller(clean.match(/SELLER:\s*([^\n]+)/i)?.[1]?.trim()) };
  if (/ACTION:\s*SELLER_LIST/i.test(clean)) return { action: "SELLER_LIST", seller: normalizeSeller(clean.match(/SELLER:\s*([^\n]+)/i)?.[1]?.trim()), bucket: clean.match(/BUCKET:\s*(\w+)/i)?.[1]?.toLowerCase() || "not_active" };
  if (/ACTION:\s*ADD_BULK/i.test(clean)) {
    const bucket = clean.match(/BUCKET:\s*(\w+)/i)?.[1]?.toLowerCase() || "not_active";
    const days = Number(clean.match(/DAYS:\s*(\d+)/i)?.[1]) || 0;
    const items = [];
    for (const rawLine of (clean.split(/ITEMS:/i)[1] || "").split("\n")) {
      const line = rawLine.replace(/^[\d.)•\-*\s]+/, "").trim();
      if (!line) continue;
      const parts = line.includes("|") ? line.split("|").map((s) => s.trim()) : line.split(/\s+/);
      const u = parts[0] || "", p = parts[1] || "";
      const em = parts[2] && !/^NONE$/i.test(parts[2]) ? parts[2] : null;
      const ph = parts[3] && !/^NONE$/i.test(parts[3]) ? parts[3].replace(/\D/g, "") : null;
      const parsedTag = parseSellerAndSubUser(parts[4] || "");
      const sub_user = parts[5] && !/^NONE$/i.test(parts[5]) ? parts[5].toUpperCase() : parsedTag.sub_user;
      if (u && p && !/^</.test(u)) items.push({ username: u, password: p, email: em, phone: ph, supplier: parsedTag.supplier, sub_user, category: bucket, status: bucket === "unverified" ? "unverified" : (bucket === "not_active" ? "not_active" : "verified") });
    }
    if (items.length > 0) return { action: "ADD_BULK", items: items.slice(0, 30), soldDays: bucket === "sold" ? days : 0 };
  }
  if (/ACTION:\s*SELL_ID/i.test(clean)) {
    const ids = (clean.match(/IDS?:\s*([^\n]+)/i)?.[1] || "").match(/\d+/g)?.map(Number) || [];
    if (ids.length) return { action: "SELL_ID", ids, days: Number(clean.match(/DAYS:\s*(\d+)/i)?.[1]) || 0 };
  }
  if (/ACTION:\s*SET_BUCKET/i.test(clean)) {
    const ids = (clean.match(/IDS?:\s*([^\n]+)/i)?.[1] || "").match(/\d+/g)?.map(Number) || [];
    if (ids.length) return { action: "SET_BUCKET", ids, bucket: clean.match(/BUCKET:\s*(\w+)/i)?.[1]?.toLowerCase() || "not_active" };
  }
  if (/ACTION:\s*SEARCH_ID/i.test(clean)) {
    const query = clean.match(/QUERY:\s*([^\n]+)/i)?.[1]?.trim();
    if (query) return { action: "SEARCH_ID", query };
  }
  if (/ACTION:\s*LIST_IDS/i.test(clean)) return { action: "LIST_IDS", bucket: clean.match(/BUCKET:\s*(\w+)/i)?.[1]?.toLowerCase() || "not_active" };
  if (/ACTION:\s*DELETE_ID/i.test(clean)) {
    const ids = (clean.match(/IDS?:\s*([^\n]+)/i)?.[1] || "").match(/\d+/g)?.map(Number) || [];
    if (ids.length) return { action: "DELETE_ID", ids };
  }
  const replyMatch = clean.match(/REPLY:\s*([\s\S]+)/i);
  if (replyMatch) return { action: "CHAT", reply: replyMatch[1].replace(/^(?:ACTION\s*:\s*CHAT\s*[:\-\n]*|CHAT\s*:\s*|REPLY\s*:\s*)+/i, "").trim() };
  return { action: "CHAT", reply: clean.replace(/^(?:ACTION\s*:\s*CHAT\s*[:\-\n]*|CHAT\s*:\s*|REPLY\s*:\s*)+/i, "").trim() || rawText.trim() };
}

// ===================== ACTION EXECUTOR =====================
async function executeIntent(intent, chatId, fromId, isAdmin, roles, env, userText, bgTasks = []) {
  const now = Date.now();

  if (intent.action === "SET_TONE") {
    toneRam.set(fromId, intent.tone);
    bgTasks.push(env.DB.prepare("INSERT OR REPLACE INTO bot_meta (k, v) VALUES (?, ?)").bind(`tone_${fromId}`, intent.tone).run());
    await sendTelegram(chatId, escapeHtml(intent.reply), env, [footerRow(false)]);
    if (userText) queueHistorySave(fromId, userText, intent.reply, env, bgTasks);
    return;
  }
  if (intent.action === "CHAT") {
    const reply = intent.reply || "How can I help you?";
    await sendTelegram(chatId, escapeHtml(reply), env, [footerRow(false)]);
    if (userText) queueHistorySave(fromId, userText, reply, env, bgTasks);
    return;
  }

  switch (intent.action) {
    case "SELLERS_MENU": { const { msg, buttons } = await buildSellersMenu(env, isAdmin); return sendTelegram(chatId, msg, env, buttons); }
    case "SELLER_VIEW": return sendSellerHub(intent.seller, chatId, isAdmin, env);
    case "SELLER_LIST": return sendSellerBucketList(intent.seller, intent.bucket || "all", 0, chatId, isAdmin, env);

    case "ADD_BULK": {
      const { saved, duplicates, sellerCount } = await saveBulkItemsToDb(intent.items, Number(intent.soldDays) || 0, fromId, isAdmin, roles, env, bgTasks);
      if (duplicates.length > 0) {
        const dLines = duplicates.slice(0, 15).map((d) => {
          if (!d.existing) return `• <code>${escapeHtml(d.username)}</code> (duplicate in message)`;
          if (!isAdmin && isAdminPrivate(d.existing)) return `• <code>${escapeHtml(d.existing.username)}</code> (reserved)`;
          return `• <b>#${d.existing.id}</b> <code>${escapeHtml(d.existing.username)}</code> (${resolveBucket(d.existing).toUpperCase()})`;
        });
        await sendTelegram(chatId, `⚠️ <b>${duplicates.length} Duplicate(s) Skipped:</b>\n${dLines.join("\n")}`, env);
      }
      if (!saved.length) return;

      await saveUndoState(fromId, { type: "delete_ids", ids: saved.map((s) => s.id), desc: `Removed ${saved.length} newly added ID(s).` }, env);

      const sellerSummary = Object.entries(sellerCount).map(([k, v]) => `${k} (${v})`).join(" | ");
      const header = `✅ <b>Added ${saved.length} ID(s) to ${escapeHtml(intent.fromSellerAdd || saved[0].supplier)} (⏳ NOT ACTIVE)</b>\n<i>Raw message erased automatically.</i>\n━━━━━━━━━━━━━━━━━━\n\n`;
      const firstId = saved[0].id, lastId = saved[saved.length - 1].id;
      const idArg = firstId === lastId ? String(firstId) : `${firstId}-${lastId}`;
      const buttons = [
        ...buildIdCardButtons(idArg, isAdmin, true),
        ...(intent.fromSellerAdd ? [[{ text: `➕ Add More (${intent.fromSellerAdd})`, callback_data: `sadd:${intent.fromSellerAdd}` }, { text: `🏷️ ${intent.fromSellerAdd}`, callback_data: `sview:${intent.fromSellerAdd}` }]] : []),
      ];

      await sendChunkedCards(chatId, header, saved.map((s) => formatIdCard(s, s.password, now, isAdmin)), buttons, env, FX_CONFETTI);
      if (userText) queueHistorySave(fromId, userText, `[Saved ${saved.length} IDs | ${sellerSummary}]`, env, bgTasks);
      return;
    }

    case "SELL_ID": {
      await applySellDays(intent.ids || [], intent.days || 0, chatId, null, fromId, isAdmin, roles, env, bgTasks);
      if (userText) queueHistorySave(fromId, userText, `[Sold IDs #${(intent.ids || []).join(",#")} for ${intent.days || 0}d]`, env, bgTasks);
      return;
    }

    case "SET_BUCKET": {
      const bucket = intent.bucket || "not_active";
      if (!isAdmin && (bucket === "my_personal" || bucket === "partner_personal" || bucket === "personal")) return sendTelegram(chatId, "⛔ Only Admin can manage Personal lists.", env);
      await applyBucketChange(intent.ids || [], bucket, chatId, null, fromId, isAdmin, roles, env, bgTasks);
      if (userText) queueHistorySave(fromId, userText, `[Moved IDs #${(intent.ids || []).join(",#")} to ${bucket}]`, env, bgTasks);
      return;
    }

    case "OPEN_TRACK": return openTracker(intent.mode || "number", chatId, fromId, isAdmin, env);

    case "SEARCH_ID": {
      const q = (intent.query || "").trim();
      if (!q) return sendTelegram(chatId, "❌ Please enter a Username, M-NO, or Mail.", env);
      const privacySql = isAdmin ? "" : " AND category NOT IN ('my_personal', 'personal')";
      const res = /^\d{4,6}$/.test(q)
        ? await env.DB.prepare(`SELECT * FROM accounts WHERE (phone LIKE ? OR LOWER(username) LIKE ?)${privacySql} ORDER BY id DESC LIMIT 20`).bind(`${q}%`, `%${q.toLowerCase()}%`).all()
        : await env.DB.prepare(`SELECT * FROM accounts WHERE (phone LIKE ? OR LOWER(email) LIKE ? OR LOWER(username) LIKE ? OR LOWER(COALESCE(sub_user,'')) LIKE ?)${privacySql} ORDER BY id DESC LIMIT 20`).bind(`%${q}%`, `%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`).all();

      const results = res.results || [];
      if (!results.length) return sendTelegram(chatId, `📭 No IDs found matching <code>${escapeHtml(q)}</code>.`, env, [footerRow(false)]);

      const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
      if (results.length <= 3) {
        for (let i = 0; i < results.length; i++) await sendTelegram(chatId, formatIdCard(results[i], passes[i], now, isAdmin), env, buildIdCardButtons(String(results[i].id), isAdmin, false));
      } else {
        await sendChunkedCards(chatId, `🔍 <b>SEARCH (${results.length}) — "${escapeHtml(q)}"</b>\n━━━━━━━━━━━━━━━━━━\n\n`, results.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)), [footerRow(false)], env);
      }
      return;
    }

    case "GET_ID": {
      const rows = (await Promise.all((intent.ids || []).map((id) => findAccount(id, null, env)))).filter((r) => r && (isAdmin || !isAdminPrivate(r)));
      if (!rows.length) return sendTelegram(chatId, "❌ ID not found.", env, [footerRow(false)]);
      const passes = await Promise.all(rows.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
      for (let i = 0; i < rows.length; i++) await sendTelegram(chatId, formatIdCard(rows[i], passes[i], now, isAdmin), env, buildIdCardButtons(String(rows[i].id), isAdmin, false));
      return;
    }

    case "LIST_IDS": return sendBucketList(intent.bucket || "not_active", 0, chatId, isAdmin, env);

    case "DELETE_ID": {
      recentIdsRam = null;
      const ids = intent.ids || [];
      if (!ids.length) return sendTelegram(chatId, "❌ Please specify an ID number to delete.", env);
      const rows = (await Promise.all(ids.map((id) => findAccount(id, null, env)))).filter(Boolean);
      if (!rows.length) return sendTelegram(chatId, "❌ ID not found.", env);
      if (!isAdmin && rows.some(isAdminPrivate)) return sendTelegram(chatId, "⛔ Access Denied: Cannot delete private IDs.", env);

      await saveUndoState(fromId, { type: "reinsert_rows", rows, desc: `Restored ${rows.length} deleted ID(s).` }, env);
      await env.DB.batch(rows.map((r) => env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(r.id)));
      return sendTelegram(chatId, `🗑️ <b>ID #${rows.map((r) => r.id).join(", #")}</b> deleted!`, env, [footerRow(true)]);
    }

    default: return sendTelegram(chatId, "How can I help you?", env, [footerRow(false)]);
  }
}

// ===================== SELLERS HUB & LISTS =====================
async function buildSellersMenu(env, isAdmin) {
  const privacyWhere = isAdmin ? "" : "WHERE category NOT IN ('my_personal', 'personal')";
  const { results } = await env.DB.prepare(`SELECT supplier, status, category, shared_with FROM accounts ${privacyWhere}`).all();
  const counts = {};
  for (const name of SELLERS_LIST) counts[name] = { total: 0, na: 0, stock: 0, sold: 0, unv: 0 };

  for (const r of (results || [])) {
    const sup = normalizeSeller(r.supplier);
    counts[sup].total++;
    const b = resolveBucket(r);
    if (b === "not_active") counts[sup].na++;
    else if (b === "stock") counts[sup].stock++;
    else if (b === "sold") counts[sup].sold++;
    else if (b === "unverified") counts[sup].unv++;
  }

  return {
    msg: [
      `🏷️ <b>SELLERS</b>`,
      `━━━━━━━━━━━━━━━━━━`,
      ...SELLERS_LIST.map((s) => `${s === "UNKNOWN" ? "❓" : "👤"} <b>${s}</b> ▸ <b>${counts[s].total}</b> (⏳ ${counts[s].na} | 🟢 ${counts[s].stock} | 🤝 ${counts[s].sold} | ❌ ${counts[s].unv})`),
      `━━━━━━━━━━━━━━━━━━`,
      `<i>Select a seller:</i>`,
    ].join("\n"),
    buttons: [
      [{ text: `HARDIK (${counts.HARDIK.total})`, callback_data: "sview:HARDIK" }, { text: `MANISH (${counts.MANISH.total})`, callback_data: "sview:MANISH" }],
      [{ text: `ANUJ (${counts.ANUJ.total})`, callback_data: "sview:ANUJ" }, { text: `RAKESH (${counts.RAKESH.total})`, callback_data: "sview:RAKESH" }],
      [{ text: `❓ UNKNOWN (${counts.UNKNOWN.total})`, callback_data: "sview:UNKNOWN" }],
      footerRow(false),
    ],
  };
}

async function sendSellerHub(sellerName, chatId, isAdmin, env) {
  const seller = normalizeSeller(sellerName);
  const privacySql = isAdmin ? "" : " AND category NOT IN ('my_personal', 'personal')";
  const { results } = await env.DB.prepare(`SELECT status, category, shared_with FROM accounts WHERE UPPER(supplier) = ?${privacySql}`).bind(seller).all();
  const rows = results || [];
  let na = 0, stock = 0, sold = 0, unv = 0, pers = 0;
  for (const r of rows) {
    const b = resolveBucket(r);
    if (b === "not_active") na++; else if (b === "stock") stock++; else if (b === "sold") sold++; else if (b === "unverified") unv++; else pers++;
  }

  const statEntries = [
    ["TOTAL", rows.length],
    ["NOT ACTIVE", na],
    ["STOCK", stock],
    ["SOLDS", sold],
    ["UNVERIFIED", unv],
  ];
  if (pers > 0) statEntries.push(["PERSONAL", pers]);

  return sendTelegram(chatId, [
    `${seller === "UNKNOWN" ? "❓" : "🏷️"} <b>SELLER: ${escapeHtml(seller)}</b>`,
    `━━━━━━━━━━━━━━━━━━`,
    ...formatMenuStatsLines(statEntries),
    `━━━━━━━━━━━━━━━━━━`,
  ].join("\n"), env, [
    [{ text: `⏳ NOT ACTIVE (${na})`, callback_data: `slist:${seller}:not_active:0` }, { text: `🟢 STOCK (${stock})`, callback_data: `slist:${seller}:stock:0` }],
    [{ text: `🤝 SOLDS (${sold})`, callback_data: `slist:${seller}:sold:0` }, { text: `❌ UNVERIFIED (${unv})`, callback_data: `slist:${seller}:unverified:0` }],
    [{ text: `📋 ALL IDs (${rows.length})`, callback_data: `slist:${seller}:all:0` }, { text: `➕ ADD ID`, callback_data: `sadd:${seller}` }],
    [{ text: "⬅️ SELLERS", callback_data: "sellers:menu" }, { text: "🧹 CLEAR CHAT", callback_data: "chat:clear" }],
  ]);
}

async function sendSellerBucketList(sellerName, bucket, offset, chatId, isAdmin, env) {
  const seller = normalizeSeller(sellerName);
  const now = Date.now(), limit = 10;
  const privacySql = isAdmin ? "" : " AND category NOT IN ('my_personal', 'personal')";

  let filterSql = "", title = `🏷️ ${seller} — ALL`;
  if (bucket === "not_active") { filterSql = " AND (category = 'not_active' OR status = 'not_active') AND status != 'unverified' AND category NOT IN ('my_personal', 'personal', 'partner_personal', 'sold', 'unverified') AND shared_with IS NULL"; title = `🏷️ ${seller} — ⏳ NOT ACTIVE`; }
  else if (bucket === "stock") { filterSql = " AND status NOT IN ('unverified', 'not_active') AND category NOT IN ('my_personal', 'personal', 'partner_personal', 'sold', 'unverified', 'not_active') AND shared_with IS NULL"; title = `🏷️ ${seller} — 🟢 STOCK`; }
  else if (bucket === "sold") { filterSql = " AND (category = 'sold' OR shared_with IS NOT NULL) AND status != 'unverified' AND category != 'unverified'"; title = `🏷️ ${seller} — 🤝 SOLDS`; }
  else if (bucket === "unverified") { filterSql = " AND (status = 'unverified' OR category = 'unverified')"; title = `🏷️ ${seller} — ❌ UNVERIFIED`; }

  const [countRes, rowsRes] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) as c FROM accounts WHERE UPPER(supplier) = ?${privacySql}${filterSql}`).bind(seller),
    env.DB.prepare(`SELECT * FROM accounts WHERE UPPER(supplier) = ?${privacySql}${filterSql} ORDER BY id DESC LIMIT ? OFFSET ?`).bind(seller, limit, offset),
  ]);

  const total = Number(countRes?.results?.[0]?.c || 0);
  const results = rowsRes?.results || [];
  if (!results.length) {
    return sendTelegram(chatId, `<b>${escapeHtml(title)}</b>\n━━━━━━━━━━━━━━━━━━\n📭 No IDs found.`, env, [
      [{ text: `➕ ADD ID TO ${seller}`, callback_data: `sadd:${seller}` }],
      [{ text: `⬅️ ${seller}`, callback_data: `sview:${seller}` }, { text: "🧹 CLEAR CHAT", callback_data: "chat:clear" }],
    ]);
  }

  const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
  if (results.length === 1 && offset === 0) {
    return sendTelegram(chatId, formatIdCard(results[0], passes[0], now, isAdmin), env, [
      ...buildIdCardButtons(String(results[0].id), isAdmin, false),
      [{ text: `⬅️ ${seller}`, callback_data: `sview:${seller}` }],
    ]);
  }

  const navRow = [];
  if (offset > 0) navRow.push({ text: "⬅️ Prev", callback_data: `slist:${seller}:${bucket}:${Math.max(0, offset - limit)}` });
  if (offset + limit < total) navRow.push({ text: "Next ➡️", callback_data: `slist:${seller}:${bucket}:${offset + limit}` });
  navRow.push({ text: `⬅️ ${seller}`, callback_data: `sview:${seller}` });

  return sendChunkedCards(
    chatId,
    `<b>${escapeHtml(title)} (${total})</b>\n━━━━━━━━━━━━━━━━━━\n\n`,
    results.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)),
    [navRow, footerRow(false)],
    env
  );
}

// ===================== BUCKET / SOLD / SELLER ACTIONS =====================
async function applySellerChange(ids, seller, chatId, msgId, fromId, isAdmin, env) {
  recentIdsRam = null;
  const now = Date.now();
  const rows = (await Promise.all(ids.map((id) => findAccount(id, null, env)))).filter(Boolean);
  if (!rows.length) return sendTelegram(chatId, "❌ ID not found.", env);
  if (!isAdmin && rows.some(isAdminPrivate)) return sendTelegram(chatId, "⛔ Access Denied.", env);

  await saveUndoState(fromId, { type: "restore_seller", rows: rows.map((r) => ({ id: r.id, supplier: r.supplier })), desc: `Restored previous seller for ${rows.length} ID(s).` }, env);
  await env.DB.batch(rows.map((r) => env.DB.prepare("UPDATE accounts SET supplier = ? WHERE id = ?").bind(seller, r.id)));
  const updatedRows = (await Promise.all(rows.map((r) => findAccount(r.id, null, env)))).filter(Boolean);
  const passes = await Promise.all(updatedRows.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
  const idArg = updatedRows.length === 1 ? String(updatedRows[0].id) : `${updatedRows[0].id}-${updatedRows[updatedRows.length - 1].id}`;
  const buttons = buildIdCardButtons(idArg, isAdmin, true);
  const text = updatedRows.length > 10 ? `✅ <b>Moved ${updatedRows.length} IDs (#${idArg}) to ${escapeHtml(seller)}!</b>` : updatedRows.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)).join("\n\n").slice(0, 4000);

  if (msgId) await editTelegramText(chatId, msgId, text, buttons, env);
  else await sendTelegram(chatId, text, env, buttons);
}

async function applySellDays(ids, days, chatId, msgId, fromId, isAdmin, roles, env, bgTasks) {
  recentIdsRam = null;
  const now = Date.now();
  const endAt = days > 0 ? now + Math.round(days * 86400000) : null;
  const rows = (await Promise.all(ids.map((id) => findAccount(id, null, env)))).filter(Boolean);
  if (!rows.length) return sendTelegram(chatId, "❌ ID not found.", env);
  if (!isAdmin && rows.some(isAdminPrivate)) return sendTelegram(chatId, "⛔ Access Denied.", env);

  const unsoldRows = rows.filter((r) => resolveBucket(r) !== "sold");
  if (!unsoldRows.length) return sendTelegram(chatId, `⚠️ <b>Already Sold!</b> Selected ID(s) are already in <b>SOLDS</b>.`, env);

  await saveUndoState(fromId, {
    type: "restore_fields",
    rows: unsoldRows.map((r) => ({ id: r.id, category: r.category, status: r.status, shared_with: r.shared_with, shared_at: r.shared_at, guarantee_days: r.guarantee_days, guarantee_end_at: r.guarantee_end_at })),
    desc: `Restored ${unsoldRows.length} ID(s) back from SOLD.`,
  }, env);

  const sellerTag = isAdmin ? "Admin" : "Partner";
  await env.DB.batch(
    unsoldRows.map((r) => env.DB.prepare("UPDATE accounts SET category = 'sold', status = 'verified', shared_with = ?, shared_at = ?, guarantee_days = ?, guarantee_end_at = ? WHERE id = ?").bind(sellerTag, now, days, endAt, r.id))
  );

  const updatedRows = (await Promise.all(unsoldRows.map((r) => findAccount(r.id, null, env)))).filter(Boolean);
  const passes = await Promise.all(updatedRows.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
  const idArg = updatedRows.length === 1 ? String(updatedRows[0].id) : `${updatedRows[0].id}-${updatedRows[updatedRows.length - 1].id}`;
  const buttons = buildIdCardButtons(idArg, isAdmin, true);
  const cardText = updatedRows.length > 10 ? `🤝 <b>Marked ${updatedRows.length} IDs (#${idArg}) as SOLD (${days} Days)!</b>` : updatedRows.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)).join("\n\n").slice(0, 4000);

  if (msgId) await editTelegramText(chatId, msgId, cardText, buttons, env);
  else await sendTelegram(chatId, cardText, env, buttons, FX_FIRE);

  if (!isAdmin && roles.adminId) {
    const soldSummary = updatedRows.slice(0, 20).map((r) => `• <b>#${r.id}</b> <code>${escapeHtml(r.username)}</code> (${days > 0 ? `${days} Days` : "No G."})`).join("\n");
    bgTasks.push(sendTelegram(roles.adminId, `🤝 <b>Partner Sold Alert! (${updatedRows.length})</b>\n${soldSummary}`, env, null, FX_FIRE));
  }
}

async function applyBucketChange(ids, bucket, chatId, msgId, fromId, isAdmin, roles, env, bgTasks) {
  recentIdsRam = null;
  const now = Date.now();
  const rows = (await Promise.all(ids.map((id) => findAccount(id, null, env)))).filter(Boolean);
  if (!rows.length) return sendTelegram(chatId, "❌ ID not found.", env);
  if (!isAdmin && rows.some(isAdminPrivate)) return sendTelegram(chatId, "⛔ Access Denied.", env);

  await saveUndoState(fromId, {
    type: "restore_fields",
    rows: rows.map((r) => ({ id: r.id, category: r.category, status: r.status, shared_with: r.shared_with, shared_at: r.shared_at, guarantee_days: r.guarantee_days, guarantee_end_at: r.guarantee_end_at })),
    desc: `Restored ${rows.length} ID(s) to previous status.`,
  }, env);

  let stmts = [];
  if (bucket === "unverified") stmts = rows.map((r) => env.DB.prepare("UPDATE accounts SET status = 'unverified', category = 'unverified' WHERE id = ?").bind(r.id));
  else if (bucket === "not_active") stmts = rows.map((r) => env.DB.prepare("UPDATE accounts SET status = 'not_active', category = 'not_active', shared_with = NULL, shared_at = NULL, guarantee_days = 0, guarantee_end_at = NULL WHERE id = ?").bind(r.id));
  else if (bucket === "my_personal" || bucket === "personal") stmts = rows.map((r) => env.DB.prepare("UPDATE accounts SET category = 'my_personal', status = 'verified', shared_with = NULL, shared_at = NULL, guarantee_days = 0, guarantee_end_at = NULL WHERE id = ?").bind(r.id));
  else if (bucket === "partner_personal") stmts = rows.map((r) => env.DB.prepare("UPDATE accounts SET category = 'partner_personal', status = 'verified', shared_with = NULL, shared_at = NULL, guarantee_days = 0, guarantee_end_at = NULL WHERE id = ?").bind(r.id));
  else stmts = rows.map((r) => env.DB.prepare("UPDATE accounts SET category = 'stock', status = 'verified', shared_with = NULL, shared_at = NULL, guarantee_days = 0, guarantee_end_at = NULL WHERE id = ?").bind(r.id));

  await env.DB.batch(stmts);
  const updatedRows = (await Promise.all(rows.map((r) => findAccount(r.id, null, env)))).filter(Boolean);
  const passes = await Promise.all(updatedRows.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
  const idArg = updatedRows.length === 1 ? String(updatedRows[0].id) : `${updatedRows[0].id}-${updatedRows[updatedRows.length - 1].id}`;
  const buttons = buildIdCardButtons(idArg, isAdmin, true);
  const cardText = updatedRows.length > 10 ? `✅ <b>Moved ${updatedRows.length} IDs (#${idArg}) to ${bucket.replace("_", " ").toUpperCase()}!</b>` : updatedRows.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)).join("\n\n").slice(0, 4000);

  if (msgId) await editTelegramText(chatId, msgId, cardText, buttons, env);
  else await sendTelegram(chatId, cardText, env, buttons);

  if (isAdmin && bucket === "partner_personal" && roles.partnerId) {
    await sendChunkedCards(
      roles.partnerId,
      `👤 <b>Personal List Updated!</b>\nAdmin added ${updatedRows.length} ID(s) to your Personal list:\n\n`,
      updatedRows.map((r, i) => formatIdCard(r, passes[i], now, false)),
      [footerRow(false)],
      env,
      FX_CONFETTI
    );
  }
}

// ===================== LISTS, TRACKERS & MAIN MENU =====================
async function sendBucketList(bucket, offset, chatId, isAdmin, env) {
  const now = Date.now(), limit = 10;
  if (!isAdmin && (bucket === "my_personal" || bucket === "personal")) bucket = "partner_personal";

  let where = "1=1", title = "🟢 STOCK";
  if (bucket === "my_personal") { where = "(category = 'my_personal' OR category = 'personal') AND status != 'unverified' AND category != 'unverified'"; title = "👤 MY PERSONAL"; }
  else if (bucket === "partner_personal") { where = "category = 'partner_personal' AND status != 'unverified' AND category != 'unverified'"; title = isAdmin ? "👥 PARTNER PERSONAL" : "👤 PERSONAL"; }
  else if (bucket === "not_active") { where = "(category = 'not_active' OR status = 'not_active') AND status != 'unverified' AND category NOT IN ('my_personal', 'personal', 'partner_personal', 'sold', 'unverified') AND shared_with IS NULL"; title = "⏳ NOT ACTIVE"; }
  else if (bucket === "sold") { where = "(category = 'sold' OR shared_with IS NOT NULL) AND status != 'unverified' AND category != 'unverified'"; title = "🤝 SOLDS"; }
  else if (bucket === "unverified") { where = "(status = 'unverified' OR category = 'unverified')"; if (!isAdmin) where += " AND category NOT IN ('my_personal', 'personal')"; title = "❌ UNVERIFIED"; }
  else { where = "status NOT IN ('unverified', 'not_active') AND category NOT IN ('my_personal', 'personal', 'partner_personal', 'sold', 'unverified', 'not_active') AND shared_with IS NULL"; title = "🟢 STOCK"; }

  const [countRes, rowsRes] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) as c FROM accounts WHERE ${where}`),
    env.DB.prepare(`SELECT * FROM accounts WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).bind(limit, offset),
  ]);

  const total = Number(countRes?.results?.[0]?.c || 0);
  const results = rowsRes?.results || [];
  if (!results.length) return sendTelegram(chatId, `<b>${title}</b>\n━━━━━━━━━━━━━━━━━━\n📭 No IDs in this list yet.`, env, [footerRow(false)]);

  const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
  if (results.length === 1 && offset === 0) return sendTelegram(chatId, formatIdCard(results[0], passes[0], now, isAdmin), env, buildIdCardButtons(String(results[0].id), isAdmin, false));

  const navRow = [];
  if (offset > 0) navRow.push({ text: "⬅️ Prev", callback_data: `list:${bucket}:${Math.max(0, offset - limit)}` });
  if (offset + limit < total) navRow.push({ text: "Next ➡️", callback_data: `list:${bucket}:${offset + limit}` });
  const btnRows = navRow.length ? [navRow, footerRow(false)] : [footerRow(false)];

  return sendChunkedCards(
    chatId,
    `<b>${title} (${total})</b>\n━━━━━━━━━━━━━━━━━━\n\n`,
    results.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)),
    btnRows,
    env
  );
}

async function openTracker(mode, chatId, fromId, isAdmin, env) {
  trackModeRam.set(fromId, mode);
  const privacyWhere = isAdmin ? "" : " AND category NOT IN ('my_personal', 'personal')";

  if (mode === "number") {
    const { results } = await env.DB.prepare(`SELECT MAX(id) as id, phone, COUNT(*) as c FROM accounts WHERE phone IS NOT NULL AND phone != ''${privacyWhere} GROUP BY phone ORDER BY MAX(id) DESC LIMIT 8`).all();
    const buttons = [];
    for (let i = 0; i < (results || []).length; i += 2) {
      const row = [{ text: `📱 ${results[i].phone} (${results[i].c})`, callback_data: `tn:${results[i].id}` }];
      if (results[i + 1]) row.push({ text: `📱 ${results[i + 1].phone} (${results[i + 1].c})`, callback_data: `tn:${results[i + 1].id}` });
      buttons.push(row);
    }
    buttons.push(footerRow(false));
    return sendTelegram(chatId, [`📱 <b>NUMBER TRACK</b>`, `━━━━━━━━━━━━━━━━━━`, `Send any <b>Mobile Number</b>, first <b>4 Digits</b>, <b>Username</b>, or <b>USER name</b> to view all linked IDs.`, results?.length ? `\n<i>Or tap a saved number below:</i>` : ""].filter(Boolean).join("\n"), env, buttons);
  } else {
    const { results } = await env.DB.prepare(`SELECT MAX(id) as id, email, COUNT(*) as c FROM accounts WHERE email IS NOT NULL AND email != ''${privacyWhere} GROUP BY LOWER(email) ORDER BY MAX(id) DESC LIMIT 8`).all();
    const buttons = (results || []).map((r) => [{ text: `📧 ${r.email} (${r.c})`, callback_data: `tm:${r.id}` }]);
    buttons.push(footerRow(false));
    return sendTelegram(chatId, [`📧 <b>GMAIL TRACK</b>`, `━━━━━━━━━━━━━━━━━━`, `Send any <b>Gmail / Email</b> or <b>Username</b> to view complete ID details.`, results?.length ? `\n<i>Or tap a saved email below:</i>` : ""].filter(Boolean).join("\n"), env, buttons);
  }
}

function isAdminPrivate(r) {
  return r.category === "my_personal" || r.category === "personal";
}

function resolveBucket(r) {
  if (r.status === "unverified" || r.category === "unverified") return "unverified";
  if (r.category === "sold" || r.shared_with) return "sold";
  if (r.category === "my_personal" || r.category === "personal") return "my_personal";
  if (r.category === "partner_personal") return "partner_personal";
  if (r.category === "not_active" || r.status === "not_active") return "not_active";
  return "stock";
}

function buildIdCardButtons(idArg, isAdmin, includeUndo = false) {
  const base = isAdmin
    ? [
        [{ text: "👤 MY PERSONAL", callback_data: `sb:my_personal:${idArg}` }, { text: "👥 PARTNER PERSONAL", callback_data: `sb:partner_personal:${idArg}` }],
        [{ text: "⏳ NOT ACTIVE", callback_data: `sb:not_active:${idArg}` }, { text: "🟢 STOCK", callback_data: `sb:stock:${idArg}` }],
        [{ text: "🤝 SOLD", callback_data: `askdays:${idArg}` }, { text: "❌ UNVERIFIED", callback_data: `sb:unverified:${idArg}` }],
        [{ text: "🏷️ SELLERS", callback_data: `smenu:${idArg}` }],
      ]
    : [
        [{ text: "⏳ NOT ACTIVE", callback_data: `sb:not_active:${idArg}` }, { text: "🟢 STOCK", callback_data: `sb:stock:${idArg}` }],
        [{ text: "🤝 SOLD", callback_data: `askdays:${idArg}` }, { text: "❌ UNVERIFIED", callback_data: `sb:unverified:${idArg}` }],
        [{ text: "🏷️ SELLERS", callback_data: `smenu:${idArg}` }],
      ];
  base.push(footerRow(includeUndo));
  return base;
}

async function buildMainMenu(env, isAdmin) {
  const now = Date.now(), next24h = now + 24 * 3600000;
  const { results } = await env.DB.prepare("SELECT id, status, category, shared_with, guarantee_end_at, supplier FROM accounts").all();
  const rows = results || [];
  let myPers = 0, partPers = 0, na = 0, stock = 0, sold = 0, unv = 0;
  const expiring = [];

  for (const r of rows) {
    const b = resolveBucket(r);
    if (b === "my_personal") myPers++;
    else if (b === "partner_personal") partPers++;
    else if (b === "not_active") na++;
    else if (b === "stock") stock++;
    else if (b === "sold") { sold++; if (r.guarantee_end_at && r.guarantee_end_at > now && r.guarantee_end_at <= next24h) expiring.push(r); }
    else if (b === "unverified") { if (isAdmin || !isAdminPrivate(r)) unv++; }
  }

  let msg = isAdmin
    ? [
        `⚡ <b>JARVIIS CONTROL MENU</b>`,
        `━━━━━━━━━━━━━━━━━━`,
        ...formatMenuStatsLines([
          ["MY PERSONAL", myPers],
          ["PARTNER PERSONAL", partPers],
          ["NOT ACTIVE", na],
          ["STOCK", stock],
          ["SOLDS", sold],
          ["UNVERIFIED", unv],
        ]),
        `━━━━━━━━━━━━━━━━━━`,
        `<i>Paste up to 20+ IDs for auto-sort, or tap an option:</i>`,
      ].join("\n")
    : [
        `⚡ <b>JARVIIS CONTROL MENU</b>`,
        `━━━━━━━━━━━━━━━━━━`,
        ...formatMenuStatsLines([
          ["PERSONAL", partPers],
          ["NOT ACTIVE", na],
          ["STOCK", stock],
          ["SOLDS", sold],
          ["UNVERIFIED", unv],
        ]),
        `━━━━━━━━━━━━━━━━━━`,
        `<i>Paste up to 20+ IDs for auto-sort, or tap an option:</i>`,
      ].join("\n");

  if (expiring.length > 0) {
    msg += `\n\n⏰ <b>Expiring Today:</b>`;
    for (const r of expiring.slice(0, 4)) msg += `\n⚠️ #${r.id} (${escapeHtml(normalizeSeller(r.supplier))}) — <b>${timeLeft(r.guarantee_end_at, now)}</b>`;
  }

  const buttons = isAdmin
    ? [
        [{ text: `👤 MY PERSONAL (${myPers})`, callback_data: "list:my_personal:0" }, { text: `👥 PARTNER PERSONAL (${partPers})`, callback_data: "list:partner_personal:0" }],
        [{ text: `⏳ NOT ACTIVE (${na})`, callback_data: "list:not_active:0" }, { text: `🟢 STOCK (${stock})`, callback_data: "list:stock:0" }],
        [{ text: `🤝 SOLDS (${sold})`, callback_data: "list:sold:0" }, { text: `❌ UNVERIFIED (${unv})`, callback_data: "list:unverified:0" }],
        [{ text: "🏷️ SELLERS", callback_data: "sellers:menu" }, { text: "📱 NUMBER TRACK", callback_data: "track:number" }],
        [{ text: "📧 GMAIL TRACK", callback_data: "track:gmail" }, { text: "🧹 CLEAR CHAT", callback_data: "chat:clear" }],
        [{ text: "⚠️ RESET ALL", callback_data: "reset:step1" }],
      ]
    : [
        [{ text: `👤 PERSONAL (${partPers})`, callback_data: "list:partner_personal:0" }, { text: `⏳ NOT ACTIVE (${na})`, callback_data: "list:not_active:0" }],
        [{ text: `🟢 STOCK (${stock})`, callback_data: "list:stock:0" }, { text: `🤝 SOLDS (${sold})`, callback_data: "list:sold:0" }],
        [{ text: `❌ UNVERIFIED (${unv})`, callback_data: "list:unverified:0" }, { text: "🏷️ SELLERS", callback_data: "sellers:menu" }],
        [{ text: "📱 NUMBER TRACK", callback_data: "track:number" }, { text: "📧 GMAIL TRACK", callback_data: "track:gmail" }],
        [{ text: "🧹 CLEAR CHAT", callback_data: "chat:clear" }],
      ];

  return { msg, buttons };
}

async function runMorningAlert(env) {
  try {
    await ensureSchema(env);
    const roles = getRoles(env);
    const tasks = [];
    if (roles.adminId) {
      const { msg, buttons } = await buildMainMenu(env, true);
      tasks.push(sendTelegram(roles.adminId, `☀️ <b>Good Morning! Daily Report</b>\n\n${msg}`, env, buttons));
    }
    if (roles.partnerId) {
      const { msg, buttons } = await buildMainMenu(env, false);
      tasks.push(sendTelegram(roles.partnerId, `☀️ <b>Good Morning! Daily Report</b>\n\n${msg}`, env, buttons));
    }
    await Promise.allSettled(tasks);
  } catch (err) {
    console.error("Cron Error:", err);
  }
}

// ===================== TELEGRAM API & CRYPTO HELPERS =====================
async function sendChunkedCards(chatId, header, cards, finalButtons, env, effectId = null) {
  const chunks = [];
  let current = header;
  for (const card of cards) {
    const addition = (current && !current.endsWith("\n\n") ? "\n\n" : "") + card;
    if ((current + addition).length > 3700) { chunks.push(current); current = card; }
    else current += addition;
  }
  if (current) chunks.push(current);
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    await sendTelegram(chatId, chunks[i], env, isLast ? finalButtons : null, isLast ? effectId : null);
  }
}

function parseIdRange(idArg) {
  if (!idArg) return [];
  if (idArg.includes("-")) {
    const [a, b] = idArg.split("-").map(Number);
    const list = [];
    for (let i = a; i <= b && list.length < 50; i++) list.push(i);
    return list;
  }
  const n = Number(idArg);
  return n ? [n] : [];
}

function sendBottomKeyboard(chatId, isAdmin, env) {
  const keyboard = isAdmin
    ? [
        ["👤 MY PERSONAL", "👥 PARTNER PERSONAL", "⏳ NOT ACTIVE"],
        ["🟢 STOCK", "🤝 SOLDS", "❌ UNVERIFIED"],
        ["🏷️ SELLERS", "📱 NUMBER TRACK", "📧 GMAIL TRACK"],
        ["🧹 CLEAR CHAT", "⚡ MENU"],
      ]
    : [
        ["👤 PERSONAL", "⏳ NOT ACTIVE", "🟢 STOCK"],
        ["🤝 SOLDS", "❌ UNVERIFIED", "🏷️ SELLERS"],
        ["📱 NUMBER TRACK", "📧 GMAIL TRACK", "🧹 CLEAR CHAT"],
      ];

  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: "⚡ <b>Quick Menu Ready!</b>",
      parse_mode: "HTML",
      reply_markup: { keyboard, resize_keyboard: true, is_persistent: true },
    }),
  });
}

function registerCommands(env) {
  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/setMyCommands`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      commands: [
        { command: "menu", description: "⚡ Main Menu" },
        { command: "notactive", description: "⏳ Not Active IDs" },
        { command: "sellers", description: "🏷️ Sellers" },
        { command: "personal", description: "👤 Personal IDs" },
        { command: "stock", description: "🟢 Stock IDs" },
        { command: "solds", description: "🤝 Solds IDs" },
        { command: "unverified", description: "❌ Unverified IDs" },
        { command: "number", description: "📱 Number Track" },
        { command: "gmail", description: "📧 Gmail Track" },
        { command: "undo", description: "↩️ Undo Last Action" },
        { command: "clear", description: "🧹 Clear All Chat" },
      ],
    }),
  });
}

function deleteTelegramMessage(chatId, msgId, env) {
  if (!msgId) return Promise.resolve();
  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/deleteMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: chatId, message_id: msgId }),
  }).catch(() => {});
}

function deleteMessagesBatch(chatId, msgIds, env) {
  if (!msgIds?.length) return Promise.resolve();
  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/deleteMessages`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: chatId, message_ids: msgIds.slice(0, 100) }),
  }).catch(() => {});
}

function timeAgo(ts, now) {
  const mins = Math.max(0, Math.floor((now - ts) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function queueHistorySave(userId, userMsg, botReply, env, bgTasks) {
  let hist = historyRam.get(userId) || [];
  hist.push({ role: "user", content: userMsg.slice(0, 400) }, { role: "assistant", content: botReply.slice(0, 400) });
  if (hist.length > 10) hist = hist.slice(-10);
  historyRam.set(userId, hist);

  bgTasks.push(
    env.DB.prepare("INSERT INTO chat_history (user_id, role, content, created_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)")
      .bind(userId, "user", userMsg.slice(0, 400), Date.now(), userId, "assistant", botReply.slice(0, 400), Date.now())
      .run(),
    env.DB.prepare("DELETE FROM chat_history WHERE user_id = ? AND id NOT IN (SELECT id FROM chat_history WHERE user_id = ? ORDER BY id DESC LIMIT 12)")
      .bind(userId, userId)
      .run()
  );
}

async function findAccount(id, username, env) {
  if (id) return env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(id).first();
  if (username) return env.DB.prepare("SELECT * FROM accounts WHERE LOWER(username) = ? ORDER BY id DESC LIMIT 1").bind(username.toLowerCase().trim()).first();
  return null;
}

function sendTyping(chatId, env) {
  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendChatAction`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: chatId, action: "typing" }),
  });
}

function answerCallback(cbId, text, env, showAlert = false) {
  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/answerCallbackQuery`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ callback_query_id: cbId, text, show_alert: showAlert }),
  });
}

async function editTelegramMarkup(chatId, msgId, inlineButtons, env) {
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/editMessageReplyMarkup`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: inlineButtons } }),
  });
}

async function editTelegramText(chatId, msgId, htmlText, inlineButtons, env) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/editMessageText`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, message_id: msgId, text: htmlText, parse_mode: "HTML", reply_markup: { inline_keyboard: inlineButtons } }),
  });
  if (!res.ok) await sendTelegram(chatId, htmlText, env, inlineButtons);
}

async function sendTelegram(chatId, htmlText, env, inlineButtons = null, effectId = null) {
  const payload = { chat_id: chatId, text: htmlText, parse_mode: "HTML" };
  if (inlineButtons) payload.reply_markup = { inline_keyboard: inlineButtons };
  if (effectId) payload.message_effect_id = effectId;

  let res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
  });

  if (!res.ok && effectId) {
    delete payload.message_effect_id;
    res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
  }

  if (!res.ok) {
    delete payload.parse_mode;
    res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
  }

  try {
    const data = await res.json();
    return data?.result?.message_id || null;
  } catch {
    return null;
  }
}

async function sendDocument(chatId, content, filename, caption, env) {
  try {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("document", new Blob([content], { type: "text/csv;charset=utf-8" }), filename);
    form.append("caption", caption);
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendDocument`, { method: "POST", body: form });
    return res.ok;
  } catch {
    return false;
  }
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function getAesKey(secret) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function encryptText(plainText, secret) {
  const key = await getAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plainText));
  const toB64 = (arr) => btoa(String.fromCharCode(...new Uint8Array(arr)));
  return `${toB64(iv)}:${toB64(cipher)}`;
}

async function decryptText(encryptedStr, secret) {
  try {
    const [ivB64, dataB64] = encryptedStr.split(":");
    const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const key = await getAesKey(secret);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(ivB64) }, key, fromB64(dataB64));
    return new TextDecoder().decode(plain);
  } catch {
    return "[Decrypt Error]";
  }
}

function formatIST(ms) {
  return new Date(ms).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: true,
  });
}

function timeLeft(endMs, nowMs) {
  const diff = endMs - nowMs;
  if (diff <= 0) return "Expired";
  const hrs = Math.floor(diff / 3600000);
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return days > 0 ? `${days}d ${remHrs}h` : `${remHrs}h`;
}
```

---

### 2️⃣ Step 2: Google Apps Script Update Karo (`Code.gs`)
*(Bas apna **`TELEGRAM_BOT_TOKEN`**, **`TELEGRAM_CHAT_ID`**, aur **`WORKER_OTP_URL`** — Cloudflare Worker link ke aakhir mein `/otp` — daal kar **Save (💾)** kar dena! Agar kabhi Worker down ho toh yeh khud Admin ko direct Telegram bhej dega).*

```javascript
const TELEGRAM_BOT_TOKEN = "YOUR_BOT_TOKEN";
const TELEGRAM_CHAT_ID = "YOUR_CHAT_ID";
const WORKER_OTP_URL = "https://wtsp-id-bot.YOUR-SUBDOMAIN.workers.dev/otp";
const ONLY_RAILONE = true;

function checkGmailAndSendToTelegram() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;

  try {
    const props = PropertiesService.getScriptProperties();
    let sentIds = [];
    try {
      sentIds = JSON.parse(props.getProperty("SENT_IDS") || "[]");
    } catch (e) {}

    const seen = new Set(sentIds);
    const threads = GmailApp.search("in:inbox is:unread newer_than:1h", 0, 15);
    let dirty = false;

    for (let i = threads.length - 1; i >= 0; i--) {
      const msgs = threads[i].getMessages();
      for (const msg of msgs) {
        if (!msg.isUnread()) continue;

        const id = msg.getId();
        if (seen.has(id)) {
          msg.markRead();
          continue;
        }

        const from = msg.getFrom() || "";
        const subject = msg.getSubject() || "";
        const body = msg.getPlainBody() || stripHtml(msg.getBody() || "");

        if (ONLY_RAILONE && !/railone|cris\.org\.in/i.test(from + "\n" + subject + "\n" + body)) {
          continue;
        }

        const info = parseMail(from, subject, body);
        if (ONLY_RAILONE && !info.otp) continue;

        if (routeViaWorker(info) || sendFallbackTg(info)) {
          msg.markRead();
          sentIds.push(id);
          seen.add(id);
          dirty = true;
        }
      }
    }

    if (dirty) {
      props.setProperty("SENT_IDS", JSON.stringify(sentIds.slice(-80)));
    }
  } finally {
    lock.releaseLock();
  }
}

function routeViaWorker(info) {
  if (!WORKER_OTP_URL || WORKER_OTP_URL.includes("YOUR-SUBDOMAIN")) return false;

  try {
    const res = UrlFetchApp.fetch(WORKER_OTP_URL, {
      method: "post",
      contentType: "application/json",
      headers: { "x-otp-secret": TELEGRAM_BOT_TOKEN },
      payload: JSON.stringify(info),
      muteHttpExceptions: true,
    });
    return res.getResponseCode() === 200;
  } catch (e) {
    return false;
  }
}

function sendFallbackTg(info) {
  const outlook = info.name
    ? `<code>${esc(info.email)}</code> (${esc(info.name)})`
    : `<code>${esc(info.email)}</code>`;

  const lines = [
    info.otp ? `\uD83D\uDD11 <b>OTP:</b> <code>${esc(info.otp)}</code>` : `\uD83D\uDCE7 <b>RAILONE MAIL</b>`,
    `\uD83D\uDCE7 <b>Outlook:</b> ${outlook}`,
  ];
  if (info.type) lines.push(`\uD83D\uDCCC <b>Type:</b> ${esc(info.type)}`);

  return sendTg(lines.join("\n"), info.otp);
}

function parseMail(fromHeader, subject, rawBody) {
  const text = String(rawBody || "").replace(/https?:\/\/\S+/gi, " ").replace(/\r/g, "");
  let otp = null;
  let type = "";

  const m = text.match(/OTP\s+for\s+([^\n.]{2,40}?)\s+is\s+(?<!\d)(\d{4,8})(?!\d)/i);
  if (m) {
    type = m[1].trim();
    type = type.charAt(0).toUpperCase() + type.slice(1);
    otp = m[2];
  }

  if (!otp) {
    const kw = (subject + "\n" + text).match(
      /(?:otp|one[- ]time\s*password|verification\s*code|code\s+is)[^0-9]{0,30}(?<!\d)(\d{4,8})(?!\d)/i
    );
    if (kw) otp = kw[1];
  }

  if (!otp) {
    const fallback = text.match(/(?<!\d)(\d{6})(?!\d)/);
    if (fallback) otp = fallback[1];
  }

  let email = "";
  let name = "";
  const outer = extractEmail(fromHeader);

  if (outer && !/cris\.org\.in|railone/i.test(outer)) {
    email = outer;
    const rawName = fromHeader.replace(/<[^>]*>/g, "").replace(/["']/g, "").trim();
    if (rawName && rawName.toLowerCase() !== outer.toLowerCase() && !rawName.includes("@")) {
      name = rawName;
    }
  } else {
    const toLine = String(rawBody || "").match(/^To:\s*([^\n]+)/im);
    email = (toLine && extractEmail(toLine[1])) || outer || "Unknown";
  }

  return { otp, type, email, name };
}

function testSend() {
  const sample = {
    otp: "440703",
    type: "Changing password",
    email: "saritasln29@outlook.com",
    name: "Sarita Sln",
  };
  Logger.log(routeViaWorker(sample) ? "ROUTED VIA WORKER" : "FALLBACK DIRECT TG");
}

function sendTg(html, otp) {
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  const body = {
    chat_id: TELEGRAM_CHAT_ID,
    text: html,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };

  if (otp) {
    body.reply_markup = {
      inline_keyboard: [[{
        text: `\uD83D\uDCCB COPY OTP (${otp})`,
        copy_text: { text: String(otp) },
      }]],
    };
  }

  const res = UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(body),
    muteHttpExceptions: true,
  });

  if (res.getResponseCode() === 200) return true;

  const retry = UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify({
      chat_id: TELEGRAM_CHAT_ID,
      text: stripHtml(html),
      disable_web_page_preview: true,
    }),
    muteHttpExceptions: true,
  });
  return retry.getResponseCode() === 200;
}

function extractEmail(str) {
  const m = String(str || "").match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
  return m ? m[0].toLowerCase() : "";
}

function stripHtml(html) {
  return String(html || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");
}

function esc(str) {
  return String(str || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
