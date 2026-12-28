// RAM Cache (Per-User Isolated!)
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

export default {
  async fetch(request, env, ctx) {
    if (request.method === "GET") {
      return new Response("JarviisX Bulk-20 + Sellers/Unknown Edition Live!", { status: 200 });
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

// ===================== TIMEOUT FETCH HELPER (ANTI-HANG!) =====================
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

// ===================== SELLER NAME DETECTOR (CASE-INSENSITIVE) =====================
function detectNamedSeller(str) {
  if (!str) return null;
  const cleaned = str.replace(/[\[\]]/g, " ").replace(/\bby\b/gi, " ").trim();
  for (const sName of NAMED_SELLERS) {
    if (new RegExp(`\\b${sName}\\b`, "i").test(cleaned)) {
      return sName;
    }
  }
  return null;
}

function normalizeSeller(str) {
  return detectNamedSeller(str) || "UNKNOWN";
}

// ===================== ROLE HELPER =====================
function getRoles(env) {
  const list = String(env.ALLOWED_USER_ID || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    allowed: list,
    adminId: list[0] || null,
    partnerId: list[1] || null,
  };
}

// ===================== SAFE AUTO-MIGRATION =====================
async function ensureSchema(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, password_enc TEXT NOT NULL,
      supplier TEXT DEFAULT 'UNKNOWN', status TEXT DEFAULT 'verified', guarantee_days REAL DEFAULT 0,
      created_at INTEGER NOT NULL, guarantee_end_at INTEGER, shared_with TEXT, shared_at INTEGER, notes TEXT,
      email TEXT, phone TEXT, category TEXT DEFAULT 'stock', supplier_guarantee_end_at INTEGER,
      reverify_count INTEGER DEFAULT 0, last_reverified_at INTEGER, added_by TEXT
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS processed_messages (msg_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS chat_history (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, person TEXT NOT NULL, delta REAL NOT NULL, note TEXT, created_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS bot_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`),
  ]);

  await Promise.allSettled([
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN email TEXT").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN phone TEXT").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN category TEXT DEFAULT 'stock'").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN supplier_guarantee_end_at INTEGER").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN reverify_count INTEGER DEFAULT 0").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN last_reverified_at INTEGER").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN added_by TEXT").run(),
    env.DB.prepare("ALTER TABLE chat_history ADD COLUMN user_id TEXT").run(),
  ]);

  // Purane FREE ADHAR / blank / non-listed seller rows ko UNKNOWN mein shift karo (data safe rahega!)
  await env.DB.prepare(
    "UPDATE accounts SET supplier = 'UNKNOWN' WHERE supplier IS NULL OR TRIM(supplier) = '' OR UPPER(supplier) NOT IN ('HARDIK', 'MANISH', 'ANUJ', 'RAKESH', 'UNKNOWN')"
  ).run().catch(() => {});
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
    chatIdForErr = chatId;
    const dedupId = `m_${msg.message_id}`;

    if (roles.allowed.length && !roles.allowed.includes(fromId)) {
      await sendTelegram(chatId, "⛔ <b>Access Denied.</b> This is a private bot.", env);
      return;
    }

    const isAdmin = !roles.adminId || fromId === roles.adminId;

    if (seenRam.has(dedupId)) return;
    seenRam.add(dedupId);
    if (seenRam.size > 500) seenRam.clear();

    if (!commandsSet) {
      commandsSet = true;
      bgTasks.push(registerCommands(env));
    }

    bgTasks.push(
      env.DB.prepare("INSERT OR IGNORE INTO processed_messages (msg_id, created_at) VALUES (?, ?)").bind(dedupId, Date.now()).run(),
      env.DB.prepare("DELETE FROM processed_messages WHERE created_at < ?").bind(Date.now() - 86400000).run()
    );

    // Voice Note Support
    let text = (msg.text || msg.caption || "").trim();
    if (!text && (msg.voice || msg.audio)) {
      bgTasks.push(sendTyping(chatId, env));
      const transcript = await transcribeVoice(msg.voice?.file_id || msg.audio?.file_id, env);
      if (!transcript) {
        await sendTelegram(chatId, "⚠️ Could not transcribe voice note.", env);
        await Promise.allSettled(bgTasks);
        return;
      }
      bgTasks.push(sendTelegram(chatId, `🎙️ <i>"${escapeHtml(transcript)}"</i>`, env));
      text = transcript;
    }

    if (!text) return;

    // 1. Main Menu (/start, /menu, Menu, Cancel)
    if (/^(\/start|\/menu|⚡\s*menu|menu|home|dashboard|cancel)$/i.test(text)) {
      trackModeRam.set(fromId, null);
      sellerAddRam.set(fromId, null);
      if (/^(\/start|\/menu)$/i.test(text)) await sendBottomKeyboard(chatId, isAdmin, env);
      const { msg: menuMsg, buttons } = await buildMainMenu(env, isAdmin);
      await sendTelegram(chatId, menuMsg, env, buttons);
      await Promise.allSettled(bgTasks);
      return;
    }

    // 2. Manual Seller Batch Add Mode (Up to 20+ IDs at once!)
    const pendingSeller = sellerAddRam.get(fromId);
    if (pendingSeller) {
      if (!/^(\/|👤|👥|🟢|🤝|❌|🏷️|📱|📧|⚡|⚠️)/.test(text)) {
        const parsedBatch = parseManualSellerBatch(text, pendingSeller, isAdmin);
        if (parsedBatch) {
          sellerAddRam.set(fromId, null);
          await executeIntent(parsedBatch, chatId, fromId, isAdmin, roles, env, text, bgTasks);
          await Promise.allSettled(bgTasks);
          return;
        }
      }
      sellerAddRam.set(fromId, null);
    }

    // 3. Reset All text command check (Admin Only!)
    if (/^(\/reset|reset\s*all|⚠️\s*reset\s*all)$/i.test(text)) {
      if (!isAdmin) {
        await sendTelegram(chatId, "⛔ Only Admin can reset the database.", env);
      } else {
        await sendResetStep1(chatId, null, env);
      }
      await Promise.allSettled(bgTasks);
      return;
    }

    // 4. Instant Local Shortcuts & Bulk Block Paste (Up to 20+ IDs!)
    const local = tryLocalRegex(text, isAdmin);
    if (local) {
      trackModeRam.set(fromId, null);
      await executeIntent(local, chatId, fromId, isAdmin, roles, env, text, bgTasks);
      await Promise.allSettled(bgTasks);
      return;
    }

    // 5. Track Mode Search
    if (trackModeRam.get(fromId) && !/\s/.test(text)) {
      trackModeRam.set(fromId, null);
      await executeIntent({ action: "SEARCH_ID", query: text }, chatId, fromId, isAdmin, roles, env, text, bgTasks);
      await Promise.allSettled(bgTasks);
      return;
    }

    // Single-token non-greeting: Quick DB Lookup
    if (!/\s/.test(text) && text.length >= 3 && !/^(hi|hii|hello|hey|ok|okay|yes|no|bye|thanks|thank|how|what|who|bhai|kya|haan)$/i.test(text)) {
      const privacySql = isAdmin ? "" : " AND category NOT IN ('my_personal', 'personal')";
      const hit = await env.DB.prepare(
        `SELECT id FROM accounts WHERE (LOWER(username) = ? OR phone LIKE ? OR LOWER(email) = ?)${privacySql} LIMIT 1`
      ).bind(text.toLowerCase(), `${text}%`, text.toLowerCase()).first();
      if (hit) {
        await executeIntent({ action: "SEARCH_ID", query: text }, chatId, fromId, isAdmin, roles, env, text, bgTasks);
        await Promise.allSettled(bgTasks);
        return;
      }
    }

    trackModeRam.set(fromId, null);

    // 6. Anti-Hang Brain (Gemini 4 Hydrogen -> Helium -> Flash-Lite -> Groq)
    bgTasks.push(sendTyping(chatId, env));
    const intent = await askSmartBrain(text, fromId, isAdmin, env);
    await executeIntent(intent, chatId, fromId, isAdmin, roles, env, text, bgTasks);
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

// ===================== CLICKABLE BUTTONS HANDLER =====================
async function handleCallback(cb, env, roles) {
  const fromId = String(cb.from?.id || "");
  const chatId = cb.message?.chat?.id;
  const msgId = cb.message?.message_id;

  if (roles.allowed.length && !roles.allowed.includes(fromId)) {
    await answerCallback(cb.id, "Access Denied!", env);
    return;
  }

  const isAdmin = !roles.adminId || fromId === roles.adminId;
  const parts = (cb.data || "").split(":");
  const cmd = parts[0];
  const bgTasks = [];

  switch (cmd) {
    case "menu": {
      await answerCallback(cb.id, "Menu", env);
      trackModeRam.set(fromId, null);
      sellerAddRam.set(fromId, null);
      const { msg, buttons } = await buildMainMenu(env, isAdmin);
      await sendTelegram(chatId, msg, env, buttons);
      break;
    }

    // ---------- ID CARD -> SELLERS PICKER / ASSIGN ----------
    case "smenu": {
      const idArg = parts[1];
      await answerCallback(cb.id, "Select Seller", env);
      const sellerBtns = [
        [
          { text: "HARDIK", callback_data: `sset:HARDIK:${idArg}` },
          { text: "MANISH", callback_data: `sset:MANISH:${idArg}` },
        ],
        [
          { text: "ANUJ", callback_data: `sset:ANUJ:${idArg}` },
          { text: "RAKESH", callback_data: `sset:RAKESH:${idArg}` },
        ],
        [
          { text: "❓ UNKNOWN", callback_data: `sset:UNKNOWN:${idArg}` },
          { text: "📂 Sellers Menu", callback_data: "sellers:menu" },
        ],
        [{ text: "⬅️ Back", callback_data: `backcard:${idArg}` }],
      ];
      await editTelegramMarkup(chatId, msgId, sellerBtns, env);
      break;
    }

    case "sset": {
      const seller = normalizeSeller(parts[1]);
      const idArg = parts[2];
      const ids = parseIdRange(idArg);
      await answerCallback(cb.id, `Moved to ${seller}`, env);
      await applySellerChange(ids, seller, chatId, msgId, isAdmin, env);
      break;
    }

    // ---------- TRIPLE-CHECK RESET ALL (ADMIN ONLY!) ----------
    case "reset": {
      if (!isAdmin) {
        await answerCallback(cb.id, "⛔ Only Admin can reset!", env, true);
        break;
      }
      const step = parts[1];
      if (step === "step1") {
        await answerCallback(cb.id, "Check 1 / 3", env);
        await sendResetStep1(chatId, msgId, env);
      } else if (step === "step2") {
        await answerCallback(cb.id, "Check 2 / 3", env);
        const msg = [
          `🚨 <b>RESET ALL — CHECK 2 / 3</b>`,
          `━━━━━━━━━━━━━━━━━━`,
          `Are you 100% sure?`,
          `All IDs (My Personal, Partner Personal, Stock, Solds, Unverified, Sellers &amp; Unknown) and history will be wiped and restarted from <b>#1</b>.`,
          ``,
          `<i>A full Excel (.csv) backup file will be sent right before deletion.</i>`,
        ].join("\n");
        await editTelegramText(chatId, msgId, msg, [
          [{ text: "⚠️ Yes, I am Sure (2/3)", callback_data: "reset:step3" }],
          [{ text: "❌ Cancel", callback_data: "reset:cancel" }],
        ], env);
      } else if (step === "step3") {
        await answerCallback(cb.id, "Final Check 3 / 3", env);
        const msg = [
          `💣 <b>RESET ALL — FINAL CHECK (3 / 3)</b>`,
          `━━━━━━━━━━━━━━━━━━`,
          `Tap the button below to confirm:`,
          `1️⃣ Generate &amp; send full backup file (.csv)`,
          `2️⃣ Permanently DELETE ALL data &amp; reset IDs to #1`,
        ].join("\n");
        await editTelegramText(chatId, msgId, msg, [
          [{ text: "🗑️ CONFIRM & DELETE ALL (3/3)", callback_data: "reset:confirm" }],
          [{ text: "❌ Cancel", callback_data: "reset:cancel" }],
        ], env);
      } else if (step === "cancel") {
        await answerCallback(cb.id, "Cancelled", env);
        await editTelegramText(chatId, msgId, "✅ <b>Reset Cancelled.</b> All your data is safe!", [[{ text: "🏠 MENU", callback_data: "menu:main" }]], env);
      } else if (step === "confirm") {
        if (resetInProgress) {
          await answerCallback(cb.id, "Reset already running...", env, true);
          break;
        }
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
      const promptMsg = [
        `➕ <b>ADD IDs TO ${escapeHtml(seller)}</b>`,
        `━━━━━━━━━━━━━━━━━━`,
        `Paste up to <b>20+ IDs</b> now (all will be saved under <b>[[ ${escapeHtml(seller)} ]]</b> in STOCK):`,
        ``,
        `<i>Formats supported:</i>`,
        `• 4-line blocks (User / Pass / Mail / M-NO)`,
        `• Single lines: <code>user1 pass1</code> or <code>user1 pass1 mail@gmail.com 9876543210</code>`,
      ].join("\n");
      await sendTelegram(chatId, promptMsg, env, [[{ text: `⬅️ Back to ${seller}`, callback_data: `sview:${seller}` }, { text: "🏠 MENU", callback_data: "menu:main" }]]);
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
      if (!row || (!isAdmin && isAdminPrivate(row))) {
        await sendTelegram(chatId, "❌ Number not found.", env);
      } else if (row.phone) {
        await executeIntent({ action: "SEARCH_ID", query: row.phone }, chatId, fromId, isAdmin, roles, env, null, bgTasks);
      }
      break;
    }

    case "tm": {
      await answerCallback(cb.id, "Searching...", env);
      const row = await findAccount(Number(parts[1]), null, env);
      if (!row || (!isAdmin && isAdminPrivate(row))) {
        await sendTelegram(chatId, "❌ Email not found.", env);
      } else if (row.email) {
        await executeIntent({ action: "SEARCH_ID", query: row.email }, chatId, fromId, isAdmin, roles, env, null, bgTasks);
      }
      break;
    }

    case "askdays": {
      const idArg = parts[1];
      const ids = parseIdRange(idArg);
      const rows = (await Promise.all(ids.map((id) => findAccount(id, null, env)))).filter(Boolean);

      if (!rows.length) { await answerCallback(cb.id, "ID not found!", env); break; }
      if (!isAdmin && rows.some(isAdminPrivate)) { await answerCallback(cb.id, "Access Denied!", env); break; }

      const alreadySold = rows.find((r) => resolveBucket(r) === "sold");
      if (alreadySold && rows.length === 1) {
        await answerCallback(cb.id, `Already SOLD (#${alreadySold.id})!`, env, true);
        break;
      }

      await answerCallback(cb.id, "Select Days", env);
      const daysButtons = [
        [
          { text: "1 Day", callback_data: `solddays:1:${idArg}` },
          { text: "2 Days", callback_data: `solddays:2:${idArg}` },
          { text: "4 Days", callback_data: `solddays:4:${idArg}` },
          { text: "6 Days", callback_data: `solddays:6:${idArg}` },
        ],
        [{ text: "⬅️ Back", callback_data: `backcard:${idArg}` }],
      ];
      await editTelegramMarkup(chatId, msgId, daysButtons, env);
      break;
    }

    case "backcard": {
      await answerCallback(cb.id, "Back", env);
      await editTelegramMarkup(chatId, msgId, buildIdCardButtons(parts[1], isAdmin), env);
      break;
    }

    case "solddays": {
      const days = Number(parts[1]) || 1;
      const ids = parseIdRange(parts[2]);
      await answerCallback(cb.id, `Marking Sold (${days}d)...`, env);
      await applySellDays(ids, days, chatId, msgId, fromId, isAdmin, roles, env, bgTasks);
      break;
    }

    case "sb": {
      const bucket = parts[1];
      const ids = parseIdRange(parts[2]);
      if (!isAdmin && (bucket === "my_personal" || bucket === "partner_personal")) {
        await answerCallback(cb.id, "⛔ Only Admin can manage Personal lists!", env, true);
        break;
      }
      await answerCallback(cb.id, "Updating...", env);
      await applyBucketChange(ids, bucket, chatId, msgId, fromId, isAdmin, roles, env, bgTasks);
      break;
    }
  }

  await Promise.allSettled(bgTasks);
}

// ===================== TRIPLE-CHECK RESET & FULL BACKUP ENGINE =====================
async function sendResetStep1(chatId, msgId, env) {
  const countRes = await env.DB.prepare("SELECT COUNT(*) as c FROM accounts").first();
  const totalIds = Number(countRes?.c || 0);

  const msg = [
    `⚠️ <b>RESET ALL — CHECK 1 / 3</b>`,
    `━━━━━━━━━━━━━━━━━━`,
    `This will permanently delete ALL data from the database:`,
    `• Total IDs: <b>${totalIds}</b>`,
    `• Lists affected: My Personal, Partner Personal, Stock, Solds, Unverified, Sellers &amp; Unknown`,
    `• Backup: Full <b>.csv (Excel)</b> file will be sent before wiping.`,
    ``,
    `Do you want to proceed?`,
  ].join("\n");

  const buttons = [
    [{ text: "✅ Yes, Continue (1/3)", callback_data: "reset:step2" }],
    [{ text: "❌ Cancel", callback_data: "reset:cancel" }],
  ];

  if (msgId) await editTelegramText(chatId, msgId, msg, buttons, env);
  else await sendTelegram(chatId, msg, env, buttons);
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

      const lines = [
        ["ID", "USERNAME", "PASSWORD", "MAIL", "M-NO", "BUCKET", "SELLER/SOURCE", "STATUS", "REVERIFY COUNT", "SOLD DAYS", "ADDED TIME (IST)", "GUARANTEE END (IST)", "ADDED BY"].map(csvEsc).join(","),
      ];

      accounts.forEach((r, i) => {
        lines.push([
          r.id, r.username, passes[i], r.email || "", r.phone || "",
          resolveBucket(r).toUpperCase(), normalizeSeller(r.supplier),
          r.status || "verified", r.reverify_count || 0, r.guarantee_days || 0,
          formatIST(r.created_at), r.guarantee_end_at ? formatIST(r.guarantee_end_at) : "", r.added_by || "",
        ].map(csvEsc).join(","));
      });

      if (ledgerRows.length > 0) {
        lines.push("");
        lines.push(["LEDGER_ID", "PERSON", "DELTA", "NOTE", "TIME (IST)"].map(csvEsc).join(","));
        for (const l of ledgerRows) lines.push([l.id, l.person, l.delta, l.note || "", formatIST(l.created_at)].map(csvEsc).join(","));
      }

      const dateTag = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const filename = `JarviisX_FULL_BACKUP_${dateTag}.csv`;
      const caption = `📦 Full Backup Before Reset\n• Total IDs: ${accounts.length}\n• Time: ${formatIST(Date.now())}`;

      const uploaded = await sendDocument(chatId, "\uFEFF" + lines.join("\n"), filename, caption, env);
      if (!uploaded) {
        await editTelegramText(
          chatId, msgId,
          "❌ <b>Backup upload failed!</b>\nReset has been <b>ABORTED</b> to keep your data safe. Please try again.",
          [[{ text: "🏠 MENU", callback_data: "menu:main" }]],
          env
        );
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

    const doneMsg = [
      `✅ <b>RESET ALL COMPLETE!</b>`,
      `━━━━━━━━━━━━━━━━━━`,
      accounts.length > 0
        ? `📦 Full backup file sent above (<b>${accounts.length} IDs</b>)`
        : `📦 Database was already empty (no backup file needed)`,
      `🗑️ All IDs, records &amp; chat history deleted.`,
      `🔢 Next ID will start fresh from <b>#1</b>.`,
    ].join("\n");

    await editTelegramText(chatId, msgId, doneMsg, [[{ text: "🏠 MENU", callback_data: "menu:main" }]], env);
  } catch (err) {
    console.error("Reset Error:", err);
    await editTelegramText(chatId, msgId, "⚠️ <b>Reset encountered an error.</b> Check database status before retrying.", [[{ text: "🏠 MENU", callback_data: "menu:main" }]], env);
  } finally {
    resetInProgress = false;
  }
}

// ===================== VOICE TRANSCRIPTION (GROQ WHISPER) =====================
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
    form.append("prompt", "English, Hinglish, username, password, mail, mobile number, personal, stock, sold, unverified, seller, Hardik, Manish, Anuj, Rakesh, unknown");

    const gRes = await fetchWithTimeout("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: form,
    }, 8000);
    if (!gRes.ok) return null;
    return ((await gRes.json())?.text || "").trim();
  } catch {
    return null;
  }
}

// ===================== MANUAL SELLER BATCH PARSER (UP TO 20+ IDs!) =====================
function parseManualSellerBatch(text, sellerName, isAdmin) {
  const smart = parseSmartBlocks(text, isAdmin);
  if (smart && smart.items?.length) {
    smart.items.forEach((it) => { it.supplier = sellerName; });
    smart.fromSellerAdd = sellerName;
    return smart;
  }

  const rawLines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];
  let singleTokens = [];

  for (const raw of rawLines) {
    const line = raw
      .replace(/^[\d.)•\-*\s]+/, "")
      .replace(/^(?:USERNAME|USER|PASSWORD|PASS|MAIL|EMAIL|GMAIL|M-NO|MNO|NOM|NO|NUMBER|MOBILE)\s*[-:]\s*/i, "")
      .trim();
    if (!line) continue;

    const tokens = line.includes("|")
      ? line.split("|").map((s) => s.trim()).filter(Boolean)
      : line.includes("/")
      ? line.split("/").map((s) => s.trim()).filter(Boolean)
      : line.split(/\s+/);

    if (tokens.length >= 2) {
      let email = null;
      let phone = null;
      const creds = [];

      for (const tok of tokens) {
        if (!email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(tok)) email = tok;
        else if (!phone && /^(?:\+?91)?(\d{7,12})$/.test(tok)) phone = tok.replace(/^\+?91(?=\d{10}$)/, "");
        else if (!/^(?:by|free|adhar|aadhar|unknown)$/i.test(tok)) creds.push(tok);
      }
      if (creds.length >= 2) {
        items.push({
          username: creds[0], password: creds[1], email, phone,
          supplier: sellerName, status: "verified", category: "stock",
        });
      }
    } else if (tokens.length === 1) {
      singleTokens.push(tokens[0]);
    }
  }

  if (!items.length && singleTokens.length >= 2 && singleTokens.length % 2 === 0) {
    for (let i = 0; i < singleTokens.length; i += 2) {
      items.push({
        username: singleTokens[i], password: singleTokens[i + 1], email: null, phone: null,
        supplier: sellerName, status: "verified", category: "stock",
      });
    }
  }

  if (!items.length) return null;
  return { action: "ADD_BULK", items: items.slice(0, 30), soldDays: 0, fromSellerAdd: sellerName };
}

// ===================== SMART BLOCK PARSER (4-LINE / 3-LINE / 2-LINE / 1-LINE BULK!) =====================
function parseSmartBlocks(text, isAdmin) {
  const rawLines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!rawLines.length) return null;

  const lines = rawLines.map((l) =>
    l.replace(/^(?:USERNAME|USER|PASSWORD|PASS|MAIL|EMAIL|GMAIL|M-NO|MNO|NOM|NO|NUMBER|MOBILE)\s*[-:]\s*/i, "").trim()
  );

  const items = [];
  const used = new Set();

  // Pass 1: 4-Line Blocks (User / Pass / Mail / Mobile [BY MANISH | BY ADHAR FREE | FREE ADHAR | blank])
  if (lines.length >= 4) {
    for (let i = 0; i <= lines.length - 4; i++) {
      if (used.has(i)) continue;
      const u = lines[i];
      const pMatch = lines[i + 1].match(/^(\S+)(?:\s*(?:>>|->|—|\|)\s*(reverified|reverify|verified|unverified)\b.*)?$/i);
      const e = lines[i + 2];
      const m = lines[i + 3];

      const uValid = u && !/\s/.test(u) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u);
      const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(e);
      const isDashEmail = /^(-|—|none|na|no)$/i.test(e);
      const phoneMatch = m.match(/^(?:\+?91[\s-]?)?(\d{7,12})(?:\s+(.*)|(?=[a-zA-Z])(.*))?$/);

      if (uValid && pMatch && (isEmail || isDashEmail) && phoneMatch) {
        used.add(i); used.add(i + 1); used.add(i + 2); used.add(i + 3);
        const p = pMatch[1];
        const inlineTag = (pMatch[2] || "").toLowerCase();
        const phone = phoneMatch[1];
        const rawTag = ((phoneMatch[2] || phoneMatch[3] || "")).trim();

        let status = "verified";
        if (/^rev/i.test(inlineTag) || /reverify|reverified/i.test(rawTag)) status = "reverified";
        else if (/^unv/i.test(inlineTag)) status = "unverified";

        const supplier = normalizeSeller(rawTag);

        items.push({
          username: u, password: p, email: isEmail ? e : null, phone,
          supplier, status, category: status === "unverified" ? "unverified" : "stock",
        });
        i += 3;
      }
    }
  }

  // Pass 2: 3-Line Blocks without Mail (User / Pass / Phone + tag OR User / Pass / BY SELLER | FREE ADHAR)
  if (lines.length >= 3) {
    for (let i = 0; i <= lines.length - 3; i++) {
      if (used.has(i) || used.has(i + 1) || used.has(i + 2)) continue;
      const u = lines[i];
      const pMatch = lines[i + 1].match(/^(\S+)(?:\s*(?:>>|->|—|\|)\s*(reverified|reverify|verified|unverified)\b.*)?$/i);
      const l3 = lines[i + 2];

      const uValid = u && !/\s/.test(u) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u);
      const phoneMatch = l3.match(/^(?:\+?91[\s-]?)?(\d{7,12})(?:\s+(.*)|(?=[a-zA-Z])(.*))?$/);
      const isNamedTag = !phoneMatch && detectNamedSeller(l3) && /^\s*(?:by\s+)?[a-zA-Z]+\s*$/i.test(l3);
      const isFreeTag = !phoneMatch && /^\s*(?:by\s+)?(?:free\s*a+d+h+a+r+|a+d+h+a+r+\s*free|unknown)\s*$/i.test(l3);

      if (uValid && pMatch && (phoneMatch || isNamedTag || isFreeTag)) {
        used.add(i); used.add(i + 1); used.add(i + 2);
        const p = pMatch[1];
        const inlineTag = (pMatch[2] || "").toLowerCase();
        const phone = phoneMatch ? phoneMatch[1] : null;
        const rawTag = phoneMatch ? ((phoneMatch[2] || phoneMatch[3] || "")).trim() : l3;
        const supplier = normalizeSeller(rawTag);

        let status = "verified";
        if (/^rev/i.test(inlineTag) || /reverify|reverified/i.test(rawTag)) status = "reverified";
        else if (/^unv/i.test(inlineTag)) status = "unverified";

        items.push({
          username: u, password: p, email: null, phone,
          supplier, status, category: status === "unverified" ? "unverified" : "stock",
        });
        i += 2;
      }
    }
  }

  // Pass 3: 2-Line Blocks ("imranmaliik \n Imran@1720 >> Reverified ☑️" or "BY MANISH")
  if (lines.length >= 2) {
    for (let i = 0; i <= lines.length - 2; i++) {
      if (used.has(i) || used.has(i + 1)) continue;
      const u = lines[i];
      const l2 = lines[i + 1];
      const pMatch = l2.match(/^(\S+)\s*(?:>>|->|—|\|)\s*(reverified|reverify|verified|unverified)\b(.*)$/i) ||
                     l2.match(/^(\S+)\s+(reverified|reverify)\b(.*)$/i) ||
                     l2.match(/^(\S+)\s+(by\s+.+)$/i);

      const uValid = u && !/\s/.test(u) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u);
      if (uValid && pMatch) {
        const matchedSeller = detectNamedSeller(l2);
        const isFreeAdhar = /(?:free\s*a+d+h+a+r+|a+d+h+a+r+\s*free|unknown)/i.test(l2);
        if (/reverify|reverified|verified|unverified/i.test(pMatch[2]) || matchedSeller || isFreeAdhar) {
          used.add(i); used.add(i + 1);
          const stRaw = pMatch[2].toLowerCase();
          let status = "verified";
          if (stRaw.startsWith("rev")) status = "reverified";
          else if (stRaw.startsWith("unv")) status = "unverified";

          items.push({
            username: u, password: pMatch[1], email: null, phone: null,
            supplier: matchedSeller || "UNKNOWN", status, category: status === "unverified" ? "unverified" : "stock",
          });
          i += 1;
        }
      }
    }
  }

  // Pass 4: Single-Line Bulk Paste (e.g. "user1 pass1 mail@gmail.com 9876543210 BY MANISH")
  for (let i = 0; i < lines.length; i++) {
    if (used.has(i)) continue;
    const rawLine = lines[i].replace(/^[\d.)•\-*\s]+/, "").trim();
    const hasEmail = /[^\s@]+@[^\s@]+\.[^\s@]+/.test(rawLine);
    const hasPhone = /(?:\+?91[\s-]?)?\b\d{7,12}\b/.test(rawLine);
    const hasBySeller = /\bby\s+(?:hardik|manish|anuj|rakesh|free\s*a+d+h+a+r+|a+d+h+a+r+\s*free|unknown)\b/i.test(rawLine);
    const hasFreeAdhar = /\b(?:free\s*a+d+h+a+r+|a+d+h+a+r+\s*free)\b/i.test(rawLine);

    if (hasEmail || hasPhone || hasBySeller || hasFreeAdhar) {
      const tokens = rawLine.includes("|")
        ? rawLine.split("|").map((s) => s.trim()).filter(Boolean)
        : rawLine.split(/\s+/);
      let email = null;
      let phone = null;
      const creds = [];

      for (const tok of tokens) {
        if (!email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(tok)) email = tok;
        else if (!phone && /^(?:\+?91)?(\d{7,12})$/.test(tok)) phone = tok.replace(/^\+?91(?=\d{10}$)/, "");
        else if (!/^(?:by|free|adhar|aadhar|unknown|hardik|manish|anuj|rakesh|reverified|verified|unverified|>>)$/i.test(tok)) {
          creds.push(tok);
        }
      }

      if (creds.length >= 2) {
        used.add(i);
        const supplier = normalizeSeller(rawLine);
        const status = /\breverified\b/i.test(rawLine) ? "reverified" : (/\bunverified\b/i.test(rawLine) ? "unverified" : "verified");
        items.push({
          username: creds[0], password: creds[1], email, phone,
          supplier, status, category: status === "unverified" ? "unverified" : "stock",
        });
      }
    }
  }

  if (!items.length) return null;

  const extraText = lines.filter((_, idx) => !used.has(idx)).join(" ").trim();
  const daysMatch = extraText.match(/(\d+)\s*(?:din|day|days|d)\b/i);
  const days = daysMatch ? Number(daysMatch[1]) : 0;

  let category = items[0].category;
  let soldDays = 0;

  if (isAdmin && /\b(?:partner|dost)\s*personal\b/i.test(extraText)) category = "partner_personal";
  else if (isAdmin && /\bpersonal\b/i.test(extraText)) category = "my_personal";
  else if (/\b(?:unverified|kharab)\b/i.test(extraText)) category = "unverified";
  else if (/\b(?:sell|sold)\b/i.test(extraText) || (days > 0 && !/\bstock\b/i.test(extraText))) {
    category = "sold";
    soldDays = days;
  }

  const extraSeller = detectNamedSeller(extraText);
  if (extraSeller) {
    items.forEach((it) => {
      if (it.supplier === "UNKNOWN") it.supplier = extraSeller;
    });
  }

  items.forEach((it) => {
    it.category = category;
    if (category === "unverified") it.status = "unverified";
  });

  return { action: "ADD_BULK", items: items.slice(0, 30), soldDays };
}

// ===================== INSTANT LOCAL SHORTCUTS =====================
function tryLocalRegex(text, isAdmin) {
  const blockResult = parseSmartBlocks(text, isAdmin);
  if (blockResult) return blockResult;

  if (/^(\/sellers?|🏷️\s*sellers?|sellers?)$/i.test(text)) return { action: "SELLERS_MENU" };
  if (isAdmin && /^(👤\s*my\s*personal|my personal)$/i.test(text)) return { action: "LIST_IDS", bucket: "my_personal" };
  if (isAdmin && /^(👥\s*partner\s*personal|partner personal|dost personal)$/i.test(text)) return { action: "LIST_IDS", bucket: "partner_personal" };
  if (/^(\/personal|👤\s*personal|personal|personal list)$/i.test(text)) {
    return { action: "LIST_IDS", bucket: isAdmin ? "my_personal" : "partner_personal" };
  }
  if (/^(\/stock|🟢\s*stock|stock|available)$/i.test(text)) return { action: "LIST_IDS", bucket: "stock" };
  if (/^(\/solds?|🤝\s*solds?|solds?|sold list)$/i.test(text)) return { action: "LIST_IDS", bucket: "sold" };
  if (/^(\/unverified|❌\s*unverified|unverified|kharab)$/i.test(text)) return { action: "LIST_IDS", bucket: "unverified" };
  if (/^(\/number|📱\s*number\s*track|number track|number|no track)$/i.test(text)) return { action: "OPEN_TRACK", mode: "number" };
  if (/^(\/gmail|📧\s*gmail\s*track|gmail track|gmail|mail track)$/i.test(text)) return { action: "OPEN_TRACK", mode: "gmail" };

  // Direct Seller Shortcuts ("Hardik", "Manish stock", "Unknown", "free adhar", "adhar free")
  if (/^(free\s*a+d+h+a+r+|a+d+h+a+r+\s*free)$/i.test(text)) return { action: "SELLER_VIEW", seller: "UNKNOWN" };
  const sellerRegex = new RegExp(`^(${SELLERS_LIST.join("|")})(?:\\s+(stock|sold|solds|unverified|all|total|list|ids|accounts?))?$`, "i");
  const sMatch = text.match(sellerRegex);
  if (sMatch) {
    const sName = sMatch[1].toUpperCase();
    const sub = (sMatch[2] || "").toLowerCase();
    if (!sub || sub === "total" || sub === "accounts" || sub === "account") {
      return { action: "SELLER_VIEW", seller: sName };
    }
    const bucket = sub === "solds" ? "sold" : (sub === "list" || sub === "ids" ? "all" : sub);
    return { action: "SELLER_LIST", seller: sName, bucket };
  }

  if (/^\d{4,13}$/.test(text)) return { action: "SEARCH_ID", query: text };
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return { action: "SEARCH_ID", query: text };

  const searchMatch = text.match(/^(?:no|num|number|phone|mail|email|gmail|search|find|track)\s+(\S+)$/i);
  if (searchMatch) return { action: "SEARCH_ID", query: searchMatch[1] };

  const getMatch = text.match(/^(?:id\s*#?|#)(\d+)$/i);
  if (getMatch) return { action: "GET_ID", ids: [Number(getMatch[1])] };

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
      `SELECT id, username, email, phone, supplier, status, category, shared_with, guarantee_days, created_at FROM accounts ${privacyWhere} ORDER BY id DESC LIMIT 15`
    ).all();
    if (!results?.length) return "Database is empty.";
    return results.map((r) => {
      const b = resolveBucket(r);
      return `#${r.id} | user:${r.username} | mail:${r.email || "-"} | no:${r.phone || "-"} | seller:${normalizeSeller(r.supplier)} | bucket:${b} | g:${r.guarantee_days}d | ${timeAgo(r.created_at, now)}`;
    }).join("\n");
  } catch {
    return "Unavailable";
  }
}

async function getUserTone(fromId, env) {
  if (toneRam.has(fromId)) return toneRam.get(fromId);
  try {
    const row = await env.DB.prepare("SELECT v FROM bot_meta WHERE k = ?").bind(`tone_${fromId}`).first();
    const tone = row?.v || "Smart, witty, adaptable — automatically match whatever language & tone the user speaks in (English, Hindi, Hinglish, etc.)";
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
    } catch {
      hist = [];
    }
    historyRam.set(fromId, hist);
  }

  const [dbSnapshot, userTone] = await Promise.all([
    getRecentDbSnapshot(env, isAdmin),
    getUserTone(fromId, env),
  ]);

  const allowedBuckets = isAdmin ? "stock/my_personal/partner_personal/sold/unverified" : "stock/sold/unverified";

  const systemPrompt = `You are Jarviis, an ultra-intelligent, charismatic AI companion & ID Manager.
You understand ANY language or vibe (English, Hindi, Hinglish, Bhojpuri, funny, savage, respectful, professional).
ACTIVE PERSONA / TONE SETTING: ${userTone}

Sellers: HARDIK, MANISH, ANUJ, RAKESH, UNKNOWN.
Rules for seller: If "BY ADHAR FREE", "FREE ADHAR", empty, or any name NOT in (HARDIK, MANISH, ANUJ, RAKESH), ALWAYS output UNKNOWN.

LIVE DATABASE SNAPSHOT:
${dbSnapshot}

Reply using ONE exact plain-text format (NO ** bold around keys):

1. Open Sellers Menu:
ACTION: SELLERS_MENU

2. Check a Seller's total accounts & summary:
ACTION: SELLER_VIEW
SELLER: <HARDIK/MANISH/ANUJ/RAKESH/UNKNOWN>

3. Show a Seller's Stock / Sold / All IDs:
ACTION: SELLER_LIST
SELLER: <HARDIK/MANISH/ANUJ/RAKESH/UNKNOWN>
BUCKET: <stock/all/sold/unverified>

4. Save 1 to 20+ NEW IDs:
ACTION: ADD_BULK
BUCKET: <${allowedBuckets}>
DAYS: <guarantee days number or 0>
ITEMS:
<user> | <pass> | <email or NONE> | <phone or NONE> | <HARDIK/MANISH/ANUJ/RAKESH/UNKNOWN>

5. Mark 1 or MULTIPLE IDs as SOLD with days:
ACTION: SELL_ID
IDS: <comma-separated IDs>
DAYS: <days number or 0>

6. Move 1 or MULTIPLE IDs to a bucket:
ACTION: SET_BUCKET
IDS: <comma-separated IDs>
BUCKET: <${allowedBuckets}>

7. Search / Track IDs by Username, Mobile Number, 4 Digits, or Gmail/Email:
ACTION: SEARCH_ID
QUERY: <username or digits or email>

8. List IDs of a bucket:
ACTION: LIST_IDS
BUCKET: <${allowedBuckets}>

9. Delete IDs:
ACTION: DELETE_ID
IDS: <comma-separated IDs>

10. User wants you to switch/save a new speaking language, tone, or personality:
ACTION: SET_TONE
TONE: <clear 1-line description of the new language & tone>
REPLY: <Reply right now in that exact new language/tone confirming!>

11. General chat / greetings / advice / questions / creative talk:
REPLY: <Write ONLY your smart, natural reply in the user's requested language & tone without "CHAT:" prefix>`;

  let lastErr = "";

  if (env.GEMINI_API_KEY) {
    const geminiPlan = [
      { id: "gemini-4-hydrogen", thinking: "LOW", timeout: 4500 },
      { id: "gemini-helium", thinking: "MINIMAL", timeout: 4500 },
      { id: "gemini-3.8-flash", thinking: "LOW", timeout: 4000 },
      { id: "gemini-3.5-flash-lite", thinking: "MINIMAL", timeout: 4000 },
    ];
    const histText = hist.map((h) => `${h.role}: ${h.content}`).join("\n");
    const fullPrompt = `${systemPrompt}\n\nRecent Chat:\n${histText}\n\nUser: "${userMessage}"`;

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
          const data = await res.json();
          const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
          if (raw) return parseTextBrainOutput(raw);
          setModelCooldown(m.id, 3);
        } else {
          lastErr = `${m.id} (${res.status})`;
          setModelCooldown(m.id, res.status === 404 ? 60 : 3);
        }
      } catch {
        lastErr = `${m.id} (timeout)`;
        setModelCooldown(m.id, 3);
      }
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
          method: "POST",
          headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }, 5000);

        if (res.ok) {
          const raw = (await res.json())?.choices?.[0]?.message?.content || "";
          if (raw) return parseTextBrainOutput(raw);
        } else {
          lastErr = `Groq ${model} (${res.status})`;
          setModelCooldown(model, 2);
        }
      } catch {
        lastErr = `Groq ${model} (timeout)`;
        setModelCooldown(model, 2);
      }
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

  if (/ACTION:\s*SELLER_VIEW/i.test(clean)) {
    const rawSeller = clean.match(/SELLER:\s*([^\n]+)/i)?.[1]?.trim();
    return { action: "SELLER_VIEW", seller: normalizeSeller(rawSeller) };
  }

  if (/ACTION:\s*SELLER_LIST/i.test(clean)) {
    const rawSeller = clean.match(/SELLER:\s*([^\n]+)/i)?.[1]?.trim();
    const bucket = clean.match(/BUCKET:\s*(\w+)/i)?.[1]?.toLowerCase() || "stock";
    return { action: "SELLER_LIST", seller: normalizeSeller(rawSeller), bucket };
  }

  if (/ACTION:\s*ADD_BULK/i.test(clean)) {
    const bucket = clean.match(/BUCKET:\s*(\w+)/i)?.[1]?.toLowerCase() || "stock";
    const days = Number(clean.match(/DAYS:\s*(\d+)/i)?.[1]) || 0;
    const itemsPart = clean.split(/ITEMS:/i)[1] || "";
    const items = [];

    for (const rawLine of itemsPart.split("\n")) {
      const line = rawLine.replace(/^[\d.)•\-*\s]+/, "").trim();
      if (!line) continue;
      const parts = line.includes("|") ? line.split("|").map((s) => s.trim()) : line.split(/\s+/);
      const u = parts[0] || "";
      const p = parts[1] || "";
      const em = parts[2] && !/^NONE$/i.test(parts[2]) ? parts[2] : null;
      const ph = parts[3] && !/^NONE$/i.test(parts[3]) ? parts[3].replace(/\D/g, "") : null;
      const supp = normalizeSeller(parts[4]);
      if (u && p && !/^</.test(u)) {
        items.push({
          username: u, password: p, email: em, phone: ph, supplier: supp,
          category: bucket, status: bucket === "unverified" ? "unverified" : "verified",
        });
      }
    }
    if (items.length > 0) return { action: "ADD_BULK", items: items.slice(0, 30), soldDays: bucket === "sold" ? days : 0 };
  }

  if (/ACTION:\s*SELL_ID/i.test(clean)) {
    const ids = (clean.match(/IDS?:\s*([^\n]+)/i)?.[1] || "").match(/\d+/g)?.map(Number) || [];
    const days = Number(clean.match(/DAYS:\s*(\d+)/i)?.[1]) || 0;
    if (ids.length) return { action: "SELL_ID", ids, days };
  }

  if (/ACTION:\s*SET_BUCKET/i.test(clean)) {
    const ids = (clean.match(/IDS?:\s*([^\n]+)/i)?.[1] || "").match(/\d+/g)?.map(Number) || [];
    const bucket = clean.match(/BUCKET:\s*(\w+)/i)?.[1]?.toLowerCase() || "stock";
    if (ids.length) return { action: "SET_BUCKET", ids, bucket };
  }

  if (/ACTION:\s*SEARCH_ID/i.test(clean)) {
    const query = clean.match(/QUERY:\s*([^\n]+)/i)?.[1]?.trim();
    if (query) return { action: "SEARCH_ID", query };
  }

  if (/ACTION:\s*LIST_IDS/i.test(clean)) {
    const bucket = clean.match(/BUCKET:\s*(\w+)/i)?.[1]?.toLowerCase() || "stock";
    return { action: "LIST_IDS", bucket };
  }

  if (/ACTION:\s*DELETE_ID/i.test(clean)) {
    const ids = (clean.match(/IDS?:\s*([^\n]+)/i)?.[1] || "").match(/\d+/g)?.map(Number) || [];
    if (ids.length) return { action: "DELETE_ID", ids };
  }

  const replyMatch = clean.match(/REPLY:\s*([\s\S]+)/i);
  if (replyMatch) {
    return { action: "CHAT", reply: replyMatch[1].replace(/^(?:ACTION\s*:\s*CHAT\s*[:\-\n]*|CHAT\s*:\s*|REPLY\s*:\s*)+/i, "").trim() };
  }

  const cleanChat = clean.replace(/^(?:ACTION\s*:\s*CHAT\s*[:\-\n]*|CHAT\s*:\s*|REPLY\s*:\s*)+/i, "").trim();
  return { action: "CHAT", reply: cleanChat || rawText.trim() };
}

// ===================== ACTION EXECUTOR =====================
async function executeIntent(intent, chatId, fromId, isAdmin, roles, env, userText, bgTasks = []) {
  const now = Date.now();

  if (intent.action === "SET_TONE") {
    toneRam.set(fromId, intent.tone);
    bgTasks.push(env.DB.prepare("INSERT OR REPLACE INTO bot_meta (k, v) VALUES (?, ?)").bind(`tone_${fromId}`, intent.tone).run());
    await sendTelegram(chatId, escapeHtml(intent.reply), env);
    if (userText) queueHistorySave(fromId, userText, intent.reply, env, bgTasks);
    return;
  }

  if (intent.action === "CHAT") {
    const reply = intent.reply || "How can I help you?";
    await sendTelegram(chatId, escapeHtml(reply), env);
    if (userText) queueHistorySave(fromId, userText, reply, env, bgTasks);
    return;
  }

  switch (intent.action) {
    case "SELLERS_MENU": {
      const { msg, buttons } = await buildSellersMenu(env, isAdmin);
      return sendTelegram(chatId, msg, env, buttons);
    }

    case "SELLER_VIEW": {
      return sendSellerHub(intent.seller, chatId, isAdmin, env);
    }

    case "SELLER_LIST": {
      return sendSellerBucketList(intent.seller, intent.bucket || "stock", 0, chatId, isAdmin, env);
    }

    // ---------- FAST BATCH BULK INSERT (20+ IDs = ONLY 2 D1 QUERIES!) ----------
    case "ADD_BULK": {
      recentIdsRam = null;
      const days = Number(intent.soldDays) || 0;
      const endAt = days > 0 ? now + Math.round(days * 86400000) : null;

      // 1 Single D1 Query se saare duplicates check karo!
      const uniqueLowerNames = [...new Set(intent.items.map((it) => it.username.toLowerCase()))];
      const placeholders = uniqueLowerNames.map(() => "?").join(",");
      const existRes = await env.DB.prepare(
        `SELECT id, username, category, status, shared_with, supplier FROM accounts WHERE LOWER(username) IN (${placeholders})`
      ).bind(...uniqueLowerNames).all();

      const existingMap = new Map();
      for (const r of (existRes.results || [])) existingMap.set(r.username.toLowerCase(), r);

      const batchSeen = new Set();
      const toInsert = [];
      const duplicates = [];

      for (const it of intent.items) {
        const key = it.username.toLowerCase();
        if (existingMap.has(key)) {
          duplicates.push({ username: it.username, existing: existingMap.get(key) });
          continue;
        }
        if (batchSeen.has(key)) {
          duplicates.push({ username: it.username, existing: null });
          continue;
        }
        batchSeen.add(key);

        let cat = it.category || "stock";
        if (!isAdmin && (cat === "my_personal" || cat === "partner_personal" || cat === "personal")) cat = "stock";

        toInsert.push({
          ...it,
          supplier: normalizeSeller(it.supplier),
          category: cat,
          status: cat === "unverified" ? "unverified" : (it.status || "verified"),
        });
      }

      let saved = [];
      if (toInsert.length > 0) {
        // Parallel encryption + 1 single atomic D1 batch insert!
        const encList = await Promise.all(toInsert.map((it) => encryptText(it.password, env.ENCRYPTION_KEY)));
        const stmts = toInsert.map((it, idx) => {
          const isSold = it.category === "sold";
          return env.DB.prepare(
            `INSERT INTO accounts (username, password_enc, supplier, status, guarantee_days, created_at, guarantee_end_at, email, phone, category, shared_with, shared_at, added_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            it.username, encList[idx], it.supplier, it.status, days, now,
            isSold ? endAt : null, it.email || null, it.phone || null, it.category,
            isSold ? (isAdmin ? "Admin" : "Partner") : null, isSold ? now : null,
            isAdmin ? "Admin" : "Partner"
          );
        });

        const batchRes = await env.DB.batch(stmts);
        saved = toInsert.map((it, idx) => ({
          id: batchRes[idx]?.meta?.last_row_id,
          username: it.username,
          password: it.password,
          email: it.email,
          phone: it.phone,
          supplier: it.supplier,
          category: it.category,
          status: it.status,
          guarantee_end_at: it.category === "sold" ? endAt : null,
          shared_with: it.category === "sold" ? (isAdmin ? "Admin" : "Partner") : null,
        }));
      }

      // Duplicates summary (1 single clean message — no spam!)
      if (duplicates.length > 0) {
        const dLines = duplicates.slice(0, 15).map((d) => {
          if (!d.existing) return `• <code>${escapeHtml(d.username)}</code> (duplicate in message)`;
          if (!isAdmin && isAdminPrivate(d.existing)) return `• <code>${escapeHtml(d.existing.username)}</code> (reserved)`;
          return `• <b>#${d.existing.id}</b> <code>${escapeHtml(d.existing.username)}</code> (${resolveBucket(d.existing).toUpperCase()})`;
        });
        await sendTelegram(chatId, `⚠️ <b>${duplicates.length} Duplicate(s) Skipped:</b>\n${dLines.join("\n")}`, env);
      }

      if (!saved.length) return;

      // Seller Routing Breakdown Summary
      const sellerCount = {};
      for (const s of saved) sellerCount[s.supplier] = (sellerCount[s.supplier] || 0) + 1;
      const sellerSummary = Object.entries(sellerCount).map(([k, v]) => `${k} (${v})`).join(" | ");

      if (saved.length <= 3 && !intent.fromSellerAdd) {
        for (const s of saved) {
          await sendTelegram(chatId, formatIdCard(s, s.password, now, isAdmin), env, buildIdCardButtons(String(s.id), isAdmin));
        }
      } else {
        const firstId = saved[0].id;
        const lastId = saved[saved.length - 1].id;
        const idArg = firstId === lastId ? String(firstId) : `${firstId}-${lastId}`;
        const header = [
          `✅ <b>${saved.length} ID(s) Saved!</b>`,
          `🏷️ <b>Sellers:</b> ${escapeHtml(sellerSummary)}`,
          `━━━━━━━━━━━━━━━━━━\n`,
        ].join("\n");

        const extraBtns = intent.fromSellerAdd
          ? [
              ...buildIdCardButtons(idArg, isAdmin),
              [{ text: `➕ Add More (${intent.fromSellerAdd})`, callback_data: `sadd:${intent.fromSellerAdd}` }, { text: `🏷️ ${intent.fromSellerAdd}`, callback_data: `sview:${intent.fromSellerAdd}` }],
            ]
          : buildIdCardButtons(idArg, isAdmin);

        await sendChunkedCards(chatId, header, saved.map((s) => formatIdCard(s, s.password, now, isAdmin)), extraBtns, env);
      }

      if (!isAdmin && saved[0].category === "sold" && roles.adminId) {
        const listTxt = saved.slice(0, 20).map((s) => `• <b>#${s.id}</b> <code>${escapeHtml(s.username)}</code> (${days > 0 ? `${days}d` : "No G."})`).join("\n");
        bgTasks.push(sendTelegram(roles.adminId, `🤝 <b>Partner Sold Alert! (${saved.length})</b>\n${listTxt}`, env));
      } else if (isAdmin && saved[0].category === "partner_personal" && roles.partnerId) {
        await sendChunkedCards(
          roles.partnerId,
          `👤 <b>Personal List Updated!</b>\nAdmin added ${saved.length} ID(s) to your Personal list:\n\n`,
          saved.map((s) => formatIdCard(s, s.password, now, false)),
          null,
          env
        );
      }

      if (userText) {
        const sum = saved.map((s) => `#${s.id}(${s.username})`).join(", ");
        queueHistorySave(fromId, userText, `[Saved ${saved.length} IDs: ${sum} | Sellers: ${sellerSummary}]`, env, bgTasks);
      }
      return;
    }

    case "SELL_ID": {
      await applySellDays(intent.ids || [], intent.days || 0, chatId, null, fromId, isAdmin, roles, env, bgTasks);
      if (userText) queueHistorySave(fromId, userText, `[Sold IDs #${(intent.ids || []).join(",#")} for ${intent.days || 0}d]`, env, bgTasks);
      return;
    }

    case "SET_BUCKET": {
      const bucket = intent.bucket || "stock";
      if (!isAdmin && (bucket === "my_personal" || bucket === "partner_personal" || bucket === "personal")) {
        return sendTelegram(chatId, "⛔ Only Admin can manage Personal lists.", env);
      }
      await applyBucketChange(intent.ids || [], bucket, chatId, null, fromId, isAdmin, roles, env, bgTasks);
      if (userText) queueHistorySave(fromId, userText, `[Moved IDs #${(intent.ids || []).join(",#")} to ${bucket}]`, env, bgTasks);
      return;
    }

    case "OPEN_TRACK": {
      await openTracker(intent.mode || "number", chatId, fromId, isAdmin, env);
      return;
    }

    case "SEARCH_ID": {
      const q = (intent.query || "").trim();
      if (!q) return sendTelegram(chatId, "❌ Please enter a Username, Mobile Number, or Email.", env);

      const privacySql = isAdmin ? "" : " AND category NOT IN ('my_personal', 'personal')";
      const res = /^\d{4,6}$/.test(q)
        ? await env.DB.prepare(`SELECT * FROM accounts WHERE (phone LIKE ? OR LOWER(username) LIKE ?)${privacySql} ORDER BY id DESC LIMIT 20`).bind(`${q}%`, `%${q.toLowerCase()}%`).all()
        : await env.DB.prepare(`SELECT * FROM accounts WHERE (phone LIKE ? OR LOWER(email) LIKE ? OR LOWER(username) LIKE ?)${privacySql} ORDER BY id DESC LIMIT 20`).bind(`%${q}%`, `%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`).all();

      const results = res.results || [];
      if (!results.length) {
        return sendTelegram(chatId, `📭 No IDs found matching <code>${escapeHtml(q)}</code>.`, env, [[{ text: "🏠 MENU", callback_data: "menu:main" }]]);
      }

      const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));

      if (results.length <= 3) {
        for (let i = 0; i < results.length; i++) {
          await sendTelegram(chatId, formatIdCard(results[i], passes[i], now, isAdmin), env, buildIdCardButtons(String(results[i].id), isAdmin));
        }
      } else {
        const header = `🔍 <b>SEARCH RESULTS (${results.length}) — "${escapeHtml(q)}"</b>\n━━━━━━━━━━━━━━━━━━\n\n`;
        await sendChunkedCards(chatId, header, results.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)), [[{ text: "🏠 MENU", callback_data: "menu:main" }]], env);
      }
      return;
    }

    case "GET_ID": {
      const ids = intent.ids || [];
      const rows = (await Promise.all(ids.map((id) => findAccount(id, null, env)))).filter((r) => r && (isAdmin || !isAdminPrivate(r)));
      if (!rows.length) return sendTelegram(chatId, "❌ ID not found.", env);

      const passes = await Promise.all(rows.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
      for (let i = 0; i < rows.length; i++) {
        await sendTelegram(chatId, formatIdCard(rows[i], passes[i], now, isAdmin), env, buildIdCardButtons(String(rows[i].id), isAdmin));
      }
      return;
    }

    case "LIST_IDS": {
      await sendBucketList(intent.bucket || "stock", 0, chatId, isAdmin, env);
      return;
    }

    case "DELETE_ID": {
      recentIdsRam = null;
      const ids = intent.ids || [];
      if (!ids.length) return sendTelegram(chatId, "❌ Please specify an ID number to delete.", env);
      const rows = (await Promise.all(ids.map((id) => findAccount(id, null, env)))).filter(Boolean);
      if (!isAdmin && rows.some(isAdminPrivate)) {
        return sendTelegram(chatId, "⛔ Access Denied: Cannot delete private IDs.", env);
      }
      bgTasks.push(env.DB.batch(ids.map((id) => env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(id))));
      return sendTelegram(chatId, `🗑️ <b>ID #${ids.join(", #")}</b> deleted!`, env);
    }

    default:
      return sendTelegram(chatId, "How can I help you?", env);
  }
}

// ===================== SELLERS HUB & LISTS (WITH UNKNOWN!) =====================
async function buildSellersMenu(env, isAdmin) {
  const privacyWhere = isAdmin ? "" : "WHERE category NOT IN ('my_personal', 'personal')";
  const { results } = await env.DB.prepare(`SELECT supplier, status, category, shared_with FROM accounts ${privacyWhere}`).all();
  const rows = results || [];

  const counts = {};
  for (const name of SELLERS_LIST) counts[name] = { total: 0, stock: 0, sold: 0, unv: 0 };

  for (const r of rows) {
    const sup = normalizeSeller(r.supplier);
    counts[sup].total++;
    const b = resolveBucket(r);
    if (b === "stock") counts[sup].stock++;
    else if (b === "sold") counts[sup].sold++;
    else if (b === "unverified") counts[sup].unv++;
  }

  const lines = [
    `🏷️ <b>SELLERS</b>`,
    `━━━━━━━━━━━━━━━━━━`,
    ...SELLERS_LIST.map((s) => `${s === "UNKNOWN" ? "❓" : "👤"} <b>${s}</b>  ▸  Total: <b>${counts[s].total}</b> (🟢 ${counts[s].stock} | 🤝 ${counts[s].sold} | ❌ ${counts[s].unv})`),
    `━━━━━━━━━━━━━━━━━━`,
    `<i>Select a seller to view stock or add IDs:</i>`,
  ];

  const buttons = [
    [
      { text: `HARDIK (${counts.HARDIK.total})`, callback_data: "sview:HARDIK" },
      { text: `MANISH (${counts.MANISH.total})`, callback_data: "sview:MANISH" },
    ],
    [
      { text: `ANUJ (${counts.ANUJ.total})`, callback_data: "sview:ANUJ" },
      { text: `RAKESH (${counts.RAKESH.total})`, callback_data: "sview:RAKESH" },
    ],
    [{ text: `❓ UNKNOWN (${counts.UNKNOWN.total})`, callback_data: "sview:UNKNOWN" }],
    [{ text: "🏠 MENU", callback_data: "menu:main" }],
  ];

  return { msg: lines.join("\n"), buttons };
}

async function sendSellerHub(sellerName, chatId, isAdmin, env) {
  const seller = normalizeSeller(sellerName);
  const privacySql = isAdmin ? "" : " AND category NOT IN ('my_personal', 'personal')";
  const { results } = await env.DB.prepare(`SELECT status, category, shared_with FROM accounts WHERE UPPER(supplier) = ?${privacySql}`).bind(seller).all();
  const rows = results || [];

  let stock = 0, sold = 0, unv = 0, pers = 0;
  for (const r of rows) {
    const b = resolveBucket(r);
    if (b === "stock") stock++;
    else if (b === "sold") sold++;
    else if (b === "unverified") unv++;
    else pers++;
  }

  const msg = [
    `${seller === "UNKNOWN" ? "❓" : "🏷️"} <b>SELLER: ${escapeHtml(seller)}</b>`,
    `━━━━━━━━━━━━━━━━━━`,
    `📦 <b>TOTAL ACCOUNTS</b> : <b>${rows.length}</b>`,
    `🟢 <b>STOCK</b>          : <b>${stock}</b>`,
    `🤝 <b>SOLDS</b>          : <b>${sold}</b>`,
    `❌ <b>UNVERIFIED</b>     : <b>${unv}</b>`,
    pers > 0 ? `👤 <b>PERSONAL</b>       : <b>${pers}</b>` : "",
    `━━━━━━━━━━━━━━━━━━`,
    `<i>Choose an option below:</i>`,
  ].filter(Boolean).join("\n");

  const buttons = [
    [
      { text: `🟢 STOCK (${stock})`, callback_data: `slist:${seller}:stock:0` },
      { text: `📋 ALL IDs (${rows.length})`, callback_data: `slist:${seller}:all:0` },
    ],
    [
      { text: `🤝 SOLDS (${sold})`, callback_data: `slist:${seller}:sold:0` },
      { text: `❌ UNVERIFIED (${unv})`, callback_data: `slist:${seller}:unverified:0` },
    ],
    [{ text: `➕ ADD ID TO ${seller}`, callback_data: `sadd:${seller}` }],
    [{ text: "⬅️ SELLERS", callback_data: "sellers:menu" }, { text: "🏠 MENU", callback_data: "menu:main" }],
  ];

  return sendTelegram(chatId, msg, env, buttons);
}

async function sendSellerBucketList(sellerName, bucket, offset, chatId, isAdmin, env) {
  const seller = normalizeSeller(sellerName);
  const now = Date.now();
  const limit = 8;
  const privacySql = isAdmin ? "" : " AND category NOT IN ('my_personal', 'personal')";

  let filterSql = "";
  let title = `🏷️ ${seller} — ALL`;
  if (bucket === "stock") {
    filterSql = " AND status != 'unverified' AND category NOT IN ('my_personal', 'personal', 'partner_personal', 'sold') AND shared_with IS NULL";
    title = `🏷️ ${seller} — 🟢 STOCK`;
  } else if (bucket === "sold") {
    filterSql = " AND (category = 'sold' OR shared_with IS NOT NULL) AND status != 'unverified'";
    title = `🏷️ ${seller} — 🤝 SOLDS`;
  } else if (bucket === "unverified") {
    filterSql = " AND (status = 'unverified' OR category = 'unverified')";
    title = `🏷️ ${seller} — ❌ UNVERIFIED`;
  }

  const [countRes, rowsRes] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) as c FROM accounts WHERE UPPER(supplier) = ?${privacySql}${filterSql}`).bind(seller),
    env.DB.prepare(`SELECT * FROM accounts WHERE UPPER(supplier) = ?${privacySql}${filterSql} ORDER BY id DESC LIMIT ? OFFSET ?`).bind(seller, limit, offset),
  ]);

  const total = Number(countRes?.results?.[0]?.c || 0);
  const results = rowsRes?.results || [];

  if (!results.length) {
    return sendTelegram(chatId, `<b>${escapeHtml(title)}</b>\n━━━━━━━━━━━━━━━━━━\n📭 No IDs found.`, env, [
      [{ text: `➕ ADD ID TO ${seller}`, callback_data: `sadd:${seller}` }],
      [{ text: `⬅️ ${seller}`, callback_data: `sview:${seller}` }, { text: "🏠 MENU", callback_data: "menu:main" }],
    ]);
  }

  const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));

  if (results.length === 1 && offset === 0) {
    const btns = [
      ...buildIdCardButtons(String(results[0].id), isAdmin),
      [{ text: `⬅️ ${seller}`, callback_data: `sview:${seller}` }, { text: "🏠 MENU", callback_data: "menu:main" }],
    ];
    return sendTelegram(chatId, formatIdCard(results[0], passes[0], now, isAdmin), env, btns);
  }

  const cards = results.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)).join("\n\n");
  const text = `<b>${escapeHtml(title)} (${total})</b>\n━━━━━━━━━━━━━━━━━━\n\n${cards}`.slice(0, 4000);

  const navRow = [];
  if (offset > 0) navRow.push({ text: "⬅️ Prev", callback_data: `slist:${seller}:${bucket}:${Math.max(0, offset - limit)}` });
  if (offset + limit < total) navRow.push({ text: "Next ➡️", callback_data: `slist:${seller}:${bucket}:${offset + limit}` });
  navRow.push({ text: `⬅️ ${seller}`, callback_data: `sview:${seller}` });
  navRow.push({ text: "🏠 MENU", callback_data: "menu:main" });

  return sendTelegram(chatId, text, env, [navRow]);
}

// ===================== BUCKET / SOLD / SELLER ACTIONS =====================
async function applySellerChange(ids, seller, chatId, msgId, isAdmin, env) {
  recentIdsRam = null;
  const now = Date.now();
  const rows = (await Promise.all(ids.map((id) => findAccount(id, null, env)))).filter(Boolean);
  if (!rows.length) return sendTelegram(chatId, "❌ ID not found.", env);
  if (!isAdmin && rows.some(isAdminPrivate)) return sendTelegram(chatId, "⛔ Access Denied.", env);

  await env.DB.batch(rows.map((r) => env.DB.prepare("UPDATE accounts SET supplier = ? WHERE id = ?").bind(seller, r.id)));

  const updatedRows = (await Promise.all(rows.map((r) => findAccount(r.id, null, env)))).filter(Boolean);
  const passes = await Promise.all(updatedRows.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
  const idArg = updatedRows.length === 1 ? String(updatedRows[0].id) : `${updatedRows[0].id}-${updatedRows[updatedRows.length - 1].id}`;
  const buttons = buildIdCardButtons(idArg, isAdmin);
  const text = updatedRows.length > 10
    ? `✅ <b>Moved ${updatedRows.length} IDs (#${idArg}) to [[ ${escapeHtml(seller)} ]]!</b>`
    : updatedRows.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)).join("\n\n").slice(0, 4000);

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
  if (!unsoldRows.length) {
    return sendTelegram(chatId, `⚠️ <b>Already Sold!</b> Selected ID(s) are already in <b>SOLDS</b>.`, env);
  }

  const sellerTag = isAdmin ? "Admin" : "Partner";
  await env.DB.batch(
    unsoldRows.map((r) =>
      env.DB.prepare(
        "UPDATE accounts SET category = 'sold', status = 'verified', shared_with = ?, shared_at = ?, guarantee_days = ?, guarantee_end_at = ? WHERE id = ?"
      ).bind(sellerTag, now, days, endAt, r.id)
    )
  );

  const updatedRows = (await Promise.all(unsoldRows.map((r) => findAccount(r.id, null, env)))).filter(Boolean);
  const passes = await Promise.all(updatedRows.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
  const idArg = updatedRows.length === 1 ? String(updatedRows[0].id) : `${updatedRows[0].id}-${updatedRows[updatedRows.length - 1].id}`;
  const buttons = buildIdCardButtons(idArg, isAdmin);
  const cardText = updatedRows.length > 10
    ? `🤝 <b>Marked ${updatedRows.length} IDs (#${idArg}) as SOLD (${days} Days)!</b>`
    : updatedRows.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)).join("\n\n").slice(0, 4000);

  if (msgId) await editTelegramText(chatId, msgId, cardText, buttons, env);
  else await sendTelegram(chatId, cardText, env, buttons);

  if (!isAdmin && roles.adminId) {
    const soldSummary = updatedRows.slice(0, 20).map((r) => `• <b>#${r.id}</b> <code>${escapeHtml(r.username)}</code> (${days > 0 ? `${days} Days` : "No G."})`).join("\n");
    bgTasks.push(sendTelegram(roles.adminId, `🤝 <b>Partner Sold Alert! (${updatedRows.length})</b>\n${soldSummary}`, env));
  }
}

async function applyBucketChange(ids, bucket, chatId, msgId, fromId, isAdmin, roles, env, bgTasks) {
  recentIdsRam = null;
  const now = Date.now();
  const rows = (await Promise.all(ids.map((id) => findAccount(id, null, env)))).filter(Boolean);
  if (!rows.length) return sendTelegram(chatId, "❌ ID not found.", env);
  if (!isAdmin && rows.some(isAdminPrivate)) return sendTelegram(chatId, "⛔ Access Denied.", env);

  let stmts = [];
  if (bucket === "unverified") {
    stmts = rows.map((r) => env.DB.prepare("UPDATE accounts SET status = 'unverified', category = 'unverified' WHERE id = ?").bind(r.id));
  } else if (bucket === "my_personal" || bucket === "personal") {
    stmts = rows.map((r) => env.DB.prepare("UPDATE accounts SET category = 'my_personal', status = 'verified', shared_with = NULL, shared_at = NULL, guarantee_days = 0, guarantee_end_at = NULL WHERE id = ?").bind(r.id));
  } else if (bucket === "partner_personal") {
    stmts = rows.map((r) => env.DB.prepare("UPDATE accounts SET category = 'partner_personal', status = 'verified', shared_with = NULL, shared_at = NULL, guarantee_days = 0, guarantee_end_at = NULL WHERE id = ?").bind(r.id));
  } else {
    stmts = rows.map((r) => env.DB.prepare("UPDATE accounts SET category = 'stock', status = 'verified', shared_with = NULL, shared_at = NULL, guarantee_days = 0, guarantee_end_at = NULL WHERE id = ?").bind(r.id));
  }

  await env.DB.batch(stmts);

  const updatedRows = (await Promise.all(rows.map((r) => findAccount(r.id, null, env)))).filter(Boolean);
  const passes = await Promise.all(updatedRows.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
  const idArg = updatedRows.length === 1 ? String(updatedRows[0].id) : `${updatedRows[0].id}-${updatedRows[updatedRows.length - 1].id}`;
  const buttons = buildIdCardButtons(idArg, isAdmin);
  const cardText = updatedRows.length > 10
    ? `✅ <b>Moved ${updatedRows.length} IDs (#${idArg}) to ${bucket.replace("_", " ").toUpperCase()}!</b>`
    : updatedRows.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)).join("\n\n").slice(0, 4000);

  if (msgId) await editTelegramText(chatId, msgId, cardText, buttons, env);
  else await sendTelegram(chatId, cardText, env, buttons);

  if (isAdmin && bucket === "partner_personal" && roles.partnerId) {
    await sendChunkedCards(
      roles.partnerId,
      `👤 <b>Personal List Updated!</b>\nAdmin added ${updatedRows.length} ID(s) to your Personal list:\n\n`,
      updatedRows.map((r, i) => formatIdCard(r, passes[i], now, false)),
      null,
      env
    );
  }
}

// ===================== LISTS & TRACKERS =====================
async function sendBucketList(bucket, offset, chatId, isAdmin, env) {
  const now = Date.now();
  const limit = 8;

  if (!isAdmin && (bucket === "my_personal" || bucket === "personal")) bucket = "partner_personal";

  let where = "1=1";
  let title = "🟢 STOCK";

  if (bucket === "my_personal") {
    where = "(category = 'my_personal' OR category = 'personal') AND status != 'unverified'";
    title = "👤 MY PERSONAL";
  } else if (bucket === "partner_personal") {
    where = "category = 'partner_personal' AND status != 'unverified'";
    title = isAdmin ? "👥 PARTNER PERSONAL" : "👤 PERSONAL";
  } else if (bucket === "sold") {
    where = "(category = 'sold' OR shared_with IS NOT NULL) AND status != 'unverified'";
    title = "🤝 SOLDS";
  } else if (bucket === "unverified") {
    where = "(status = 'unverified' OR category = 'unverified')";
    if (!isAdmin) where += " AND category NOT IN ('my_personal', 'personal')";
    title = "❌ UNVERIFIED";
  } else {
    where = "status != 'unverified' AND category NOT IN ('my_personal', 'personal', 'partner_personal', 'sold') AND shared_with IS NULL";
    title = "🟢 STOCK";
  }

  const [countRes, rowsRes] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) as c FROM accounts WHERE ${where}`),
    env.DB.prepare(`SELECT * FROM accounts WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).bind(limit, offset),
  ]);

  const total = Number(countRes?.results?.[0]?.c || 0);
  const results = rowsRes?.results || [];

  if (!results.length) {
    return sendTelegram(chatId, `<b>${title}</b>\n━━━━━━━━━━━━━━━━━━\n📭 No IDs in this list yet.`, env, [[{ text: "🏠 MENU", callback_data: "menu:main" }]]);
  }

  const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));

  if (results.length === 1 && offset === 0) {
    return sendTelegram(chatId, formatIdCard(results[0], passes[0], now, isAdmin), env, buildIdCardButtons(String(results[0].id), isAdmin));
  }

  const cards = results.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)).join("\n\n");
  const text = `<b>${title} (${total})</b>\n━━━━━━━━━━━━━━━━━━\n\n${cards}`.slice(0, 4000);

  const navRow = [];
  if (offset > 0) navRow.push({ text: "⬅️ Prev", callback_data: `list:${bucket}:${Math.max(0, offset - limit)}` });
  if (offset + limit < total) navRow.push({ text: "Next ➡️", callback_data: `list:${bucket}:${offset + limit}` });
  navRow.push({ text: "🏠 MENU", callback_data: "menu:main" });

  return sendTelegram(chatId, text, env, [navRow]);
}

async function openTracker(mode, chatId, fromId, isAdmin, env) {
  trackModeRam.set(fromId, mode);
  const privacyWhere = isAdmin ? "" : " AND category NOT IN ('my_personal', 'personal')";

  if (mode === "number") {
    const { results } = await env.DB.prepare(
      `SELECT MAX(id) as id, phone, COUNT(*) as c FROM accounts WHERE phone IS NOT NULL AND phone != ''${privacyWhere} GROUP BY phone ORDER BY MAX(id) DESC LIMIT 8`
    ).all();

    const buttons = [];
    for (let i = 0; i < (results || []).length; i += 2) {
      const row = [{ text: `📱 ${results[i].phone} (${results[i].c})`, callback_data: `tn:${results[i].id}` }];
      if (results[i + 1]) row.push({ text: `📱 ${results[i + 1].phone} (${results[i + 1].c})`, callback_data: `tn:${results[i + 1].id}` });
      buttons.push(row);
    }
    buttons.push([{ text: "🏠 MENU", callback_data: "menu:main" }]);

    const msg = [
      `📱 <b>NUMBER TRACK</b>`,
      `━━━━━━━━━━━━━━━━━━`,
      `Send any <b>Mobile Number</b>, first <b>4 Digits</b>, or <b>Username</b> to view all linked IDs (Username, Password, Mail, M-NO).`,
      results?.length ? `\n<i>Or tap a saved number below:</i>` : "",
    ].filter(Boolean).join("\n");

    return sendTelegram(chatId, msg, env, buttons);
  } else {
    const { results } = await env.DB.prepare(
      `SELECT MAX(id) as id, email, COUNT(*) as c FROM accounts WHERE email IS NOT NULL AND email != ''${privacyWhere} GROUP BY LOWER(email) ORDER BY MAX(id) DESC LIMIT 8`
    ).all();

    const buttons = (results || []).map((r) => [{ text: `📧 ${r.email} (${r.c})`, callback_data: `tm:${r.id}` }]);
    buttons.push([{ text: "🏠 MENU", callback_data: "menu:main" }]);

    const msg = [
      `📧 <b>GMAIL TRACK</b>`,
      `━━━━━━━━━━━━━━━━━━`,
      `Send any <b>Gmail / Email</b> or <b>Username</b> to view complete ID details.`,
      results?.length ? `\n<i>Or tap a saved email below:</i>` : "",
    ].filter(Boolean).join("\n");

    return sendTelegram(chatId, msg, env, buttons);
  }
}

// ===================== CARD FORMAT & CLEAN ENGLISH MENU =====================
function isAdminPrivate(r) {
  return r.category === "my_personal" || r.category === "personal";
}

function resolveBucket(r) {
  if (r.status === "unverified" || r.category === "unverified") return "unverified";
  if (r.category === "sold" || r.shared_with) return "sold";
  if (r.category === "my_personal" || r.category === "personal") return "my_personal";
  if (r.category === "partner_personal") return "partner_personal";
  return "stock";
}

function formatIdCard(r, plainPass, now, isAdmin) {
  const bucket = resolveBucket(r);
  let badge = "🟢 STOCK";
  if (bucket === "my_personal") badge = "👤 MY PERSONAL";
  else if (bucket === "partner_personal") badge = isAdmin ? "👥 PARTNER PERSONAL" : "👤 PERSONAL";
  else if (bucket === "unverified") badge = "❌ UNVERIFIED";
  else if (bucket === "sold") {
    const gTxt = r.guarantee_end_at
      ? (r.guarantee_end_at > now ? `⏳ ${timeLeft(r.guarantee_end_at, now)} left` : "🔴 Expired")
      : (r.guarantee_days > 0 ? `${r.guarantee_days}d` : "No G.");
    badge = `🤝 SOLD (${gTxt})`;
  }

  const srcName = normalizeSeller(r.supplier);

  return [
    `🆔 <b>#${r.id}</b>  •  <b>${badge}</b>`,
    `USERNAME - <code>${escapeHtml(r.username)}</code>`,
    `PASSWORD - <code>${escapeHtml(plainPass)}</code>`,
    `MAIL     - ${r.email ? `<code>${escapeHtml(r.email)}</code>` : "—"}`,
    `M-NO     - ${r.phone ? `<code>${escapeHtml(r.phone)}</code>` : "—"}`,
    ``,
    `<b>[[ ${escapeHtml(srcName)} ]]</b>`,
  ].join("\n");
}

function buildIdCardButtons(idArg, isAdmin) {
  if (isAdmin) {
    return [
      [
        { text: "👤 MY PERSONAL", callback_data: `sb:my_personal:${idArg}` },
        { text: "👥 PARTNER PERSONAL", callback_data: `sb:partner_personal:${idArg}` },
      ],
      [
        { text: "🤝 SOLD", callback_data: `askdays:${idArg}` },
        { text: "🟢 STOCK", callback_data: `sb:stock:${idArg}` },
      ],
      [
        { text: "❌ UNVERIFIED", callback_data: `sb:unverified:${idArg}` },
        { text: "🏷️ SELLERS", callback_data: `smenu:${idArg}` },
      ],
    ];
  }
  return [
    [
      { text: "🤝 SOLD", callback_data: `askdays:${idArg}` },
      { text: "🟢 STOCK", callback_data: `sb:stock:${idArg}` },
    ],
    [
      { text: "❌ UNVERIFIED", callback_data: `sb:unverified:${idArg}` },
      { text: "🏷️ SELLERS", callback_data: `smenu:${idArg}` },
    ],
  ];
}

async function buildMainMenu(env, isAdmin) {
  const now = Date.now();
  const next24h = now + 24 * 3600000;
  const { results } = await env.DB.prepare("SELECT id, status, category, shared_with, guarantee_end_at, supplier FROM accounts").all();
  const rows = results || [];

  let myPers = 0, partPers = 0, stock = 0, sold = 0, unv = 0;
  const expiring = [];

  for (const r of rows) {
    const b = resolveBucket(r);
    if (b === "my_personal") myPers++;
    else if (b === "partner_personal") partPers++;
    else if (b === "stock") stock++;
    else if (b === "sold") {
      sold++;
      if (r.guarantee_end_at && r.guarantee_end_at > now && r.guarantee_end_at <= next24h) expiring.push(r);
    } else if (b === "unverified") {
      if (isAdmin || !isAdminPrivate(r)) unv++;
    }
  }

  let msg = isAdmin
    ? [
        `⚡ <b>JARVIIS CONTROL MENU</b>`,
        `━━━━━━━━━━━━━━━━━━`,
        `👤 <b>MY PERSONAL</b>       ▸  <b>${myPers}</b>`,
        `👥 <b>PARTNER PERSONAL</b>  ▸  <b>${partPers}</b>`,
        `🟢 <b>STOCK</b>             ▸  <b>${stock}</b>`,
        `🤝 <b>SOLDS</b>             ▸  <b>${sold}</b>`,
        `❌ <b>UNVERIFIED</b>        ▸  <b>${unv}</b>`,
        `━━━━━━━━━━━━━━━━━━`,
        `<i>Select an option or send up to 20+ IDs / No / Mail:</i>`,
      ].join("\n")
    : [
        `⚡ <b>JARVIIS CONTROL MENU</b>`,
        `━━━━━━━━━━━━━━━━━━`,
        `👤 <b>PERSONAL</b>      ▸  <b>${partPers}</b>`,
        `🟢 <b>STOCK</b>         ▸  <b>${stock}</b>`,
        `🤝 <b>SOLDS</b>         ▸  <b>${sold}</b>`,
        `❌ <b>UNVERIFIED</b>    ▸  <b>${unv}</b>`,
        `━━━━━━━━━━━━━━━━━━`,
        `<i>Select an option or send up to 20+ IDs / No / Mail:</i>`,
      ].join("\n");

  if (expiring.length > 0) {
    msg += `\n\n⏰ <b>Expiring Today:</b>`;
    for (const r of expiring.slice(0, 4)) {
      msg += `\n⚠️ #${r.id} (${escapeHtml(normalizeSeller(r.supplier))}) — <b>${timeLeft(r.guarantee_end_at, now)}</b>`;
    }
  }

  const buttons = isAdmin
    ? [
        [
          { text: `👤 MY PERSONAL (${myPers})`, callback_data: "list:my_personal:0" },
          { text: `👥 PARTNER PERSONAL (${partPers})`, callback_data: "list:partner_personal:0" },
        ],
        [
          { text: `🟢 STOCK (${stock})`, callback_data: "list:stock:0" },
          { text: `🤝 SOLDS (${sold})`, callback_data: "list:sold:0" },
        ],
        [
          { text: `❌ UNVERIFIED (${unv})`, callback_data: "list:unverified:0" },
          { text: "🏷️ SELLERS", callback_data: "sellers:menu" },
        ],
        [
          { text: "📱 NUMBER TRACK", callback_data: "track:number" },
          { text: "📧 GMAIL TRACK", callback_data: "track:gmail" },
        ],
        [{ text: "⚠️ RESET ALL", callback_data: "reset:step1" }],
      ]
    : [
        [
          { text: `👤 PERSONAL (${partPers})`, callback_data: "list:partner_personal:0" },
          { text: `🟢 STOCK (${stock})`, callback_data: "list:stock:0" },
        ],
        [
          { text: `🤝 SOLDS (${sold})`, callback_data: "list:sold:0" },
          { text: `❌ UNVERIFIED (${unv})`, callback_data: "list:unverified:0" },
        ],
        [
          { text: "🏷️ SELLERS", callback_data: "sellers:menu" },
          { text: "📱 NUMBER TRACK", callback_data: "track:number" },
        ],
        [{ text: "📧 GMAIL TRACK", callback_data: "track:gmail" }],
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

// ===================== CHUNKED SENDER & HELPERS =====================
async function sendChunkedCards(chatId, header, cards, finalButtons, env) {
  const chunks = [];
  let current = header;

  for (const card of cards) {
    const addition = (current && !current.endsWith("\n\n") ? "\n\n" : "") + card;
    if ((current + addition).length > 3700) {
      chunks.push(current);
      current = card;
    } else {
      current += addition;
    }
  }
  if (current) chunks.push(current);

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    await sendTelegram(chatId, chunks[i], env, isLast ? finalButtons : null);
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
        ["👤 MY PERSONAL", "👥 PARTNER PERSONAL", "🟢 STOCK"],
        ["🤝 SOLDS", "❌ UNVERIFIED", "🏷️ SELLERS"],
        ["📱 NUMBER TRACK", "📧 GMAIL TRACK", "⚡ MENU"],
      ]
    : [
        ["👤 PERSONAL", "🟢 STOCK", "🤝 SOLDS"],
        ["❌ UNVERIFIED", "🏷️ SELLERS", "📱 NUMBER TRACK"],
        ["📧 GMAIL TRACK", "⚡ MENU"],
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
        { command: "sellers", description: "🏷️ Sellers (Hardik, Manish, Anuj, Rakesh, Unknown)" },
        { command: "personal", description: "👤 Personal IDs" },
        { command: "stock", description: "🟢 Stock IDs" },
        { command: "solds", description: "🤝 Solds IDs" },
        { command: "unverified", description: "❌ Unverified IDs" },
        { command: "number", description: "📱 Number Track" },
        { command: "gmail", description: "📧 Gmail Track" },
      ],
    }),
  });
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
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, action: "typing" }),
  });
}

function answerCallback(cbId, text, env, showAlert = false) {
  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: cbId, text, show_alert: showAlert }),
  });
}

async function editTelegramMarkup(chatId, msgId, inlineButtons, env) {
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/editMessageReplyMarkup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: inlineButtons } }),
  });
}

async function editTelegramText(chatId, msgId, htmlText, inlineButtons, env) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/editMessageText`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, message_id: msgId, text: htmlText, parse_mode: "HTML", reply_markup: { inline_keyboard: inlineButtons } }),
  });
  if (!res.ok) await sendTelegram(chatId, htmlText, env, inlineButtons);
}

async function sendTelegram(chatId, htmlText, env, inlineButtons = null) {
  const payload = { chat_id: chatId, text: htmlText, parse_mode: "HTML" };
  if (inlineButtons) payload.reply_markup = { inline_keyboard: inlineButtons };

  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    delete payload.parse_mode;
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }
}

async function sendDocument(chatId, content, filename, caption, env) {
  try {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("document", new Blob([content], { type: "text/csv;charset=utf-8" }), filename);
    form.append("caption", caption);
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendDocument`, {
      method: "POST",
      body: form,
    });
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
