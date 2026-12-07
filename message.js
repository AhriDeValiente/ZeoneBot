// message.js – Message Handler + Report Manager + Error Collector
import {
    executeCommand,
    logger,
    formatChatType,
    getMessageType,
    extractMessageText,
    isSelfChat,
    formatFileSize,
    formatDuration,
    cleanJid,
    sanitizeText,
    redactPhone,
    toMillis,
    botState,
    encryptPbkdf2,
    decryptPbkdf2
} from "./zeone.js";
import chalk from "chalk";
import { getGroupSettings } from "./database.js";
import config from "./config.js";
import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const OWNER_JID = config.ownerNumber
    ? (config.ownerNumber.includes('@') ? config.ownerNumber : `${config.ownerNumber}@s.whatsapp.net`)
    : '';

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 1: REPORT MANAGER
// ═════════════════════════════════════════════════════════════════════════════

const REPORT_FILE = path.join(__dirname, 'reports', 'reports.json');
const REPORT_TMP = path.join(__dirname, 'reports', 'reports.tmp');
const ENCRYPTION_KEY = config.reportEncryptionKey;
if (!ENCRYPTION_KEY) {
    logger.error('REPORT_ENCRYPTION_KEY tidak ditemukan. Set di file .env (config.js memvalidasi env ini).');
    process.exit(1);
}

let reports = { errors: [], commands: [], metrics: [], system: [] };

const encryptReport = (text) => encryptPbkdf2(text, ENCRYPTION_KEY);
const decryptReport = (data) => decryptPbkdf2(data, ENCRYPTION_KEY);

let saveTimeout = null;
let isSaving = false;
let savePending = false;

async function flushReports() {
    if (isSaving) { savePending = true; return; }
    isSaving = true;
    savePending = false;
    try {
        const json = JSON.stringify(reports, null, 2);
        const encrypted = encryptReport(json);
        await fs.mkdir(path.dirname(REPORT_FILE), { recursive: true }).catch(() => {});
        await fs.writeFile(REPORT_TMP, encrypted, 'utf8');
        await fs.rename(REPORT_TMP, REPORT_FILE);
    } catch (err) {
        console.error('[ReportManager] Gagal menyimpan laporan:', err.message);
    } finally {
        isSaving = false;
        if (savePending) {
            savePending = false;
            await flushReports();
        }
    }
}

function scheduleSave() {
    if (saveTimeout) return;
    saveTimeout = setTimeout(async () => {
        saveTimeout = null;
        await flushReports();
    }, 3000);
    saveTimeout.unref?.();
}

async function quarantineReportFile(filePath) {
    try {
        await fs.access(filePath);
        const target = `${filePath}.corrupt-${Date.now()}`;
        await fs.rename(filePath, target);
        logger.warn(`🧪 Dikarantina: ${filePath} → ${target}`);
    } catch {}
}

async function loadReports() {
    try {
        const encrypted = await fs.readFile(REPORT_FILE, 'utf-8');
        const json = decryptReport(encrypted);
        const parsed = JSON.parse(json);
        reports = { ...reports, ...parsed };
    } catch (err) {
        // R2 FIX: ENOENT pada instalasi baru = normal, jangan di-ERROR atau
        // dikarantina. Hanya file yang ADA tapi gagal didekripsi yang di-quarantine.
        if (err?.code === 'ENOENT') return;
        logger.error(`[ReportManager] Gagal memuat reports.json (${err.message}) — file dikarantina, laporan sesi ini mulai kosong.`);
        await quarantineReportFile(REPORT_FILE);
        await quarantineReportFile(REPORT_TMP);
    }
}

await loadReports();

export async function reportError(errorReport) {
    reports.errors.push({ timestamp: new Date().toISOString(), ...errorReport });
    if (reports.errors.length > 1000) reports.errors = reports.errors.slice(-1000);
    scheduleSave();
}

export async function reportCommand(commandReport) {
    reports.commands.push({ timestamp: new Date().toISOString(), ...commandReport });
    if (reports.commands.length > 5000) reports.commands = reports.commands.slice(-5000);
    scheduleSave();
}

export async function reportMetrics(metric) {
    reports.metrics.push({ timestamp: new Date().toISOString(), ...metric });
    if (reports.metrics.length > 1000) reports.metrics = reports.metrics.slice(-1000);
    scheduleSave();
}

export async function reportSystem(event, detail = '') {
    reports.system.push({ timestamp: new Date().toISOString(), event, detail });
    if (reports.system.length > 500) reports.system = reports.system.slice(-500);
    scheduleSave();
}

// R4 FIX: whitelist key — 'constructor'/'__proto__' tidak lagi TypeError,
// limit<=0 tidak lagi return SEMUA (slice(-0) = slice(0)).
const REPORT_KEYS = new Set(['errors', 'commands', 'metrics', 'system']);

export function getReport(type = 'all', limit = 100) {
    if (typeof limit !== 'number' || limit <= 0) limit = 100;
    if (type === 'all') {
        return {
            errors: reports.errors.slice(-limit),
            commands: reports.commands.slice(-limit),
            metrics: reports.metrics.slice(-limit),
            system: reports.system.slice(-limit),
            summary: getSummary()
        };
    }
    if (!REPORT_KEYS.has(type)) return [];
    return reports[type].slice(-limit);
}

export function getSummary() {
    const now = Date.now();
    const last24h = now - 24 * 60 * 60 * 1000;
    const recentCommands = reports.commands.filter(c => new Date(c.timestamp).getTime() > last24h);
    const recentErrors = reports.errors.filter(e => new Date(e.timestamp).getTime() > last24h);
    const commandFreq = {};
    recentCommands.forEach(c => { commandFreq[c.command] = (commandFreq[c.command] || 0) + 1; });
    const totalCommands = recentCommands.length || 1;
    const errorRate = ((recentErrors.length / totalCommands) * 100).toFixed(2);
    return {
        totalErrors: reports.errors.length,
        totalCommands: reports.commands.length,
        last24hCommands: recentCommands.length,
        last24hErrors: recentErrors.length,
        errorRate: `${errorRate}%`,
        topCommands: Object.entries(commandFreq)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([cmd, count]) => ({ command: cmd, count }))
    };
}

export async function clearReports() {
    reports = { errors: [], commands: [], metrics: [], system: [] };
    scheduleSave();
}

export async function readReportsFile() {
    try {
        const encrypted = await fs.readFile(REPORT_FILE, 'utf-8');
        const json = decryptReport(encrypted);
        const parsed = JSON.parse(json);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { ok: false, code: 'INVALID_FORMAT', message: 'Struktur reports.json bukan objek kategori laporan.' };
        }
        return { ok: true, data: parsed };
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return { ok: false, code: 'NOT_FOUND', message: 'File reports/reports.json belum ada (belum ada laporan yang tersimpan).' };
        }
        if (err instanceof SyntaxError) {
            return { ok: false, code: 'INVALID_JSON', message: 'Isi file bukan JSON valid setelah didekripsi — file kemungkinan korup.' };
        }
        return { ok: false, code: 'READ_FAILED', message: err?.message || String(err) };
    }
}

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 2: ERROR COLLECTOR
// ═════════════════════════════════════════════════════════════════════════════

function withTimeout(promise, ms, label = 'operation') {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timeout ${ms}ms`)), ms);
            timer.unref?.();
        })
    ]).finally(() => clearTimeout(timer));
}

// S5 FIX: throttle DM owner untuk unhandledRejection. Error berulang tidak
// boleh membanjiri owner.
const rejectNotifyThrottle = new Map();
function shouldNotifyReject(key, windowMs = 5 * 60 * 1000) {
    const now = Date.now();
    const last = rejectNotifyThrottle.get(key);
    if (last && now - last < windowMs) return false;
    rejectNotifyThrottle.set(key, now);
    if (rejectNotifyThrottle.size > 200) {
        for (const [k, ts] of rejectNotifyThrottle) {
            if (now - ts > windowMs) rejectNotifyThrottle.delete(k);
        }
    }
    return true;
}

let errorHandlersInstalled = false;

export function installGlobalErrorHandlers() {
    if (errorHandlersInstalled) return;
    errorHandlersInstalled = true;

    const TRANSIENT = /Connection Closed|Socket closed|Connection terminated|rate-overlimit|ECONNRESET|EPIPE|ETIMEDOUT/i;

    process.on('uncaughtException', async (err) => {
        const msg = String(err?.message || '');
        const isTransient = TRANSIENT.test(msg);
        const logFn = isTransient ? logger.warn.bind(logger) : logger.error.bind(logger);
        logFn(`[UNCAUGHT EXCEPTION${isTransient ? ' — TRANSIENT' : ''}] ${err?.stack || err}`);

        try {
            await reportError({
                type: 'uncaughtException',
                transient: isTransient,
                message: err?.message,
                stack: err?.stack
            });
        } catch {}

        if (!isTransient && botState.sock && OWNER_JID) {
            try {
                await withTimeout(
                    botState.sock.sendMessage(OWNER_JID, {
                        text: `💥 *UNCAUGHT EXCEPTION*\n\n${String(err?.stack || err).substring(0, 2000)}`
                    }).then(r => { if (r) storeMessage(r); }),
                    5000, 'owner-notify'
                );
            } catch (e) { logger.warn(`[OWNER NOTIFY] ${e.message}`); }
        }

        if (botState.saveCreds) await botState.saveCreds().catch(() => {});
        if (!isTransient) process.exit(1);
    });

    process.on('unhandledRejection', async (reason) => {
        const msg = String(reason?.message || reason || '');
        if (TRANSIENT.test(msg)) return;
        logger.error(`[UNHANDLED REJECTION] ${reason?.stack || msg}`);
        try {
            await reportError({
                type: 'unhandledRejection',
                message: reason?.message || msg,
                stack: reason?.stack || ''
            });
        } catch {}
        if (botState.sock && OWNER_JID) {
            const tkey = String(reason?.message || msg).slice(0, 120);
            if (!shouldNotifyReject(tkey)) return;
            try {
                await withTimeout(
                    botState.sock.sendMessage(OWNER_JID, {
                        text: `🚨 *UNHANDLED REJECTION*\n\n${String(reason?.stack || reason).substring(0, 2000)}`
                    }).then(r => { if (r) storeMessage(r); }),
                    5000, 'owner-notify'
                );
            } catch (e) { logger.warn(`[OWNER NOTIFY] ${e.message}`); }
        }
    });

    process.on('warning', (warning) => {
        logger.warn(`[PROCESS WARNING] ${warning.name}: ${warning.message}`);
        if (warning.name === 'DeprecationWarning' && warning.message.includes('Baileys')) {
            reportError({ type: 'warning', message: warning.message, stack: warning.stack }).catch(() => {});
        }
    });

    process.on('exit', (code) => {
        reports.system.push({ timestamp: new Date().toISOString(), event: 'exit', detail: `Bot exit with code ${code}` });
        if (reports.system.length > 500) reports.system = reports.system.slice(-500);
        try {
            fsSync.mkdirSync(path.dirname(REPORT_FILE), { recursive: true });
            fsSync.writeFileSync(REPORT_TMP, encryptReport(JSON.stringify(reports, null, 2)), 'utf8');
            fsSync.renameSync(REPORT_TMP, REPORT_FILE);
        } catch (e) {
            console.error('[ReportManager] Gagal flush laporan saat exit:', e.message);
        }
    });

    console.log('[ErrorCollector] ✅ Global error handlers terpasang (terpusat di message.js).');
}

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 3: MESSAGE HANDLER
// ═════════════════════════════════════════════════════════════════════════════

const SHOW_MESSAGE_LOG = config.showMessageLog !== false;
const LOG_OUTGOING_MESSAGES = config.logOutgoing !== false;
const MESSAGE_CACHE_TTL = 30_000;
const CACHE_TTL = 5 * 60 * 1000;

const processedMessages = new Map();
function isMessageProcessed(messageId) {
    if (!messageId) return false;
    const now = Date.now();
    for (const [id, ts] of processedMessages) { if (now - ts > MESSAGE_CACHE_TTL) processedMessages.delete(id); }
    if (processedMessages.has(messageId)) return true;
    processedMessages.set(messageId, now);
    return false;
}

function markMessageProcessed(messageId) {
    if (messageId) processedMessages.set(messageId, Date.now());
}

const MESSAGE_STORE_TTL = 2 * 60 * 60 * 1000;
const MESSAGE_STORE_MAX = 500;
const messageStore = new Map();
const messageStoreById = new Map();

function deleteStoreEntry(storeKey, messageId) {
    messageStore.delete(storeKey);
    messageStoreById.delete(messageId);
}

export function storeMessage(msg) {
    const key = msg?.key;
    if (!key?.id || !key.remoteJid || !msg.message) return;
    if (key.remoteJid === "status@broadcast") return;
    const entry = { message: msg, ts: Date.now() };
    messageStore.set(`${key.remoteJid}|${key.id}`, entry);
    messageStoreById.set(key.id, entry);
    if (messageStore.size > MESSAGE_STORE_MAX) {
        const oldestKey = messageStore.keys().next().value;
        deleteStoreEntry(oldestKey, messageStore.get(oldestKey).message.key.id);
    }
}

export function loadStoredMessage(remoteJid, messageId) {
    const entry = messageStore.get(`${remoteJid}|${messageId}`) || messageStoreById.get(messageId);
    if (!entry) return undefined;
    if (Date.now() - entry.ts > MESSAGE_STORE_TTL) {
        deleteStoreEntry(`${entry.message.key.remoteJid}|${messageId}`, messageId);
        return undefined;
    }
    return entry.message;
}

const SESSION_ERROR_RE = /bad mac|no session|sessionerror|session error|prekey|failed to decrypt|closing open session|identity key|invalid key/i;

async function sendWithSessionRecovery(sock, targetJid, content, options) {
    try {
        return await sock.sendMessage(targetJid, content, options);
    } catch (err) {
        if (targetJid.endsWith("@g.us") || !SESSION_ERROR_RE.test(String(err?.message || ""))) throw err;
        logger.warn(`[SESSION] Kirim ke ${targetJid} gagal (${err.message}) → hapus sesi korup & kirim ulang`);
        try { await sock.signalRepository?.deleteSession?.([targetJid]); }
        catch (e) { logger.warn(`[SESSION] Gagal hapus sesi ${targetJid}: ${e.message}`); }
        return await sock.sendMessage(targetJid, content, options);
    }
}

const groupSettingsCache = new Map();
const groupMetadataCache = new Map();

const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of groupSettingsCache) { if (now > entry.expires) groupSettingsCache.delete(key); }
    for (const [key, entry] of groupMetadataCache) { if (now > entry.expires) groupMetadataCache.delete(key); }
    for (const [key, entry] of messageStore) {
        if (now - entry.ts > MESSAGE_STORE_TTL) {
            messageStore.delete(key);
            messageStoreById.delete(entry.message.key.id);
        }
    }
    for (const [jid, ts] of lastMessageTimestamps) { if (now - ts > 60_000) lastMessageTimestamps.delete(jid); }
    // S9 FIX: senderNameCache sebelumnya tidak pernah dibersihkan → memory
    // tumbuh terus tiap kontak baru.
    for (const [key, entry] of senderNameCache) { if (now > entry.expires) senderNameCache.delete(key); }
}, 10 * 60 * 1000);
cleanupInterval.unref();

async function getGroupSettingsCached(groupId) {
    const cached = groupSettingsCache.get(groupId);
    if (cached && Date.now() < cached.expires) return cached.settings;
    const settings = await getGroupSettings(groupId);
    groupSettingsCache.set(groupId, { settings, expires: Date.now() + CACHE_TTL });
    return settings;
}

async function getGroupMetadataCached(sock, groupId) {
    const cached = groupMetadataCache.get(groupId);
    if (cached && Date.now() < cached.expires) return cached.metadata;
    const metadata = await sock.groupMetadata(groupId).catch(() => null);
    const ttl = metadata ? CACHE_TTL : 15_000;
    groupMetadataCache.set(groupId, { metadata, expires: Date.now() + ttl });
    return metadata;
}

const senderNameCache = new Map();

function _isValidName(name) {
    return name && typeof name === 'string' && !/^\d+$/.test(name) && name !== '-' && name !== 'Unknown' && !name.includes(':');
}

function _baseNum(jid) {
    return (jid?.split('@')[0] || '').split(':')[0];
}

const lidToPhoneCache = new Map();
const phoneToLidCache = new Map();

function learnIdentityMapping(lidJid, phoneJid) {
    if (!lidJid || !phoneJid) return;
    const lidBase = _baseNum(lidJid);
    const phoneBase = _baseNum(phoneJid);
    if (!lidBase || !phoneBase || lidBase === phoneBase) return;
    if (lidToPhoneCache.get(lidBase) === phoneBase) return;
    lidToPhoneCache.set(lidBase, phoneBase);
    phoneToLidCache.set(phoneBase, lidBase);
    if (OWNER_JID && phoneBase === _baseNum(OWNER_JID)) {
        logger.info(`📍 Owner identity mapped: LID ${lidBase} ↔ PN ${phoneBase}`);
    }
}

export async function resolveContactName(sock, jid) {
    const cleaned = cleanJid(jid);
    const base    = _baseNum(jid);
    const cacheKey = base || cleaned;
    const cached = senderNameCache.get(cacheKey);
    if (cached && Date.now() < cached.expires) return cached.name;

    if (sock.user) {
        const selfBase = _baseNum(sock.user.id);
        const lidBase  = _baseNum(sock.user.lid || '');
        if (base === selfBase || (lidBase && base === lidBase)) {
            const name = sock.user.name || sock.user.verifiedName;
            if (_isValidName(name)) {
                senderNameCache.set(cacheKey, { name, expires: Date.now() + CACHE_TTL });
                return name;
            }
        }
    }

    const jidVariants = [jid, `${base}@s.whatsapp.net`, `${cleaned}@s.whatsapp.net`, `${base}@lid`, `${cleaned}@lid`];

    if (sock.contacts && Object.keys(sock.contacts).length > 0) {
        for (const variant of jidVariants) {
            const c = sock.contacts[variant];
            if (!c) continue;
            const name = c.notify || c.name || c.vname;
            if (_isValidName(name)) {
                senderNameCache.set(cacheKey, { name, expires: Date.now() + CACHE_TTL });
                return name;
            }
        }
    }

    // S9 FIX: clear timer supaya tidak menahan event loop setelah getName resolve.
    let nameTimer;
    try {
        const name = await Promise.race([
            sock.getName(jid),
            new Promise((_, reject) => { nameTimer = setTimeout(() => reject(new Error('timeout')), 2000); })
        ]);
        clearTimeout(nameTimer);
        if (_isValidName(name)) {
            senderNameCache.set(cacheKey, { name, expires: Date.now() + CACHE_TTL });
            return name;
        }
    } catch (e) {
        clearTimeout(nameTimer);
    }

    const fallback = base || cleaned || 'Unknown';
    senderNameCache.set(cacheKey, { name: fallback, expires: Date.now() + 60_000 });
    return fallback;
}

function formatExtraDetails(m) {
    const msg = m.message;
    if (!msg) return "";
    const details = [];
    if (msg.imageMessage) {
        details.push(`🖼️ Image${msg.imageMessage.caption ? " (caption)" : ""} | mimetype: ${msg.imageMessage.mimetype}`);
        if (msg.imageMessage.fileLength) details.push(`   Size: ${formatFileSize(msg.imageMessage.fileLength)}`);
    }
    if (msg.videoMessage) {
        details.push(`🎥 Video${msg.videoMessage.caption ? " (caption)" : ""} | mimetype: ${msg.videoMessage.mimetype}`);
        if (msg.videoMessage.seconds) details.push(`   Duration: ${formatDuration(msg.videoMessage.seconds)}`);
        if (msg.videoMessage.fileLength) details.push(`   Size: ${formatFileSize(msg.videoMessage.fileLength)}`);
    }
    if (msg.audioMessage) {
        details.push(`🎵 Audio (${msg.audioMessage.ptt ? "voice note" : "audio"}) | mimetype: ${msg.audioMessage.mimetype}`);
        if (msg.audioMessage.seconds) details.push(`   Duration: ${formatDuration(msg.audioMessage.seconds)}`);
    }
    if (msg.documentMessage) {
        details.push(`📄 Document | mimetype: ${msg.documentMessage.mimetype}`);
        if (msg.documentMessage.fileName) details.push(`   Name: ${msg.documentMessage.fileName}`);
        if (msg.documentMessage.fileLength) details.push(`   Size: ${formatFileSize(msg.documentMessage.fileLength)}`);
    }
    if (msg.stickerMessage) details.push(`🖼️ Sticker | mimetype: ${msg.stickerMessage.mimetype}`);
    if (msg.locationMessage) details.push(`📍 Location`);
    if (msg.contactMessage) details.push(`👤 Contact`);
    const ctxInfo = msg.extendedTextMessage?.contextInfo;
    if (ctxInfo?.quotedMessage) {
        const quotedType = Object.keys(ctxInfo.quotedMessage)[0];
        details.push(`↩️ Quoted: ${quotedType}`);
    }
    return details.join("\n");
}

const lastMessageTimestamps = new Map();
function shouldSkipOldMessage(m) {
    if (!botState.skipOldMessages) return false;
    const jid = m.key.remoteJid;
    const timestamp = toMillis(m.messageTimestamp);
    const now = Date.now();
    if (now - timestamp > 10000) return true;
    const last = lastMessageTimestamps.get(jid);
    if (last && timestamp < last) return true;
    lastMessageTimestamps.set(jid, timestamp);
    return false;
}

const SKIP_TYPES = new Set([
    "pollCreationMessage", "buttonsMessage", "listMessage", "templateMessage",
    "orderMessage", "productMessage", "contactsArrayMessage", "groupInviteMessage",
    "liveLocationMessage", "reactionMessage", "protocolMessage",
    "senderKeyDistributionMessage", "messageContextInfo"
]);

function shouldSkipMessage(m) {
    if (!m?.key) return true;
    const remoteJid = m.key.remoteJid || "";
    if (remoteJid === "status@broadcast") return true;
    if (formatChatType(remoteJid) === "BROADCAST") return true;
    const t = getMessageType(m);
    // T3b FIX: getMessageType sudah skip messageContextInfo/SKDM, tapi pesan
    // yang isinya cuma metadata tetap harus dilewati.
    return t === "unknown" || SKIP_TYPES.has(t);
}

function logMessage({ jid, pushName, chatType, chatJid = null, msgType, text, extra = "", ts, isOutgoing = false }) {
    const prefix = isOutgoing ? "📤 OUTGOING" : "📥 INCOMING";
    const action = isOutgoing ? "SENT" : "RECEIVED";
    const showFull = config.debugMode === true;
    const displayJid = showFull ? jid : redactPhone(jid);
    const displayChatJid = chatJid ? (showFull ? chatJid : redactPhone(chatJid)) : null;
    console.log("==========================================");
    console.log(`📨 ${prefix} MESSAGE ${action} [${ts}]`);
    console.log(`▪ To/From    : ${pushName} (${displayJid})`);
    console.log(`▪ Chat Type  : ${chatType}${displayChatJid ? ` (${displayChatJid})` : ''}`);
    console.log(`▪ Msg Type   : ${msgType}`);
    console.log(`▪ Text       : ${text || "(no text)"}`);
    if (extra?.trim()) {
        console.log("▪ Detail     :");
        extra.split("\n").forEach(line => line.trim() && console.log(`   ${line}`));
    }
    console.log("==========================================");
}

export function logOutgoingMessage(jid, content, displayName = null) {
    if (!LOG_OUTGOING_MESSAGES) return;
    const ts = new Date().toLocaleTimeString();
    const contentType = typeof content === "object" ? Object.keys(content)[0] : "text";
    const text = typeof content.text === "string" ? content.text : `[${contentType}]`;
    const nameLabel = displayName && !/^\d+$/.test(displayName) && displayName !== 'Unknown' ? displayName : cleanJid(jid);
    logMessage({
        jid, pushName: `[BOT→] ${nameLabel}`, chatType: formatChatType(jid),
        msgType: contentType, text, extra: "", ts, isOutgoing: true
    });
}

// S1 FIX: `{1,63}` membatasi backtracking kuadratik pada string alfanumerik
// panjang tanpa titik (DoS via teks panjang).
const LINK_REGEX = /((https?:\/\/|www\.)[^\s<>"]+)|(chat\.whatsapp\.com\/[^\s]+)|(wa\.me\/[^\s]+)|(t\.me\/[^\s]+)|([a-zA-Z0-9-]{1,63}\.(com|net|org|id|co|io|xyz|my|info|biz|site)(\b|\/))/i;

async function handleAntilink(sock, m, remoteJid, commandText, ctx) {
    try {
        // S1 FIX: cek `enabled` dulu, regex belakangan — hemat CPU di grup
        // yang tidak mengaktifkan antilink.
        const settings = await getGroupSettingsCached(remoteJid);
        if (!settings?.antilink?.enabled) return;
        if (!LINK_REGEX.test(commandText)) return;
        const sender = m.key.participant || m.key.remoteJid;
        const metadata = await getGroupMetadataCached(sock, remoteJid);
        const isSenderAdmin = metadata?.participants?.some(p => p.id === sender && (p.admin === "admin" || p.admin === "superadmin"));
        if (isSenderAdmin) return;
        const action = settings.antilink.action || "delete";
        if (action === "kick") {
            try {
                await sock.groupParticipantsUpdate(remoteJid, [sender], "remove");
                await ctx.reply(`👢 @${cleanJid(sender)} dikeluarkan dari grup karena mengirim link.`, { mentions: [sender] });
            } catch (e) {
                logger.warn(`Antilink kick gagal: ${e.message} (pastikan bot admin grup)`);
                await ctx.reply(`⚠️ Gagal mengeluarkan @${cleanJid(sender)} — bot perlu izin admin. Link tetap dilarang!`, { mentions: [sender] });
            }
        } else if (action === "warn") {
            await ctx.reply(`⚠️ @${cleanJid(sender)} mengirim link, ini peringatan!`, { mentions: [sender] });
        } else {
            await sock.sendMessage(remoteJid, { delete: m.key });
        }
    } catch (err) {
        logger.error(`Antilink error: ${err.message}`);
    }
}

function isOwnerJid(jid, sock = null, state = null) {
    if (!jid) return false;
    const base = _baseNum(jid);
    if (!base) return false;

    const ownerBase = _baseNum(OWNER_JID);
    if (!ownerBase) return false;

    const isLid = jid.endsWith('@lid');
    if (!isLid && base === ownerBase) return true;

    const botPhone = _baseNum(sock?.user?.id || state?.botNumber || '');
    const botLid = _baseNum(sock?.user?.lid || state?.botLid || '');
    if (isLid && botPhone === ownerBase && botLid && base === botLid) return true;

    if (isLid) {
        const cachedPhone = lidToPhoneCache.get(base);
        if (cachedPhone && cachedPhone === ownerBase) return true;

        if (sock?.contacts) {
            for (const [contactJid, contact] of Object.entries(sock.contacts)) {
                if (!contactJid.endsWith('@s.whatsapp.net')) continue;
                if (!contact?.lid) continue;
                if (_baseNum(contact.lid) === base) {
                    learnIdentityMapping(jid, contactJid);
                    if (_baseNum(contactJid) === ownerBase) return true;
                }
            }
        }
    }

    return false;
}

export async function handleIncomingMessages(sock, msg, state) {
    const messages = msg.messages;
    if (!Array.isArray(messages) || messages.length === 0) return;

    for (const m of messages) {
        if (!m?.key?.remoteJid || !m.message) continue;
        const messageId = m.key.id;
        if (isMessageProcessed(messageId)) continue;

        const remoteJid = m.key.remoteJid;
        const fromMe = m.key.fromMe || false;
        const chatType = formatChatType(remoteJid);
        const selfChat = isSelfChat(remoteJid, fromMe, state.botNumber, state.botLid);
        const commandText = extractMessageText(m);
        const prefix = config.prefix;
        const isCommand = prefix.length > 0 && commandText.startsWith(prefix);

        if (m.key.participant && m.key.participantAlt) {
            if (m.key.participant.endsWith('@lid') && m.key.participantAlt.endsWith('@s.whatsapp.net')) {
                learnIdentityMapping(m.key.participant, m.key.participantAlt);
            } else if (m.key.participant.endsWith('@s.whatsapp.net') && m.key.participantAlt.endsWith('@lid')) {
                learnIdentityMapping(m.key.participantAlt, m.key.participant);
            }
        }
        if (m.key.remoteJidAlt) {
            if (remoteJid.endsWith('@lid') && m.key.remoteJidAlt.endsWith('@s.whatsapp.net')) {
                learnIdentityMapping(remoteJid, m.key.remoteJidAlt);
            } else if (remoteJid.endsWith('@s.whatsapp.net') && m.key.remoteJidAlt.endsWith('@lid')) {
                learnIdentityMapping(m.key.remoteJidAlt, remoteJid);
            }
        }

        if (!state.isReady && !selfChat) continue;

        const botPhone = _baseNum(sock?.user?.id || state?.botNumber || '');
        const ownerBase = _baseNum(OWNER_JID);
        const botIsOwnerAccount = !!(botPhone && ownerBase && botPhone === ownerBase);
        const rawSenderJid = m.key.participant || remoteJid;
        const isOwner = selfChat
            || (fromMe && botIsOwnerAccount)
            || isOwnerJid(rawSenderJid, sock, state);

        const senderJid = (selfChat || (fromMe && botIsOwnerAccount)) && OWNER_JID ? OWNER_JID : rawSenderJid;

        const resolvedName = await resolveContactName(sock, senderJid);
        const validResolved = _isValidName(resolvedName) ? resolvedName : null;
        const validPushName = _isValidName(m.pushName) ? m.pushName : null;
        const finalDisplayName = validResolved || validPushName || resolvedName || cleanJid(remoteJid);

        const targetJid = remoteJid;
        const participant = m.key.participant || remoteJid;
        const groupMetadata = chatType === "GROUP" ? await getGroupMetadataCached(sock, remoteJid) : null;
        const isAdmin = chatType === "GROUP"
            ? (groupMetadata?.participants?.some(p => p.id === participant && (p.admin === "admin" || p.admin === "superadmin")) ?? false)
            : false;

        const ctx = {
            sock, id: targetJid, sender: senderJid, chatType: selfChat ? "SELF" : chatType,
            isGroup: chatType === "GROUP", isPrivate: chatType === "PRIVATE" && !selfChat,
            isSelf: selfChat, isOwner, isAdmin, fromMe, pushName: finalDisplayName,
            quoted: m.message?.extendedTextMessage?.contextInfo?.quotedMessage ? m : null,
            mentionedJid: m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [],
            groupMetadata, botLid: state.botLid, msg: m,
            // S8 FIX: default sanitizeText 4096 memotong balasan panjang (menu,
            // laporan). Naikkan ke 65536 — teks WA masih single-message.
            reply: async (replyText, options = {}) => {
                if (!state.isConnected) { logger.warn(`[REPLY SKIP] Bot tidak connected → ${targetJid}`); return null; }
                if (!sock.user) { logger.warn(`[REPLY SKIP] sock.user null → ${targetJid}`); return null; }
                try {
                    const result = await sendWithSessionRecovery(sock, targetJid, { text: sanitizeText(String(replyText), 65536) }, { quoted: fromMe ? undefined : m, ...options });
                    markMessageProcessed(result?.key?.id);
                    storeMessage(result);
                    logOutgoingMessage(targetJid, { text: String(replyText) }, resolvedName || m.pushName);
                    return result;
                } catch (err) {
                    logger.error(`[SEND ERROR] reply → ${targetJid}: ${err.message}`);
                    return null;
                }
            },
            sendText: async textContent => {
                if (!state.isConnected) { logger.warn(`[SENDTEXT SKIP] Bot tidak connected → ${targetJid}`); return null; }
                if (!sock.user) { logger.warn(`[SENDTEXT SKIP] sock.user null → ${targetJid}`); return null; }
                try {
                    const result = await sendWithSessionRecovery(sock, targetJid, { text: String(sanitizeText(textContent, 65536)) });
                    markMessageProcessed(result?.key?.id);
                    storeMessage(result);
                    logOutgoingMessage(targetJid, { text: String(textContent) }, resolvedName || m.pushName);
                    return result;
                } catch (err) {
                    logger.error(`[SEND ERROR] sendText → ${targetJid}: ${err.message}`);
                    return null;
                }
            },
            sendMessage: async (content, options = {}) => {
                if (!state.isConnected) { logger.warn(`[SENDMSG SKIP] Bot tidak connected → ${targetJid}`); return null; }
                if (!sock.user) { logger.warn(`[SENDMSG SKIP] sock.user null → ${targetJid}`); return null; }
                try {
                    const result = await sendWithSessionRecovery(sock, targetJid, content, { quoted: m, ...options });
                    markMessageProcessed(result?.key?.id);
                    storeMessage(result);
                    if (typeof content.text === 'string') logOutgoingMessage(targetJid, { text: content.text }, resolvedName || m.pushName);
                    else if (content.image) logOutgoingMessage(targetJid, { image: true, caption: content.caption, mimetype: content.mimetype, fileLength: content.fileLength }, resolvedName || m.pushName);
                    else if (content.video) logOutgoingMessage(targetJid, { video: true, caption: content.caption, mimetype: content.mimetype, fileLength: content.fileLength }, resolvedName || m.pushName);
                    else if (content.document) logOutgoingMessage(targetJid, { document: true, fileName: content.fileName, mimetype: content.mimetype, fileLength: content.fileLength }, resolvedName || m.pushName);
                    else if (content.audio) logOutgoingMessage(targetJid, { audio: true, ptt: content.ptt, mimetype: content.mimetype, seconds: content.seconds }, resolvedName || m.pushName);
                    else if (content.sticker) logOutgoingMessage(targetJid, { sticker: true }, resolvedName || m.pushName);
                    else logOutgoingMessage(targetJid, { text: "[media]" }, resolvedName || m.pushName);
                    return result;
                } catch (err) {
                    logger.error(`[SEND ERROR] sendMessage → ${targetJid}: ${err.message}`);
                    return null;
                }
            },
            notifyOwner: async message => {
                if (!state.isConnected) return;
                const owner = config.ownerNumber;
                if (!owner) return;
                const ownerJid = owner.includes("@") ? owner : `${owner}@s.whatsapp.net`;
                try {
                    const result = await sendWithSessionRecovery(sock, ownerJid, { text: String(message) });
                    storeMessage(result);
                } catch (err) { logger.warn(`notifyOwner gagal: ${err.message}`); }
            }
        };

        // T1/T2 FIX: filter status/broadcast & backlog DI DEPAN, lalu antilink
        // SEBELUM executeCommand. Versi lama: (a) command `continue` sebelum
        // antilink → `!x https://...` lolos dari penindakan; (b) shouldSkip*
        // di belakang cabang command → command dari backlog setelah offline
        // tetap dieksekusi dan `!cmd` di status text ikut jalan.
        if (shouldSkipMessage(m) || shouldSkipOldMessage(m)) continue;

        if (chatType === "GROUP" && !fromMe) {
            await handleAntilink(sock, m, remoteJid, commandText, ctx);
        }

        if (isCommand) {
            executeCommand(sock, m, ctx).catch(err => {
                // T7 FIX: pino tidak interpolasi argumen ekstra tanpa %s.
                if (!/bad mac|prekey/i.test(err?.message || ""))
                    logger.error(chalk.red(`[Command Error] ${err?.message || err}`));
            });
        }

        if (SHOW_MESSAGE_LOG) {
            const ts = new Date().toLocaleTimeString();
            const senderPhoneJid = `${_baseNum(senderJid)}@s.whatsapp.net`;
            const displayChatType = fromMe ? (selfChat ? "SELF" : "PRIVATE") : chatType;
            logMessage({
                jid: senderPhoneJid, pushName: finalDisplayName || config.botName,
                chatType: displayChatType, chatJid: displayChatType === "GROUP" ? remoteJid : null,
                msgType: getMessageType(m), text: commandText,
                extra: isCommand ? "" : formatExtraDetails(m), ts, isOutgoing: fromMe
            });
        }
    }
}

export function invalidateGroupSettingsCache(groupId) { groupSettingsCache.delete(groupId); }
export function invalidateGroupMetadataCache(groupId) { groupMetadataCache.delete(groupId); }

export function getIdentityBasesForPhone(sock, phoneBase) {
    const bases = new Set();
    if (phoneBase) bases.add(phoneBase);
    const lid = phoneToLidCache.get(phoneBase);
    if (lid) bases.add(lid);
    if (sock?.contacts) {
        for (const [contactJid, contact] of Object.entries(sock.contacts)) {
            if (_baseNum(contactJid) !== phoneBase) continue;
            if (contact?.lid) bases.add(_baseNum(contact.lid));
        }
    }
    return [...bases];
}

export { handleAntilink };