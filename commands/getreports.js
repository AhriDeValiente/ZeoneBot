// commands/getreports.js
// Kirim isi file reports/reports.json (terdekripsi) + ringkasan HANYA ke DM
// owner (config.ownerNumber), tidak pernah ke chat asal command.
//
// Perubahan dari versi sebelumnya:
//   - SEMUA konten sensitif (isi laporan, pesan error + detail dekripsi/path)
//     dikirim ke ownerJid. Versi lama membalas error lewat ctx.reply ke chat
//     asal; pada akun bot yang sama dengan akun owner, command bisa dijalankan
//     di chat pribadi orang lain (fromMe), sehingga detail error bisa bocor
//     ke lawan bicara. Di chat asal sekarang hanya ada pesan generik.
//   - Pengiriman dibungkus helper sendToOwner (tidak melempar, mengembalikan
//     null saat gagal) sehingga kegagalan ringkasan tidak menggagalkan dokumen
//     dan sebaliknya.
//   - resolveOwnerJid menormalisasi nomor (menghapus +, spasi, tanda hubung).
//
// Target versi: Node.js ≥20 ESM, Baileys 7.0.0-rc14 (sendMessage(jid, content, options?)).

import { readReportsFile } from "../message.js";
import { formatFileSize, logger } from "../zeone.js";
import config from "../config.js";

const HINTS = {
    NOT_FOUND: "Belum ada laporan tersimpan. File muncul otomatis setelah ada command/error (disimpan dengan debounce 3 detik).",
    INVALID_JSON: "File korup setelah didekripsi. Hapus file reports/reports.json agar dibuat ulang otomatis.",
    INVALID_FORMAT: "Struktur file tidak dikenali (bukan objek kategori laporan).",
    READ_FAILED: "Gagal dekripsi/baca — kemungkinan REPORT_ENCRYPTION_KEY di .env berubah sejak file terakhir ditulis, atau file korup."
};

function collectSummary(data) {
    const lines = [];
    let total = 0;
    let lastTimestamp = null;
    for (const [key, value] of Object.entries(data)) {
        const count = Array.isArray(value) ? value.length : 0;
        total += count;
        lines.push(`   • ${key.padEnd(8)}: ${count}`);
        if (!Array.isArray(value)) continue;
        for (const entry of value) {
            const ts = entry?.timestamp;
            if (typeof ts === "string" && !Number.isNaN(Date.parse(ts)) && (!lastTimestamp || ts > lastTimestamp)) {
                lastTimestamp = ts;
            }
        }
    }
    return { lines, total, lastTimestamp };
}

function resolveOwnerJid() {
    const raw = String(config.ownerNumber || "").trim();
    if (!raw) return "";
    if (raw.includes("@")) return raw;
    const digits = raw.replace(/\D/g, "");
    return digits ? `${digits}@s.whatsapp.net` : "";
}

// Tidak melempar: mengembalikan hasil sendMessage atau null bila gagal.
async function sendToOwner(ctx, ownerJid, content) {
    try {
        return await ctx.sock.sendMessage(ownerJid, content);
    } catch (err) {
        logger.error(`[getreports] Gagal mengirim ke owner: ${err?.message || err}`);
        return null;
    }
}

export default {
    name: "getreports",
    alias: ["getreports.json", "getreportjson", "getreport"],
    description: "Kirim isi reports/reports.json (terdekripsi) hanya ke DM owner",
    category: "owner", // canRun menolak non-owner; di run() grup tetap ditolak
    run: async ctx => {
        // Defensif: jangan jalankan di grup (owner bisa salah trigger di grup besar).
        if (ctx.isGroup) {
            await ctx.reply("🚫 Command ini hanya bisa dijalankan di chat pribadi dengan bot (isi laporan sensitif).");
            return;
        }

        const ownerJid = resolveOwnerJid();
        if (!ownerJid) {
            await ctx.reply("⚠️ OWNER_NUMBER belum di-set di .env — command ini memerlukan alamat owner.");
            return;
        }

        const result = await readReportsFile();
        if (!result.ok) {
            logger.warn(`[getreports] readReportsFile gagal [${result.code}]: ${result.message}`);
            const sent = await sendToOwner(ctx, ownerJid, {
                text: `❌ *Gagal membaca reports.json*\n\n${HINTS[result.code] || ""}\n🔧 Detail: ${result.message}`
            });
            if (!sent) await ctx.reply("❌ Gagal membaca laporan dan gagal menghubungi DM owner. Lihat log bot.");
            return;
        }

        const data = result.data;
        const { lines, total, lastTimestamp } = collectSummary(data);
        const buffer = Buffer.from(JSON.stringify(data, null, 2), "utf8");
        // YYYYMMDDHHMMss (UTC) — nama file aman untuk WhatsApp (tanpa spasi/karakter khusus)
        const stamp = new Date().toISOString().replace(/[-:T]/g, "").split(".")[0];
        const fileName = `reports-${stamp}.json`;

        const summary = [
            "📄 *REPORTS.JSON*",
            `💾 Ukuran (terdekripsi): ${formatFileSize(buffer.length)}`,
            `🔢 Total entri: ${total}`,
            ...lines,
            lastTimestamp ? `🕒 Entri terakhir: ${lastTimestamp}` : null,
            "",
            "📎 Dokumen JSON di pesan berikutnya."
        ].filter(v => v !== null).join("\n");

        const sentSummary = await sendToOwner(ctx, ownerJid, { text: summary });
        const sentDoc = await sendToOwner(ctx, ownerJid, {
            document: buffer,
            fileName,
            mimetype: "application/json"
        });

        if (!sentSummary || !sentDoc) {
            // Pesan generik tanpa detail — aman walau chat asal bukan chat owner.
            await ctx.reply("❌ Gagal mengirim laporan ke DM owner. Lihat log bot.");
        }
    }
};
