# CallBuddy — Local Network (LAN) & Android HTTPS Testing Guide

This guide prepares your Windows PC and Android phone on the **same Wi-Fi / hotspot network** to test real two-way 1-to-1 WebRTC audio calling (`Task 3.3`).

---

## 1. Prerequisites
- **Windows PC** running Node.js (`v24+`), MongoDB (local Windows service at `127.0.0.1:27017`), and Git for Windows (`OpenSSL` at `C:\Program Files\Git\usr\bin\openssl.exe`).
- **Existing local config intact:** `backend/.env` (`PORT`, `MONGODB_URI`, `JWT_SECRET`, `GROQ_API_KEY`, `CORS_ORIGINS`) and `frontend/.env`. Never commit `.env` or `.certs/`.
- **Android Phone** with **Google Chrome** and a working microphone/earpiece/speaker.
- **Two CallBuddy user accounts:** one logged in on the PC browser (e.g., `@rishi`), and a second independent account on the Android phone (e.g., `@alex`).

---

## 2. Same-Wi-Fi Network Requirement
- Both the Windows PC and Android phone **must be on the exact same LAN / Wi-Fi / mobile hotspot subnet** (no AP/client isolation enabled on the router).
- Detected environment in this workspace:
  - **Active Adapter:** `Wi-Fi`
  - **Detected Private LAN IPv4:** `10.166.54.134` (`10.166.54.0/24`)
  - **Frontend HTTPS Port:** `5173` (`VITE_HOST=0.0.0.0`)
  - **Backend HTTPS Port:** `5000` (`HOST=0.0.0.0`)
  - **MongoDB:** `127.0.0.1:27017` (loopback only; never exposed to LAN)

> **If your PC gets a new DHCP IP later:** Run `node scripts/dev-lan.mjs info` or restart `node scripts/dev-lan.mjs start` — it automatically detects the new private IPv4 and regenerates `.certs/callbuddy-dev-server.crt` with the new IP SAN.

---

## 3. Windows Firewall Setup (Private Profile Best Practice)
Depending on your Windows Firewall prompt history, `Node.js JavaScript Runtime` may already be permitted on `Public` Wi-Fi profiles (such as a mobile hotspot) while lacking an inbound rule on `Private` Wi-Fi profiles. If you set your trusted Wi-Fi network to **Private**, ensure inbound TCP `5000` and `5173` are permitted **only** on the `Private` profile and restricted to your local subnet. Note that rules with `-Profile Private` apply only when your active Wi-Fi profile is set to `Private`.

**Review before running in an Administrator PowerShell window:**
```powershell
# Optional: set your trusted Wi-Fi profile to Private
Set-NetConnectionProfile -InterfaceAlias "Wi-Fi" -NetworkCategory Private

# Allow CallBuddy Express backend (5000) & Vite dev server (5173) ONLY on Private Wi-Fi from local subnet
New-NetFirewallRule -DisplayName "CallBuddy Dev LAN Ports (5000,5173)" `
  -Direction Inbound -Action Allow -Protocol TCP -LocalPort 5000,5173 `
  -Profile Private -RemoteAddress LocalSubnet
```
- **Never** disable Windows Firewall globally.
- **Never** open MongoDB port `27017` to the LAN.

---

## 4. Generate Local Dev HTTPS Certificates & Root CA
Android Chrome blocks `navigator.mediaDevices.getUserMedia` (microphone access) on insecure `http://10.x.x.x` LAN origins. Running HTTPS with `VITE_API_URL=https://<LAN_IP>:5000` also avoids Mixed Content blocks between Vite (`:5173`) and Express/Socket.IO (`:5000`).

Generate the local Root CA and SAN server certificate (stored outside Git in `.certs/`):
```powershell
node scripts/dev-lan.mjs certs
```
What gets created in `.certs/` (gitignored):
- `.certs/callbuddy-dev-ca.crt` — **Public Root CA certificate** (transfer ONLY this file to Android / optionally Windows).
- `.certs/callbuddy-dev-ca.key` — Root CA private key (**keep strictly on PC; never share or commit**).
- `.certs/callbuddy-dev-server.crt` — Server cert valid 365 days with SANs: `DNS:localhost`, `IP:127.0.0.1`, `IP:<LAN_IP>`.
- `.certs/callbuddy-dev-server.key` — Server private key (**keep strictly on PC**).

---

## 5. Install & Trust the Dev CA Certificate on Android
1. Copy **only** `.certs/callbuddy-dev-ca.crt` to your Android phone's **Downloads** folder (USB file transfer, Quick Share, or local file copy). **Never copy `.key` files.**
2. On Android, open:
   **Settings -> Security & privacy** (or **Security**) -> **More security settings** -> **Encryption & credentials** -> **Install a certificate** -> **CA certificate** -> tap **Install anyway**.
3. Select `callbuddy-dev-ca.crt` from **Downloads**.
4. *(Optional on Windows PC so Edge/Chrome also shows a green lock without click-through warnings):*
   ```powershell
   certutil -user -addstore Root .certs\callbuddy-dev-ca.crt
   ```
   *(To remove later: open `certmgr.msc` -> Trusted Root Certification Authorities -> Certificates -> delete `CallBuddy Local Dev Root CA`.)*

---

## 6. Start Backend & HTTPS Frontend Together (Single Command)
From the repository root:
```powershell
node scripts/dev-lan.mjs start
```
This automatically:
- Binds Express + Socket.IO to `https://0.0.0.0:5000` (`SSL_CERT_FILE` / `SSL_KEY_FILE` in `.certs/`)
- Allows CORS for `http://localhost:5173`, `https://localhost:5173`, and `https://<LAN_IP>:5173` (no wildcard `*`)
- Binds Vite dev server to `https://0.0.0.0:5173` with `VITE_API_URL=https://<LAN_IP>:5000` and `VITE_PUBLIC_APP_URL=https://<LAN_IP>:5173`

*(To run standard localhost HTTP dev workflow instead, run `cd backend; npm run dev` and `cd frontend; npm run dev` as before.)*

Verify LAN & HTTPS health from PC at any time while servers are running:
```powershell
node scripts/dev-lan.mjs doctor
```

---

## 7. Open CallBuddy on Android & Windows PC
- **Windows PC URL:** `https://10.166.54.134:5173` (or `https://localhost:5173`)
- **Android Chrome URL:** `https://10.166.54.134:5173`
  *(Use the IP printed by `node scripts/dev-lan.mjs info` if your Wi-Fi IP changed.)*

---

## 8. Log In With Two Separate Accounts
1. On **PC**, log in with your first account (note your `@tag` in **Settings** or **Call Studio**).
2. On **Android Chrome**, register or log in with a **second independent account**.
3. Open **Settings** on Android if you want to confirm the Android account's auto-assigned `@tag` (or claim a tag via `PATCH /api/auth/tag`).

---

## 9. Test 1-to-1 Audio Calling & Two-Way Audio
1. Open **Call Studio** (phone icon in the left rail on PC / bottom rail on mobile).
2. Confirm the badge reads `SIGNAL READY`.
3. On PC (or Android), type the other user's `@tag` in **FIND USER BY @TAG** and click **CALL**.
4. Accept the incoming call banner/card on the receiving device and allow **Microphone permission** when Chrome prompts.
5. Wait for **AUDIO CONNECTED** and verify the `MM:SS` duration timer begins ticking.
6. Test **two-way audio**: speak into Android phone (listen on PC speakers/headphones, keep devices slightly separated to avoid acoustic feedback) and speak into PC mic (listen on Android).
7. Test **Mute / Unmute**: click **MUTE** -> verify local audio stops transmitting while timer continues -> click **UNMUTE** -> verify speech resumes.
8. Test **Hang Up**: click **HANG UP** on either device -> verify both sides return to idle, the Android/Windows browser **microphone indicator light turns off**, and repeat a second call to confirm clean teardown.

---

## 10. Network Scope Comparison: Same-Wi-Fi vs Different-Network vs TURN
| Mode | Topology | Expected Behavior in CallBuddy |
| :--- | :--- | :--- |
| **Same-Wi-Fi (This Setup)** | PC + Android on same local Wi-Fi/hotspot (`10.166.54.0/24`) | Host ICE candidates (`10.166.54.134` <-> phone IP) usually establish direct LAN UDP peer-to-peer audio without a TURN relay. |
| **Different-Network (Mobile 4G/5G <-> Home Wi-Fi)** | Devices behind separate carrier NATs / routers | Currently uses STUN-only (`stun.l.google.com:19302`) when `RTC_TURN_*` is unset; **may fail behind symmetric carrier NATs** until a real TURN relay is configured. |
| **TURN Relay Mode (Future / Configured)** | Any two networks via `RTC_TURN_URLS` + `RTC_TURN_USERNAME` + `RTC_TURN_CREDENTIAL` | Audio relays cleanly across strict firewalls/NATs once a hosted TURN server is provisioned and verified. |

---

## 11. Common Errors & Fixes
- **Browser shows "Not Secure" / blocks `getUserMedia`:** Ensure URL begins with `https://` (not `http://`), `.certs/callbuddy-dev-ca.crt` is installed as a **CA certificate** in Android Settings, and restart Chrome on Android completely after installing the CA.
- **`Network Error` / `SIGNAL CONNECTING` stuck on Android:** Check PC LAN IP hasn't changed (`node scripts/dev-lan.mjs info`), check Windows Firewall allows TCP `5000` & `5173` on the current `Private`/`Public` Wi-Fi profile, and verify router/hotspot **AP Isolation** is disabled.
- **CORS error in browser console:** Ensure you started via `node scripts/dev-lan.mjs start` (or added `https://<LAN_IP>:5173` to `CORS_ORIGINS` in `backend/.env`).
- **`USER_OFFLINE` on first search:** Both devices must have loaded `App` (`SIGNAL READY` green pill) so Socket.IO presence is active.
- **No audio despite `AUDIO CONNECTED`:** Check Android media volume vs call volume, allow Chrome microphone permission in Android **Site Settings**, and test headphones on one side to separate echo/mute issues from media loss.

---

## 12. Stop Development Servers & Clean Up
- Press **`Ctrl + C`** in the terminal running `node scripts/dev-lan.mjs start` to stop both backend and frontend cleanly.
- To return to local-only development later, remove `.certs/` anytime (`Remove-Item -Recurse -Force .certs`) and remove the temporary Windows Firewall rule if added.
