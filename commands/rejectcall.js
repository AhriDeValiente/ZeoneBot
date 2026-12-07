// commands/rejectcall.js
// Pengaturan auto-reject panggilan (global, berlaku untuk seluruh akun bot).
//
// Perubahan dari versi sebelumnya:
//   - Akses: owner saja (category 'owner' → canRun menolak role lain). Versi
//     lama tanpa category jatuh ke kategori 'user' (config.js), sehingga user
//     terdaftar bisa memicunya lalu ditolak di dalam run(); dan owner yang
//     memakai akun terpisah (bukan self chat) tidak pernah bisa memakainya.
//     Di run(): owner di self chat ATAU chat pribadi; grup ditolak.
//   - Tidak lagi memutasi objek live milik database (getGlobalSettings
//     mengembalikan referensi CACHE.global): state baru dibangun immutable
//     lalu disimpan lewat updateGlobalSettings.
//   - Semua ctx.reply di-await/return (sebelumnya floating promise).
//   - Panjang pesan dibatasi (MAX_MSG_LEN): pesan ini dikirim ke SETIAP
//     penelepon, jadi pesan sangat panjang = vektor spam.
//
// Catatan: args sudah dinormalisasi oleh executeCommand (spasi/newline
// berurutan menjadi satu spasi), jadi pesan balasan selalu satu baris.
//
// Target versi: Node.js ≥20 ESM.

import { getGlobalSettings, updateGlobalSettings } from '../database.js';

const DEFAULT_MSG = 'Maaf, bot sedang tidak bisa menerima panggilan. Silakan kirim pesan.';
const MAX_MSG_LEN = 500;

export default {
    name: 'rejectcall',
    alias: ['rc'],
    description: 'Auto reject call + pesan. Gunakan: !rejectcall on/off/setmsg/showmsg/resetmsg',
    category: 'owner',
    async run(ctx, args) {
        // Defensif tambahan di luar canRun.
        if (ctx.isGroup || !(ctx.isSelf || ctx.isOwner)) {
            return ctx.reply('❌ Perintah ini hanya untuk owner di self chat / chat pribadi.');
        }

        const sub = args[0]?.toLowerCase();
        const current = (await getGlobalSettings()).autoRejectCall || {};
        const state = {
            enabled: current.enabled === true,
            message: typeof current.message === 'string' && current.message ? current.message : DEFAULT_MSG
        };
        const save = patch => updateGlobalSettings({ autoRejectCall: { ...state, ...patch } });

        if (!sub) {
            return ctx.reply(
                `📞 *Auto Reject Call*\n` +
                `Status: ${state.enabled ? '✅ Aktif' : '❌ Nonaktif'}\n` +
                `Pesan: ${state.message}\n\n` +
                `Gunakan:\n!rejectcall on/off\n!rejectcall setmsg <pesan>\n!rejectcall showmsg\n!rejectcall resetmsg`
            );
        }

        switch (sub) {
            case 'on':
                await save({ enabled: true });
                return ctx.reply('✅ Auto reject call diaktifkan. Panggilan akan ditolak + pesan terkirim.');

            case 'off':
                await save({ enabled: false });
                return ctx.reply('✅ Auto reject call dinonaktifkan.');

            case 'setmsg': {
                const newMsg = args.slice(1).join(' ').trim();
                if (!newMsg) return ctx.reply('❌ Masukkan pesan baru. Contoh: !rejectcall setmsg Saya sedang sibuk.');
                if (newMsg.length > MAX_MSG_LEN) {
                    return ctx.reply(`❌ Pesan terlalu panjang (${newMsg.length} karakter, maksimal ${MAX_MSG_LEN}).`);
                }
                await save({ message: newMsg });
                return ctx.reply(`✅ Pesan balasan diubah menjadi:\n"${newMsg}"`);
            }

            case 'showmsg':
                return ctx.reply(`📨 Pesan saat ini:\n"${state.message}"`);

            case 'resetmsg':
                await save({ message: DEFAULT_MSG });
                return ctx.reply(`✅ Pesan dikembalikan ke default:\n"${DEFAULT_MSG}"`);

            default:
                return ctx.reply('❌ Subperintah tidak dikenal. Gunakan on/off/setmsg/showmsg/resetmsg.');
        }
    }
};
