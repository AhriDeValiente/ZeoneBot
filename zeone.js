// zeone.js – Command Handler + Core Shared (hasil merge)
import fs from "fs";
import path from "path";
import crypto from "crypto";
import chalk from "chalk";
import chokidar from "chokidar";
import pino from "pino";
import config, { getRole, canRun, ROLE_OWNER } from "./config.js";
import { pathToFileURL, fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const COMMANDS_DIR = path.join(__dirname, "commands");

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 0: SHARED CRYPTO + STATE
// ═════════════════════════════════════════════════════════════════════════════

export const PBKDF2_ITERATIONS = 100000;
export const KEY_LENGTH = 32;
export const SALT_LENGTH = 64;
export const IV_LENGTH = 16;
export const AUTH_TAG_LENGTH = 16;

export function deriveKeyPbkdf2(password, salt) {
    return crypto.pbkdf2Sync(String(password), salt, PBKDF2_ITERATIONS, KEY_LENGTH, 'sha512');
}

export function encryptPbkdf2(text, keyStr) {
    const iv = crypto.randomBytes(IV_LENGTH);
    const salt = crypto.randomBytes(SALT_LENGTH);
    const cipher = crypto.createCipheriv('aes-256-gcm', deriveKeyPbkdf2(keyStr, salt), iv);
    const data = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
    return Buffer.concat([salt, iv, cipher.getAuthTag(), data]).toString('base64');
}

export function decryptPbkdf2(encryptedData, keyStr) {
    const buffer = Buffer.from(String(encryptedData), 'base64');
    const salt = buffer.subarray(0, SALT_LENGTH);
    const iv = buffer.subarray(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
    const authTag = buffer.subarray(SALT_LENGTH + IV_LENGTH, SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH);
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKeyPbkdf2(keyStr, salt), iv, { authTagLength: AUTH_TAG_LENGTH });
    decipher.setAuthTag(authTag);
    return Buffer.concat([
        decipher.update(buffer.subarray(SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH)),
        decipher.final()
    ]).toString('utf8');
}

// T4 FIX: pakai function biasa (bukan arrow) supaya `this` = holder object.
// Buffer.prototype.toJSON dipanggil SEBELUM replacer, jadi `v` sudah jadi
// {type:"Buffer",data:[...]} — yang asli harus dibaca dari `this[k]`.
export function BIN_REPLACER(k, v) {
    const raw = this?.[k];
    return raw instanceof Uint8Array ? { __bin: Buffer.from(raw).toString('base64') } : v;
}

// Kompatibel dengan file lama yang sudah terlanjur tersimpan sebagai
// {type:"Buffer",data:[...]} — bisa dipulihkan saat dibaca ulang.
export function BIN_REVIVER(_k, v) {
    if (v && typeof v === 'object') {
        const keys = Object.keys(v);
        if (typeof v.__bin === 'string' && keys.length === 1) return Buffer.from(v.__bin, 'base64');
        if (v.type === 'Buffer' && Array.isArray(v.data) && keys.length === 2) return Buffer.from(v.data);
    }
    return v;
}

export const botState = {
    sock: null,
    saveCreds: null,
    get cmdList() { return cmdList; },
    set cmdList(val) { setCmdList(val); },
    skipOldMessages: false,
    safeSyncReady: false,
    botNumber: config.botNumber || '',
    botLid: '',
    isConnected: false,
    isReady: false,
    startTime: Date.now(),
};

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 1: UTILITIES
// ═════════════════════════════════════════════════════════════════════════════

export function formatFileSize(bytes) {
    if (!bytes || bytes <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / Math.pow(1024, i)).toFixed(2)} ${units[i]}`;
}

export function formatDuration(seconds) {
    if (!seconds || seconds < 0) return "00:00";
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function formatChatType(jid) {
    if (!jid) return "UNKNOWN";
    if (jid.endsWith('@g.us')) return "GROUP";
    if (jid.endsWith('@broadcast')) return "BROADCAST";
    if (jid.endsWith('@newsletter')) return "CHANNEL";
    if (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) return "PRIVATE";
    return "OTHER";
}

export function extractMessageText(m) {
    if (!m?.message) return "";
    const msg = m.message;

    const inner =
        msg.ephemeralMessage?.message ||
        msg.documentWithCaptionMessage?.message ||
        msg.viewOnceMessageV2?.message ||
        msg.viewOnceMessageV2Extension?.message ||
        msg.viewOnceMessage?.message ||
        msg;

    const text =
        inner.conversation ||
        inner.extendedTextMessage?.text ||
        inner.imageMessage?.caption ||
        inner.videoMessage?.caption ||
        inner.documentMessage?.caption;

    if (text) return text;

    if (inner.imageMessage) return "🖼️ IMAGE";
    if (inner.videoMessage) return "🎥 VIDEO";
    if (inner.documentMessage) return "📄 DOCUMENT";
    if (inner.audioMessage) return inner.audioMessage.ptt ? "🎤 VOICE NOTE" : "🎵 AUDIO";
    if (inner.stickerMessage) return "🖼️ STICKER";
    if (inner.locationMessage) return "📍 LOCATION";
    if (inner.contactMessage) return "👤 CONTACT";
    if (inner.reactionMessage) return "👍 REACTION";
    return "";
}

// T3 FIX: messageContextInfo & senderKeyDistributionMessage bukan konten
// pesan (Baileys juga mengabaikannya di getContentType). Versi lama ambil
// Object.keys()[0] sehingga kunci metadata bisa "menutupi" tipe asli.
const NON_CONTENT_KEYS = new Set(["messageContextInfo", "senderKeyDistributionMessage"]);

export function getMessageType(m) {
    if (!m?.message) return "unknown";
    return Object.keys(m.message).find(k => !NON_CONTENT_KEYS.has(k)) || "unknown";
}

export function isSelfChat(remoteJid, fromMe, botNumber, botLid) {
    if (!fromMe) return false;
    const remoteNumber = remoteJid.split('@')[0].split(':')[0];
    if (remoteNumber === (botNumber?.split(':')[0] || '')) return true;
    if (remoteJid.endsWith('@lid') && botLid) {
        const remoteLidNum = remoteJid.split('@')[0].split(':')[0];
        const botLidNum = botLid.split(':')[0];
        return remoteLidNum === botLidNum;
    }
    return false;
}

export function cleanJid(jid) {
    return jid?.split('@')[0] || '';
}

export function debounce(func, wait) {
    let timeout;
    return (...args) => {
        clearTimeout(timeout);
        timeout = setTimeout(() => func(...args), wait);
    };
}

export function sanitizeText(text, maxLength = 4096) {
    if (!text || typeof text !== 'string') return '';
    return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim().substring(0, maxLength);
}

export function redactPhone(text) {
    if (!text) return '';
    return String(text).replace(/(\d{4})\d{4,}(\d{4})/g, '$1****$2');
}

export function isValidWhatsAppNumber(number) {
    if (!number) return false;
    const clean = number.replace(/\D/g, '');
    return clean.length >= 10 && clean.length <= 15;
}

export function toMillis(messageTimestamp) {
    if (!messageTimestamp) return 0;
    if (typeof messageTimestamp === 'number') return messageTimestamp * 1000;
    if (typeof messageTimestamp === 'string') return (parseInt(messageTimestamp, 10) || 0) * 1000;
    if (typeof messageTimestamp.toNumber === 'function') return messageTimestamp.toNumber() * 1000;
    const n = Number(messageTimestamp);
    return Number.isFinite(n) ? n * 1000 : 0;
}

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 2: LOGGER
// ═════════════════════════════════════════════════════════════════════════════

const NOISE_PATTERNS = [
    /prekey bundle/i, /closing open session/i, /bad mac/i, /failed to decrypt/i,
    /cannot decrypt/i, /decrypt error/i, /<buffer/i, /hmac/i, /ephemeralkeypair/i,
    /lastremoteephemeralkey/i, /socket received/i, /opening connection/i, /connected to/i,
    /handshake complete/i, /authenticated successfully/i, /closing session/i, /registrationid/i,
    /currentratchet/i, /indexinfo/i, /basekey/i, /chainkey/i, /messagekeys/i, /_chains/i,
    /privkey/i, /pubkey/i, /remoteidentitykey/i, /rootkey/i, /ratchet/i, /libsignal/i,
    /SessionCipher/i, /at Object\.verifyMAC/i, /at SessionCipher\./i, /at _asyncQueueExecutor/i,
    /Failed to decrypt message/i, /Session error:/i, /Closing open session/i, /^[0-9a-f ]{10,}$/i,
    /SessionEntry/, /_chains/, /registrationId/, /currentRatchet/, /ephemeralKeyPair/,
    /lastRemoteEphemeralKey/, /previousCounter/, /rootKey/, /indexInfo/, /baseKeyType/,
    /closed: -1/, /used: \d+/, /created: \d+/, /remoteIdentityKey/,
    /Closing session:/,
    /pubKey: <Buffer /, /privKey: <Buffer /,
    /WebSocket closed/, /reconnecting in/, /Connection lost/, /socket error/,
    /Baileys version/, /starting web/, /using websocket/,
];

const isNoise = (msg = '') => NOISE_PATTERNS.some(p => p.test(String(msg)));

export const logger = pino({
    level: process.env.LOG_LEVEL || 'info',
    hooks: {
        logMethod(inputArgs, method) {
            const msg = String(inputArgs[0] || '');
            if (isNoise(msg)) return;
            method.apply(this, inputArgs);
        }
    },
    redact: {
        paths: ['phoneNumber', 'ownerNumber', 'botNumber', 'jid', 'userId'],
        censor: (value) => {
            if (typeof value === 'string') return redactPhone(value);
            return '[REDACTED]';
        }
    },
    transport: {
        target: 'pino-pretty',
        options: {
            colorize: false,
            translateTime: 'SYS:yyyy-mm-dd HH:MM:ss.l',
            ignore: 'pid,hostname',
        },
    },
});

// ═════════════════════════════════════════════════════════════════════════════
// SECTION 3: COMMAND HANDLER
// ═════════════════════════════════════════════════════════════════════════════

export let cmdList = new Map();
export function setCmdList(newMap) { cmdList = newMap; }

const userRequestTimestamps = new Map();
let _rateLimitCalls = 0;
function checkSlidingWindow(userId, maxRequests = 5, windowMs = 10000) {
    const now = Date.now();
    if (++_rateLimitCalls % 200 === 0) {
        for (const [uid, ts] of userRequestTimestamps) {
            const newest = ts[ts.length - 1];
            if (!newest || now - newest >= windowMs) userRequestTimestamps.delete(uid);
        }
    }
    let timestamps = userRequestTimestamps.get(userId) || [];
    timestamps = timestamps.filter(t => now - t < windowMs);
    if (timestamps.length >= maxRequests) {
        return { allowed: false, retryAfter: timestamps[0] + windowMs - now };
    }
    timestamps.push(now);
    userRequestTimestamps.set(userId, timestamps);
    return { allowed: true };
}

const PRIORITY = { HIGH: 0, MEDIUM: 1, LOW: 2 };
let commandQueue = [];
let concurrentCommands = 0;
const MAX_CONCURRENT = config.maxConcurrentCommands || 25;
const COMMAND_TIMEOUT = config.commandTimeout || 100000;

function runCommandWithTimeout(fn, ctx, args, commandName, userId) {
    return new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
            reject(new Error(`Command "${commandName}" timeout setelah ${COMMAND_TIMEOUT / 1000}s`));
        }, COMMAND_TIMEOUT);
        Promise.resolve()
            .then(() => fn(ctx, args))
            .then(() => { clearTimeout(timeoutId); resolve(); })
            .catch(err => { clearTimeout(timeoutId); reject(err); });
    });
}

function enqueueCommand(resolve, reject, userId, commandName, fn, ctx, args, priority = PRIORITY.MEDIUM) {
    commandQueue.push({ resolve, reject, userId, commandName, fn, ctx, args, priority, timestamp: Date.now() });
    commandQueue.sort((a, b) => a.priority - b.priority || a.timestamp - b.timestamp);
    processCommandQueue();
}

async function processCommandQueue() {
    if (concurrentCommands >= MAX_CONCURRENT || commandQueue.length === 0) return;
    const item = commandQueue.shift();
    if (!item) return;
    const { resolve, reject, userId, commandName, fn, ctx, args } = item;
    concurrentCommands++;
    try {
        await runCommandWithTimeout(fn, ctx, args, commandName, userId);
        resolve();
    } catch (err) {
        reject(err);
    } finally {
        concurrentCommands--;
        setImmediate(processCommandQueue);
    }
}

const metrics = { commandsExecuted: 0, commandsFailed: 0, totalLatency: 0, startTime: Date.now() };
export function getMetrics() {
    const uptime = Math.round((Date.now() - metrics.startTime) / 1000);
    const avgLatency = metrics.commandsExecuted ? (metrics.totalLatency / metrics.commandsExecuted).toFixed(0) : 0;
    return {
        ...metrics,
        avgLatency: Number(avgLatency),
        uptime,
        queueLength: commandQueue.length,
        concurrentCommands,
        maxConcurrent: MAX_CONCURRENT
    };
}

export async function loadCommands(options = {}) {
    const { silent = false } = options;
    const commands = new Map();
    const logs = [];
    const loadedFiles = new Set();
    const failedFiles = new Set();
    const log = (level, msg) => {
        if (silent) logs.push(msg);
        else if (level === "warn") logger.warn(msg);
        else if (level === "error") logger.error(msg);
        else logger.info(msg);
    };
    try {
        await fs.promises.mkdir(COMMANDS_DIR, { recursive: true });
        const files = await fs.promises.readdir(COMMANDS_DIR);
        const jsFiles = files.filter(f => f.endsWith(".js"));
        for (const file of jsFiles) {
            try {
                const fullPath = path.join(COMMANDS_DIR, file);
                const moduleUrl = pathToFileURL(fullPath).href;
                const cacheBust = `${moduleUrl}?t=${Date.now()}`;
                const cmdModule = await import(cacheBust);
                let command = cmdModule.default;

                if (typeof command === "function") {
                    const baseName = path.basename(file, ".js");
                    command = { name: baseName, alias: [], description: "", run: command };
                }
                if (!command || typeof command !== "object") {
                    log("warn", `⚠️ ${file} export default bukan objek atau fungsi, skipping`);
                    failedFiles.add(file);
                    continue;
                }
                if (typeof command.run !== "function") {
                    log("warn", `⚠️ ${file} tidak memiliki properti "run" yang berupa fungsi, skipping`);
                    failedFiles.add(file);
                    continue;
                }
                const rawName = (command.name && typeof command.name === 'string') ? command.name : path.basename(file, ".js");
                const cmdName = rawName.toLowerCase();
                if (!cmdName) {
                    log("warn", `⚠️ ${file} tidak memiliki nama, skipping`);
                    failedFiles.add(file);
                    continue;
                }
                if (commands.has(cmdName)) {
                    log("warn", `⚠️ Nama command "${cmdName}" duplikat dari file ${file}, dilewati (yang lebih dulu dimuat menang)`);
                    failedFiles.add(file);
                    continue;
                }
                commands.set(cmdName, command);
                if (Array.isArray(command.alias)) {
                    for (const rawAlias of command.alias) {
                        const alias = String(rawAlias).toLowerCase();
                        if (alias === cmdName) continue;
                        if (commands.has(alias)) {
                            log("warn", `⚠️ Alias "${alias}" sudah digunakan, lewati`);
                            continue;
                        }
                        commands.set(alias, command);
                    }
                }
                log("info", chalk.green(`✓ Loaded: ${cmdName}`));
                loadedFiles.add(file);
            } catch (err) {
                log("error", chalk.red(`❌ Error loading ${file}: ${err?.message || err}`));
                failedFiles.add(file);
            }
        }
        const uniqueCount = getUniqueCommandCount(commands);
        log("info", chalk.green(`✅ Commands dimuat: ${uniqueCount} file`));
    } catch (err) {
        log("error", chalk.red("❌ Gagal membaca direktori commands: ") + err);
    }
    return { commands, logs, loadedFiles, failedFiles };
}

export function watchCommands(onReload) {
    // Hot-reload memakai import() dengan cache-busting `?t=<timestamp>` yang
    // meninggalkan instance module lama di V8 ESM cache PERMANEN. Default
    // nonaktif di production; aktifkan dengan ENABLE_HOT_RELOAD=true bila perlu.
    if (process.env.NODE_ENV === 'production' && process.env.ENABLE_HOT_RELOAD !== 'true') {
        logger.info('🔒 Hot-reload dinonaktifkan di NODE_ENV=production (set ENABLE_HOT_RELOAD=true untuk mengaktifkan).');
        return;
    }
    const watcher = chokidar.watch(COMMANDS_DIR, {
        ignoreInitial: true,
        awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 }
    });
    const reload = debounce(async (filePath) => {
        logger.info(chalk.blue(`🔍 Detected change: ${path.basename(filePath)}, reloading...`));
        try {
            const { commands } = await loadCommands({ silent: true });
            setCmdList(commands);
            onReload(commands);
        } catch (err) {
            // T7 FIX: pino tidak interpolasi argumen ekstra tanpa %s — pakai template literal.
            logger.error(chalk.red(`❌ Hot-reload gagal: ${err?.message || err}`));
        }
    }, 500);
    watcher.on("add", reload);
    watcher.on("change", reload);
    watcher.on("unlink", reload);
    watcher.on("error", err => logger.error(chalk.red(`❌ File watcher error: ${err?.message || err}`)));
}

export async function sendErrorToOwner(sock, ownerJid, report) {
    if (!sock || !ownerJid || !report) return;
    try {
        const text = `🚨 *ERROR REPORT*\n\n📅 *Waktu:* ${report.timestamp}\n👤 *User:* ${report.userId}\n💬 *Chat Type:* ${report.chatType}${report.fromChat ? `\n📍 *Dari Chat:* ${report.fromChat}` : ''}\n📝 *Command:* ${report.command}\n🔧 *Error Type:* ${report.errorType}\n📄 *Message:* ${report.message}\n\n📚 *Stack:*\n\`\`\`\n${report.stack?.substring(0, 1500) || "No stack"}\n\`\`\``;
        await sock.sendMessage(ownerJid, { text });
        logger.info(chalk.blue("📤 Error report sent to owner"));
    } catch (err) {
        // T7 FIX: pino template literal.
        logger.error(chalk.red(`❌ Gagal mengirim error ke owner: ${err.message}`));
    }
}

export async function executeCommand(sock, m, ctx) {
    const text = extractMessageText(m);
    const prefix = config.prefix;
    if (!text.startsWith(prefix)) return;

    const rawArgs = text.slice(prefix.length).trim().split(/\s+/);
    const cmdName = rawArgs.shift()?.toLowerCase();
    if (!cmdName || !cmdList.has(cmdName)) {
        logger.info(chalk.yellow(`⚠️ Command "${cmdName}" tidak ditemukan di cmdList`));
        return;
    }
    const args = rawArgs.map(a => sanitizeText(a, 512));
    const userId = ctx.isGroup ? ctx.sender : ctx.id;
    logger.info(chalk.cyan(`[COMMAND] ${prefix}${cmdName} | ${ctx.chatType} | ${cleanJid(userId)}`));
    const command = cmdList.get(cmdName);
    if (!command) {
        logger.error(chalk.red(`❌ Command "${cmdName}" ada di Map tapi nilainya undefined/null`));
        return;
    }

    const role = getRole(ctx);

    // T6 FIX: rate limit SEBELUM cek role. Versi lama membalas penolakan role
    // lebih dulu, jadi NPC bisa spam !getreports dan bot balas tiap kali
    // (risiko nomor bot dibanned WA).
    if (role !== ROLE_OWNER) {
        const rateLimit = checkSlidingWindow(userId, config.rateLimitMaxRequests, config.rateLimitWindowMs);
        if (!rateLimit.allowed) {
            logger.warn(chalk.yellow(`⚠️ Rate limit: ${cmdName} for ${cleanJid(userId)}`));
            try { await ctx.reply(`⏳ Terlalu cepat. Coba lagi dalam ${Math.ceil(rateLimit.retryAfter / 1000)} detik.`); } catch {}
            return;
        }
    }

    if (!canRun(command, role)) {
        logger.warn(chalk.yellow(`⛔ Role "${role}" ditolak: ${prefix}${cmdName} (${cleanJid(userId)})`));
        const hint = role === 'npc' ? `\n💡 Ketik ${prefix}daftar untuk mendaftar sebagai user.` : '';
        try { await ctx.reply(`🚫 Command *${prefix}${cmdName}* tidak tersedia untuk role *${role}*.${hint}`); } catch {}
        return;
    }

    const start = Date.now();

    if (concurrentCommands >= MAX_CONCURRENT) {
        return new Promise((resolve, reject) => {
            let priority = PRIORITY.LOW;
            if (ctx.isSelf || ctx.isOwner || cleanJid(userId) === cleanJid(config.ownerNumber || '')) priority = PRIORITY.HIGH;
            else if (ctx.isGroup && ctx.isAdmin) priority = PRIORITY.MEDIUM;
            enqueueCommand(resolve, reject, userId, cmdName, command.run, ctx, args, priority);
        }).then(() => {
            const latency = Date.now() - start;
            metrics.commandsExecuted++;
            metrics.totalLatency += latency;
            import("./message.js")
                .then(({ reportCommand }) => reportCommand({
                    command: cmdName,
                    userId: cleanJid(userId),
                    chatType: ctx.chatType,
                    latency
                }).catch(() => {}))
                .catch(() => {});
        }).catch(err => handleCommandError(sock, ctx, cmdName, args, err, userId));
    }

    concurrentCommands++;
    try {
        await runCommandWithTimeout(command.run, ctx, args, cmdName, userId);
        const latency = Date.now() - start;
        metrics.commandsExecuted++;
        metrics.totalLatency += latency;
        import("./message.js")
            .then(({ reportCommand }) => reportCommand({
                command: cmdName,
                userId: cleanJid(userId),
                chatType: ctx.chatType,
                latency
            }).catch(() => {}))
            .catch(() => {});
    } catch (err) {
        await handleCommandError(sock, ctx, cmdName, args, err, userId);
    } finally {
        concurrentCommands--;
        if (commandQueue.length > 0) setImmediate(processCommandQueue);
    }
}

// S5 FIX: throttle notifikasi owner. Error berulang (command rusak, atau
// sengaja dipicu user) jangan sampai membanjiri DM owner tiap detik.
const ownerNotifyThrottle = new Map();
function shouldNotifyOwner(key, windowMs = 5 * 60 * 1000) {
    const now = Date.now();
    const last = ownerNotifyThrottle.get(key);
    if (last && now - last < windowMs) return false;
    ownerNotifyThrottle.set(key, now);
    if (ownerNotifyThrottle.size > 500) {
        for (const [k, ts] of ownerNotifyThrottle) {
            if (now - ts > windowMs) ownerNotifyThrottle.delete(k);
        }
    }
    return true;
}

async function handleCommandError(sock, ctx, cmdName, args, err, userId) {
    metrics.commandsFailed++;
    // R6 FIX: err bisa null/undefined — versi lama langsung TypeError.
    const safeErr = err ?? new Error('Unknown error');
    const msgErr = String(safeErr.message || "");
    if (/bad mac|prekey/i.test(msgErr)) return;
    const isTimeout = /timeout setelah \d+s/.test(msgErr);
    const report = {
        timestamp: new Date().toISOString(),
        userId: cleanJid(userId),
        chatType: ctx.chatType,
        fromChat: ctx.id,
        command: cmdName,
        args: args.join(" ").substring(0, 200),
        errorType: safeErr.name || "Error",
        message: isTimeout ? `${safeErr.message} (timeout ${COMMAND_TIMEOUT / 1000} detik)` : safeErr.message,
        stack: safeErr.stack
    };
    // T7 FIX: pino tidak interpolasi argumen ekstra tanpa %s — pakai template.
    logger.error(chalk.red(`⚠️ Command Error [${cmdName}]: ${safeErr.stack || safeErr.message}`));
    import("./message.js")
        .then(({ reportError }) => reportError(report).catch(() => {}))
        .catch(() => {});

    if (!config.ownerNumber) return;
    const throttleKey = `${cmdName}|${safeErr.name || 'Error'}`;
    if (!shouldNotifyOwner(throttleKey)) return;
    const ownerJid = config.ownerNumber.includes("@") ? config.ownerNumber : `${config.ownerNumber}@s.whatsapp.net`;
    await sendErrorToOwner(sock, ownerJid, report);
}

export function getUniqueCommandCount(map) {
    const unique = new Set();
    for (const cmd of map.values()) unique.add(cmd);
    return unique.size;
}

export { checkSlidingWindow, runCommandWithTimeout };