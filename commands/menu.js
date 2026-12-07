// commands/menu.js — URL ONLY (tanpa fetch manual, langsung serahkan ke Baileys)
import { cmdList, getMetrics, getUniqueCommandCount, logger } from '../zeone.js';
import config, { CATEGORIES, UNCATEGORIZED, ROLE_OWNER, getRole } from '../config.js';
import { resolveContactName } from '../message.js';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DISPLAY_TZ = 'Asia/Jakarta';
const TZ_LABEL = 'WIB';

let BOT_VERSION = '3.0.0';
try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version) BOT_VERSION = pkg.version;
} catch {}

const hourFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: DISPLAY_TZ, hour: '2-digit', hourCycle: 'h23' });
const timeFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: DISPLAY_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dateFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: DISPLAY_TZ, day: '2-digit', month: '2-digit', year: 'numeric' });

function getTimeGreeting(date) {
    const parsed = Number.parseInt(hourFormatter.format(date), 10);
    const hour = Number.isNaN(parsed) ? date.getHours() : parsed;
    if (hour < 11) return 'Selamat Pagi';
    if (hour < 15) return 'Selamat Siang';
    if (hour < 18) return 'Selamat Sore';
    return 'Selamat Malam';
}

function formatUptime(seconds) {
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    const parts = [];
    if (d > 0) parts.push(`${d}h`);
    if (h > 0) parts.push(`${h}j`);
    if (m > 0) parts.push(`${m}m`);
    parts.push(`${s}d`);
    return parts.join(' ');
}

const ROLE_META = {
    owner: { label: 'Owner', emoji: '👑' },
    user: { label: 'User', emoji: '👤' },
    npc: { label: 'NPC', emoji: '🎭' },
};

const OWNER_ONLY_NAMES = new Set((CATEGORIES[ROLE_OWNER]?.names || []).map(n => String(n).toLowerCase()));

function isOwnerOnly(cmd, canonicalName) {
    return String(cmd?.category || '').toLowerCase() === ROLE_OWNER
        || OWNER_ONLY_NAMES.has(String(canonicalName || '').toLowerCase());
}

function collectUniqueCommands() {
    const firstKey = new Map();
    for (const [key, cmd] of cmdList) {
        if (!firstKey.has(cmd)) firstKey.set(cmd, key);
    }
    const unique = new Map();
    for (const [cmd, name] of firstKey) unique.set(name, cmd);
    return unique;
}

export default {
    name: 'menu',
    alias: ['help', 'commands', 'bantuan'],
    description: 'Tampilkan daftar perintah dan info bot',
    async run(ctx, args) {
        try {
            const role = getRole(ctx);
            const prefix = config.prefix || '!';
            const unique = collectUniqueCommands();

            if (args.length > 0) {
                const target = args[0].toLowerCase();
                const found = cmdList.get(target) || null;
                let canonical = target;
                if (found) {
                    for (const [name, cmd] of unique) {
                        if (cmd === found) { canonical = name; break; }
                    }
                }
                if (found && !(isOwnerOnly(found, canonical) && role !== ROLE_OWNER)) {
                    let text = `📋 *Detail: ${prefix}${canonical}*\n📚 ${found.description || 'Tidak ada deskripsi'}`;
                    const aliases = (Array.isArray(found.alias) ? found.alias : []).filter(a => String(a).toLowerCase() !== canonical);
                    if (aliases.length) text += `\n🔗 Alias: ${aliases.map(a => prefix + a).join(', ')}`;
                    return ctx.reply(text);
                }
                return ctx.reply(`❌ Perintah "${args[0]}" tidak ditemukan.`);
            }

            const now = new Date();
            const greeting = getTimeGreeting(now);
            const timeStr = timeFormatter.format(now);
            const dateStr = dateFormatter.format(now);
            const metrics = getMetrics();
            const uptimeFormatted = formatUptime(metrics.uptime);
            const uniqueCount = getUniqueCommandCount(cmdList);

            const rawOwner = String(config.ownerNumber || '').trim();
            const ownerDigits = rawOwner.replace(/\D/g, '');
            const ownerJid = rawOwner.includes('@') ? rawOwner : (ownerDigits ? `${ownerDigits}@s.whatsapp.net` : '');
            const isOwner = ctx.isOwner || ctx.isSelf;

            let displayName = await resolveContactName(ctx.sock, ctx.isSelf && ownerJid ? ownerJid : ctx.sender);
            if (!displayName || displayName === 'Unknown' || /^\d+$/.test(displayName)) {
                if (ctx.pushName && ctx.pushName !== 'Unknown' && !/^\d+$/.test(ctx.pushName)) {
                    displayName = ctx.pushName;
                } else {
                    displayName = isOwner ? 'Owner' : 'User';
                }
            }

            const roleMeta = ROLE_META[role] || ROLE_META.npc;
            const greetEmoji =
                greeting.includes('Pagi') ? '🌅' :
                greeting.includes('Siang') ? '☀️' :
                greeting.includes('Sore') ? '🌇' : '🌙';

            let txt = '';
            txt += `${greetEmoji} ${greeting}, *${displayName}*!\n`;
            txt += `Selamat datang di *${config.botName}*\n\n`;

            txt += `╭───「 *INFO BOT* 」\n`;
            txt += `│ Nama    : *${config.botName}*\n`;
            txt += `│ Versi   : *v${BOT_VERSION}*\n`;
            txt += `│ Mode    : *${config.publicMode ? 'PUBLIC' : 'SELF'}*\n`;
            txt += `│ Prefix  : *[ ${prefix} ]*\n`;
            txt += `│ Uptime  : *${uptimeFormatted}*\n`;
            txt += `│ Total Cmd : *${uniqueCount}*\n`;
            txt += `╰──────────\n\n`;

            txt += `╭───「 *INFO USER* 」\n`;
            txt += `│ Nama    : *${displayName}*\n`;
            txt += `│ Role    : *${roleMeta.emoji} ${roleMeta.label}*\n`;
            txt += `│ Waktu   : *${timeStr} ${TZ_LABEL}*\n`;
            txt += `│ Tanggal : *${dateStr}*\n`;
            txt += `╰──────────\n\n`;

            const renderCategory = (emoji, title, names) => {
                if (!names.length) return;
                txt += `╭───「 ${emoji} *${title}* 」\n`;
                txt += `${names.map(n => `│ ${prefix}${n}`).join('\n')}\n`;
                txt += `╰──────────\n\n`;
            };

            const shown = new Set();
            for (const [key, cat] of Object.entries(CATEGORIES)) {
                const names = [];
                for (const raw of cat.names) {
                    const name = String(raw).toLowerCase();
                    if (unique.has(name) && !shown.has(name)) { names.push(name); shown.add(name); }
                }
                const byProp = [];
                for (const [name, cmd] of unique) {
                    if (!shown.has(name) && String(cmd.category || '').toLowerCase() === key) {
                        byProp.push(name); shown.add(name);
                    }
                }
                byProp.sort();
                if (key === ROLE_OWNER && role !== ROLE_OWNER) continue;
                renderCategory(cat.emoji, cat.title, names.concat(byProp));
            }

            renderCategory(UNCATEGORIZED.emoji, UNCATEGORIZED.title, [...unique.keys()].filter(n => !shown.has(n)).sort());

            txt += `© *${config.botName}* | ${now.getFullYear()}\n`;
            txt += `Dev: Ahri De Valiente`;

            const quotedKey = {
                remoteJid: 'status@broadcast', fromMe: false,
                id: crypto.randomUUID(), participant: '0@s.whatsapp.net'
            };
            const quotedMessage = { conversation: `👤 Kontak: 誅 ${config.botName}` };
            const fakeVerifiedQuote = { key: quotedKey, message: quotedMessage };
            const verifiedContextInfo = {
                stanzaId: quotedKey.id, participant: quotedKey.participant,
                quotedMessage, remoteJid: quotedKey.remoteJid
            };
            const sendOptions = { quoted: fakeVerifiedQuote };

            // ─── Kirim: URL → Baileys → (fallback) teks ───
            // Sama persis kayak menu(1).js: serahkan URL ke Baileys, jangan
            // fetch manual. Baileys pakai axios yang timeout-nya panjang &
            // bisa handle i.ibb.co yang lambat dari fetch Node.
            if (config.botImageUrl) {
                logger.info(`[menu] Kirim via URL Baileys: ${config.botImageUrl}`);
                const sent = await ctx.sendMessage(
                    { image: { url: config.botImageUrl }, caption: txt, contextInfo: verifiedContextInfo },
                    sendOptions
                );
                if (sent) return;
                logger.warn('[menu] Baileys gagal ambil URL — fallback teks.');
            } else {
                logger.warn('[menu] BOT_IMAGE_URL kosong — fallback teks.');
            }

            await ctx.sendMessage({ text: txt, contextInfo: verifiedContextInfo }, sendOptions);
        } catch (err) {
            logger.error(`Error menu: ${err?.stack || err}`);
            throw err;
        }
    }
};