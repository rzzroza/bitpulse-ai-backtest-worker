# BitPulse AI Backtest worker

Worker Node.js mandiri untuk eksplorasi offline strategi Spot long-only. Ia memakai modul indikator, strategi, dan laporan yang di-checkout langsung dari repositori BitPluse pada setiap batch. Worker tidak terhubung ke akun exchange dan tidak pernah membuat order.

## Cara kerja

Setiap eksekusi terjadwal berjalan serial pada GitHub-hosted standard runner. Workflow dijadwalkan harian pada 03:17 UTC, serta dapat dijalankan manual melalui `workflow_dispatch`. GitHub schedule dapat terlambat/terlewat; repo publik yang tidak aktif juga dapat menonaktifkan workflow terjadwal. Pastikan ada aktivitas repositori minimal sekali dalam 60 hari dan pantau halaman Actions.

Pencarian deterministik berbasis seed memakai parameter default dan variasi parameter tervalidasi. Tahap berjalan Single → Double → Triple, lalu berulang. Setiap siklus menguji paling banyak 16 strategi dan mengeluarkan paling banyak 8 request data; ada jeda minimal 1,1 detik antar-request. Jika sumber membatasi request, batch dihentikan tanpa menghasilkan kandidat baru.

Katalog diambil langsung dari definisi BitPulse runtime: seluruh indikator OHLCV yang didukung (saat ini 72 definisi, termasuk wrapper/alias yang mungkin berbagi rumus) mendapat tepat satu baseline Single dengan konfigurasi default sebelum tahap Double. Definisi tidak valid atau `supported:false` dikecualikan. Funding Rate + Open Interest dan MVRV Z-Score tetap tidak diuji karena histori input point-in-time belum tersedia. Jumlah katalog ikut dicantumkan pada ringkasan publik; helper juga menolak batch di atas batas keras 16 trial.

Data yang dipakai adalah BTCUSDT Spot MEXC timeframe 1d. Seluruh rentang lima tahun terakhir harus memuat candle lengkap, berurutan, valid, tanpa gap. Maksimal 500 candle per request. Candle yang belum selesai, rentang kurang lima tahun, halaman kosong, schema berubah, atau gap menyebabkan fail-closed. Batch berikutnya mengisi maksimal delapan request, lalu melanjutkan. Riwayat hanya disimpan pada repo privat.

Checkpoint privat mencakup candle harian, cursor/seed pencarian, progres coverage indikator, hash percobaan, dan leaderboard internal terbatas. Jangan menambahkan secret, trade-log personal, token, key, atau detail deploy ke checkpoint. Public `public/summary.json` hanya berisi metrik ringkas, jumlah indikator tersedia, coverage, label kandidat, seed, dan catatan metodologi. Jangan pernah mengunggah `private-state/data/checkpoint.json` ke repo worker publik.

## Penilaian dan keterbatasan

Sinyal dihitung memakai BitPulse runtime dan bar historis selesai; fill menggunakan open candle berikutnya, dengan fee 0,10% dan slippage 0,05% pada tiap sisi. Strategi Spot long-only, tanpa leverage, funding, pajak, spread aktual, dampak ukuran order, maupun jaminan likuiditas. Harga benchmark buy-and-hold menanggung biaya model yang sama.

Sampel kronologis dipisah 60/40. Ranking batch menggunakan in-sample net return dikurangi 0,5×maximum drawdown. Out-of-sample ditampilkan sebagai diagnostik, bukan objective optimizer; karena pencarian berulang melihat periode validasi yang sama, nilai itu bukan holdout murni dan rentan multiple-testing/overfitting. Tidak ada klaim strategi terbaik, kestabilan masa depan, atau profit terjamin. Metrik ini hanya penyaringan hipotesis.

## Setup Actions satu kali

Workflow membutuhkan secret `STATE_DEPLOY_KEY`, sebuah SSH deploy key khusus repositori privat `rzzroza/bitpulse-ai-backtest-state` dengan write access. Secret hanya berisi private key dan harus dihapus/dirotasi bila workflow dihentikan atau akses tidak lagi diperlukan. Workflow token bawaan repo publik hanya menulis `public/summary.json` pada repo worker. Jangan pernah menggunakan token repo BitPluse atau menambahkan private state ke public artifacts/logs.

Tes: `BITPULSE_SOURCE_DIR=/path/to/BitPluse/src npm test`. Untuk eksekusi lokal, tentukan juga `WORKER_DATA_DIR` ke lokasi privat dan `PUBLIC_SUMMARY_PATH` ke tujuan ringkasan. Hindari menyimpan atau mengunggah artefak lokal privat.
