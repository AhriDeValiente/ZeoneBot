// commands/menu.js
import { cmdList, getMetrics, getUniqueCommandCount, logger } from '../zeone.js';
import config, { CATEGORIES, UNCATEGORIZED, getRole } from '../config.js';
import { resolveContactName } from '../message.js';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

function getTimeGreeting() {
    const hour = new Date().getHours();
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

function formatDateShort(date) {
    const dd = String(date.getDate()).padStart(2, '0');
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    return `${dd}/${mm}/${date.getFullYear()}`;
}

function formatTime(date) {
    return date.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', hour12: false });
}

const ROLE_META = {
    owner: { label: 'Owner', emoji: '👑' },
    user: { label: 'User', emoji: '👤' },
    npc: { label: 'NPC', emoji: '🎭' },
};

export default {
    name: 'menu',
    alias: ['help', 'commands', 'bantuan'],
    description: 'Tampilkan daftar perintah dan info bot',
    async run(ctx, args) {
        try {
            if (args.length > 0) {
                const target = args[0].toLowerCase();
                let found = null;
                for (const cmd of cmdList.values()) {
                    if (cmd.name === target || (cmd.alias && cmd.alias.includes(target))) {
                        found = cmd;
                        break;
                    }
                }
                if (found) {
                    let text = `📋 *Detail: ${config.prefix}${found.name}*\n📚 ${found.description || 'Tidak ada deskripsi'}`;
                    if (found.alias?.length) text += `\n🔗 Alias: ${found.alias.map(a => config.prefix + a).join(', ')}`;
                    return ctx.reply(text);
                }
                return ctx.reply(`❌ Perintah "${args[0]}" tidak ditemukan.`);
            }

            const prefix = config.prefix || '!';
            const now = new Date();
            const greeting = getTimeGreeting();
            const timeStr = formatTime(now);
            const dateStr = formatDateShort(now);
            const metrics = getMetrics();
            const uptimeFormatted = formatUptime(metrics.uptime);
            const uniqueCount = getUniqueCommandCount(cmdList);
            const ownerNumber = config.ownerNumber || '';
            const ownerJid = ownerNumber.includes('@') ? ownerNumber : `${ownerNumber}@s.whatsapp.net`;
            const isOwner = ctx.isOwner || ctx.isSelf;

            let displayName;
            if (ctx.isSelf) {
                displayName = await resolveContactName(ctx.sock, ownerJid);
            } else {
                displayName = await resolveContactName(ctx.sock, ctx.sender);
            }

            if (!displayName || displayName === 'Unknown' || /^\d+$/.test(displayName)) {
                if (ctx.pushName && ctx.pushName !== 'Unknown' && !/^\d+$/.test(ctx.pushName)) {
                    displayName = ctx.pushName;
                } else {
                    displayName = isOwner ? 'Owner' : 'User';
                }
            }

            const role = getRole(ctx);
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
            txt += `│ Versi   : *v3.0.0*\n`;
            txt += `│ Mode    : *${config.publicMode ? 'PUBLIC' : 'SELF'}*\n`;
            txt += `│ Prefix  : *[ ${prefix} ]*\n`;
            txt += `│ Uptime  : *${uptimeFormatted}*\n`;
            txt += `│ Total Cmd : *${uniqueCount}*\n`;
            txt += `╰──────────\n\n`;

            txt += `╭───「 *INFO USER* 」\n`;
            txt += `│ Nama    : *${displayName}*\n`;
            txt += `│ Role    : *${roleMeta.emoji} ${roleMeta.label}*\n`;
            txt += `│ Waktu   : *${timeStr} WIB*\n`;
            txt += `│ Tanggal : *${dateStr}*\n`;
            txt += `╰──────────\n\n`;

            const unique = new Map();
            for (const cmd of cmdList.values()) {
                if (!unique.has(cmd.name)) unique.set(cmd.name, cmd);
            }

            const renderCategory = (emoji, title, cmds) => {
                if (!cmds.length) return;
                const cmdLines = cmds.map(cmd => `│ ${prefix}${cmd.name}`).join('\n');
                txt += `╭───「 ${emoji} *${title}* 」\n`;
                txt += `${cmdLines}\n`;
                txt += `╰──────────\n\n`;
            };

            const shown = new Set();
            for (const [key, cat] of Object.entries(CATEGORIES)) {
                const cmds = [];
                for (const name of cat.names) {
                    const cmd = unique.get(name);
                    if (cmd && !shown.has(name)) {
                        cmds.push(cmd);
                        shown.add(name);
                    }
                }
                const byProp = [];
                for (const cmd of unique.values()) {
                    if (!shown.has(cmd.name) && String(cmd.category || '').toLowerCase() === key) {
                        byProp.push(cmd);
                        shown.add(cmd.name);
                    }
                }
                byProp.sort((a, b) => a.name.localeCompare(b.name));
                renderCategory(cat.emoji, cat.title, cmds.concat(byProp));
            }

            const rest = Array.from(unique.values())
                .filter(cmd => !shown.has(cmd.name))
                .sort((a, b) => a.name.localeCompare(b.name));
            renderCategory(UNCATEGORIZED.emoji, UNCATEGORIZED.title, rest);

            txt += `© *${config.botName}* | ${now.getFullYear()}\n`;
            txt += `Dev: Ahri De Valiente`;

            const mentions = [ctx.sender, ownerJid].filter(Boolean);

            const imagePath = path.join(process.cwd(), 'assets', 'images', 'zeone.jpg');
            let imageBuffer = null;

            if (fs.existsSync(imagePath)) {
                imageBuffer = await fs.promises.readFile(imagePath);
            }

            // ─── KARTU KUTIPAN "WhatsApp ✔ • Status" (KONTAK RESMI WHATSAPP) ───
            const quotedCaption = `👤 Kontak: 誅 ${config.botName}`;
            const THUMBNAIL_MAX_BYTES = 512 * 1024;
            const quotedThumb =
                imageBuffer && imageBuffer.length <= THUMBNAIL_MAX_BYTES ? imageBuffer : null;

            // Menggunakan 0@s.whatsapp.net agar memunculkan centang biru "WhatsApp ✔"
            const quotedKey = {
                remoteJid: 'status@broadcast',
                fromMe: false,
                id: crypto.randomUUID(),
                participant: '0@s.whatsapp.net'
            };
            
            const quotedMessage = quotedThumb
                ? {
                      imageMessage: {
                          mimetype: 'image/jpeg',
                          caption: quotedCaption,
                          jpegThumbnail: quotedThumb
                      }
                  }
                : { conversation: quotedCaption };
                
            const fakeVerifiedQuote = { key: quotedKey, message: quotedMessage };

            const verifiedContextInfo = {
                stanzaId: quotedKey.id,
                participant: quotedKey.participant,
                quotedMessage,
                remoteJid: quotedKey.remoteJid
            };

            if (imageBuffer) {
                await ctx.sendMessage(
                    { image: imageBuffer, caption: txt, contextInfo: verifiedContextInfo },
                    { mentions, quoted: fakeVerifiedQuote }
                );
            } else if (config.botImageUrl) {
                await ctx.sendMessage(
                    { image: { url: config.botImageUrl }, caption: txt, contextInfo: verifiedContextInfo },
                    { mentions, quoted: fakeVerifiedQuote }
                );
            } else {
                await ctx.sendMessage(
                    { text: txt, contextInfo: verifiedContextInfo },
                    { mentions, quoted: fakeVerifiedQuote }
                );
            }
        } catch (err) {
            logger.error('Error menu:', err);
            throw err;
        }
    }
};