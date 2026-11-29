// config.js — Konfigurasi bot + Sistem role (OWNER / USER / NPC)
// Role system sebelumnya di roles.js, sekarang digabung di sini untuk
// menyederhanakan import graph (config tidak mengimport modul bot lain,
// sehingga aman dipakai sebagai single source of truth).

import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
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
    rateLimitWindow: parseInt(process.env.RATE_LIMIT_WINDOW) || 1000,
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
// (sebelumnya di roles.js; digabung agar config.js jadi sumber tunggal)
//
// Role berlaku di SEMUA jenis chat: private, group, dan self mode.
//   owner : nomor owner di .env (config.ownerNumber) atau self mode
//   user  : user terdaftar — database/registered.json (override via ROLES_DB_PATH)
//   npc   : sisanya — hanya command kategori `main`
//
// Role gate dipasang di executeCommand() zeone.js. Override per-command
// opsional: beri properti `roles: ['owner', 'user']` di file command;
// jika ada, ini menimpa default kategori.
// ═════════════════════════════════════════════════════════════════════════════

// Satu sumber untuk menu (tampilan) & role gate (otorisasi).
//   main  : PUBLIC MENU → siapa saja
//   group : ADMIN GROUP → owner + user (cek admin grup tetap di command)
//   user  : USER MENU   → owner + user
// Command baru cukup didaftarkan di salah satu kategori di bawah, atau beri
// properti `category: 'main' | 'group' | 'user'` di file command-nya.
export const CATEGORIES = {
    main: {
        title: 'PUBLIC MENU',
        emoji: '🌐',
        names: ['menu', 'sosmed', 'vn', 'daftar'],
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
};

// Command yang belum terdaftar di CATEGORIES dan tidak punya `category`
// tetap tampil di menu (box LAINNYA), tapi hanya owner yang bisa menjalankan
// (fail-closed — aman untuk command yang statusnya belum jelas).
export const UNCATEGORIZED = { title: 'LAINNYA', emoji: '📦' };

export const ROLE_OWNER = 'owner';
export const ROLE_USER = 'user';
export const ROLE_NPC = 'npc';

export const ROLE_ACCESS = {
    owner: [ROLE_OWNER, 'main', 'group', 'user'],
    user: ['main', 'group', 'user'],
    npc: ['main'],
};

// Lokasi penyimpanan user terdaftar (bisa dioverride via env ROLES_DB_PATH)
const DB_PATH = process.env.ROLES_DB_PATH || path.join(process.cwd(), 'database', 'registered.json');

// Normalisasi JID → nomor murni ("628xx:12@s.whatsapp.net" → "628xx")
function normalizeJid(jid) {
    return String(jid || '').split('@')[0].split(':')[0];
}

function getOwnerNumbers() {
    const raw = config.ownerNumber;
    const list = Array.isArray(raw) ? raw : [raw];
    return list.filter(Boolean).map(n => normalizeJid(n));
}

function readDb() {
    try {
        const arr = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
        return Array.isArray(arr) ? arr.filter(e => e && typeof e.jid === 'string') : [];
    } catch (err) {
        // File belum ada = belum ada yang daftar; file rusak TIDAK boleh
        // ditelan diam-diam (biar ketahuan, bukan semua user jadi npc).
        if (err.code !== 'ENOENT') throw err;
        return [];
    }
}

function writeDb(entries) {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    fs.writeFileSync(DB_PATH, JSON.stringify(entries, null, 2) + '\n');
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

// Deteksi role — sinkron, aman dipanggil di dispatcher untuk tiap pesan.
export function getRole(ctx) {
    if (ctx?.isSelf) return ROLE_OWNER;
    if (ctx?.isOwner) return ROLE_OWNER;
    const num = normalizeJid(ctx?.sender);
    if (num && getOwnerNumbers().includes(num)) return ROLE_OWNER;
    if (ctx?.isRegistered === true) return ROLE_USER;
    if (num && isRegisteredUser(num)) return ROLE_USER;
    return ROLE_NPC;
}

// Apakah `role` boleh menjalankan `cmd`?
export function canRun(cmd, role) {
    if (role === ROLE_OWNER) return true;
    const override = Array.isArray(cmd?.roles)
        ? cmd.roles.map(r => String(r).toLowerCase())
        : null;
    if (override && override.length) return override.includes(role);
    const allowed = ROLE_ACCESS[role] || [];
    // 1) Kategori eksplisit di file command
    const cat = String(cmd?.category || '').toLowerCase();
    if (cat) return allowed.includes(cat);
    // 2) Fallback: nama command terdaftar di CATEGORIES
    for (const [key, catDef] of Object.entries(CATEGORIES)) {
        if (catDef.names?.includes(cmd?.name)) return allowed.includes(key);
    }
    // 3) Tidak terdaftar di mana pun → hanya owner (fail-closed)
    return false;
}