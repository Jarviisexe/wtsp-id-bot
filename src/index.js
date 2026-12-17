// RAM Cache (Per-User Isolated!)
const seenRam = new Set();
const historyRam = new Map();
const trackModeRam = new Map();
let recentIdsRam = null;
let migrated = false;
let commandsSet = false;

export default {
  async fetch(request, env, ctx) {
    if (request.method === "GET") {
      return new Response("JarviisX Partner-Edition (English + M-NO + Privacy Lock) Live!", { status: 200 });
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
      supplier TEXT DEFAULT 'FREE ADHAR', status TEXT DEFAULT 'verified', guarantee_days REAL DEFAULT 0,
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
}

// ===================== MAIN UPDATE ROUTER =====================
async function handleUpdate(update, env) {
  const bgTasks = [];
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
    const dedupId = `m_${msg.message_id}`;

    // 🔒 Multi-User Whitelist Check (Admin = 1st, Partner = 2nd)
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

    // 1. Main Menu (/start, /menu, Menu)
    if (/^(\/start|\/menu|⚡\s*menu|menu|home|dashboard)$/i.test(text)) {
      trackModeRam.set(fromId, null);
      if (/^(\/start|\/menu)$/i.test(text)) await sendBottomKeyboard(chatId, isAdmin, env);
      const { msg: menuMsg, buttons } = await buildMainMenu(env, isAdmin);
      await sendTelegram(chatId, menuMsg, env, buttons);
      await Promise.allSettled(bgTasks);
      return;
    }

    // 2. Instant Local Shortcuts & Block Paste
    const local = tryLocalRegex(text, isAdmin);
    if (local) {
      trackModeRam.set(fromId, null);
      await executeIntent(local, chatId, fromId, isAdmin, roles, env, text, bgTasks);
      await Promise.allSettled(bgTasks);
      return;
    }

    // 3. Track Mode Search
    if (trackModeRam.get(fromId) && !/\s/.test(text)) {
      trackModeRam.set(fromId, null);
      await executeIntent({ action: "SEARCH_ID", query: text }, chatId, fromId, isAdmin, roles, env, text, bgTasks);
      await Promise.allSettled(bgTasks);
      return;
    }

    // Single-token non-greeting: Quick DB Lookup (respecting Admin Personal Privacy)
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

    // 4. Smart Dual-Brain AI (Understands Hinglish/English, Replies strictly in English)
    bgTasks.push(sendTyping(chatId, env));
    const intent = await askSmartBrain(text, fromId, isAdmin, env);
    await executeIntent(intent, chatId, fromId, isAdmin, roles, env, text, bgTasks);
    await Promise.allSettled(bgTasks);
  } catch (err) {
    if (String(err?.message || "").includes("no such")) {
      migrated = false;
      await ensureSchema(env);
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
      const { msg, buttons } = await buildMainMenu(env, isAdmin);
      await sendTelegram(chatId, msg, env, buttons);
      break;
    }

    case "list": {
      await answerCallback(cb.id, "Loading...", env);
      const bucket = parts[1] || "stock";
      const offset = Number(parts[2]) || 0;
      await sendBucketList(bucket, offset, chatId, isAdmin, env);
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

      if (!rows.length) {
        await answerCallback(cb.id, "ID not found!", env);
        break;
      }
      if (!isAdmin && rows.some(isAdminPrivate)) {
        await answerCallback(cb.id, "Access Denied!", env);
        break;
      }
      // Double-Sell Lock Check!
      const alreadySold = rows.find((r) => resolveBucket(r) === "sold");
      if (alreadySold) {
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
      const bucket = parts[1]; // my_personal | partner_personal | stock | unverified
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
    form.append("prompt", "English, Hinglish, username, password, mail, mobile number, personal, stock, sold, unverified, days, free adhar");

    const gRes = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: form,
    });
    if (!gRes.ok) return null;
    return ((await gRes.json())?.text || "").trim();
  } catch {
    return null;
  }
}

// ===================== SMART BLOCK PARSER =====================
function parseSmartBlocks(text, isAdmin) {
  const rawLines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!rawLines.length) return null;

  const lines = rawLines.map((l) =>
    l.replace(/^(?:USERNAME|USER|PASSWORD|PASS|MAIL|EMAIL|GMAIL|M-NO|MNO|NOM|NO|NUMBER|MOBILE)\s*[-:]\s*/i, "").trim()
  );

  const items = [];
  const used = new Set();

  // Pass 1: 4-Line Blocks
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
      const phoneMatch = m.match(/^(?:\+?91[\s-]?)?(\d{7,12})(?:\s+(.*))?$/);

      if (uValid && pMatch && (isEmail || isDashEmail) && phoneMatch) {
        used.add(i); used.add(i + 1); used.add(i + 2); used.add(i + 3);
        const p = pMatch[1];
        const inlineTag = (pMatch[2] || "").toLowerCase();
        const phone = phoneMatch[1];
        let rawTag = (phoneMatch[2] || "").replace(/[\[\]]/g, "").trim();

        let status = "verified";
        if (/^rev/i.test(inlineTag) || /reverify|reverified/i.test(rawTag)) status = "reverified";
        else if (/^unv/i.test(inlineTag)) status = "unverified";

        let supplier = "FREE ADHAR";
        if (rawTag && !/free\s*a+d+h+a+r+|reverify|reverified/i.test(rawTag)) {
          supplier = rawTag.toUpperCase();
        }

        items.push({
          username: u, password: p, email: isEmail ? e : null, phone,
          supplier, status, category: status === "unverified" ? "unverified" : "stock",
        });
        i += 3;
      }
    }
  }

  // Pass 2: 2-Line Blocks ("imranmaliik \n Imran@1720 >> Reverified ☑️")
  if (lines.length >= 2) {
    for (let i = 0; i <= lines.length - 2; i++) {
      if (used.has(i) || used.has(i + 1)) continue;
      const u = lines[i];
      const pMatch = lines[i + 1].match(/^(\S+)\s*(?:>>|->|—|\|)\s*(reverified|reverify|verified|unverified)\b.*$/i) ||
                     lines[i + 1].match(/^(\S+)\s+(reverified|reverify)\b.*$/i);

      const uValid = u && !/\s/.test(u) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u);
      if (uValid && pMatch) {
        used.add(i); used.add(i + 1);
        const stRaw = pMatch[2].toLowerCase();
        const status = stRaw.startsWith("rev") ? "reverified" : stRaw;
        items.push({
          username: u, password: pMatch[1], email: null, phone: null,
          supplier: "FREE ADHAR", status, category: status === "unverified" ? "unverified" : "stock",
        });
        i += 1;
      }
    }
  }

  if (!items.length) return null;

  const extraText = lines.filter((_, idx) => !used.has(idx)).join(" ").trim();
  const daysMatch = extraText.match(/(\d+)\s*(?:din|day|days|d)\b/i);
  const days = daysMatch ? Number(daysMatch[1]) : 0;

  let category = items[0].category;
  let soldDays = 0;

  if (isAdmin && /\b(?:partner|dost)\s*personal\b/i.test(extraText)) {
    category = "partner_personal";
  } else if (isAdmin && /\bpersonal\b/i.test(extraText)) {
    category = "my_personal";
  } else if (/\b(?:unverified|kharab)\b/i.test(extraText)) {
    category = "unverified";
  } else if (/\b(?:sell|sold)\b/i.test(extraText) || (days > 0 && !/\bstock\b/i.test(extraText))) {
    category = "sold";
    soldDays = days;
  }

  items.forEach((it) => {
    it.category = category;
    if (category === "unverified") it.status = "unverified";
  });

  return { action: "ADD_BULK", items, soldDays };
}

// ===================== INSTANT LOCAL SHORTCUTS =====================
function tryLocalRegex(text, isAdmin) {
  const blockResult = parseSmartBlocks(text, isAdmin);
  if (blockResult) return blockResult;

  // Menu Buttons & Slash Commands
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

  // Direct Search (4+ digits OR Email)
  if (/^\d{4,13}$/.test(text)) return { action: "SEARCH_ID", query: text };
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return { action: "SEARCH_ID", query: text };

  const searchMatch = text.match(/^(?:no|num|number|phone|mail|email|gmail|search|find|track)\s+(\S+)$/i);
  if (searchMatch) return { action: "SEARCH_ID", query: searchMatch[1] };

  // ID Lookup
  const getMatch = text.match(/^(?:id\s*#?|#)(\d+)$/i);
  if (getMatch) return { action: "GET_ID", ids: [Number(getMatch[1])] };

  // Quick Bucket Commands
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

// ===================== SMART DUAL-BRAIN AI (ENGLISH REPLIES) =====================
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
      return `#${r.id} | user:${r.username} | mail:${r.email || "-"} | no:${r.phone || "-"} | src:${r.supplier} | bucket:${b} | g:${r.guarantee_days}d | ${timeAgo(r.created_at, now)}`;
    }).join("\n");
  } catch {
    return "Unavailable";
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

  const dbSnapshot = await getRecentDbSnapshot(env, isAdmin);
  const allowedBuckets = isAdmin ? "stock/my_personal/partner_personal/sold/unverified" : "stock/sold/unverified";

  const systemPrompt = `You are Jarviis, an intelligent, crisp AI assistant + ID Manager.
You understand English, Hindi, and Hinglish inputs, BUT you MUST ALWAYS reply strictly in clean, natural ENGLISH.
You can see the LIVE DATABASE SNAPSHOT below (newest first).

LIVE DATABASE SNAPSHOT:
${dbSnapshot}

Reply using ONE exact plain-text format (NO ** bold around keys):

1. Save 1 or more NEW IDs:
ACTION: ADD_BULK
BUCKET: <${allowedBuckets}>
DAYS: <guarantee days number or 0>
ITEMS:
<user> | <pass> | <email or NONE> | <phone or NONE> | <FREE ADHAR or seller name>

2. Mark 1 or MULTIPLE IDs as SOLD with days:
ACTION: SELL_ID
IDS: <comma-separated IDs, e.g. 5,6>
DAYS: <days number or 0>

3. Move 1 or MULTIPLE IDs to a bucket:
ACTION: SET_BUCKET
IDS: <comma-separated IDs>
BUCKET: <${allowedBuckets}>

4. Search / Track IDs by Username, Mobile Number, 4 Digits, or Gmail/Email:
ACTION: SEARCH_ID
QUERY: <username or digits or email>

5. List IDs of a bucket:
ACTION: LIST_IDS
BUCKET: <${allowedBuckets}>

6. Delete IDs:
ACTION: DELETE_ID
IDS: <comma-separated IDs>

7. General chat / greetings / questions:
REPLY: <Write ONLY a short, helpful English reply directly without "CHAT:" prefix>`;

  let lastErr = "";

  if (env.GROQ_API_KEY) {
    const groqModels = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
    const messages = [{ role: "system", content: systemPrompt }, ...hist, { role: "user", content: userMessage }];

    for (const model of groqModels) {
      try {
        const body = { model, messages, temperature: 0.25, max_completion_tokens: 700 };
        if (model.includes("gpt-oss")) body.reasoning_effort = "low";
        else if (model.includes("qwen")) body.reasoning_effort = "none";

        const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (res.ok) {
          const raw = (await res.json())?.choices?.[0]?.message?.content || "";
          if (raw) return parseTextBrainOutput(raw);
        } else lastErr = `Groq ${model} (${res.status})`;
      } catch { lastErr = "Groq network error"; }
    }
  }

  if (env.GEMINI_API_KEY) {
    const geminiModels = ["gemini-3.5-flash-lite", "gemini-4-hydrogen"];
    const histText = hist.map((h) => `${h.role}: ${h.content}`).join("\n");
    const fullPrompt = `${systemPrompt}\n\nHistory:\n${histText}\n\nUser: "${userMessage}"`;

    for (const model of geminiModels) {
      try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: fullPrompt }] }] }),
        });
        if (res.ok) {
          const raw = (await res.json())?.candidates?.[0]?.content?.parts?.[0]?.text || "";
          if (raw) return parseTextBrainOutput(raw);
        } else lastErr = `Gemini ${model} (${res.status})`;
      } catch { lastErr = "Gemini network error"; }
    }
  }

  return { action: "CHAT", reply: `⚠️ AI temporarily busy (${lastErr}). Type /menu to use quick buttons.` };
}

function parseTextBrainOutput(rawText) {
  const clean = rawText.replace(/\*\*/g, "").trim();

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
      const supp = parts[4] && !/^NONE$/i.test(parts[4]) ? parts[4].toUpperCase() : "FREE ADHAR";
      if (u && p && !/^</.test(u)) {
        items.push({
          username: u, password: p, email: em, phone: ph, supplier: supp,
          category: bucket, status: bucket === "unverified" ? "unverified" : "verified",
        });
      }
    }
    if (items.length > 0) return { action: "ADD_BULK", items, soldDays: bucket === "sold" ? days : 0 };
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

  if (intent.action === "CHAT") {
    const reply = intent.reply || "How can I help you?";
    await sendTelegram(chatId, escapeHtml(reply), env);
    if (userText) queueHistorySave(fromId, userText, reply, env, bgTasks);
    return;
  }

  switch (intent.action) {
    case "ADD_BULK": {
      recentIdsRam = null;
      const days = Number(intent.soldDays) || 0;
      const endAt = days > 0 ? now + Math.round(days * 86400000) : null;
      const saved = [];
      const duplicates = [];

      for (const it of intent.items) {
        // 🔒 Duplicate Username Check!
        const existing = await findAccount(null, it.username, env);
        if (existing) {
          duplicates.push({ input: it, existing });
          continue;
        }

        let cat = it.category || "stock";
        if (!isAdmin && (cat === "my_personal" || cat === "partner_personal" || cat === "personal")) {
          cat = "stock"; // Partner cannot insert directly into Personal lists
        }

        const encPass = await encryptText(it.password, env.ENCRYPTION_KEY);
        const st = cat === "unverified" ? "unverified" : (it.status || "verified");
        const isSold = cat === "sold";

        const res = await env.DB.prepare(
          `INSERT INTO accounts (username, password_enc, supplier, status, guarantee_days, created_at, guarantee_end_at, email, phone, category, shared_with, shared_at, added_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          it.username, encPass, it.supplier || "FREE ADHAR", st, days, now,
          isSold ? endAt : null, it.email || null, it.phone || null, cat,
          isSold ? (isAdmin ? "Admin" : "Partner") : null, isSold ? now : null,
          isAdmin ? "Admin" : "Partner"
        ).run();

        saved.push({
          id: res.meta?.last_row_id,
          username: it.username,
          password: it.password,
          email: it.email,
          phone: it.phone,
          supplier: it.supplier || "FREE ADHAR",
          category: cat,
          status: st,
          guarantee_end_at: isSold ? endAt : null,
          shared_with: isSold ? (isAdmin ? "Admin" : "Partner") : null,
        });
      }

      // Handle Duplicate Alerts
      for (const d of duplicates) {
        const ex = d.existing;
        if (!isAdmin && isAdminPrivate(ex)) {
          await sendTelegram(chatId, `⚠️ <b>Already Exists!</b>\nUsername <code>${escapeHtml(ex.username)}</code> is already reserved in the system.`, env);
        } else {
          const pass = await decryptText(ex.password_enc, env.ENCRYPTION_KEY);
          const card = formatIdCard(ex, pass, now, isAdmin);
          await sendTelegram(chatId, `⚠️ <b>Already Exists!</b> (Duplicate skipped)\n\n${card}`, env, buildIdCardButtons(String(ex.id), isAdmin));
        }
      }

      if (!saved.length) return;

      // Send Saved Cards
      if (saved.length <= 3) {
        for (const s of saved) {
          await sendTelegram(chatId, formatIdCard(s, s.password, now, isAdmin), env, buildIdCardButtons(String(s.id), isAdmin));
        }
      } else {
        const firstId = saved[0].id;
        const lastId = saved[saved.length - 1].id;
        const cards = saved.map((s) => formatIdCard(s, s.password, now, isAdmin)).join("\n\n");
        await sendTelegram(chatId, cards.slice(0, 4000), env, buildIdCardButtons(`${firstId}-${lastId}`, isAdmin));
      }

      // 🔔 Cross-User Alerts (Strict Rules: Only Partner SOLD -> Admin, OR Admin -> Partner Personal!)
      if (!isAdmin && saved[0].category === "sold" && roles.adminId) {
        const listTxt = saved.map((s) => `• <b>#${s.id}</b> <code>${escapeHtml(s.username)}</code> (${days > 0 ? `${days}d` : "No G."})`).join("\n");
        bgTasks.push(sendTelegram(roles.adminId, `🤝 <b>Partner Sold Alert!</b>\n${listTxt}`, env));
      } else if (isAdmin && saved[0].category === "partner_personal" && roles.partnerId) {
        const cards = saved.map((s) => formatIdCard(s, s.password, now, false)).join("\n\n");
        bgTasks.push(sendTelegram(roles.partnerId, `👤 <b>Personal List Updated!</b>\nAdmin added ID(s) to your Personal list:\n\n${cards}`.slice(0, 4000), env));
      }

      if (userText) {
        const sum = saved.map((s) => `#${s.id}(${s.username})`).join(", ");
        queueHistorySave(fromId, userText, `[Saved ${sum} in ${saved[0].category}]`, env, bgTasks);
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
        const body = results.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)).join("\n\n");
        await sendTelegram(chatId, (header + body).slice(0, 4000), env, [[{ text: "🏠 MENU", callback_data: "menu:main" }]]);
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

// ===================== BUCKET / SOLD ACTIONS (IN-PLACE EDIT + ALERTS) =====================
async function applySellDays(ids, days, chatId, msgId, fromId, isAdmin, roles, env, bgTasks) {
  recentIdsRam = null;
  const now = Date.now();
  const endAt = days > 0 ? now + Math.round(days * 86400000) : null;

  const rows = (await Promise.all(ids.map((id) => findAccount(id, null, env)))).filter(Boolean);
  if (!rows.length) return sendTelegram(chatId, "❌ ID not found.", env);

  if (!isAdmin && rows.some(isAdminPrivate)) {
    return sendTelegram(chatId, "⛔ Access Denied.", env);
  }

  // Double-Sell Lock Check!
  const alreadySold = rows.find((r) => resolveBucket(r) === "sold");
  if (alreadySold) {
    return sendTelegram(chatId, `⚠️ <b>Already Sold!</b> ID #${alreadySold.id} (<code>${escapeHtml(alreadySold.username)}</code>) is already in <b>SOLDS</b>.`, env);
  }

  const sellerTag = isAdmin ? "Admin" : "Partner";
  const stmts = rows.map((r) =>
    env.DB.prepare(
      "UPDATE accounts SET category = 'sold', status = 'verified', shared_with = ?, shared_at = ?, guarantee_days = ?, guarantee_end_at = ? WHERE id = ?"
    ).bind(sellerTag, now, days, endAt, r.id)
  );
  await env.DB.batch(stmts);

  const updatedRows = (await Promise.all(rows.map((r) => findAccount(r.id, null, env)))).filter(Boolean);
  const passes = await Promise.all(updatedRows.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
  const cardText = updatedRows.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)).join("\n\n").slice(0, 4000);
  const idArg = updatedRows.length === 1 ? String(updatedRows[0].id) : `${updatedRows[0].id}-${updatedRows[updatedRows.length - 1].id}`;
  const buttons = buildIdCardButtons(idArg, isAdmin);

  if (msgId) await editTelegramText(chatId, msgId, cardText, buttons, env);
  else await sendTelegram(chatId, cardText, env, buttons);

  // 🔔 Alert to Admin ONLY when Partner sells!
  if (!isAdmin && roles.adminId) {
    const soldSummary = updatedRows.map((r) => `• <b>#${r.id}</b> <code>${escapeHtml(r.username)}</code> (${days > 0 ? `${days} Days` : "No G."})`).join("\n");
    bgTasks.push(sendTelegram(roles.adminId, `🤝 <b>Partner Sold Alert!</b>\n${soldSummary}`, env));
  }
}

async function applyBucketChange(ids, bucket, chatId, msgId, fromId, isAdmin, roles, env, bgTasks) {
  recentIdsRam = null;
  const now = Date.now();
  const rows = (await Promise.all(ids.map((id) => findAccount(id, null, env)))).filter(Boolean);
  if (!rows.length) return sendTelegram(chatId, "❌ ID not found.", env);

  if (!isAdmin && rows.some(isAdminPrivate)) {
    return sendTelegram(chatId, "⛔ Access Denied.", env);
  }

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
  const cardText = updatedRows.map((r, i) => formatIdCard(r, passes[i], now, isAdmin)).join("\n\n").slice(0, 4000);
  const idArg = updatedRows.length === 1 ? String(updatedRows[0].id) : `${updatedRows[0].id}-${updatedRows[updatedRows.length - 1].id}`;
  const buttons = buildIdCardButtons(idArg, isAdmin);

  if (msgId) await editTelegramText(chatId, msgId, cardText, buttons, env);
  else await sendTelegram(chatId, cardText, env, buttons);

  // 🔔 Alert Partner ONLY when Admin updates Partner's Personal list! (Zero alert for Stock or Unverified)
  if (isAdmin && bucket === "partner_personal" && roles.partnerId) {
    const partnerCards = updatedRows.map((r, i) => formatIdCard(r, passes[i], now, false)).join("\n\n").slice(0, 3800);
    bgTasks.push(
      sendTelegram(roles.partnerId, `👤 <b>Personal List Updated!</b>\nAdmin added ID(s) to your Personal list:\n\n${partnerCards}`, env)
    );
  }
}

// ===================== LISTS & TRACKERS =====================
async function sendBucketList(bucket, offset, chatId, isAdmin, env) {
  const now = Date.now();
  const limit = 8;

  if (!isAdmin && (bucket === "my_personal" || bucket === "personal")) {
    bucket = "partner_personal";
  }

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

  const srcName = (r.supplier && !/^(self|reverified|personal)$/i.test(r.supplier))
    ? r.supplier.toUpperCase()
    : "FREE ADHAR";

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
      [{ text: "❌ UNVERIFIED", callback_data: `sb:unverified:${idArg}` }],
    ];
  }
  return [
    [
      { text: "🤝 SOLD", callback_data: `askdays:${idArg}` },
      { text: "🟢 STOCK", callback_data: `sb:stock:${idArg}` },
    ],
    [{ text: "❌ UNVERIFIED", callback_data: `sb:unverified:${idArg}` }],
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
        `<i>Select an option or send any Username / M-NO / Mail:</i>`,
      ].join("\n")
    : [
        `⚡ <b>JARVIIS CONTROL MENU</b>`,
        `━━━━━━━━━━━━━━━━━━`,
        `👤 <b>PERSONAL</b>      ▸  <b>${partPers}</b>`,
        `🟢 <b>STOCK</b>         ▸  <b>${stock}</b>`,
        `🤝 <b>SOLDS</b>         ▸  <b>${sold}</b>`,
        `❌ <b>UNVERIFIED</b>    ▸  <b>${unv}</b>`,
        `━━━━━━━━━━━━━━━━━━`,
        `<i>Select an option or send any Username / M-NO / Mail:</i>`,
      ].join("\n");

  if (expiring.length > 0) {
    msg += `\n\n⏰ <b>Expiring Today:</b>`;
    for (const r of expiring.slice(0, 4)) {
      msg += `\n⚠️ #${r.id} (${escapeHtml(r.supplier || "FREE ADHAR")}) — <b>${timeLeft(r.guarantee_end_at, now)}</b>`;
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
          { text: "📱 NUMBER TRACK", callback_data: "track:number" },
        ],
        [{ text: "📧 GMAIL TRACK", callback_data: "track:gmail" }],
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
          { text: "📱 NUMBER TRACK", callback_data: "track:number" },
          { text: "📧 GMAIL TRACK", callback_data: "track:gmail" },
        ],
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

// ===================== HELPERS & TELEGRAM API =====================
function parseIdRange(idArg) {
  if (!idArg) return [];
  if (idArg.includes("-")) {
    const [a, b] = idArg.split("-").map(Number);
    const list = [];
    for (let i = a; i <= b && list.length < 30; i++) list.push(i);
    return list;
  }
  const n = Number(idArg);
  return n ? [n] : [];
}

function sendBottomKeyboard(chatId, isAdmin, env) {
  const keyboard = isAdmin
    ? [
        ["👤 MY PERSONAL", "👥 PARTNER PERSONAL", "🟢 STOCK"],
        ["🤝 SOLDS", "❌ UNVERIFIED", "📱 NUMBER TRACK"],
        ["📧 GMAIL TRACK", "⚡ MENU"],
      ]
    : [
        ["👤 PERSONAL", "🟢 STOCK", "🤝 SOLDS"],
        ["❌ UNVERIFIED", "📱 NUMBER TRACK", "📧 GMAIL TRACK"],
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
