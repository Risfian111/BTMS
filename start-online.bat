@echo off
REM Menjalankan dashboard BTMS dan membukanya ke internet via Cloudflare Tunnel.
REM Login diatur di .env (BTMS_AUTH_USER / BTMS_AUTH_PASS).
cd /d "%~dp0"

findstr /b "BTMS_AUTH_PASS=" .env >nul 2>&1
if errorlevel 1 (
  echo [!] BTMS_AUTH_PASS belum ada di .env - dashboard akan terbuka TANPA login.
  echo     Tambahkan BTMS_AUTH_USER dan BTMS_AUTH_PASS ke .env lalu jalankan ulang.
  pause
  exit /b 1
)

echo Menjalankan server BTMS...
start "BTMS Server" cmd /k "node server/server.js"
timeout /t 3 /nobreak >nul

echo.
echo Membuka Cloudflare Tunnel. Cari baris "https://....trycloudflare.com" di bawah,
echo itulah alamat dashboard online. Tutup jendela ini untuk mematikan akses online.
echo.
cloudflared tunnel --no-autoupdate --url http://localhost:3000
