// RAM Cache (Warm requests par 0ms database latency!)
const seenRam = new Set();
let historyRam = null;
let ownerSaved = false;
let migrated = false;
let commandsSet = false;

export default {
  async fetch(request, env, ctx) {
    if (request.method === "GET") {
      return new Response("JarviisX Pro Max (Reverified + Menu Hub + Dual-AI) Live!", { status: 200 });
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

// ===================== SAFE AUTO-MIGRATION (NO DATA LOSS!) =====================
async function ensureSchema(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, password_enc TEXT NOT NULL,
      supplier TEXT DEFAULT 'Self', status TEXT DEFAULT 'verified', guarantee_days REAL DEFAULT 0,
      created_at INTEGER NOT NULL, guarantee_end_at INTEGER, shared_with TEXT, shared_at INTEGER, notes TEXT,
      email TEXT, phone TEXT, category TEXT DEFAULT 'supplier', supplier_guarantee_end_at INTEGER,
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
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN category TEXT DEFAULT 'supplier'").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN supplier_guarantee_end_at INTEGER").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN reverify_count INTEGER DEFAULT 0").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN last_reverified_at INTEGER").run(),
  ]);
}

// ===================== TURBO UPDATE ROUTER =====================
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

    // 🔒 Security Check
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

    // 🎙️ Voice Check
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

    // 1. Main Menu / Start (Attaches Permanent Bottom Keyboard + Inline Hub)
    if (/^(\/start|\/menu|📊\s*menu\s*\/?\s*home|menu|dashboard|status|report)$/i.test(text)) {
      if (/^(\/start|\/menu)$/i.test(text)) {
        await sendBottomKeyboard(chatId, env);
      }
      const { msg: dash, buttons } = await buildDashboard(env);
      await sendTelegram(chatId, dash, env, buttons);
      await Promise.allSettled(bgTasks);
      return;
    }

    // 2. Tools & Hisaab Sub-Menu
    if (/^(⚙️\s*tools\s*&?\s*hisaab|tools|more tools|\/tools)$/i.test(text)) {
      const { msg: tMsg, buttons } = buildToolsMenu();
      await sendTelegram(chatId, tMsg, env, buttons);
      await Promise.allSettled(bgTasks);
      return;
    }

    // 3. Help / Quick Guide
    if (/^(\/help|help|guide|commands)$/i.test(text)) {
      await sendTelegram(chatId, buildHelpGuide(), env, [[{ text: "🏠 Main Menu", callback_data: "dash:main" }]]);
      await Promise.allSettled(bgTasks);
      return;
    }

    // 4. Clear Memory
    if (/^(clear memory|forget|reset chat)$/i.test(text)) {
      historyRam = [];
      await env.DB.prepare("DELETE FROM chat_history").run();
      await sendTelegram(chatId, "🧹 Chat memory saaf!", env);
      await Promise.allSettled(bgTasks);
      return;
    }

    // 5. Instant 0.05s Local Shortcuts (Reverified + 4-Line + Bottom Buttons + Search)
    const local = tryLocalRegex(text);
    if (local) {
      await executeIntent(local, chatId, env, text, bgTasks);
      await Promise.allSettled(bgTasks);
      return;
    }

    // 6. Parallel Typing + Dual-Brain AI
    bgTasks.push(sendTyping(chatId, env));
    const intent = await askTurboAIBrain(text, env);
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
  const allowedId = String(env.ALLOWED_USER_ID || "").trim();

  if (allowedId && fromId !== allowedId) {
    await answerCallback(cb.id, "Access Denied!", env);
    return;
  }

  const [cmd, arg] = (cb.data || "").split(":");
  const bgTasks = [answerCallback(cb.id, "⚡", env)];

  switch (cmd) {
    case "dash": {
      const { msg, buttons } = await buildDashboard(env);
      await sendTelegram(chatId, msg, env, buttons);
      break;
    }
    case "tools": {
      const { msg, buttons } = buildToolsMenu();
      await sendTelegram(chatId, msg, env, buttons);
      break;
    }
    case "help":
      await sendTelegram(chatId, buildHelpGuide(), env, [[{ text: "⬅️ Back", callback_data: "tools:main" }]]);
      break;
    case "clearmem":
      historyRam = [];
      await env.DB.prepare("DELETE FROM chat_history").run();
      await sendTelegram(chatId, "🧹 AI Chat Memory saaf ho gayi!", env);
      break;
    case "next":
      await executeIntent({ action: "GET_NEXT_ID" }, chatId, env, null, bgTasks);
      break;
    case "list":
      await executeIntent({ action: "LIST_IDS", filter: arg || "all" }, chatId, env, null, bgTasks);
      break;
    case "stats":
      await executeIntent({ action: "SUPPLIER_STATS", supplier: null }, chatId, env, null, bgTasks);
      break;
    case "ledger":
      await executeIntent({ action: "LEDGER_SUMMARY", person: null }, chatId, env, null, bgTasks);
      break;
    case "excel":
      await executeIntent({ action: "EXPORT_CSV" }, chatId, env, null, bgTasks);
      break;
    case "unv":
      await executeIntent({ action: "UPDATE_STATUS", ids: [Number(arg)], status: "unverified" }, chatId, env, null, bgTasks);
      break;
    case "ver":
      await executeIntent({ action: "UPDATE_STATUS", ids: [Number(arg)], status: "verified" }, chatId, env, null, bgTasks);
      break;
    case "rev":
      await executeIntent({ action: "UPDATE_STATUS", ids: [Number(arg)], status: "reverified" }, chatId, env, null, bgTasks);
      break;
    case "pers":
      await executeIntent({ action: "MOVE_CATEGORY", ids: [Number(arg)], category: "personal" }, chatId, env, null, bgTasks);
      break;
    case "give":
      await executeIntent({ action: "GIVE_ID", id: Number(arg), friend_name: "Friend" }, chatId, env, null, bgTasks);
      break;
    case "sold7":
      await executeIntent({ action: "SELL_ID", id: Number(arg), buyer: "Sold", guarantee_days: 7, price: 0 }, chatId, env, null, bgTasks);
      break;
    case "sold10":
      await executeIntent({ action: "SELL_ID", id: Number(arg), buyer: "Sold", guarantee_days: 10, price: 0 }, chatId, env, null, bgTasks);
      break;
    case "del":
      await executeIntent({ action: "DELETE_ID", id: Number(arg) }, chatId, env, null, bgTasks);
      break;
    case "copy": {
      const row = await findAccount(Number(arg), null, env);
      if (!row) await sendTelegram(chatId, "❌ ID nahi mili.", env);
      else {
        const pass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);
        const parts = [`Username: ${row.username}`, `Password: ${pass}`];
        if (row.email) parts.push(`Email: ${row.email}`);
        if (row.phone) parts.push(`Mobile: ${row.phone}`);
        await sendTelegram(chatId, `<code>${escapeHtml(parts.join("\n"))}</code>`, env);
      }
      break;
    }
    case "copybulk": {
      const [startId, endId] = (arg || "").split("-").map(Number);
      if (startId && endId) {
        const { results } = await env.DB.prepare("SELECT * FROM accounts WHERE id BETWEEN ? AND ? ORDER BY id ASC").bind(startId, endId).all();
        if (!results.length) await sendTelegram(chatId, "❌ IDs nahi mili.", env);
        else {
          const lines = [];
          for (const r of results) {
            const p = await decryptText(r.password_enc, env.ENCRYPTION_KEY);
            lines.push(`${r.username} / ${p}${r.email ? ` | ${r.email}` : ""}${r.phone ? ` | ${r.phone}` : ""}`);
          }
          await sendTelegram(chatId, `<code>${escapeHtml(lines.join("\n"))}</code>`, env);
        }
      }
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
    form.append("prompt", "Hinglish, Hindi, English, ID, password, next, verified, unverified, reverified, free adhar, personal, sell, give, guarantee, udhaar");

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

// ===================== SMART BLOCK PARSER (4-LINE & 2-LINE REVERIFIED) =====================
function parseSmartBlocks(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;

  const items = [];
  const used = new Set();

  // Pass 1: 4-Line Blocks (User / Pass [>> Reverified] / Email / Phone [Tag])
  if (lines.length >= 4) {
    for (let i = 0; i <= lines.length - 4; i++) {
      if (used.has(i)) continue;
      const u = lines[i];
      const pMatch = lines[i + 1].match(/^(\S+)(?:\s*(?:>>|->|—|\|)\s*(reverified|reverify|verified|unverified)\b.*)?$/i);
      const e = lines[i + 2];
      const m = lines[i + 3];

      const uValid = u && !/\s/.test(u) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u);
      const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(e);
      const isDashEmail = /^(-|none|na|no)$/i.test(e);
      const phoneMatch = m.match(/^(?:\+?91[\s-]?)?(\d{7,12})(?:\s+(.*))?$/);

      if (uValid && pMatch && (isEmail || isDashEmail) && phoneMatch) {
        used.add(i); used.add(i + 1); used.add(i + 2); used.add(i + 3);
        const p = pMatch[1];
        const inlineTag = (pMatch[2] || "").toLowerCase();
        const phone = phoneMatch[1];
        const tag = (phoneMatch[2] || "").trim();

        let status = "verified";
        if (/^rev/i.test(inlineTag) || /reverify|reverified/i.test(tag)) status = "reverified";
        else if (/^unv/i.test(inlineTag)) status = "unverified";

        let category = "free_adhar";
        let supplier = "FREE ADHAR";
        if (/personal/i.test(tag)) { category = "personal"; supplier = "Personal"; }
        else if (tag && !/free\s*a+d+h+a+r+|reverify|reverified/i.test(tag)) { category = "supplier"; supplier = tag; }

        items.push({ username: u, password: p, email: isEmail ? e : null, phone, category, supplier, status, upsertReverify: status === "reverified" });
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
        const p = pMatch[1];
        const stRaw = pMatch[2].toLowerCase();
        const status = stRaw.startsWith("rev") ? "reverified" : stRaw;
        items.push({
          username: u, password: p, email: null, phone: null,
          category: status === "reverified" ? "reverified" : "self",
          supplier: status === "reverified" ? "Reverified" : "Self",
          status,
          upsertReverify: status === "reverified",
        });
        i += 1;
      }
    }
  }

  // Pass 3: Single-line ("imranmaliik Imran@1720 >> Reverified ☑️")
  for (let i = 0; i < lines.length; i++) {
    if (used.has(i)) continue;
    const singleMatch = lines[i].match(/^(\S+)\s*(?:\/|\||\s)\s*(\S+)\s*(?:>>|->|—)\s*(reverified|reverify|verified|unverified)\b.*$/i);
    if (singleMatch) {
      used.add(i);
      const stRaw = singleMatch[3].toLowerCase();
      const status = stRaw.startsWith("rev") ? "reverified" : stRaw;
      items.push({
        username: singleMatch[1], password: singleMatch[2], email: null, phone: null,
        category: status === "reverified" ? "reverified" : "self",
        supplier: status === "reverified" ? "Reverified" : "Self",
        status,
        upsertReverify: status === "reverified",
      });
    }
  }

  if (!items.length) return null;

  const extraText = lines.filter((_, idx) => !used.has(idx)).join(" ")
    .replace(/\b(instant|ko|mein|me|ke|saath|sath|guarantee|rs|₹)\b/gi, " ")
    .replace(/\s+/g, " ").trim();

  let instantSell = null;
  const sellMatch = extraText.match(/\bsell\b(?:\s+(?!din\b|day\b|days\b)([a-zA-Z_-]+))?(?:\s+(\d+)\s*(?:din|day|days|d)?)?(?:\s+(\d+))?/i);
  if (sellMatch) {
    instantSell = { buyer: sellMatch[1] || "Sold", days: Number(sellMatch[2]) || 0, price: Number(sellMatch[3]) || 0 };
  }

  const wantPersonal = !instantSell && /\bpersonal\b/i.test(extraText);
  const daysMatch = extraText.match(/(\d+)\s*(?:din|day|days|d)\b/i);
  const days = instantSell ? 0 : (daysMatch ? Number(daysMatch[1]) : 0);

  if (wantPersonal) {
    items.forEach((it) => { it.category = "personal"; it.supplier = "Personal"; });
  }

  return {
    action: "ADD_BULK",
    supplier: items[0].supplier,
    category: items[0].category,
    guarantee_days: days,
    instantSell,
    items,
  };
}

// ===================== INSTANT 0.05s LOCAL SHORTCUTS =====================
function tryLocalRegex(text) {
  // 0. 4-Line / 2-Line Reverified / 1-Line Smart Blocks
  const blockResult = parseSmartBlocks(text);
  if (blockResult) return blockResult;

  // 1. Next ID (Keyboard Button + Slash + Text)
  if (/^(\/next|⚡\s*next\s*id|next|next id|ek id do|id do|give id)$/i.test(text)) return { action: "GET_NEXT_ID" };

  // 2. Direct Phone Prefix Search (4+ digits) or Email Search
  if (/^\d{4,13}$/.test(text)) return { action: "SEARCH_ID", query: text };
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return { action: "SEARCH_ID", query: text };

  const searchMatch = text.match(/^(?:no|num|number|phone|mail|email|search|find)\s+(\S+)$/i);
  if (searchMatch) return { action: "SEARCH_ID", query: searchMatch[1] };

  // 3. Single ID Lookup ("id 5" / "#5")
  const getMatch = text.match(/^(?:id\s*#?|get\s*#?|#)(\d+)$/i);
  if (getMatch) return { action: "GET_ID", id: Number(getMatch[1]) };

  // 4. Status & Category Shortcuts (Including Reverified!)
  const revMatch = text.match(/^(?:rev|reverify|reverified)\s*#?(\d+)$/i) || text.match(/^(?:id\s*#?|#)(\d+)\s+(?:rev|reverify|reverified)$/i);
  if (revMatch) return { action: "UPDATE_STATUS", ids: [Number(revMatch[1])], status: "reverified" };

  const unvMatch = text.match(/^(?:unv|unverified|kharab)\s*#?(\d+)$/i) || text.match(/^(?:id\s*#?|#)(\d+)\s+(?:unv|unverified|kharab)$/i);
  if (unvMatch) return { action: "UPDATE_STATUS", ids: [Number(unvMatch[1])], status: "unverified" };

  const verMatch = text.match(/^(?:ver|verified)\s*#?(\d+)$/i) || text.match(/^(?:id\s*#?|#)(\d+)\s+(?:ver|verified)$/i);
  if (verMatch) return { action: "UPDATE_STATUS", ids: [Number(verMatch[1])], status: "verified" };

  const persMatch = text.match(/^(?:personal|pers)\s*#?(\d+)$/i) || text.match(/^(?:id\s*#?|#)(\d+)\s+personal$/i);
  if (persMatch) return { action: "MOVE_CATEGORY", ids: [Number(persMatch[1])], category: "personal" };

  // 5. Quick Sell / Give
  const sellQuick = text.match(/^sell\s+#?(\d+)(?:\s+(?!\d+$)([a-zA-Z_-]+))?(?:\s+(\d+)\s*(?:din|days?|d)?)?(?:\s+(\d+))?$/i);
  if (sellQuick) {
    return {
      action: "SELL_ID", id: Number(sellQuick[1]), buyer: sellQuick[2] || "Sold",
      guarantee_days: Number(sellQuick[3]) || 0, price: Number(sellQuick[4]) || 0,
    };
  }
  const giveQuick = text.match(/^(?:give|gift|friend|dost)\s+#?(\d+)(?:\s+([a-zA-Z0-9_-]+))?$/i);
  if (giveQuick) return { action: "GIVE_ID", id: Number(giveQuick[1]), friend_name: giveQuick[2] || "Friend" };

  // 6. Quick Add
  const addQuick = text.match(/^add\s+(\S+)\s+(\S+)(?:\s+(\d+))?(?:\s+(.+))?$/i);
  if (addQuick) {
    return {
      action: "ADD_BULK", supplier: addQuick[4] || "Self", category: "supplier",
      guarantee_days: Number(addQuick[3]) || 0, items: [{ username: addQuick[1], password: addQuick[2] }],
    };
  }

  // 7. Keyboard Buttons & Slash Commands & Lists
  if (/^(\/stock|🟢\s*stock|stock|available|fresh)$/i.test(text)) return { action: "LIST_IDS", filter: "stock" };
  if (/^(\/reverified|🔁\s*reverified|reverified|reverify|rev list)$/i.test(text)) return { action: "LIST_IDS", filter: "reverified" };
  if (/^(\/verified|verified|active|verified ids)$/i.test(text)) return { action: "LIST_IDS", filter: "verified" };
  if (/^(\/kharab|❌\s*kharab|unverified|bad|kharab|unverified ids)$/i.test(text)) return { action: "LIST_IDS", filter: "unverified" };
  if (/^(\/sold|🤝\s*sold|shared|sold|sold ids|shared ids)$/i.test(text)) return { action: "LIST_IDS", filter: "shared" };
  if (/^(given|friends|dost)$/i.test(text)) return { action: "LIST_IDS", filter: "given" };
  if (/^(\/freeadhar|🆓\s*free\s*adhar|free adhar|free aadhar|free|adhar)$/i.test(text)) return { action: "LIST_IDS", filter: "free_adhar" };
  if (/^(\/personal|👤\s*personal|personal|personal list|personal ids|prnsl)$/i.test(text)) return { action: "LIST_IDS", filter: "personal" };
  if (/^(expiring|expiry|khatam)$/i.test(text)) return { action: "LIST_IDS", filter: "expiring" };
  if (/^(all ids|sab id|list)$/i.test(text)) return { action: "LIST_IDS", filter: "all" };
  if (/^(\/excel|excel|backup|csv|excel bhejo|export)$/i.test(text)) return { action: "EXPORT_CSV" };
  if (/^(\/udhaar|udhaar|ledger|paise|hisaab|baaki)$/i.test(text)) return { action: "LEDGER_SUMMARY", person: null };

  const delMatch = text.match(/^(?:del|delete)\s*#?(\d+)$/i);
  if (delMatch) return { action: "DELETE_ID", id: Number(delMatch[1]) };

  return null;
}

// ===================== TURBO DUAL-BRAIN AI =====================
async function askTurboAIBrain(userMessage, env) {
  if (historyRam === null) {
    try {
      const hRows = await env.DB.prepare("SELECT role, content FROM chat_history ORDER BY id DESC LIMIT 6").all();
      historyRam = (hRows.results || []).reverse().map((h) => ({ role: h.role, content: h.content }));
    } catch {
      historyRam = [];
    }
  }

  const systemPrompt = `You are Jarviis, an ultra-fast witty Hinglish AI assistant + ID/Udhaar Manager.
Keep chat replies SHORT (1-2 lines). Use recent history for context.

Reply in ONE exact plain-text format (NO ** bold around keys):

1. Pick next available stock ID ("ek id do", "next id nikaalo"):
ACTION: GET_NEXT_ID

2. Save 1 or more IDs:
ACTION: ADD_BULK
CATEGORY: <free_adhar/personal/reverified/supplier>
SUPPLIER: <FREE ADHAR or Personal or Reverified or supplier name>
DAYS: <number or 0>
ITEMS:
<user1> | <pass1> | <email or NONE> | <phone or NONE> | <verified or reverified>

3. Search IDs by phone number, first 4 digits, email, or username:
ACTION: SEARCH_ID
QUERY: <digits or email or username>

4. Move IDs to Personal or Free Adhar:
ACTION: MOVE_CATEGORY
IDS: <1 or 1,2>
CATEGORY: <personal or free_adhar>

5. Sell ID with buyer & guarantee days:
ACTION: SELL_ID
ID: <id>
BUYER: <buyer name or Sold>
DAYS: <guarantee days number or 0>
PRICE: <amount number or 0>

6. Give ID casually to friend:
ACTION: GIVE_ID
ID: <id>
FRIEND: <friend name or Friend>

7. Mark verified / reverified / unverified:
ACTION: UPDATE_STATUS
IDS: <1 or 1,2>
STATUS: <verified or reverified or unverified>

8. One ID details:
ACTION: GET_ID
ID: <id>

9. List IDs:
ACTION: LIST_IDS
FILTER: <all/stock/verified/reverified/unverified/shared/given/free_adhar/personal/expiring/expired>
SUPPLIER: <name or NONE>

10. Supplier stats:
ACTION: SUPPLIER_STATS
SUPPLIER: <name or ALL>

11. Money/Udhaar entry:
ACTION: LEDGER_ADD
PERSON: <name>
TYPE: <LENA/PAID_BY_THEM/DENA/PAID_TO_THEM/CLEAR>
AMOUNT: <number or 0>
NOTE: <note>

12. Udhaar summary:
ACTION: LEDGER_SUMMARY
PERSON: <name or ALL>

13. Excel export:
ACTION: EXPORT_CSV

14. Delete ID:
ACTION: DELETE_ID
ID: <id>

15. General chat/greetings/questions/missing user-pass:
REPLY: <Write ONLY the short witty Hinglish reply directly without "CHAT:" prefix>`;

  let lastErr = "";

  if (env.GROQ_API_KEY) {
    const groqModels = ["openai/gpt-oss-20b", "qwen/qwen3.8-27b", "openai/gpt-oss-120b"];
    const messages = [{ role: "system", content: systemPrompt }, ...historyRam, { role: "user", content: userMessage }];

    for (const model of groqModels) {
      try {
        const body = { model, messages, temperature: 0.3, max_completion_tokens: 700 };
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

  return { action: "CHAT", reply: `⚠️ AI busy (${lastErr}). 'Menu' likho.` };
}

function parseTextBrainOutput(rawText) {
  const clean = rawText.replace(/\*\*/g, "").trim();

  if (/ACTION:\s*GET_NEXT_ID/i.test(clean)) return { action: "GET_NEXT_ID" };

  if (/ACTION:\s*ADD_BULK/i.test(clean)) {
    const category = clean.match(/CATEGORY:\s*(\w+)/i)?.[1]?.toLowerCase() || "supplier";
    const supplier = clean.match(/SUPPLIER:\s*([^\n]+)/i)?.[1]?.trim() || (category === "free_adhar" ? "FREE ADHAR" : category === "personal" ? "Personal" : category === "reverified" ? "Reverified" : "Self");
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
      const st = parts[4] && /rev/i.test(parts[4]) ? "reverified" : (category === "reverified" ? "reverified" : "verified");
      if (u && p && !/^</.test(u)) items.push({ username: u, password: p, email: em, phone: ph, category, supplier, status: st, upsertReverify: st === "reverified" });
    }
    if (items.length > 0) return { action: "ADD_BULK", supplier, category, guarantee_days: days, items };
  }

  if (/ACTION:\s*SEARCH_ID/i.test(clean)) {
    const query = clean.match(/QUERY:\s*([^\n]+)/i)?.[1]?.trim();
    if (query) return { action: "SEARCH_ID", query };
  }

  if (/ACTION:\s*MOVE_CATEGORY/i.test(clean)) {
    const ids = (clean.match(/IDS?:\s*([^\n]+)/i)?.[1] || "").match(/\d+/g)?.map(Number) || [];
    const category = clean.match(/CATEGORY:\s*(\w+)/i)?.[1]?.toLowerCase() || "personal";
    if (ids.length) return { action: "MOVE_CATEGORY", ids, category };
  }

  if (/ACTION:\s*SELL_ID/i.test(clean)) {
    const id = Number(clean.match(/ID:\s*(\d+)/i)?.[1]);
    const buyer = clean.match(/(?:BUYER|FRIEND):\s*([^\n]+)/i)?.[1]?.trim() || "Sold";
    const days = Number(clean.match(/DAYS:\s*(\d+)/i)?.[1]) || 0;
    const price = Number(clean.match(/PRICE:\s*(\d+(?:\.\d+)?)/i)?.[1]) || 0;
    if (id) return { action: "SELL_ID", id, buyer, guarantee_days: days, price };
  }

  if (/ACTION:\s*GIVE_ID/i.test(clean)) {
    const id = Number(clean.match(/ID:\s*(\d+)/i)?.[1]);
    const friend = clean.match(/FRIEND:\s*([^\n]+)/i)?.[1]?.trim() || "Friend";
    if (id) return { action: "GIVE_ID", id, friend_name: friend };
  }

  if (/ACTION:\s*UPDATE_STATUS/i.test(clean)) {
    const ids = (clean.match(/IDS?:\s*([^\n]+)/i)?.[1] || "").match(/\d+/g)?.map(Number) || [];
    const stRaw = clean.match(/STATUS:\s*(reverified|verified|unverified)/i)?.[1]?.toLowerCase() || "unverified";
    if (ids.length) return { action: "UPDATE_STATUS", ids, status: stRaw };
  }

  if (/ACTION:\s*LEDGER_ADD/i.test(clean)) {
    const person = clean.match(/PERSON:\s*([^\n]+)/i)?.[1]?.trim();
    const type = clean.match(/TYPE:\s*(\w+)/i)?.[1]?.toUpperCase() || "LENA";
    const amount = Number(clean.match(/AMOUNT:\s*(\d+(?:\.\d+)?)/i)?.[1]) || 0;
    const note = clean.match(/NOTE:\s*([^\n]+)/i)?.[1]?.trim() || "";
    if (person) return { action: "LEDGER_ADD", person, type, amount, note };
  }

  if (/ACTION:\s*LEDGER_SUMMARY/i.test(clean)) {
    const person = clean.match(/PERSON:\s*([^\n]+)/i)?.[1]?.trim();
    return { action: "LEDGER_SUMMARY", person: !person || /^ALL$/i.test(person) ? null : person };
  }

  if (/ACTION:\s*EXPORT_CSV/i.test(clean)) return { action: "EXPORT_CSV" };
  if (/ACTION:\s*GET_ID/i.test(clean)) {
    const id = Number(clean.match(/ID:\s*(\d+)/i)?.[1]);
    if (id) return { action: "GET_ID", id };
  }
  if (/ACTION:\s*SUPPLIER_STATS/i.test(clean)) {
    const supp = clean.match(/SUPPLIER:\s*([^\n]+)/i)?.[1]?.trim();
    return { action: "SUPPLIER_STATS", supplier: !supp || /^ALL$/i.test(supp) ? null : supp };
  }
  if (/ACTION:\s*LIST_IDS/i.test(clean)) {
    const filter = clean.match(/FILTER:\s*(\w+)/i)?.[1]?.trim() || "all";
    const supp = clean.match(/SUPPLIER:\s*([^\n]+)/i)?.[1]?.trim();
    return { action: "LIST_IDS", filter, supplier: !supp || /^NONE$/i.test(supp) ? null : supp };
  }
  if (/ACTION:\s*DELETE_ID/i.test(clean)) {
    const id = Number(clean.match(/ID:\s*(\d+)/i)?.[1]);
    if (id) return { action: "DELETE_ID", id };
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
    case "GET_NEXT_ID": {
      const row = await env.DB.prepare(
        "SELECT * FROM accounts WHERE status = 'verified' AND shared_with IS NULL AND category NOT IN ('personal', 'given', 'reverified') ORDER BY id ASC LIMIT 1"
      ).first();

      if (!row) {
        return sendTelegram(chatId, "📭 <b>Fresh Stock Khali Hai Bhai!</b>\nPersonal, Reverified aur Sold IDs alag safe rakhi hain.", env, [
          [{ text: "🔁 Reverified Dekho", callback_data: "list:reverified" }, { text: "🏠 Menu", callback_data: "dash:main" }],
        ]);
      }

      const plainPass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);
      const badge = categoryBadge(row.category, row.supplier);
      const supG = row.supplier_guarantee_end_at || (!row.shared_with ? row.guarantee_end_at : null);
      const gNote = supG ? (supG > now ? `🛡️ Supplier G: ${timeLeft(supG, now)}` : "🔴 Supplier G. Exp") : "No Supplier G.";

      const copyParts = [`Username: ${row.username}`, `Password: ${plainPass}`];
      if (row.email) copyParts.push(`Email: ${row.email}`);
      if (row.phone) copyParts.push(`Mobile: ${row.phone}`);

      const msg = [
        `⚡ <b>Next Available ID #${row.id}</b> (${badge})`,
        `${gNote}\n`,
        `👇 <i>Tap box to copy & forward:</i>`,
        `<code>${escapeHtml(copyParts.join("\n"))}</code>`,
      ].join("\n");

      const buttons = [
        [
          { text: "💰 Sold (7d)", callback_data: `sold7:${row.id}` },
          { text: "💰 Sold (10d)", callback_data: `sold10:${row.id}` },
          { text: "🎁 Friend", callback_data: `give:${row.id}` },
        ],
        [
          { text: "👤 Personal", callback_data: `pers:${row.id}` },
          { text: "🔁 Reverify", callback_data: `rev:${row.id}` },
          { text: "❌ Kharab", callback_data: `unv:${row.id}` },
        ],
        [{ text: "➡️ Next ID", callback_data: "next:id" }, { text: "🏠 Menu", callback_data: "dash:main" }],
      ];

      return sendTelegram(chatId, msg, env, buttons);
    }

    case "ADD_BULK": {
      const sell = intent.instantSell;
      const days = sell ? sell.days : (Number(intent.guarantee_days) || 0);
      const endAt = days > 0 ? now + Math.round(days * 86400000) : null;

      const saved = [];
      for (const it of intent.items) {
        const encPass = await encryptText(it.password, env.ENCRYPTION_KEY);
        const st = it.status || "verified";
        const supp = (it.supplier || intent.supplier || "Self").trim();
        const cat = it.category || intent.category || "supplier";
        const supG = !sell && days > 0 ? endAt : null;

        // Smart Reverified Upsert: Agar username pehle se hai & reverified aaya toh duplicate mat banao!
        if (it.upsertReverify) {
          const existing = await findAccount(null, it.username, env);
          if (existing) {
            const newCount = (Number(existing.reverify_count) || 0) + 1;
            await env.DB.prepare(
              `UPDATE accounts SET password_enc = ?, status = 'reverified', reverify_count = ?, last_reverified_at = ?,
               email = COALESCE(?, email), phone = COALESCE(?, phone),
               shared_with = COALESCE(?, shared_with), shared_at = COALESCE(?, shared_at) WHERE id = ?`
            ).bind(encPass, newCount, now, it.email || null, it.phone || null, sell ? sell.buyer : null, sell ? now : null, existing.id).run();

            saved.push({ ...existing, ...it, id: existing.id, status: "reverified", reverify_count: newCount, updated: true });
            continue;
          }
        }

        const revCount = st === "reverified" ? 1 : 0;
        const revAt = st === "reverified" ? now : null;
        const res = await env.DB.prepare(
          `INSERT INTO accounts (username, password_enc, supplier, status, guarantee_days, created_at, guarantee_end_at, email, phone, category, supplier_guarantee_end_at, shared_with, shared_at, reverify_count, last_reverified_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          it.username, encPass, supp, st, days, now, endAt, it.email || null, it.phone || null, cat, supG,
          sell ? sell.buyer : null, sell ? now : null, revCount, revAt
        ).run();

        saved.push({ id: res.meta?.last_row_id, ...it, status: st, reverify_count: revCount, updated: false });
      }

      if (sell && sell.price > 0) {
        bgTasks.push(env.DB.prepare("INSERT INTO ledger (person, delta, note, created_at) VALUES (?, ?, ?, ?)")
          .bind(sell.buyer, sell.price, `${saved.length} ID Instant Sold`, now).run());
      }

      if (saved.length === 1) {
        const s = saved[0];
        const isRev = s.status === "reverified";
        const badge = isRev ? `🔁 Reverified (${s.reverify_count || 1}x)` : categoryBadge(s.category, s.supplier);
        const copyParts = [`Username: ${s.username}`, `Password: ${s.password}`];
        if (s.email) copyParts.push(`Email: ${s.email}`);
        if (s.phone) copyParts.push(`Mobile: ${s.phone}`);

        const header = sell
          ? `🤝 <b>ID #${s.id} Instant Sold!</b> -> <b>${escapeHtml(sell.buyer)}</b> (${badge})`
          : s.updated
          ? `🔁 <b>ID #${s.id} Reverified Updated!</b> (${s.reverify_count}x)`
          : isRev
          ? `🔁 <b>ID #${s.id} Reverified Saved!</b> (${s.reverify_count}x)`
          : `✅ <b>ID #${s.id} Saved!</b> (${badge})`;

        const lines = [
          header,
          `🔐 <code>${escapeHtml(s.username)}</code> / <code>${escapeHtml(s.password)}</code>`,
          s.email ? `📧 <code>${escapeHtml(s.email)}</code>` : "",
          s.phone ? `📱 <code>${escapeHtml(s.phone)}</code>` : "",
          days > 0 ? `⏳ End: ${formatIST(endAt)} (${days}d)` : "",
          sell && sell.price > 0 ? `💰 ₹${sell.price} udhaar mein add!` : "",
        ].filter(Boolean);

        const buttons = sell
          ? [[{ text: "🔁 Reverify", callback_data: `rev:${s.id}` }, { text: "❌ Kharab", callback_data: `unv:${s.id}` }, { text: "🏠 Menu", callback_data: "dash:main" }]]
          : [
              [
                { text: "🔁 Reverify", callback_data: `rev:${s.id}` },
                s.category !== "personal" ? { text: "👤 Personal", callback_data: `pers:${s.id}` } : null,
                { text: "💰 Sold 7d", callback_data: `sold7:${s.id}` },
              ].filter(Boolean),
              [
                { text: "🎁 Friend", callback_data: `give:${s.id}` },
                { text: "📋 Copy", callback_data: `copy:${s.id}` },
                { text: "❌ Kharab", callback_data: `unv:${s.id}` },
                { text: "🗑️ Del", callback_data: `del:${s.id}` },
              ],
            ];

        await sendTelegram(chatId, lines.join("\n"), env, buttons);
        if (userText) queueHistorySave(userText, `[Saved/Updated ID #${s.id} (${badge})]`, env, bgTasks);
      } else {
        const firstId = saved[0].id;
        const lastId = saved[saved.length - 1].id;
        const badge = saved[0].status === "reverified" ? "🔁 Reverified" : categoryBadge(saved[0].category, saved[0].supplier);
        const lines = [
          `✅ <b>${saved.length} IDs ${sell ? `Instant Sold (${escapeHtml(sell.buyer)})` : "Saved"}!</b> (${badge}${days > 0 ? ` | ${days}d` : ""})\n`,
          ...saved.map((s) => `<b>#${s.id}</b> ${s.status === "reverified" ? `🔁(${s.reverify_count}x)` : ""} <code>${escapeHtml(s.username)}</code> / <code>${escapeHtml(s.password)}</code>`),
        ];
        const buttons = [[{ text: "📋 Sab Copy Box", callback_data: `copybulk:${firstId}-${lastId}` }, { text: "🏠 Menu", callback_data: "dash:main" }]];
        await sendTelegram(chatId, lines.join("\n").slice(0, 4000), env, buttons);
        if (userText) queueHistorySave(userText, `[Saved ${saved.length} IDs]`, env, bgTasks);
      }
      return;
    }

    case "SEARCH_ID": {
      const q = (intent.query || "").trim();
      if (!q) return sendTelegram(chatId, "❌ Number ya mail batao bhai.", env);

      const res = /^\d{4,6}$/.test(q)
        ? await env.DB.prepare("SELECT * FROM accounts WHERE phone LIKE ? OR LOWER(username) LIKE ? ORDER BY id DESC LIMIT 30").bind(`${q}%`, `%${q.toLowerCase()}%`).all()
        : await env.DB.prepare("SELECT * FROM accounts WHERE phone LIKE ? OR LOWER(email) LIKE ? OR LOWER(username) LIKE ? ORDER BY id DESC LIMIT 30").bind(`%${q}%`, `%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`).all();

      const results = res.results || [];
      if (!results.length) return sendTelegram(chatId, `📭 <code>${escapeHtml(q)}</code> se judi koi ID nahi mili.`, env);

      const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
      const lines = [`🔍 <b>Search "${escapeHtml(q)}" — ${results.length} ID mili:</b>\n`];

      results.forEach((r, i) => {
        const icon = statusIcon(r.status, r.reverify_count);
        const badge = categoryBadge(r.category, r.supplier);
        const soldTag = r.shared_with
          ? ` | 🤝 ${escapeHtml(r.shared_with)}${r.guarantee_end_at ? (r.guarantee_end_at > now ? ` (⏳ ${timeLeft(r.guarantee_end_at, now)})` : " (🔴 Exp)") : ""}`
          : "";

        lines.push([
          `<b>#${r.id}</b> ${icon} ${badge}${soldTag}`,
          `👤 <code>${escapeHtml(r.username)}</code> / 🔑 <code>${escapeHtml(passes[i])}</code>`,
          r.email ? `📧 <code>${escapeHtml(r.email)}</code>` : "",
          r.phone ? `📱 <code>${escapeHtml(r.phone)}</code>` : "",
        ].filter(Boolean).join("\n"));
      });

      const buttons = results.length === 1
        ? [
            [
              { text: "🔁 Reverify", callback_data: `rev:${results[0].id}` },
              results[0].category !== "personal" ? { text: "👤 Personal", callback_data: `pers:${results[0].id}` } : null,
              { text: "💰 Sold 7d", callback_data: `sold7:${results[0].id}` },
            ].filter(Boolean),
            [
              { text: "📋 Copy", callback_data: `copy:${results[0].id}` },
              results[0].status === "unverified" ? { text: "✅ Verify", callback_data: `ver:${results[0].id}` } : { text: "❌ Kharab", callback_data: `unv:${results[0].id}` },
              { text: "🏠 Menu", callback_data: "dash:main" },
            ],
          ]
        : [[{ text: "🏠 Menu", callback_data: "dash:main" }]];

      return sendTelegram(chatId, lines.join("\n\n").slice(0, 4000), env, buttons);
    }

    case "MOVE_CATEGORY": {
      const ids = intent.ids || [];
      const cat = intent.category === "free_adhar" ? "free_adhar" : "personal";
      const stmts = ids.map((id) => env.DB.prepare("UPDATE accounts SET category = ?, shared_with = NULL WHERE id = ?").bind(cat, id));
      if (stmts.length) await env.DB.batch(stmts);

      const label = cat === "personal" ? "👤 Personal Lock" : "🆓 FREE ADHAR";
      await sendTelegram(chatId, `✅ <b>ID #${ids.join(", #")}</b> ab <b>${label}</b> mein shift ho gayi!`, env);
      if (userText) queueHistorySave(userText, `[Moved IDs ${ids.join(",")} to ${cat}]`, env, bgTasks);
      return;
    }

    case "GIVE_ID": {
      const row = await findAccount(intent.id, null, env);
      if (!row) return sendTelegram(chatId, "❌ Yeh ID nahi mili bhai.", env);

      const friend = (intent.friend_name || "Friend").trim();
      bgTasks.push(env.DB.prepare("UPDATE accounts SET category = 'given', shared_with = ?, shared_at = ? WHERE id = ?").bind(friend, now, row.id).run());

      const plainPass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);
      const copyParts = [`Username: ${row.username}`, `Password: ${plainPass}`];
      if (row.email) copyParts.push(`Email: ${row.email}`);
      if (row.phone) copyParts.push(`Mobile: ${row.phone}`);

      await sendTelegram(chatId, `🎁 <b>ID #${row.id}</b> -> <b>${escapeHtml(friend)}</b> ko aise hi di (${formatIST(now)})\n<code>${escapeHtml(copyParts.join("\n"))}</code>`, env);
      if (userText) queueHistorySave(userText, `[Given ID #${row.id} to ${friend}]`, env, bgTasks);
      return;
    }

    case "SELL_ID": {
      const row = await findAccount(intent.id, null, env);
      if (!row) return sendTelegram(chatId, "❌ Yeh ID nahi mili bhai.", env);

      const buyer = (intent.buyer || "Sold").trim();
      const days = Number(intent.guarantee_days) || 0;
      const price = Number(intent.price) || 0;
      const endAt = days > 0 ? now + Math.round(days * 86400000) : null;
      const supG = row.supplier_guarantee_end_at || (!row.shared_with ? row.guarantee_end_at : null);

      bgTasks.push(
        env.DB.prepare(
          "UPDATE accounts SET shared_with = ?, shared_at = ?, guarantee_days = ?, guarantee_end_at = ?, supplier_guarantee_end_at = ? WHERE id = ?"
        ).bind(buyer, now, days, endAt, supG, row.id).run()
      );

      let extraNote = "";
      if (price > 0) {
        bgTasks.push(env.DB.prepare("INSERT INTO ledger (person, delta, note, created_at) VALUES (?, ?, ?, ?)").bind(buyer, price, `ID #${row.id} sold`, now).run());
        extraNote = `\n💰 ₹${price} udhaar mein add!`;
      }

      const plainPass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);
      const gTxt = days > 0 ? `\n⏳ Buyer Guarantee: <b>${days} din</b> (${formatIST(endAt)} tak)` : "";
      const copyParts = [`Username: ${row.username}`, `Password: ${plainPass}`];
      if (row.email) copyParts.push(`Email: ${row.email}`);
      if (row.phone) copyParts.push(`Mobile: ${row.phone}`);

      await sendTelegram(chatId, `🤝 <b>ID #${row.id} Sold!</b> -> <b>${escapeHtml(buyer)}</b>${gTxt}${extraNote}\n<code>${escapeHtml(copyParts.join("\n"))}</code>`, env);
      if (userText) queueHistorySave(userText, `[Sold ID #${row.id} to ${buyer}, ${days}d]`, env, bgTasks);
      return;
    }

    case "UPDATE_STATUS": {
      const ids = intent.ids || [];
      const newStatus = intent.status === "reverified" ? "reverified" : (intent.status === "unverified" ? "unverified" : "verified");
      const rows = await Promise.all(ids.map((id) => findAccount(id, null, env)));

      const updateStmts = [];
      const msgs = [];
      rows.forEach((row, idx) => {
        if (!row) { msgs.push(`❌ ID #${ids[idx]} nahi mili.`); return; }

        if (newStatus === "reverified") {
          const newCount = (Number(row.reverify_count) || 0) + 1;
          updateStmts.push(env.DB.prepare("UPDATE accounts SET status = 'reverified', reverify_count = ?, last_reverified_at = ? WHERE id = ?").bind(newCount, now, row.id));
          msgs.push(`🔁 <b>#${row.id}</b> (<code>${escapeHtml(row.username)}</code>) <b>Reverified (${newCount}x)</b>! ☑️`);
        } else {
          updateStmts.push(env.DB.prepare("UPDATE accounts SET status = ? WHERE id = ?").bind(newStatus, row.id));
          let line = newStatus === "unverified"
            ? `⚠️ <b>#${row.id}</b> (<code>${escapeHtml(row.username)}</code>) <b>Unverified</b>!`
            : `✅ <b>#${row.id}</b> (<code>${escapeHtml(row.username)}</code>) <b>Verified</b>!`;

          if (newStatus === "unverified") {
            if (row.shared_with && row.guarantee_end_at) {
              line += row.guarantee_end_at > now
                ? `\n   🤝 Buyer (<b>${escapeHtml(row.shared_with)}</b>) ki <b>${timeLeft(row.guarantee_end_at, now)}</b> guarantee baaki.`
                : `\n   🤝 Buyer (<b>${escapeHtml(row.shared_with)}</b>) guarantee expire.`;
            }
            const supG = row.supplier_guarantee_end_at || (!row.shared_with ? row.guarantee_end_at : null);
            if (supG) {
              line += supG > now
                ? `\n   💡 <b>${escapeHtml(row.supplier)}</b> se tumhari <b>${timeLeft(supG, now)}</b> replacement baaki hai — maang lo!`
                : `\n   🔴 Supplier (<b>${escapeHtml(row.supplier)}</b>) guarantee expire.`;
            } else if (row.category === "free_adhar") {
              line += `\n   ℹ️ FREE ADHAR ID (no supplier).`;
            }
          }
          msgs.push(line);
        }
      });

      if (updateStmts.length) bgTasks.push(env.DB.batch(updateStmts));
      await sendTelegram(chatId, msgs.join("\n"), env);
      if (userText) queueHistorySave(userText, `[Marked IDs ${ids.join(",")} as ${newStatus}]`, env, bgTasks);
      return;
    }

    case "LEDGER_ADD": {
      const person = intent.person.trim();
      const amt = Number(intent.amount) || 0;
      if (intent.type === "CLEAR") {
        await env.DB.prepare("DELETE FROM ledger WHERE LOWER(person) = ?").bind(person.toLowerCase()).run();
        await sendTelegram(chatId, `✅ <b>${escapeHtml(person)}</b> ka hisaab clear (₹0)!`, env);
        if (userText) queueHistorySave(userText, `[Cleared ledger for ${person}]`, env, bgTasks);
        return;
      }
      if (amt <= 0) return sendTelegram(chatId, "❌ Sahi amount batao bhai.", env);
      let delta = (intent.type === "PAID_BY_THEM" || intent.type === "DENA") ? -amt : amt;

      await env.DB.prepare("INSERT INTO ledger (person, delta, note, created_at) VALUES (?, ?, ?, ?)").bind(person, delta, intent.note || intent.type, now).run();
      const balRes = await env.DB.prepare("SELECT SUM(delta) as bal FROM ledger WHERE LOWER(person) = ?").bind(person.toLowerCase()).first();
      const net = Number(balRes?.bal || 0);
      const statusTxt = net > 0 ? `📈 Lene hain: <b>₹${net}</b>` : net < 0 ? `📉 Dene hain: <b>₹${Math.abs(net)}</b>` : `✅ Barabar (₹0)`;

      await sendTelegram(chatId, `💰 <b>${escapeHtml(person)}</b> — Saved!\n${statusTxt}`, env);
      if (userText) queueHistorySave(userText, `[Ledger ${person}: ${delta}, net=${net}]`, env, bgTasks);
      return;
    }

    case "LEDGER_SUMMARY": {
      if (intent.person) {
        const res = await env.DB.prepare("SELECT person, SUM(delta) as bal FROM ledger WHERE LOWER(person) LIKE ? GROUP BY LOWER(person)")
          .bind(`%${intent.person.toLowerCase()}%`).first();
        if (!res) return sendTelegram(chatId, `📭 <b>${escapeHtml(intent.person)}</b> ka koi hisaab nahi.`, env);
        const bal = Number(res.bal || 0);
        return sendTelegram(chatId, `💰 <b>${escapeHtml(res.person)}</b>: ${bal > 0 ? `📈 Lene: <b>₹${bal}</b>` : bal < 0 ? `📉 Dene: <b>₹${Math.abs(bal)}</b>` : "✅ Barabar (₹0)"}`, env);
      }

      const { results } = await env.DB.prepare("SELECT person, SUM(delta) as bal FROM ledger GROUP BY LOWER(person) HAVING bal != 0 ORDER BY bal DESC").all();
      if (!results.length) return sendTelegram(chatId, "✅ Koi udhaar baaki nahi!", env);

      let totalLena = 0, totalDena = 0;
      const lines = ["💰 <b>Udhaar Ledger:</b>\n"];
      for (const r of results) {
        const b = Number(r.bal);
        if (b > 0) { totalLena += b; lines.push(`📈 <b>${escapeHtml(r.person)}</b>: ₹${b} <i>(lena)</i>`); }
        else { totalDena += Math.abs(b); lines.push(`📉 <b>${escapeHtml(r.person)}</b>: ₹${Math.abs(b)} <i>(dena)</i>`); }
      }
      lines.push(`\n💵 Lena: <b>₹${totalLena}</b> | 💸 Dena: <b>₹${totalDena}</b>`);
      return sendTelegram(chatId, lines.join("\n"), env);
    }

    case "EXPORT_CSV": {
      const { results } = await env.DB.prepare("SELECT * FROM accounts ORDER BY id DESC").all();
      if (!results.length) return sendTelegram(chatId, "📭 Database khali hai.", env);

      const csvEsc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
      const rows = [["ID", "Username", "Password", "Email", "Phone", "Category", "Supplier", "Status", "Reverify Count", "Buyer Days", "Buyer Guarantee End", "Supplier Guarantee End", "Sold/Given To", "Given Time"].map(csvEsc).join(",")];

      results.forEach((r, i) => {
        const supG = r.supplier_guarantee_end_at || (!r.shared_with ? r.guarantee_end_at : null);
        rows.push([
          r.id, r.username, passes[i], r.email || "", r.phone || "", r.category || "supplier", r.supplier, r.status, r.reverify_count || 0, r.guarantee_days,
          r.shared_with && r.guarantee_end_at ? formatIST(r.guarantee_end_at) : "None",
          supG ? formatIST(supG) : "None", r.shared_with || "No", r.shared_at ? formatIST(r.shared_at) : "",
        ].map(csvEsc).join(","));
      });

      return sendDocument(chatId, "\uFEFF" + rows.join("\n"), `JarviisX_IDs_${new Date().toISOString().slice(0, 10)}.csv`, `📊 ${results.length} IDs Exported!`, env);
    }

    case "GET_ID": {
      const row = await findAccount(intent.id, null, env);
      if (!row) return sendTelegram(chatId, "❌ Yeh ID nahi mili bhai.", env);

      const plainPass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);
      const icon = statusIcon(row.status, row.reverify_count);
      const badge = categoryBadge(row.category, row.supplier);
      const gText = row.guarantee_end_at ? (row.guarantee_end_at > now ? `⏳ ${timeLeft(row.guarantee_end_at, now)}` : `🔴 Expired`) : "No G.";

      const details = [
        `📋 <b>ID #${row.id}</b> ${icon} ${badge} | ${gText}`,
        row.shared_with ? `🤝 To: <b>${escapeHtml(row.shared_with)}</b>` : "",
        `User: <code>${escapeHtml(row.username)}</code>`,
        `Pass: <code>${escapeHtml(plainPass)}</code>`,
        row.email ? `📧 <code>${escapeHtml(row.email)}</code>` : "",
        row.phone ? `📱 <code>${escapeHtml(row.phone)}</code>` : "",
      ].filter(Boolean).join("\n");

      const buttons = [
        [
          { text: "🔁 Reverify", callback_data: `rev:${row.id}` },
          row.category !== "personal" ? { text: "👤 Personal", callback_data: `pers:${row.id}` } : null,
          { text: "💰 Sold 7d", callback_data: `sold7:${row.id}` },
        ].filter(Boolean),
        [
          { text: "🎁 Friend", callback_data: `give:${row.id}` },
          { text: "📋 Copy", callback_data: `copy:${row.id}` },
          row.status === "unverified" ? { text: "✅ Verify", callback_data: `ver:${row.id}` } : { text: "❌ Kharab", callback_data: `unv:${row.id}` },
          { text: "🗑️ Del", callback_data: `del:${row.id}` },
        ],
      ];
      return sendTelegram(chatId, details, env, buttons);
    }

    case "LIST_IDS": {
      let query = "SELECT * FROM accounts WHERE 1=1";
      const params = [];

      if (intent.supplier) { query += " AND LOWER(supplier) LIKE ?"; params.push(`%${intent.supplier.toLowerCase()}%`); }
      if (intent.filter === "stock") query += " AND status = 'verified' AND shared_with IS NULL AND category NOT IN ('personal', 'given', 'reverified')";
      else if (intent.filter === "reverified") query += " AND status = 'reverified'";
      else if (intent.filter === "verified") query += " AND status = 'verified'";
      else if (intent.filter === "unverified") query += " AND status = 'unverified'";
      else if (intent.filter === "shared") query += " AND shared_with IS NOT NULL AND category != 'given'";
      else if (intent.filter === "given") query += " AND category = 'given'";
      else if (intent.filter === "free_adhar") query += " AND category = 'free_adhar' AND shared_with IS NULL";
      else if (intent.filter === "personal") query += " AND category = 'personal' AND shared_with IS NULL";
      else if (intent.filter === "expiring") { query += " AND guarantee_end_at IS NOT NULL AND guarantee_end_at > ? AND guarantee_end_at <= ?"; params.push(now, now + 48 * 3600000); }
      else if (intent.filter === "expired") { query += " AND guarantee_end_at IS NOT NULL AND guarantee_end_at <= ?"; params.push(now); }

      query += " ORDER BY id DESC LIMIT 20";
      const { results } = await env.DB.prepare(query).bind(...params).all();
      if (!results.length) return sendTelegram(chatId, "📭 Is list mein koi ID nahi mili.", env, [[{ text: "🏠 Main Menu", callback_data: "dash:main" }]]);

      const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
      const lines = [`📋 <b>List (${escapeHtml(intent.supplier || intent.filter || "All")}) — ${results.length}:</b>\n`];
      results.forEach((r, i) => {
        const icon = statusIcon(r.status, r.reverify_count);
        const gInfo = r.guarantee_end_at ? (r.guarantee_end_at > now ? `⏳ ${timeLeft(r.guarantee_end_at, now)}` : `🔴 Exp`) : "";
        const extra = [categoryBadge(r.category, r.supplier), gInfo, r.shared_with ? `🤝 ${escapeHtml(r.shared_with)}` : ""].filter(Boolean).join(" | ");
        const contact = [r.email ? `📧 <code>${escapeHtml(r.email)}</code>` : "", r.phone ? `📱 <code>${escapeHtml(r.phone)}</code>` : ""].filter(Boolean).join(" | ");
        lines.push(`<b>#${r.id}</b> ${icon} <code>${escapeHtml(r.username)}</code> / <code>${escapeHtml(passes[i])}</code>\n   ${extra}${contact ? `\n   ${contact}` : ""}`);
      });

      return sendTelegram(chatId, lines.join("\n\n").slice(0, 4000), env, [[
        { text: "⚡ Next ID", callback_data: "next:id" },
        { text: "📥 Excel", callback_data: "excel:all" },
        { text: "🏠 Menu", callback_data: "dash:main" },
      ]]);
    }

    case "SUPPLIER_STATS": {
      if (intent.supplier) {
        const { results } = await env.DB.prepare("SELECT * FROM accounts WHERE LOWER(supplier) LIKE ?").bind(`%${intent.supplier.toLowerCase()}%`).all();
        if (!results.length) return sendTelegram(chatId, `📭 <b>${escapeHtml(intent.supplier)}</b> ki koi ID nahi mili.`, env);

        const total = results.length;
        const ver = results.filter((r) => r.status === "verified").length;
        const rev = results.filter((r) => r.status === "reverified").length;
        const activeG = results.filter((r) => (r.supplier_guarantee_end_at || r.guarantee_end_at) > now).length;
        const shared = results.filter((r) => r.shared_with).length;
        return sendTelegram(chatId, `📊 <b>${escapeHtml(results[0].supplier)}:</b> Total <b>${total}</b> | ✅ ${ver} | 🔁 ${rev} | ❌ ${total - ver - rev} | 🤝 ${shared} | 🛡️ ${activeG}`, env);
      }

      const { results } = await env.DB.prepare(
        `SELECT supplier, COUNT(*) as total,
         SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END) as verified,
         SUM(CASE WHEN status = 'reverified' THEN 1 ELSE 0 END) as reverified,
         SUM(CASE WHEN status = 'unverified' THEN 1 ELSE 0 END) as unverified
         FROM accounts GROUP BY LOWER(supplier) ORDER BY total DESC`
      ).all();
      if (!results.length) return sendTelegram(chatId, "📭 Database khali hai.", env);

      const lines = ["📊 <b>Suppliers & Pools:</b>"];
      for (const s of results) lines.push(`👤 <b>${escapeHtml(s.supplier)}</b>: ${s.total} (✅ ${s.verified} | 🔁 ${s.reverified} | ❌ ${s.unverified})`);
      return sendTelegram(chatId, lines.join("\n"), env, [[{ text: "⬅️ Back", callback_data: "tools:main" }]]);
    }

    case "DELETE_ID": {
      if (!intent.id) return sendTelegram(chatId, "❌ ID number batao bhai.", env);
      bgTasks.push(env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(intent.id).run());
      return sendTelegram(chatId, `🗑️ <b>ID #${intent.id}</b> deleted!`, env);
    }

    default:
      return sendTelegram(chatId, "Bolo bhai!", env);
  }
}

// ===================== MENUS & MORNING CRON =====================
async function buildDashboard(env) {
  const now = Date.now();
  const next48h = now + 48 * 3600000;

  const [accRes, lenaRes] = await env.DB.batch([
    env.DB.prepare("SELECT id, supplier, status, guarantee_end_at, supplier_guarantee_end_at, shared_with, category FROM accounts"),
    env.DB.prepare("SELECT SUM(bal) as t FROM (SELECT SUM(delta) as bal FROM ledger GROUP BY LOWER(person) HAVING bal > 0)"),
  ]);

  const results = accRes?.results || [];
  const total = results.length;
  const stock = results.filter((r) => r.status === "verified" && !r.shared_with && r.category !== "personal" && r.category !== "given" && r.category !== "reverified").length;
  const rev = results.filter((r) => r.status === "reverified").length;
  const personal = results.filter((r) => r.category === "personal" && !r.shared_with).length;
  const freeAdhar = results.filter((r) => r.category === "free_adhar" && !r.shared_with).length;
  const sold = results.filter((r) => r.shared_with && r.category !== "given").length;
  const given = results.filter((r) => r.category === "given").length;
  const unv = results.filter((r) => r.status === "unverified").length;
  const expiring = results.filter((r) => r.guarantee_end_at && r.guarantee_end_at > now && r.guarantee_end_at <= next48h);
  const totalLena = Number(lenaRes?.results?.[0]?.t || 0);

  let msg = [
    `📋 <b>JarviisX Control Menu</b> (${formatIST(now)})`,
    `────────────────────`,
    `🟢 Fresh Stock: <b>${stock}</b>  |  🔁 Reverified: <b>${rev}</b>`,
    `👤 Personal: <b>${personal}</b>  |  🆓 Free Adhar: <b>${freeAdhar}</b>`,
    `🤝 Sold: <b>${sold}</b>  |  🎁 Friend: <b>${given}</b>  |  ❌ Kharab: <b>${unv}</b>`,
    `📦 Total IDs: <b>${total}</b>${totalLena > 0 ? `  |  💰 Udhaar: <b>₹${totalLena}</b>` : ""}`,
  ].join("\n");

  if (expiring.length > 0) {
    msg += `\n\n⏰ <b>Expiring Soon:</b>`;
    for (const r of expiring.slice(0, 4)) msg += `\n⚠️ #${r.id} (${escapeHtml(r.shared_with || r.supplier)}) — <b>${timeLeft(r.guarantee_end_at, now)}</b>`;
  }

  const buttons = [
    [{ text: "⚡ Next ID Do", callback_data: "next:id" }, { text: `🟢 Stock (${stock})`, callback_data: "list:stock" }],
    [{ text: `🔁 Reverified (${rev})`, callback_data: "list:reverified" }, { text: `👤 Personal (${personal})`, callback_data: "list:personal" }],
    [{ text: `🆓 Free Adhar (${freeAdhar})`, callback_data: "list:free_adhar" }, { text: `🤝 Sold (${sold})`, callback_data: "list:shared" }],
    [{ text: `❌ Kharab (${unv})`, callback_data: "list:unverified" }, { text: "⚙️ Tools & Hisaab", callback_data: "tools:main" }],
  ];
  return { msg, buttons };
}

function buildToolsMenu() {
  const msg = `⚙️ <b>Tools, Hisaab & Backup Menu</b>\n\nKisi bhi option par tap karo:`;
  const buttons = [
    [{ text: "🎁 Friend List", callback_data: "list:given" }, { text: "⏰ Expiring (48h)", callback_data: "list:expiring" }],
    [{ text: "📊 Suppliers Record", callback_data: "stats:all" }, { text: "💰 Udhaar Ledger", callback_data: "ledger:all" }],
    [{ text: "📥 Excel (.csv) Backup", callback_data: "excel:all" }, { text: "❓ Guide / Help", callback_data: "help:main" }],
    [{ text: "🧹 Clear AI Memory", callback_data: "clearmem:yes" }, { text: "⬅️ Main Menu", callback_data: "dash:main" }],
  ];
  return { msg, buttons };
}

function buildHelpGuide() {
  return [
    `📖 <b>JarviisX Quick Guide</b>\n`,
    `1️⃣ <b>Reverified Save/Update:</b>\n<code>imranmaliik\nImran@1720 &gt;&gt; Reverified ☑️</code>`,
    `2️⃣ <b>4-Line Free Adhar Save:</b>\n<code>USER\nPASS\nMAIL\n9129641224 FREE ADHAR</code>`,
    `3️⃣ <b>Instant Sell:</b> Paste ke niche likho <code>sell Aman 7</code>`,
    `4️⃣ <b>Search (4-Digit / Mail):</b> Sirf <code>9129</code> ya email bhejo`,
    `5️⃣ <b>Quick Commands:</b> <code>next</code> | <code>rev 5</code> | <code>unv 5</code> | <code>personal 5</code> | <code>del 5</code>`,
    `6️⃣ <b>Udhaar:</b> <i>"Aman par 500 baaki"</i> / <i>"Aman ne 200 diye"</i>`,
    `7️⃣ <b>Voice Note:</b> Mic dabakar kuch bhi bolo!`,
  ].join("\n\n");
}

async function runMorningAlert(env) {
  try {
    await ensureSchema(env);
    const meta = await env.DB.prepare("SELECT v FROM bot_meta WHERE k = 'owner_chat_id'").first();
    const chatId = meta?.v || env.ALLOWED_USER_ID;
    if (!chatId) return;
    const { msg, buttons } = await buildDashboard(env);
    await sendTelegram(chatId, `☀️ <b>Good Morning Boss!</b>\n\n${msg}`, env, buttons);
  } catch (err) {
    console.error("Cron Error:", err);
  }
}

// ===================== HELPERS & TELEGRAM UI =====================
function statusIcon(status, revCount) {
  if (status === "reverified") return `🔁(${revCount || 1}x)`;
  if (status === "unverified") return "❌";
  return "✅";
}

function categoryBadge(cat, supplier) {
  if (cat === "free_adhar") return "🆓 FREE ADHAR";
  if (cat === "personal") return "👤 Personal";
  if (cat === "given") return "🎁 Friend";
  if (cat === "reverified") return "🔁 Reverify Pool";
  return escapeHtml(supplier || "Self");
}

function sendBottomKeyboard(chatId, env) {
  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: "⚡ <b>JarviisX Quick Menu Docked!</b>",
      parse_mode: "HTML",
      reply_markup: {
        keyboard: [
          ["📊 Menu / Home", "⚡ Next ID", "🟢 Stock"],
          ["🔁 Reverified", "👤 Personal", "🆓 Free Adhar"],
          ["🤝 Sold", "❌ Kharab", "⚙️ Tools & Hisaab"],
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
        { command: "menu", description: "📋 Main Control Menu & Bottom Buttons" },
        { command: "next", description: "⚡ Ek Fresh Stock ID Nikaalo" },
        { command: "reverified", description: "🔁 Reverified IDs List" },
        { command: "stock", description: "🟢 Fresh Available Stock" },
        { command: "personal", description: "👤 Personal IDs List" },
        { command: "freeadhar", description: "🆓 Free Adhar IDs" },
        { command: "sold", description: "🤝 Sold IDs List" },
        { command: "kharab", description: "❌ Unverified / Kharab List" },
        { command: "udhaar", description: "💰 Paise & Udhaar Hisaab" },
        { command: "excel", description: "📥 Excel (.csv) Backup" },
        { command: "help", description: "❓ Quick Guide" },
      ],
    }),
  });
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
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("document", new Blob([content], { type: "text/csv;charset=utf-8" }), filename);
  form.append("caption", caption);
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendDocument`, { method: "POST", body: form });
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
