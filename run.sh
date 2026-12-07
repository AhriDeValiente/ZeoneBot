#!/usr/bin/env bash
# run.sh — Supervisor ZeoneBot
# Fungsi: restart otomatis kalau proses node mati/crash/dibunuh Android.
# "Bot mati lama" tidak bisa diperbaiki dari dalam start.js: proses yang sudah
# mati tidak bisa memulihkan dirinya sendiri. Harus ada supervisor di luarnya.
#
# Pemakaian (Termux/PC, di folder project):
#   chmod +x run.sh
#   ./run.sh
#
# WAJIB di Termux/Android agar bot tidak ditidurkan sistem:
#   1. Jalankan `termux-wake-lock` (script ini otomatis memanggil jika ada).
#   2. Matikan battery optimization untuk Termux (Settings > Battery).
#   3. Biarkan sesi Termux tetap terbuka (pakai Acquire wakelock di notifikasi).
#
# Alternatif lebih robust: pm2
#   npm install -g pm2
#   pm2 start start.js --name zeonebot && pm2 save && pm2 startup

cd "$(dirname "$0")" || exit 1

if command -v termux-wake-lock >/dev/null 2>&1; then
    termux-wake-lock
    echo "[supervisor] termux-wake-lock aktif"
fi

BACKOFF=5
while true; do
    echo "[supervisor] $(date '+%F %T') menjalankan: node start.js"
    node start.js
    CODE=$?
    if [ "$CODE" -eq 0 ]; then
        # exit 0: stop manual (Ctrl+C) atau "Gagal reconnect maksimal" —
        # beri jeda singkat lalu coba lagi; Ctrl+C di terminal tetap
        # menghentikan supervisor ini juga.
        sleep 2
        BACKOFF=5
    else
        echo "[supervisor] node keluar dengan kode $CODE — restart dalam ${BACKOFF}s"
        sleep "$BACKOFF"
        BACKOFF=$((BACKOFF * 2))
        [ "$BACKOFF" -gt 60 ] && BACKOFF=60
    fi
done
