// start.js – Connection Handler / Entry Point ZeoneBot
import {
    makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore,
    Browsers
} from "@whiskeysockets/baileys";
import {
    loadCommands,
    watchCommands,
    getUniqueCommandCount,
    logger,
    cleanJid,
    formatFileSize,
    isValidWhatsAppNumber,
    botState,
    BIN_REPLACER,
    BIN_REVIVER
} from "./zeone.js";
import {
    handleIncomingMessages,
    installGlobalErrorHandlers,
    reportSystem,
    storeMessage,
    loadStoredMessage
} from "./message.js";
import pino from "pino";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import os from "os";
import readline from "readline";
import figlet from "figlet";
import { fileURLToPath } from "url";
import config from './config.js';
import { getGlobalSettings } from './database.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

installGlobalErrorHandlers();

// T9 FIX: path konsisten dengan file lain — pakai __dirname, bukan cwd.
const SESSION_PATH = path.join(__dirname, "session");
const PAIRING_RETRY_DELAY = 3000;
const RECONNECT_BASE = 2000, RECONNECT_MAX = 60000;
const VERSION_TIMEOUT_MS = 15000;
const baileysLogger = pino({ level: 'silent' });

const FALLBACK_WA_VERSION = [2, 3000, 1044015310];

const SENT_CACHE_FILE = path.join(__dirname, 'sent-cache.json');
const SENT_CACHE_TTL = 24 * 60 * 60 * 1000;
const SENT_CACHE_MAX = 500;
const SENT_CACHE_FLUSH_MS = 3000;
const sentCache = new Map();

const CACHE_REPLACER = BIN_REPLACER;
const CACHE_REVIVER = BIN_REVIVER;

const CACHE_IV_LENGTH = 12;
const CACHE_TAG_LENGTH = 16;
let _cacheKeyBuf = null;
let _cacheKeySrc = null;

function deriveCacheKey(keyStr) {
    if (_cacheKeySrc !== keyStr) {
        _cacheKeyBuf = crypto.createHash('sha256').update(String(keyStr)).digest();
        _cacheKeySrc = keyStr;
    }
    return _cacheKeyBuf;
}
function encryptCache(text, keyStr) {
    const iv = crypto.randomBytes(CACHE_IV_LENGTH);
    const cipher = crypto.createCipheriv('aes-256-gcm', deriveCacheKey(keyStr), iv);
    const data = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}
function decryptCache(encryptedData, keyStr) {
    const raw = Buffer.from(String(encryptedData), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveCacheKey(keyStr), raw.subarray(0, CACHE_IV_LENGTH), { authTagLength: CACHE_TAG_LENGTH });
    decipher.setAuthTag(raw.subarray(CACHE_IV_LENGTH, CACHE_IV_LENGTH + CACHE_TAG_LENGTH));
    return Buffer.concat([
        decipher.update(raw.subarray(CACHE_IV_LENGTH + CACHE_TAG_LENGTH)),
        decipher.final()
    ]).toString('utf8');
}
function encryptSentCache(json) { return encryptCache(json, config.dbEncryptionKey); }
function decryptSentCache(b64) { return decryptCache(b64, config.dbEncryptionKey); }

function serializeSentCache() {
    const now = Date.now();
    const entries = [];
    for (const [id, entry] of sentCache) {
        if (now - entry.ts > SENT_CACHE_TTL) { sentCache.delete(id); continue; }
        entries.push({ id, message: entry.message, ts: entry.ts });
    }
    return JSON.stringify(entries, CACHE_REPLACER);
}

let sentCacheFlushTimer = null;
function scheduleSentCacheFlush() {
    if (sentCacheFlushTimer) return;
    sentCacheFlushTimer = setTimeout(async () => {
        sentCacheFlushTimer = null;
        try {
            await fs.promises.writeFile(SENT_CACHE_FILE, encryptSentCache(serializeSentCache()), 'utf8');
        } catch (e) { logger.warn(`[SENT-CACHE] Gagal simpan: ${e.message}`); }
    }, SENT_CACHE_FLUSH_MS);
    sentCacheFlushTimer.unref?.();
}

process.on('exit', () => {
    try { fs.writeFileSync(SENT_CACHE_FILE, encryptSentCache(serializeSentCache()), 'utf8'); } catch {}
});

async function loadSentCache() {
    try {
        const raw = await fs.promises.readFile(SENT_CACHE_FILE, 'utf8');
        const entries = JSON.parse(decryptSentCache(raw), CACHE_REVIVER);
        if (!Array.isArray(entries)) return 0;
        const now = Date.now();
        for (const e of entries) {
            if (!e?.id || !e?.message?.key?.id || !e?.message?.message) continue;
            if (now - e.ts > SENT_CACHE_TTL) continue;
            sentCache.set(e.id, { message: e.message, ts: e.ts });
        }
        return sentCache.size;
    } catch (err) {
        if (err.code !== 'ENOENT') logger.warn(`[SENT-CACHE] Gagal muat: ${err.message}`);
        return 0;
    }
}

export function recordSentMessage(sent) {
    if (!sent?.key?.id || !sent.message) return;
    sentCache.set(sent.key.id, { message: sent, ts: Date.now() });
    if (sentCache.size > SENT_CACHE_MAX) {
        const oldest = sentCache.keys().next().value;
        sentCache.delete(oldest);
    }
    scheduleSentCacheFlush();
}

export function getSentMessage(messageId) {
    const entry = sentCache.get(messageId);
    if (!entry) return undefined;
    if (Date.now() - entry.ts > SENT_CACHE_TTL) { sentCache.delete(messageId); return undefined; }
    return entry.message.message;
}

export async function sentCacheWarmup() {
    const n = await loadSentCache();
    if (n) logger.info(`✅ Sent-cache dipulihkan: ${n} pesan keluar.`);
    return n;
}

const connectionState = {
    restarting: false,
    reconnectAttempts: 0,
    circuitBreaker: "CLOSED",
    circuitFailureCount: 0,
    MAX_CIRCUIT_FAILURES: config.maxCircuitFailures || 5,
    CIRCUIT_RESET_MS: config.circuitResetMs || 20000,
    lastConnectedTime: 0,
    isFirstConnection: true,
    clearTerminalOnReconnect: false, // FLAG: Menandai apakah terminal perlu di-clear pada reconnect berikutnya
    currentVersion: null,
    reconnectTimer: null,
    isPairing: false,
};

let currentSock = null;

function createWASocket(state) {
    const socketConfig = {
        logger: baileysLogger,
        auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, baileysLogger) },
        browser: Browsers.ubuntu('Chrome'),
        printQRInTerminal: false,
        mobile: false,
        markOnlineOnConnect: true,
        syncFullHistory: false,
        getMessage: async key => getSentMessage(key.id) ?? loadStoredMessage(key.remoteJid, key.id)?.message,
        emitOwnEvents: false
    };
    if (connectionState.currentVersion) socketConfig.version = connectionState.currentVersion;
    const sock = makeWASocket(socketConfig);
    const rawSendMessage = sock.sendMessage.bind(sock);
    sock.sendMessage = async (jid, content, opts = {}) => {
        const res = await rawSendMessage(jid, content, opts);
        try { recordSentMessage(res); } catch {}
        return res;
    };
    return sock;
}

async function getLatestVersionSafe() {
    let timer = null;
    try {
        const fetchWithTimeout = (fetchFn) => Promise.race([
            fetchFn(),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`timeout ${VERSION_TIMEOUT_MS}ms`)), VERSION_TIMEOUT_MS);
                timer.unref?.();
            })
        ]);

        let res = await fetchWithTimeout(fetchLatestWaWebVersion);
        if (res.isLatest) return res;

        res = await fetchWithTimeout(fetchLatestBaileysVersion);
        if (res.isLatest) return res;

        logger.warn(`⚠️ Gagal mendapatkan versi WA terbaru — pakai fallback versi aman.`);
        return { version: connectionState.currentVersion || FALLBACK_WA_VERSION };
    } catch (e) {
        logger.warn(`⚠️ Gagal fetch versi WA (${e.message}) — pakai fallback.`);
        return { version: connectionState.currentVersion || FALLBACK_WA_VERSION };
    } finally {
        clearTimeout(timer);
    }
}

function updateCircuitBreaker(success) {
    if (success) { connectionState.circuitBreaker = "CLOSED"; connectionState.circuitFailureCount = 0; return; }
    connectionState.circuitFailureCount++;
    if (connectionState.circuitFailureCount >= connectionState.MAX_CIRCUIT_FAILURES) {
        connectionState.circuitBreaker = "OPEN";
        logger.warn(`⚠️ Circuit Breaker: OPEN (${connectionState.circuitFailureCount} failures)`);
        setTimeout(() => {
            connectionState.circuitBreaker = "CLOSED";
            connectionState.circuitFailureCount = 0;
            logger.info("🔁 Circuit Breaker: RESET ke CLOSED");
            if (!botState.isConnected && !connectionState.isPairing) {
                logger.info("🔌 Mencoba reconnect setelah circuit breaker reset...");
                attemptReconnect();
            }
        }, connectionState.CIRCUIT_RESET_MS);
    }
}

function nextBackoff(attempts) {
    const base = Math.min(RECONNECT_BASE * Math.pow(2, attempts), RECONNECT_MAX);
    const jitter = base * 0.2 * (Math.random() * 2 - 1);
    return Math.floor(base + jitter);
}

async function connectSocket(isReconnect = false) {
    if (connectionState.restarting || (botState.isConnected && isReconnect)) return;
    connectionState.restarting = true;

    if (isReconnect) {
        connectionState.reconnectAttempts++;
        const wait = nextBackoff(connectionState.reconnectAttempts);
        logger.info(`🔁 Reconnect dalam ${Math.round(wait / 1000)}s...`);
        await new Promise(r => setTimeout(r, wait));
    }

    try {
        const { version } = await getLatestVersionSafe();
        if (version) connectionState.currentVersion = version;

        const { state, saveCreds } = await useMultiFileAuthState(SESSION_PATH);

        if (isReconnect && currentSock) {
            try { currentSock.ev?.removeAllListeners?.(); } catch (e) { logger.warn(`[RECONNECT] removeAllListeners: ${e.message}`); }
            try { currentSock.ws?.close?.(); } catch (e) { logger.warn(`[RECONNECT] ws.close: ${e.message}`); }
        }

        const sock = await createWASocket(state);
        currentSock = sock;
        botState.sock = sock;
        botState.saveCreds = saveCreds;
        await attachEventHandlers(sock, saveCreds);

        if (!state.creds?.me) {
            connectionState.isPairing = true;
            await pairingFlow(sock);

            if (currentSock) {
                try { currentSock.ev?.removeAllListeners?.(); } catch {}
                try { currentSock.ws?.close?.(); } catch {}
            }
            connectionState.restarting = false;
            botState.isConnected = false;
            attemptReconnect();
            return;
        }

        connectionState.restarting = false;
        // T8b: updateCircuitBreaker(true) dipindah ke handler "open" — socket
        // yang dibuat belum tentu berhasil connect.
    } catch (e) {
        logger.error(`Koneksi gagal: ${e.message}`);
        connectionState.restarting = false;
        updateCircuitBreaker(false);

        if (connectionState.reconnectAttempts >= config.maxReconnectAttempts) {
            // T8a FIX: exit(1) supaya supervisor (pm2/systemd on-failure) restart.
            logger.warn("Gagal reconnect maksimal. Bot berhenti.");
            process.exit(1);
        } else if (!connectionState.isPairing) {
            attemptReconnect();
        }
    }
}

function attemptReconnect() {
    if (connectionState.isPairing) return;
    connectionState.restarting = false;
    connectSocket(true);
}

function centerText(text, width) {
    const padding = Math.max(0, Math.floor((width - text.length) / 2));
    return ' '.repeat(padding) + text;
}

function printBanner() {
    try {
        const banner = figlet.textSync("ZEONE BOT", { horizontalLayout: "default" });
        const lines = banner.split('\n');
        const maxWidth = lines.reduce((max, l) => Math.max(max, l.length), 0);
        console.log(banner);
        console.log(centerText("Developer by: Ahri De Valiente", maxWidth));
    } catch {
        console.log("=== ZEONE BOT ===");
        console.log("Developer by: Ahri De Valiente");
    }
}

function printSystemPanel(userNumber = "-") {
    const mem = process.memoryUsage();
    const uptime = os.uptime();
    const hours = Math.floor(uptime / 3600);
    const mins = Math.floor((uptime % 3600) / 60);
    const totalCmd = getUniqueCommandCount(botState.cmdList);
    console.log("=============={SYSTEM INFO}=============");
    console.log(`| USER             : ${userNumber}`);
    console.log(`| NODE.JS          : ${process.version}`);
    console.log(`| OS PLATFORM      : ${os.platform()}`);
    console.log(`| STATUS           : CONNECTED`);
    console.log(`| UPTIME           : ${hours}h ${mins}m`);
    console.log(`| RAM USED         : ${formatFileSize(mem.rss)} / ${formatFileSize(os.totalmem())}`);
    console.log(`| COMMAND LOADED   : ${totalCmd} file`);
    try { console.log(`| CPU LOAD         : ${os.loadavg()[0].toFixed(2)}`); } catch { console.log(`| CPU LOAD         : -`); }
    console.log("=========================================");
}

async function pairingFlow(sock) {
    await new Promise(r => setTimeout(r, PAIRING_RETRY_DELAY));

    if (!process.stdin.isTTY) {
        logger.error("❌ Bot belum terautentikasi. Jalankan 'node start.js' secara manual di terminal untuk pairing.");
        process.exit(1);
    }

    return new Promise((resolve, reject) => {
        let rl;
        let isDone = false;

        const finish = (err) => {
            if (isDone) return;
            isDone = true;
            if (rl) rl.close();
            connectionState.isPairing = false;
            if (err) {
                logger.error(`❌ ${err.message}`);
                logger.info("🔄 Silakan jalankan ulang 'node start.js' jika ingin mencoba pairing lagi.");
                process.exit(1);
            } else {
                resolve();
            }
        };

        const onUpdate = (update) => {
            if (update.connection === "open") finish();
            if (update.connection === "close") {
                const statusCode = update.lastDisconnect?.error?.output?.payload?.statusCode;
                if (statusCode === 515) {
                    logger.info("✅ Pairing diterima server. Melakukan restart koneksi untuk menyelesaikan login...");
                    finish();
                    return;
                }
                if (statusCode === 405) {
                    finish(new Error("WhatsApp menolak koneksi (405). Versi WA mungkin tidak valid atau jaringan bermasalah."));
                } else {
                    finish(new Error(`Koneksi terputus saat pairing [${statusCode || 'unknown'}]`));
                }
            }
        };
        sock.ev.on("connection.update", onUpdate);

        rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const askNumber = () => new Promise(resolve => rl.question("📱 Masukkan nomor WhatsApp (format: 628xxx): ", resolve));

        (async () => {
            try {
                let number = '';
                while (true) {
                    number = (await askNumber()).replace(/\D/g, '');
                    if (isValidWhatsAppNumber(number)) { console.log(`✓ Nomor valid: ${number}`); break; }
                    console.log("❌ Format nomor tidak valid, coba lagi.");
                }

                console.log(`\n⏳ Meminta pairing code untuk ${number}...`);
                const code = await sock.requestPairingCode(number);
                console.log(`\n📟 PAIRING CODE: ${code}\n`);
                console.log(`Masukkan kode ini di WhatsApp > Perangkat Tertaut > Tautkan dengan nomor telepon.`);

            } catch (err) {
                finish(new Error(`Gagal request pairing code: ${err.message}`));
            }
        })();
    });
}

async function cleanupOldSessions() {
    try {
        const files = await fs.promises.readdir(SESSION_PATH).catch(() => []);
        for (const file of files) {
            if (file.endsWith('.tmp')) await fs.promises.unlink(path.join(SESSION_PATH, file)).catch(() => {});
        }
    } catch {}
}

const CALL_DEDUP_TTL = 2 * 60 * 1000;
const CALLER_DEDUP_TTL = 10 * 1000;
const handledCalls = new Map();
const handledCallers = new Map();
const baseNum = (jid) => (jid?.split('@')[0] || '').split(':')[0];

let commandsWatcherInstalled = false;
// T5 FIX: loadCommands hanya sekali per proses. Versi lama memanggil tiap
// reconnect dengan `?t=` → ESM cache leak + timer top-level command ter-reset.
let commandsLoaded = false;
let commandLogs = [];

async function attachEventHandlers(sock, saveCreds) {
    sock.ev.on("messages.upsert", async msg => {
        if (sock !== currentSock) return;
        for (const m of msg.messages || []) { storeMessage(m); }
        // T3a FIX: cek `Object.keys(...)[0] === "messageContextInfo"` dihapus —
        // getMessageType() & handleIncomingMessages sudah menangani metadata.
        try {
            await handleIncomingMessages(sock, msg, botState);
        } catch (err) {
            const em = String(err?.message || "").toLowerCase();
            if (!/bad mac|prekey bundle|failed to decrypt|sessionerror|closing open session/i.test(em))
                logger.error(`⚠️ Error menangani pesan: ${err.message}`);
        }
    });

    let keepAliveInterval = null;
    sock.ev.on("connection.update", async update => {
        if (sock !== currentSock) return;

        const { connection, lastDisconnect } = update;
        if (connection === "open") {
            if (connectionState.reconnectTimer) {
                clearTimeout(connectionState.reconnectTimer);
                connectionState.reconnectTimer = null;
            }

            // S7 FIX + TIMEOUT FIX: Clear terminal pada koneksi pertama ATAU jika sebelumnya terputus karena timeout (408/428).
            if (connectionState.isFirstConnection || connectionState.clearTerminalOnReconnect) {
                process.stdout.write('\x1bc');
                await new Promise(r => setTimeout(r, 50));
                connectionState.clearTerminalOnReconnect = false;
            }

            botState.isReady = false;
            try {
                const user = cleanJid(sock.user?.id) || "-";
                const now = Date.now();
                const offlineDuration = now - connectionState.lastConnectedTime;
                connectionState.lastConnectedTime = now;
                if (offlineDuration > 5 * 60 * 1000 && !connectionState.isFirstConnection) {
                    logger.warn(`Bot offline ${Math.round(offlineDuration / 60000)} menit, skip pesan lama.`);
                    botState.skipOldMessages = true;
                    setTimeout(() => { botState.skipOldMessages = false; }, 10000);
                }
                connectionState.isFirstConnection = false;
                botState.botNumber = cleanJid(sock.user?.id);
                botState.botLid = cleanJid(sock.user?.lid || sock.authState?.creds?.me?.lid);
                botState.sock = sock;
                botState.saveCreds = saveCreds;
                printBanner();
                console.log("\n🔄 Memuat commands...\n");

                if (!commandsLoaded) {
                    const { commands, logs } = await loadCommands({ silent: true });
                    botState.cmdList = commands;
                    commandLogs = logs;
                    commandsLoaded = true;
                }

                printSystemPanel(user);
                for (const line of commandLogs) console.log(line);
                if (!commandsWatcherInstalled) {
                    commandsWatcherInstalled = true;
                    watchCommands(newList => {
                        botState.cmdList = newList;
                        logger.info(`♻️ Commands di-reload (${getUniqueCommandCount(newList)} file)`);
                    });
                }
                logger.info(`✅ Terhubung sebagai: ${user}`);
                reportSystem('start', 'Bot started successfully').catch(() => {});
            } catch (err) {
                logger.error(`❌ Error di handler koneksi-open (bot tetap berjalan): ${err?.stack || err}`);
            } finally {
                botState.isConnected = true;
                botState.isReady = true;
                connectionState.restarting = false;
                connectionState.reconnectAttempts = 0;
                // T8b FIX: breaker reset saat BENAR-BENAR open, bukan saat socket dibuat.
                updateCircuitBreaker(true);
                if (keepAliveInterval) clearInterval(keepAliveInterval);
                keepAliveInterval = setInterval(async () => {
                    try { if (sock.user && botState.isConnected) await sock.sendPresenceUpdate('available'); } catch {}
                }, config.keepAliveIntervalMs);
            }
            return;
        }
        if (connection === "close") {
            botState.isConnected = false;
            botState.isReady = false;
            if (keepAliveInterval) { clearInterval(keepAliveInterval); keepAliveInterval = null; }

            const statusCode = lastDisconnect?.error?.output?.payload?.statusCode;
            const reason = statusCode || lastDisconnect?.error?.code || lastDisconnect?.error?.message || "unknown";

            if (connectionState.isPairing) return;

            // TIMEOUT FIX: Aktifkan flag clear terminal jika terputus karena 408 (Request Timeout), 428 (Precondition Required), atau error berbau timeout.
            if (String(reason) === "408" || String(reason) === "428" || String(reason).toLowerCase().includes("timeout")) {
                connectionState.clearTerminalOnReconnect = true;
            }

            logger.warn(`⚠️ Koneksi terputus [${reason}]`);
            if (String(reason) === "401" || String(reason) === "403") {
                logger.error("Kredensial invalid. Hapus folder 'session' dan scan ulang / pairing ulang.");
                process.exit(1);
            }
            // T8c FIX: 440 = connectionReplaced — exit supaya dua instance
            // duplikat (mis. dua pm2 worker) tidak saling ping-pong reconnect.
            if (String(reason) === "440") {
                logger.error("⚠️ Koneksi digantikan instance lain (440). Exit agar tidak bentrok.");
                process.exit(1);
            }
            if (String(reason) === "405") {
                logger.error("⚠️ Status 405: WhatsApp menolak koneksi. Versi WA mungkin tidak valid, IP diblokir sementara, atau jaringan tidak stabil.");
            }
            if (String(reason) === "515") {
                logger.info("🔄 Server meminta restart koneksi (515). Melakukan reconnect...");
            }

            // T8b FIX: close dihitung sebagai kegagalan supaya breaker bisa
            // OPEN. Versi lama hanya menghitung exception di connectSocket.
            updateCircuitBreaker(false);

            if (!connectionState.restarting && connectionState.circuitBreaker !== "OPEN") {
                attemptReconnect();
            }
        }
    });

    sock.ev.on('call', async (calls) => {
        if (sock !== currentSock || !sock.user || !botState.isConnected) return;
        const callArray = Array.isArray(calls) ? calls : [calls];
        const now = Date.now();
        for (const [key, ts] of handledCalls) if (now - ts > CALL_DEDUP_TTL) handledCalls.delete(key);
        for (const [key, ts] of handledCallers) if (now - ts > CALLER_DEDUP_TTL) handledCallers.delete(key);
        for (const call of callArray) {
            try {
                if (call.event && call.event !== "offer") continue;
                if (!call.id || !call.from) continue;
                if (handledCalls.has(call.id)) continue;
                const callerKey = baseNum(call.from);
                if (callerKey && handledCallers.has(callerKey)) continue;
                handledCalls.set(call.id, now);
                if (callerKey) handledCallers.set(callerKey, now);
                const global = await getGlobalSettings();
                if (global.autoRejectCall?.enabled) {
                    const callerJid = call.from;
                    const rejectMsg = global.autoRejectCall?.message || "Maaf, bot tidak menerima panggilan.";
                    await sock.rejectCall(call.id, call.from).catch(() => {});
                    await sock.sendMessage(callerJid, { text: rejectMsg })
                        .then(r => { if (r) storeMessage(r); }).catch(() => {});
                    logger.info(`📞 Panggilan dari ${cleanJid(callerJid)} ditolak otomatis`);
                }
            } catch {}
        }
    });

    sock.ev.on("creds.update", saveCreds);
}

let safeExitInstalled = false;
function setupSafeExit() {
    if (safeExitInstalled) return;
    safeExitInstalled = true;
    const handler = async (signal) => {
        logger.info(`\n📥 Menyimpan kredensial (${signal})...`);
        try { await botState.saveCreds?.(); logger.info("✅ Kredensial tersimpan."); }
        catch (e) { logger.error(`Gagal simpan kredensial: ${e.message}`); }
        process.exit(0);
    };
    process.on("SIGINT", () => handler("SIGINT"));
    process.on("SIGTERM", () => handler("SIGTERM"));
}
setupSafeExit();

let started = false;
export async function start() {
    if (started) return;
    started = true;
    botState.isConnected = false;
    botState.isReady = false;
    try {
        await cleanupOldSessions();
        await sentCacheWarmup();
        await connectSocket(false);
    } catch (err) {
        logger.error(`❌ Fatal error saat start(): ${err?.message || err}`);
        process.exit(1);
    }
}

// S11 FIX: guard `import.meta.url === pathToFileURL(argv[1]).href` gagal pada
// symlink & pm2 wrapper (argv[1] ≠ file nyata). start.js adalah entry point
// (lihat package.json "main"), jadi panggil langsung. Flag `started` mencegah
// double-run bila file ini di-import modul lain.
start();