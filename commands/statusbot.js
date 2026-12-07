// commands/statusbot.js
// Command publik untuk menampilkan metrik internal bot.
// File ini adalah SATU-SATUNYA sumber command (tidak ada built-in di zeone.js):
//   - canRun: category 'main' → owner/user/npc boleh jalan.
//   - Menu:   terdaftar di CATEGORIES.main.names (config.js) → PUBLIC MENU.
//
// Perubahan: uptime menampilkan hari bila ≥ 24 jam (sebelumnya "100h 5m").
//
// Target versi: Node.js ≥20 ESM.

import { getMetrics } from '../zeone.js';

function formatUptime(totalSeconds) {
    const seconds = Math.max(0, Math.floor(totalSeconds));
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    return `${days > 0 ? `${days}d ` : ''}${hours}h ${mins}m`;
}

export default {
    name: 'statusbot',
    alias: ['botstatus'],
    description: 'Tampilkan metrik bot (uptime, latensi, antrian, dsb.) — publik',
    category: 'main', // PUBLIC MENU — owner, user, npc boleh memakai
    run: async ctx => {
        const m = getMetrics();
        await ctx.reply(
            `📊 *Bot Metrics*\n\n` +
            `✅ Perintah sukses : ${m.commandsExecuted}\n` +
            `❌ Gagal           : ${m.commandsFailed}\n` +
            `⏱️ Latensi rata2  : ${m.avgLatency}ms\n` +
            `📦 Antrian         : ${m.queueLength}\n` +
            `🔄 Berjalan        : ${m.concurrentCommands}/${m.maxConcurrent}\n` +
            `🕒 Uptime          : ${formatUptime(m.uptime)}`
        );
    }
};
