// config.js — Konfigurasi bot + Sistem role (OWNER / USER / NPC)
import dotenv from 'dotenv';
import path from 'path';
import fsSync from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '.env') });

const required = ['DB_ENCRYPTION_KEY', 'REPORT_ENCRYPTION_KEY'];
const missing = required.filter(k => !process.env[k]);
if (missing.length > 0) {
    console.error(`❌ Missing required environment variables: ${missing.join(', ')}`);
    console.error(`   Buat file .env dengan isi minimal:\n   ${missing.map(k => `${k}=your_value`).join('\n   ')}`);
    process.exit(1);
}

const MIN_KEY_LENGTH = 32;
for (const k of ['DB_ENCRYPTION_KEY', 'REPORT_ENCRYPTION_KEY']) {
    const val = (process.env[k] || '').trim();
    if (val.length < MIN_KEY_LENGTH) {
        console.error(`❌ ${k} minimal ${MIN_KEY_LENGTH} karakter (saat ini ${val.length}). Generate dengan: openssl rand -hex 32`);
        process.exit(1);
    }
}

const config = {
    debugMode: process.env.DEBUG_MODE === 'true' || false,
    botNumber: (process.env.BOT_NUMBER || '').trim(),
    botName: (process.env.BOT_NAME || 'ZeoneBot').trim(),
    botImageUrl: (process.env.BOT_IMAGE_URL || '').trim(),
    ownerNumber: (process.env.OWNER_NUMBER || '').trim(),
    publicMode: process.env.PUBLIC_MODE !== 'false',
    prefix: (process.env.CMD_PREFIX || '!').trim(),
    multiprefix: process.env.MULTIPREFIX === 'true' || false,
    maxCircuitFailures: parseInt(process.env.MAX_CIRCUIT_FAILURES) || 5,
    circuitResetMs: parseInt(process.env.CIRCUIT_RESET_MS) || 20000,
    rateLimitMaxRequests: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS) || 5,
    rateLimitWindowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 10000,
    commandTimeout: parseInt(process.env.COMMAND_TIMEOUT) || 100000,
    maxConcurrentCommands: parseInt(process.env.MAX_CONCURRENT_COMMANDS) || 25,
    keepAliveIntervalMs: parseInt(process.env.KEEP_ALIVE_INTERVAL_MS) || 15 * 60 * 1000,
    maxReconnectAttempts: parseInt(process.env.MAX_RECONNECT_ATTEMPTS) || 5,
    showMessageLog: process.env.SHOW_MESSAGE_LOG !== 'false',
    logOutgoing: process.env.LOG_OUTGOING !== 'false',
    dbEncryptionKey: (process.env.DB_ENCRYPTION_KEY || '').trim(),
    reportEncryptionKey: (process.env.REPORT_ENCRYPTION_KEY || '').trim(),
    githubToken: process.env.GITHUB_TOKEN?.trim() || null,
};

export default config;

// ═════════════════════════════════════════════════════════════════════════════
// ROLES SYSTEM — OWNER / USER / NPC + peta kategori command
// ═════════════════════════════════════════════════════════════════════════════

export const CATEGORIES = {
    main: {
        title: 'PUBLIC MENU',
        emoji: '🌐',
        names: ['menu', 'sosmed', 'vn', 'daftar', 'statusbot'],
    },
    group: {
        title: 'ADMIN GROUP',
        emoji: '👥',
        names: ['antilink', 'demote', 'promote', 'groupsettings', 'welcome'],
    },
    user: {
        title: 'USER MENU',
        emoji: '🔐',
        names: ['rejectcall'],
    },
    owner: {
        title: 'OWNER MENU',
        emoji: '👑',
        names: ['getreports'],
    },
};

export const UNCATEGORIZED = { title: 'LAINNYA', emoji: '📦' };

export const ROLE_OWNER = 'owner';
export const ROLE_USER = 'user';
export const ROLE_NPC = 'npc';

export const ROLE_ACCESS = {
    owner: [ROLE_OWNER, 'main', 'group', 'user', 'owner'],
    user: ['main', 'group', 'user'],
    npc: ['main'],
};

// T9 FIX: pakai __dirname (bukan process.cwd()) supaya path konsisten
// dengan .env, reports/, session/, sent-cache.json, dll. Pemanggilan dari
// cwd lain (pm2/systemd/cron) tidak akan membuat DB kosong.
const DB_PATH = process.env.ROLES_DB_PATH || path.join(__dirname, 'database', 'registered.json');

function normalizeJid(jid) {
    return String(jid || '').split('@')[0].split(':')[0];
}

function getOwnerNumbers() {
    const raw = config.ownerNumber;
    if (!raw) return [];
    return [normalizeJid(raw)];
}

let rolesCache = { entries: null, mtimeMs: -1, size: -1, corrupt: false };

function readDb() {
    try {
        const st = fsSync.statSync(DB_PATH);
        if (rolesCache.entries && st.mtimeMs === rolesCache.mtimeMs && st.size === rolesCache.size) {
            return rolesCache.entries;
        }
        const arr = JSON.parse(fsSync.readFileSync(DB_PATH, 'utf8'));
        const entries = Array.isArray(arr) ? arr.filter(e => e && typeof e.jid === 'string') : [];
        rolesCache = { entries, mtimeMs: st.mtimeMs, size: st.size, corrupt: false };
        return entries;
    } catch (err) {
        if (err.code === 'ENOENT') {
            rolesCache = { entries: [], mtimeMs: -1, size: -1, corrupt: false };
            return [];
        }
        if (!rolesCache.corrupt) {
            console.warn(`⚠️ [ROLES] registered.json tidak bisa dibaca (${err.message}) — user sementara dianggap NPC sampai file diperbaiki.`);
        }
        let st = null;
        try { st = fsSync.statSync(DB_PATH); } catch {}
        rolesCache = { entries: [], mtimeMs: st?.mtimeMs ?? -1, size: st?.size ?? -1, corrupt: true };
        return [];
    }
}

function writeDb(entries) {
    readDb();
    if (rolesCache.corrupt) {
        throw new Error('registered.json sedang corrupt — perbaiki file sebelum mendaftarkan user baru.');
    }
    fsSync.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    fsSync.writeFileSync(DB_PATH, JSON.stringify(entries, null, 2) + '\n');
    const st = fsSync.statSync(DB_PATH);
    rolesCache = { entries, mtimeMs: st.mtimeMs, size: st.size, corrupt: false };
}

export function isRegisteredUser(jid) {
    const num = normalizeJid(jid);
    if (!num) return false;
    return readDb().some(e => normalizeJid(e.jid) === num);
}

export function registerUser(jid, name = '') {
    const num = normalizeJid(jid);
    if (!num) throw new Error('JID tidak valid');
    const entries = readDb();
    if (entries.some(e => normalizeJid(e.jid) === num)) return false;
    entries.push({
        jid: num,
        name: String(name || '').slice(0, 40),
        registeredAt: new Date().toISOString()
    });
    writeDb(entries);
    return true;
}

export function unregisterUser(jid) {
    const num = normalizeJid(jid);
    const entries = readDb();
    const next = entries.filter(e => normalizeJid(e.jid) !== num);
    if (next.length === entries.length) return false;
    writeDb(next);
    return true;
}

export function getRole(ctx) {
    if (ctx?.isSelf) return ROLE_OWNER;
    if (ctx?.isOwner) return ROLE_OWNER;
    const num = normalizeJid(ctx?.sender);
    if (num && getOwnerNumbers().includes(num)) return ROLE_OWNER;
    if (ctx?.isRegistered === true) return ROLE_USER;
    if (num && isRegisteredUser(num)) return ROLE_USER;
    return ROLE_NPC;
}

export function canRun(cmd, role) {
    if (role === ROLE_OWNER) return true;
    const override = Array.isArray(cmd?.roles)
        ? cmd.roles.map(r => String(r).toLowerCase())
        : null;
    if (override && override.length) return override.includes(role);
    const allowed = ROLE_ACCESS[role] || [];
    const cat = String(cmd?.category || '').toLowerCase();
    if (cat) return allowed.includes(cat);
    for (const [key, catDef] of Object.entries(CATEGORIES)) {
        if (catDef.names?.includes(String(cmd?.name || '').toLowerCase())) return allowed.includes(key);
    }
    return false;
}