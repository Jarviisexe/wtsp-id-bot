// RAM Cache (Warm requests par 0ms latency!)
const seenRam = new Set();
let historyRam = null;
let recentIdsRam = null;
let ownerSaved = false;
let migrated = false;
let commandsSet = false;
let trackModeRam = null; // "number" | "gmail" | null

export default {
  async fetch(request, env, ctx) {
    if (request.method === "GET") {
      return new Response("JarviisX Clean-Track Edition Live!", { status: 200 });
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

// ===================== SAFE AUTO-MIGRATION =====================
async function ensureSchema(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, password_enc TEXT NOT NULL,
      supplier TEXT DEFAULT 'FREE ADHAR', status TEXT DEFAULT 'verified', guarantee_days REAL DEFAULT 0,
      created_at INTEGER NOT NULL, guarantee_end_at INTEGER, shared_with TEXT, shared_at INTEGER, notes TEXT,
      email TEXT, phone TEXT, category TEXT DEFAULT 'stock', supplier_guarantee_end_at INTEGER,
      reverify_count INTEGER DEFAULT 0, last_reverified_at INTEGER
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS processed_messages (msg_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS chat_history (id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL)`),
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

    if (update?.callback_query) {
      await handleCallback(update.callback_query, env);
      return;
    }

    const msg = update?.message || update?.edited_message;
    if (!msg) return;

    const fromId = String(msg.from?.id || "");
    const chatId = msg.chat?.id;
    const dedupId = `m_${msg.message_id}`;

    const allowedId = String(env.ALLOWED_USER_ID || "").trim();
    if (allowedId && fromId !== allowedId) {
      await sendTelegram(chatId, "⛔ <b>Access Denied.</b>", env);
      return;
    }

    if (seenRam.has(dedupId)) return;
    seenRam.add(dedupId);
    if (seenRam.size > 500) seenRam.clear();

    if (!ownerSaved) {
      ownerSaved = true;
      bgTasks.push(env.DB.prepare("INSERT OR REPLACE INTO bot_meta (k, v) VALUES ('owner_chat_id', ?)").bind(String(chatId)).run());
    }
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
        await sendTelegram(chatId, "⚠️ Voice samajh nahi aayi bhai.", env);
        await Promise.allSettled(bgTasks);
        return;
      }
      bgTasks.push(sendTelegram(chatId, `🎙️ <i>"${escapeHtml(transcript)}"</i>`, env));
      text = transcript;
    }

    if (!text) return;

    // 1. Main Menu (/start, /menu, Menu)
    if (/^(\/start|\/menu|menu|home|dashboard)$/i.test(text)) {
      trackModeRam = null;
      if (/^(\/start|\/menu)$/i.test(text)) await sendBottomKeyboard(chatId, env);
      const { msg: menuMsg, buttons } = await buildMainMenu(env);
      await sendTelegram(chatId, menuMsg, env, buttons);
      await Promise.allSettled(bgTasks);
      return;
    }

    // 2. Instant Local Shortcuts & Block Paste
    const local = tryLocalRegex(text);
    if (local) {
      trackModeRam = null;
      await executeIntent(local, chatId, env, text, bgTasks);
      await Promise.allSettled(bgTasks);
      return;
    }

    // 3. Agar user Track Mode mein hai ya seedha koi Username/No/Mail bheja hai -> Direct Search!
    if (trackModeRam && !/\s/.test(text)) {
      trackModeRam = null;
      await executeIntent({ action: "SEARCH_ID", query: text }, chatId, env, text, bgTasks);
      await Promise.allSettled(bgTasks);
      return;
    }

    // Single-token non-greeting: DB mein check karo pehle (0.05s Username lookup!)
    if (!/\s/.test(text) && text.length >= 3 && !/^(hi|hii|hello|hey|ok|okay|haan|ha|no|nahi|bye|thanks|kya|bhai|kaun|kaise)$/i.test(text)) {
      const hit = await env.DB.prepare(
        "SELECT id FROM accounts WHERE LOWER(username) = ? OR phone LIKE ? OR LOWER(email) = ? LIMIT 1"
      ).bind(text.toLowerCase(), `${text}%`, text.toLowerCase()).first();
      if (hit) {
        await executeIntent({ action: "SEARCH_ID", query: text }, chatId, env, text, bgTasks);
        await Promise.allSettled(bgTasks);
        return;
      }
    }

    trackModeRam = null;

    // 4. Smart Dual-Brain AI (Hinglish Chat + Natural Commands)
    bgTasks.push(sendTyping(chatId, env));
    const intent = await askSmartBrain(text, env);
    await executeIntent(intent, chatId, env, text, bgTasks);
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
async function handleCallback(cb, env) {
  const fromId = String(cb.from?.id || "");
  const chatId = cb.message?.chat?.id;
  const msgId = cb.message?.message_id;
  const allowedId = String(env.ALLOWED_USER_ID || "").trim();

  if (allowedId && fromId !== allowedId) {
    await answerCallback(cb.id, "Access Denied!", env);
    return;
  }

  const parts = (cb.data || "").split(":");
  const cmd = parts[0];
  const bgTasks = [answerCallback(cb.id, "⚡", env)];

  switch (cmd) {
    case "menu": {
      trackModeRam = null;
      const { msg, buttons } = await buildMainMenu(env);
      await sendTelegram(chatId, msg, env, buttons);
      break;
    }

    case "list": {
      const bucket = parts[1] || "stock";
      const offset = Number(parts[2]) || 0;
      await sendBucketList(bucket, offset, chatId, env);
      break;
    }

    case "track": {
      const mode = parts[1] || "number";
      await openTracker(mode, chatId, env);
      break;
    }

    case "tn": {
      // Track by phone of specific account ID
      const row = await findAccount(Number(parts[1]), null, env);
      if (row?.phone) await executeIntent({ action: "SEARCH_ID", query: row.phone }, chatId, env, null, bgTasks);
      else await sendTelegram(chatId, "❌ Number nahi mila.", env);
      break;
    }

    case "tm": {
      // Track by email of specific account ID
      const row = await findAccount(Number(parts[1]), null, env);
      if (row?.email) await executeIntent({ action: "SEARCH_ID", query: row.email }, chatId, env, null, bgTasks);
      else await sendTelegram(chatId, "❌ Gmail nahi mila.", env);
      break;
    }

    case "askdays": {
      // SOLD tap kiya -> 1, 2, 4, 6 Days buttons dikhao (in-place!)
      const idArg = parts[1];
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
      const idArg = parts[1];
      await editTelegramMarkup(chatId, msgId, buildIdCardButtons(idArg), env);
      break;
    }

    case "solddays": {
      const days = Number(parts[1]) || 1;
      const idArg = parts[2];
      const ids = parseIdRange(idArg);
      await applySellDays(ids, days, "Sold", chatId, msgId, env, bgTasks);
      break;
    }

    case "setbucket": {
      const bucket = parts[1]; // personal | stock | unverified
      const idArg = parts[2];
      const ids = parseIdRange(idArg);
      await applyBucketChange(ids, bucket, chatId, msgId, env, bgTasks);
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
    form.append("prompt", "Hinglish, Hindi, English, username, password, mail, number, personal, stock, sold, unverified, days, free adhar");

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
function parseSmartBlocks(text) {
  const rawLines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!rawLines.length) return null;

  // Optional labels like "USERNAME - ", "PASSWORD - ", "MAIL - ", "NOM - " hatao
  const lines = rawLines.map((l) =>
    l.replace(/^(?:USERNAME|USER|PASSWORD|PASS|MAIL|EMAIL|GMAIL|NOM|NO|NUMBER|MOBILE)\s*[-:]\s*/i, "").trim()
  );

  const items = [];
  const used = new Set();

  // Pass 1: 4-Line Blocks (User / Pass / Mail / Mobile [FREE ADHAR ya Seller])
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

  // Extra text check (jaise "4 days", "personal", "sold 4 days", "Rahul")
  const extraText = lines.filter((_, idx) => !used.has(idx)).join(" ").trim();
  const daysMatch = extraText.match(/(\d+)\s*(?:din|day|days|d)\b/i);
  const days = daysMatch ? Number(daysMatch[1]) : 0;

  let category = items[0].category;
  let soldDays = 0;
  if (/\bpersonal\b/i.test(extraText)) {
    category = "personal";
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

// ===================== INSTANT 0.05s LOCAL SHORTCUTS =====================
function tryLocalRegex(text) {
  const blockResult = parseSmartBlocks(text);
  if (blockResult) return blockResult;

  // Menu Buttons & Slash Commands
  if (/^(\/personal|👤\s*personal|personal|personal list)$/i.test(text)) return { action: "LIST_IDS", bucket: "personal" };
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

  // ID Lookup ("id 5" / "#5")
  const getMatch = text.match(/^(?:id\s*#?|#)(\d+)$/i);
  if (getMatch) return { action: "GET_ID", ids: [Number(getMatch[1])] };

  // Quick Status / Bucket Commands
  const persMatch = text.match(/^(?:personal|pers)\s*#?(\d+)$/i) || text.match(/^(?:id\s*#?|#)(\d+)\s+personal$/i);
  if (persMatch) return { action: "SET_BUCKET", ids: [Number(persMatch[1])], bucket: "personal" };

  const stockMatch = text.match(/^stock\s*#?(\d+)$/i) || text.match(/^(?:id\s*#?|#)(\d+)\s+stock$/i);
  if (stockMatch) return { action: "SET_BUCKET", ids: [Number(stockMatch[1])], bucket: "stock" };

  const unvMatch = text.match(/^(?:unv|unverified|kharab)\s*#?(\d+)$/i) || text.match(/^(?:id\s*#?|#)(\d+)\s+(?:unv|unverified|kharab)$/i);
  if (unvMatch) return { action: "SET_BUCKET", ids: [Number(unvMatch[1])], bucket: "unverified" };

  const sellMatch = text.match(/^(?:sell|sold)\s+#?(\d+)(?:\s+(\d+)\s*(?:din|days?|d)?)?$/i);
  if (sellMatch) return { action: "SELL_ID", ids: [Number(sellMatch[1])], days: Number(sellMatch[2]) || 0 };

  const delMatch = text.match(/^(?:del|delete)\s*#?(\d+)$/i);
  if (delMatch) return { action: "DELETE_ID", ids: [Number(delMatch[1])] };

  return null;
}

// ===================== SMART DUAL-BRAIN AI =====================
async function getRecentDbSnapshot(env) {
  if (recentIdsRam) return recentIdsRam;
  try {
    const now = Date.now();
    const { results } = await env.DB.prepare(
      "SELECT id, username, email, phone, supplier, status, category, shared_with, guarantee_days, created_at FROM accounts ORDER BY id DESC LIMIT 15"
    ).all();
    if (!results?.length) {
      recentIdsRam = "Database is empty.";
    } else {
      recentIdsRam = results.map((r) => {
        const b = resolveBucket(r);
        return `#${r.id} | user:${r.username} | mail:${r.email || "-"} | no:${r.phone || "-"} | src:${r.supplier} | bucket:${b} | g:${r.guarantee_days}d | ${timeAgo(r.created_at, now)}`;
      }).join("\n");
    }
  } catch {
    recentIdsRam = "Unavailable";
  }
  return recentIdsRam;
}

async function askSmartBrain(userMessage, env) {
  if (historyRam === null) {
    try {
      const hRows = await env.DB.prepare("SELECT role, content FROM chat_history ORDER BY id DESC LIMIT 8").all();
      historyRam = (hRows.results || []).reverse().map((h) => ({ role: h.role, content: h.content }));
    } catch {
      historyRam = [];
    }
  }

  const dbSnapshot = await getRecentDbSnapshot(env);

  const systemPrompt = `You are Jarviis, a super smart, crisp Hinglish AI assistant + ID Manager.
You can see the LIVE DATABASE SNAPSHOT below (newest first).
Always resolve contextual references ("ye abhi wali sold h 4 days", "pankaj wali ka password kya hai", "9129 wale number ki id dikhao") using the snapshot.

LIVE DATABASE SNAPSHOT:
${dbSnapshot}

Reply in ONE exact plain-text format (NO ** bold around keys):

1. Save 1 or more NEW IDs:
ACTION: ADD_BULK
BUCKET: <stock/personal/sold/unverified>
DAYS: <guarantee days number or 0>
ITEMS:
<user> | <pass> | <email or NONE> | <phone or NONE> | <FREE ADHAR or seller name>

2. Mark 1 or MULTIPLE IDs as SOLD with days:
ACTION: SELL_ID
IDS: <comma-separated IDs, e.g. 5,6>
DAYS: <days number or 0>

3. Move 1 or MULTIPLE IDs to PERSONAL, STOCK, or UNVERIFIED:
ACTION: SET_BUCKET
IDS: <comma-separated IDs>
BUCKET: <personal/stock/unverified>

4. Search / Track IDs by Username, Mobile Number, 4 Digits, or Gmail/Email:
ACTION: SEARCH_ID
QUERY: <username or digits or email>

5. List IDs of a bucket:
ACTION: LIST_IDS
BUCKET: <personal/stock/sold/unverified>

6. Delete IDs:
ACTION: DELETE_ID
IDS: <comma-separated IDs>

7. General chat / greetings / questions:
REPLY: <Write ONLY the short, smart Hinglish reply directly without "CHAT:" prefix>`;

  let lastErr = "";

  if (env.GROQ_API_KEY) {
    const groqModels = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
    const messages = [{ role: "system", content: systemPrompt }, ...historyRam, { role: "user", content: userMessage }];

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
      } catch { lastErr = "Groq net err"; }
    }
  }

  if (env.GEMINI_API_KEY) {
    const geminiModels = ["gemini-3.5-flash-lite", "gemini-4-hydrogen"];
    const histText = historyRam.map((h) => `${h.role}: ${h.content}`).join("\n");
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
      } catch { lastErr = "Gemini net err"; }
    }
  }

  return { action: "CHAT", reply: `⚠️ AI busy (${lastErr}). '/menu' likho.` };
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
async function executeIntent(intent, chatId, env, userText, bgTasks = []) {
  const now = Date.now();

  if (intent.action === "CHAT") {
    const reply = intent.reply || "Bolo bhai!";
    await sendTelegram(chatId, escapeHtml(reply), env);
    if (userText) queueHistorySave(userText, reply, env, bgTasks);
    return;
  }

  switch (intent.action) {
    case "ADD_BULK": {
      recentIdsRam = null;
      const days = Number(intent.soldDays) || 0;
      const endAt = days > 0 ? now + Math.round(days * 86400000) : null;
      const saved = [];

      for (const it of intent.items) {
        const encPass = await encryptText(it.password, env.ENCRYPTION_KEY);
        const cat = it.category || "stock";
        const st = cat === "unverified" ? "unverified" : (it.status || "verified");
        const isSold = cat === "sold";

        const res = await env.DB.prepare(
          `INSERT INTO accounts (username, password_enc, supplier, status, guarantee_days, created_at, guarantee_end_at, email, phone, category, shared_with, shared_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          it.username, encPass, it.supplier || "FREE ADHAR", st, days, now,
          isSold ? endAt : null, it.email || null, it.phone || null, cat,
          isSold ? "Sold" : null, isSold ? now : null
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
          shared_with: isSold ? "Sold" : null,
        });
      }

      if (saved.length <= 3) {
        for (const s of saved) {
          const card = formatIdCard(s, s.password, now);
          await sendTelegram(chatId, card, env, buildIdCardButtons(String(s.id)));
        }
      } else {
        const firstId = saved[0].id;
        const lastId = saved[saved.length - 1].id;
        const cards = saved.map((s) => formatIdCard(s, s.password, now)).join("\n\n");
        await sendTelegram(chatId, cards.slice(0, 4000), env, buildIdCardButtons(`${firstId}-${lastId}`));
      }

      if (userText) {
        const sum = saved.map((s) => `#${s.id}(${s.username})`).join(", ");
        queueHistorySave(userText, `[Saved ${sum} as ${saved[0].category}]`, env, bgTasks);
      }
      return;
    }

    case "SELL_ID": {
      await applySellDays(intent.ids || [], intent.days || 0, "Sold", chatId, null, env, bgTasks);
      if (userText) queueHistorySave(userText, `[Sold IDs #${(intent.ids || []).join(",#")} for ${intent.days || 0}d]`, env, bgTasks);
      return;
    }

    case "SET_BUCKET": {
      await applyBucketChange(intent.ids || [], intent.bucket || "stock", chatId, null, env, bgTasks);
      if (userText) queueHistorySave(userText, `[Moved IDs #${(intent.ids || []).join(",#")} to ${intent.bucket}]`, env, bgTasks);
      return;
    }

    case "OPEN_TRACK": {
      await openTracker(intent.mode || "number", chatId, env);
      return;
    }

    case "SEARCH_ID": {
      const q = (intent.query || "").trim();
      if (!q) return sendTelegram(chatId, "❌ Username, Number ya Mail bhejo bhai.", env);

      const res = /^\d{4,6}$/.test(q)
        ? await env.DB.prepare("SELECT * FROM accounts WHERE phone LIKE ? OR LOWER(username) LIKE ? ORDER BY id DESC LIMIT 20").bind(`${q}%`, `%${q.toLowerCase()}%`).all()
        : await env.DB.prepare("SELECT * FROM accounts WHERE phone LIKE ? OR LOWER(email) LIKE ? OR LOWER(username) LIKE ? ORDER BY id DESC LIMIT 20").bind(`%${q}%`, `%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`).all();

      const results = res.results || [];
      if (!results.length) {
        return sendTelegram(chatId, `📭 <code>${escapeHtml(q)}</code> se judi koi ID nahi mili.`, env, [[{ text: "🏠 MENU", callback_data: "menu:main" }]]);
      }

      const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));

      if (results.length <= 3) {
        for (let i = 0; i < results.length; i++) {
          const card = formatIdCard(results[i], passes[i], now);
          await sendTelegram(chatId, card, env, buildIdCardButtons(String(results[i].id)));
        }
      } else {
        const header = `🔍 <b>FOUND (${results.length}) — "${escapeHtml(q)}"</b>\n━━━━━━━━━━━━━━━━━━\n\n`;
        const body = results.map((r, i) => formatIdCard(r, passes[i], now)).join("\n\n");
        await sendTelegram(chatId, (header + body).slice(0, 4000), env, [[{ text: "🏠 MENU", callback_data: "menu:main" }]]);
      }
      return;
    }

    case "GET_ID": {
      const ids = intent.ids || [];
      const rows = (await Promise.all(ids.map((id) => findAccount(id, null, env)))).filter(Boolean);
      if (!rows.length) return sendTelegram(chatId, "❌ Yeh ID nahi mili bhai.", env);

      const passes = await Promise.all(rows.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
      for (let i = 0; i < rows.length; i++) {
        await sendTelegram(chatId, formatIdCard(rows[i], passes[i], now), env, buildIdCardButtons(String(rows[i].id)));
      }
      return;
    }

    case "LIST_IDS": {
      await sendBucketList(intent.bucket || "stock", 0, chatId, env);
      return;
    }

    case "DELETE_ID": {
      recentIdsRam = null;
      const ids = intent.ids || [];
      if (!ids.length) return sendTelegram(chatId, "❌ ID number batao bhai.", env);
      bgTasks.push(env.DB.batch(ids.map((id) => env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(id))));
      return sendTelegram(chatId, `🗑️ <b>ID #${ids.join(", #")}</b> deleted!`, env);
    }

    default:
      return sendTelegram(chatId, "Bolo bhai!", env);
  }
}

// ===================== BUCKET / SOLD ACTIONS (IN-PLACE EDIT!) =====================
async function applySellDays(ids, days, buyer, chatId, msgId, env, bgTasks) {
  recentIdsRam = null;
  const now = Date.now();
  const endAt = days > 0 ? now + Math.round(days * 86400000) : null;

  const stmts = ids.map((id) =>
    env.DB.prepare(
      "UPDATE accounts SET category = 'sold', status = 'verified', shared_with = ?, shared_at = ?, guarantee_days = ?, guarantee_end_at = ? WHERE id = ?"
    ).bind(buyer, now, days, endAt, id)
  );
  if (stmts.length) await env.DB.batch(stmts);

  const rows = (await Promise.all(ids.map((id) => findAccount(id, null, env)))).filter(Boolean);
  if (!rows.length) return sendTelegram(chatId, "❌ ID nahi mili.", env);

  const passes = await Promise.all(rows.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
  const cardText = rows.map((r, i) => formatIdCard(r, passes[i], now)).join("\n\n").slice(0, 4000);
  const idArg = ids.length === 1 ? String(ids[0]) : `${ids[0]}-${ids[ids.length - 1]}`;
  const buttons = buildIdCardButtons(idArg);

  if (msgId) {
    await editTelegramText(chatId, msgId, cardText, buttons, env);
  } else {
    await sendTelegram(chatId, cardText, env, buttons);
  }
}

async function applyBucketChange(ids, bucket, chatId, msgId, env, bgTasks) {
  recentIdsRam = null;
  const now = Date.now();
  let stmts = [];

  if (bucket === "unverified") {
    stmts = ids.map((id) => env.DB.prepare("UPDATE accounts SET status = 'unverified', category = 'unverified' WHERE id = ?").bind(id));
  } else if (bucket === "personal") {
    stmts = ids.map((id) => env.DB.prepare("UPDATE accounts SET category = 'personal', status = 'verified', shared_with = NULL, shared_at = NULL, guarantee_days = 0, guarantee_end_at = NULL WHERE id = ?").bind(id));
  } else {
    stmts = ids.map((id) => env.DB.prepare("UPDATE accounts SET category = 'stock', status = 'verified', shared_with = NULL, shared_at = NULL, guarantee_days = 0, guarantee_end_at = NULL WHERE id = ?").bind(id));
  }

  if (stmts.length) await env.DB.batch(stmts);

  const rows = (await Promise.all(ids.map((id) => findAccount(id, null, env)))).filter(Boolean);
  if (!rows.length) return sendTelegram(chatId, "❌ ID nahi mili.", env);

  const passes = await Promise.all(rows.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
  const cardText = rows.map((r, i) => formatIdCard(r, passes[i], now)).join("\n\n").slice(0, 4000);
  const idArg = ids.length === 1 ? String(ids[0]) : `${ids[0]}-${ids[ids.length - 1]}`;
  const buttons = buildIdCardButtons(idArg);

  if (msgId) {
    await editTelegramText(chatId, msgId, cardText, buttons, env);
  } else {
    await sendTelegram(chatId, cardText, env, buttons);
  }
}

// ===================== LISTS & TRACKERS =====================
async function sendBucketList(bucket, offset, chatId, env) {
  const now = Date.now();
  const limit = 8;

  let where = "1=1";
  let title = "🟢 STOCK";
  if (bucket === "personal") {
    where = "category = 'personal' AND status != 'unverified'";
    title = "👤 PERSONAL";
  } else if (bucket === "sold") {
    where = "(category = 'sold' OR shared_with IS NOT NULL) AND status != 'unverified'";
    title = "🤝 SOLDS";
  } else if (bucket === "unverified") {
    where = "(status = 'unverified' OR category = 'unverified')";
    title = "❌ UNVERIFIED";
  } else {
    where = "status != 'unverified' AND category != 'personal' AND category != 'sold' AND shared_with IS NULL";
    title = "🟢 STOCK";
  }

  const [countRes, rowsRes] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) as c FROM accounts WHERE ${where}`),
    env.DB.prepare(`SELECT * FROM accounts WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).bind(limit, offset),
  ]);

  const total = Number(countRes?.results?.[0]?.c || 0);
  const results = rowsRes?.results || [];

  if (!results.length) {
    return sendTelegram(chatId, `${title}\n━━━━━━━━━━━━━━━━━━\n📭 Is list mein abhi koi ID nahi hai.`, env, [[{ text: "🏠 MENU", callback_data: "menu:main" }]]);
  }

  const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));

  if (results.length === 1 && offset === 0) {
    const card = formatIdCard(results[0], passes[0], now);
    return sendTelegram(chatId, card, env, buildIdCardButtons(String(results[0].id)));
  }

  const cards = results.map((r, i) => formatIdCard(r, passes[i], now)).join("\n\n");
  const text = `<b>${title} (${total})</b>\n━━━━━━━━━━━━━━━━━━\n\n${cards}`.slice(0, 4000);

  const navRow = [];
  if (offset > 0) navRow.push({ text: "⬅️ Prev", callback_data: `list:${bucket}:${Math.max(0, offset - limit)}` });
  if (offset + limit < total) navRow.push({ text: "Next ➡️", callback_data: `list:${bucket}:${offset + limit}` });
  navRow.push({ text: "🏠 MENU", callback_data: "menu:main" });

  return sendTelegram(chatId, text, env, [navRow]);
}

async function openTracker(mode, chatId, env) {
  trackModeRam = mode;
  if (mode === "number") {
    const { results } = await env.DB.prepare(
      "SELECT MAX(id) as id, phone, COUNT(*) as c FROM accounts WHERE phone IS NOT NULL AND phone != '' GROUP BY phone ORDER BY MAX(id) DESC LIMIT 8"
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
      `Koi bhi <b>Mobile Number</b>, shuru ke <b>4 Digits</b>, ya <b>Username</b> likh kar bhejo—usse judi saari IDs (User, Pass, Mail, No) ek saath mil jayengi!`,
      results?.length ? `\n<i>Ya niche saved numbers par tap karo:</i>` : "",
    ].filter(Boolean).join("\n");

    return sendTelegram(chatId, msg, env, buttons);
  } else {
    const { results } = await env.DB.prepare(
      "SELECT MAX(id) as id, email, COUNT(*) as c FROM accounts WHERE email IS NOT NULL AND email != '' GROUP BY LOWER(email) ORDER BY MAX(id) DESC LIMIT 8"
    ).all();

    const buttons = (results || []).map((r) => [{ text: `📧 ${r.email} (${r.c})`, callback_data: `tm:${r.id}` }]);
    buttons.push([{ text: "🏠 MENU", callback_data: "menu:main" }]);

    const msg = [
      `📧 <b>GMAIL TRACK</b>`,
      `━━━━━━━━━━━━━━━━━━`,
      `Koi bhi <b>Gmail / Email</b> ya <b>Username</b> likh kar bhejo—poori ID details ek saath khul jayengi!`,
      results?.length ? `\n<i>Ya niche saved emails par tap karo:</i>` : "",
    ].filter(Boolean).join("\n");

    return sendTelegram(chatId, msg, env, buttons);
  }
}

// ===================== CARD FORMAT & CLEAN MENU =====================
function resolveBucket(r) {
  if (r.status === "unverified" || r.category === "unverified") return "unverified";
  if (r.category === "sold" || r.shared_with) return "sold";
  if (r.category === "personal") return "personal";
  return "stock";
}

function formatIdCard(r, plainPass, now) {
  const bucket = resolveBucket(r);
  let badge = "🟢 STOCK";
  if (bucket === "personal") badge = "👤 PERSONAL";
  else if (bucket === "unverified") badge = "❌ UNVERIFIED";
  else if (bucket === "sold") {
    const gTxt = r.guarantee_end_at
      ? (r.guarantee_end_at > now ? `⏳ ${timeLeft(r.guarantee_end_at, now)}` : "🔴 Exp")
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
    `NOM      - ${r.phone ? `<code>${escapeHtml(r.phone)}</code>` : "—"}`,
    ``,
    `<b>[[ ${escapeHtml(srcName)} ]]</b>`,
  ].join("\n");
}

function buildIdCardButtons(idArg) {
  return [
    [
      { text: "👤 PERSONAL", callback_data: `setbucket:personal:${idArg}` },
      { text: "🤝 SOLD", callback_data: `askdays:${idArg}` },
    ],
    [
      { text: "🟢 STOCK", callback_data: `setbucket:stock:${idArg}` },
      { text: "❌ UNVERIFIED", callback_data: `setbucket:unverified:${idArg}` },
    ],
  ];
}

async function buildMainMenu(env) {
  const now = Date.now();
  const next24h = now + 24 * 3600000;
  const { results } = await env.DB.prepare("SELECT id, status, category, shared_with, guarantee_end_at, supplier FROM accounts").all();
  const rows = results || [];

  let personal = 0, stock = 0, sold = 0, unv = 0;
  const expiring = [];

  for (const r of rows) {
    const b = resolveBucket(r);
    if (b === "personal") personal++;
    else if (b === "stock") stock++;
    else if (b === "sold") {
      sold++;
      if (r.guarantee_end_at && r.guarantee_end_at > now && r.guarantee_end_at <= next24h) expiring.push(r);
    } else if (b === "unverified") unv++;
  }

  let msg = [
    `⚡ <b>JARVIIS CONTROL MENU</b>`,
    `━━━━━━━━━━━━━━━━━━`,
    `👤 <b>PERSONAL</b>      ▸  <b>${personal}</b>`,
    `🟢 <b>STOCK</b>         ▸  <b>${stock}</b>`,
    `🤝 <b>SOLDS</b>         ▸  <b>${sold}</b>`,
    `❌ <b>UNVERIFIED</b>    ▸  <b>${unv}</b>`,
    `━━━━━━━━━━━━━━━━━━`,
    `<i>Option chuno ya koi ID / No / Mail bhejo:</i>`,
  ].join("\n");

  if (expiring.length > 0) {
    msg += `\n\n⏰ <b>Aaj Expire Hone Wali:</b>`;
    for (const r of expiring.slice(0, 4)) {
      msg += `\n⚠️ #${r.id} (${escapeHtml(r.supplier || "FREE ADHAR")}) — <b>${timeLeft(r.guarantee_end_at, now)}</b>`;
    }
  }

  const buttons = [
    [
      { text: `👤 PERSONAL (${personal})`, callback_data: "list:personal:0" },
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
    const meta = await env.DB.prepare("SELECT v FROM bot_meta WHERE k = 'owner_chat_id'").first();
    const chatId = meta?.v || env.ALLOWED_USER_ID;
    if (!chatId) return;
    const { msg, buttons } = await buildMainMenu(env);
    await sendTelegram(chatId, `☀️ <b>Good Morning!</b>\n\n${msg}`, env, buttons);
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

function sendBottomKeyboard(chatId, env) {
  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: "⚡ <b>Menu Updated!</b>",
      parse_mode: "HTML",
      reply_markup: {
        keyboard: [
          ["👤 PERSONAL", "🟢 STOCK", "🤝 SOLDS"],
          ["❌ UNVERIFIED", "📱 NUMBER TRACK", "📧 GMAIL TRACK"],
        ],
        resize_keyboard: true,
        is_persistent: true,
      },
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

function queueHistorySave(userMsg, botReply, env, bgTasks) {
  if (!historyRam) historyRam = [];
  historyRam.push({ role: "user", content: userMsg.slice(0, 400) }, { role: "assistant", content: botReply.slice(0, 400) });
  if (historyRam.length > 10) historyRam = historyRam.slice(-10);

  bgTasks.push(
    env.DB.prepare("INSERT INTO chat_history (role, content, created_at) VALUES (?, ?, ?), (?, ?, ?)")
      .bind("user", userMsg.slice(0, 400), Date.now(), "assistant", botReply.slice(0, 400), Date.now())
      .run(),
    env.DB.prepare("DELETE FROM chat_history WHERE id NOT IN (SELECT id FROM chat_history ORDER BY id DESC LIMIT 12)").run()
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

function answerCallback(cbId, text, env) {
  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: cbId, text }),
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
