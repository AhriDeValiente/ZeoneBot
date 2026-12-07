// database.js - JSON + AES-256-GCM + Write Queue + Schema Versioning
import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import config from './config.js';
import { logger, encryptPbkdf2, decryptPbkdf2 } from './zeone.js';

// T9 FIX: path konsisten dengan file lain (__dirname, bukan process.cwd())
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DB_PATH = path.join(__dirname, 'database.json');
const TMP_PATH = path.join(__dirname, 'database.tmp');
const SCHEMA_VERSION = 2;

const ENC_KEY = config.dbEncryptionKey;
if (!ENC_KEY) {
    logger.error('DB_ENCRYPTION_KEY tidak ditemukan. Set di file .env');
    process.exit(1);
}

function encrypt(text) { return encryptPbkdf2(text, ENC_KEY); }
function decrypt(encryptedData) { return decryptPbkdf2(encryptedData, ENC_KEY); }

function migrateSchema(data) {
    const from = data._schemaVersion || 1;
    if (from === SCHEMA_VERSION) return data;
    logger.info(`🔄 Migrasi database dari v${from} ke v${SCHEMA_VERSION}...`);
    if (from < 2) {
        data.global = {
            autoRejectCall: { enabled: false, message: 'Maaf, bot tidak menerima panggilan.' },
            ...(data.global || {})
        };
    }
    data._schemaVersion = SCHEMA_VERSION;
    return data;
}

function makeDefaultCache() {
    return {
        _schemaVersion: SCHEMA_VERSION,
        groups: {},
        global: { autoRejectCall: { enabled: false, message: 'Maaf, bot tidak menerima panggilan.' } },
        users: {}
    };
}

let CACHE = makeDefaultCache();
let writeQueue = Promise.resolve();

// S2 FIX: coalescing write — N update dalam window singkat = 1 write + 1 encrypt.
let writeScheduled = false;

function enqueueWrite(fn) { writeQueue = writeQueue.then(fn, fn); }

async function performWrite() {
    try {
        const encrypted = encrypt(JSON.stringify(CACHE, null, 2));
        await fs.writeFile(TMP_PATH, encrypted, 'utf8');
        await fs.rename(TMP_PATH, DB_PATH);
    } catch (err) {
        logger.error(`❌ Gagal menyimpan database: ${err.message}`);
        try { await fs.unlink(TMP_PATH); } catch {}
    }
}

function scheduleWrite() {
    if (writeScheduled) return;
    writeScheduled = true;
    enqueueWrite(async () => {
        writeScheduled = false;
        await performWrite();
    });
}

async function loadFromFile(filePath) {
    const encrypted = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(decrypt(encrypted));
}

async function quarantine(filePath) {
    try {
        await fs.access(filePath);
        const target = `${filePath}.corrupt-${Date.now()}`;
        await fs.rename(filePath, target);
        logger.warn(`🧪 Dikarantina: ${filePath} → ${target}`);
    } catch {}
}

async function loadCache() {
    const tryLoad = async (filePath, label) => {
        try {
            const parsed = await loadFromFile(filePath);
            return migrateSchema({ ...makeDefaultCache(), ...parsed });
        } catch (err) {
            if (err?.code !== 'ENOENT') {
                logger.warn(`⚠️ Gagal memuat database ${label}: ${err.message}`);
            }
            return null;
        }
    };
    let data = await tryLoad(DB_PATH, 'utama');
    if (!data) {
        data = await tryLoad(TMP_PATH, 'backup');
        if (data) {
            try { await fs.copyFile(TMP_PATH, DB_PATH); logger.info('✅ Database dipulihkan dari backup.'); } catch {}
        }
    }
    if (data) {
        CACHE = data;
        logger.info('✅ Database loaded successfully.');
    } else {
        // R2 FIX: ENOENT pada instalasi baru = normal, jangan di-ERROR atau
        // dikarantina. Hanya file yang ADA tapi gagal dibaca/didekripsi yang
        // dikarantina.
        let existsMain = false, existsTmp = false;
        try { await fs.access(DB_PATH); existsMain = true; } catch {}
        try { await fs.access(TMP_PATH); existsTmp = true; } catch {}
        if (existsMain || existsTmp) {
            logger.error('❌ Tidak ada database valid. File lama DIKARANTINA dan TIDAK ditimpa.');
            await quarantine(DB_PATH);
            await quarantine(TMP_PATH);
        } else {
            logger.info('📂 Database baru — menggunakan default.');
        }
        CACHE = makeDefaultCache();
    }
}

await loadCache();

const DEFAULT_GROUP = () => ({ welcome: { enabled: false, message: '' }, antilink: { enabled: false, action: 'warn' } });

export async function getGroupSettings(groupId) {
    if (!groupId || typeof groupId !== 'string') return DEFAULT_GROUP();
    const cleanId = groupId.split('@')[0];
    return CACHE.groups[cleanId] || DEFAULT_GROUP();
}

// R7 FIX: deep merge sub-object (antilink/welcome) — versi lama
// `{antilink:{enabled:true}}` menghapus `action` karena shallow merge.
export async function updateGroupSettings(groupId, settings) {
    if (!groupId || typeof groupId !== 'string') return;
    const cleanId = groupId.split('@')[0];
    const current = CACHE.groups[cleanId] || DEFAULT_GROUP();
    const merged = { ...current, ...settings };
    if (current.antilink && settings.antilink) {
        merged.antilink = { ...current.antilink, ...settings.antilink };
    }
    if (current.welcome && settings.welcome) {
        merged.welcome = { ...current.welcome, ...settings.welcome };
    }
    CACHE.groups[cleanId] = merged;
    scheduleWrite();
}

export async function getGlobalSettings() { return CACHE.global; }
export async function updateGlobalSettings(settings) {
    CACHE.global = { ...CACHE.global, ...settings };
    scheduleWrite();
}

const DEFAULT_USER = () => ({ name: '', registered: Date.now() });

export async function getUser(userId) {
    if (!userId || typeof userId !== 'string') return DEFAULT_USER();
    const cleanId = userId.split('@')[0];
    return CACHE.users[cleanId] || DEFAULT_USER();
}

export async function updateUser(userId, data) {
    if (!userId || typeof userId !== 'string') return;
    const cleanId = userId.split('@')[0];
    CACHE.users[cleanId] = { ...(CACHE.users[cleanId] || DEFAULT_USER()), ...data };
    scheduleWrite();
}

export const db = {
    async getUsers() { return { ...CACHE.users }; },
    async getGroups() { return { ...CACHE.groups }; },
    async getGlobal() { return CACHE.global; },
    getSchemaVersion() { return CACHE._schemaVersion; }
};

// S2 FIX: listener 'exit' menangkap process.exit() dari start.js (yang
// dipanggil SIGINT/SIGTERM handler). Tulis atomik via TMP + rename — tidak
// ada lagi file setengah-tulis bila proses mati di tengah sync write.
const syncSaveOnExit = () => {
    try {
        fsSync.writeFileSync(TMP_PATH, encrypt(JSON.stringify(CACHE, null, 2)), 'utf8');
        fsSync.renameSync(TMP_PATH, DB_PATH);
    } catch (e) {
        logger.error(`❌ Gagal menyimpan database saat exit: ${e.message}`);
    }
};
process.on('exit', syncSaveOnExit);

export { encrypt, decrypt };