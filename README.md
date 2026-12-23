# Tether — Single-Binary P2P E2EE File Transfer, LAN Radar & Live Workspace

> **Zero-Cloud · Single ~1.1 MB Rust Executable · Post-Quantum Hybrid E2EE (`TH03`: `X-Wing` ML-KEM-768 + X25519) · Automatic Host Failover · AirDrop-Style LAN Radar · Live Media/Code Preview · P2P Screen Share**

![Phòng Tether trên máy tính ở chế độ tối, hiển thị mã QR, hai thiết bị kết nối qua LAN và hai tệp được chia sẻ](docs/screenshots/desktop.png)

*Mã QR trong ảnh chỉ dùng để minh họa và không chứa khóa phòng.* · [Xem giao diện di động](#tether-on-mobile)

---

## 🇻🇳 Giới thiệu (Tiếng Việt)

**Tether** là ứng dụng truyền file, thư mục, clipboard, đoạn code và chia sẻ màn hình **ngang hàng (Peer-to-Peer WebRTC)** siêu nhẹ, được đóng gói toàn bộ máy chủ điều phối tín hiệu (Signaling Server) và giao diện Web PWA vào **duy nhất 1 file thực thi Rust (`tether.exe` ~1.1 MB, tiêu thụ ~4 MB RAM)**.

Dữ liệu file, tin nhắn, ảnh chụp màn hình và luồng video màn hình đi **trực tiếp giữa các thiết bị** qua kênh mã hóa đầu cuối hai lớp (**WebRTC DTLS + giao thức AEAD hậu lượng tử `TH03`**), không lưu trữ trên máy chủ hay đám mây.

### Điểm nổi bật của Tether

1. **Siêu nhẹ — 1 File thực thi duy nhất (`Single Binary`)**
   - Không cần cài Python, Node.js hay Nginx để chạy. Toàn bộ HTML/CSS/JS/SVG/PWA được nhúng sẵn vào binary lúc biên dịch (`include_str!`) kèm `ETag` SHA-256 và `Content-Security-Policy` nghiêm ngặt.
   - Chạy chế độ **Desktop App không viền** chỉ với `tether.exe --app` hoặc mở trình duyệt với `tether.exe --open`.
2. **Mã hóa Đầu cuối Hậu lượng tử Lai (`TH03`: `X-Wing` `ML-KEM-768 + X25519` + `AES-256-GCM` / `ChaCha20-Poly1305`)**
   - Khóa phòng 256-bit nằm sau dấu `#key` trên URL (URL Fragment — không bao giờ gửi lên HTTP/WebSocket server).
   - **An toàn hậu lượng tử trên cả HTTPS lẫn LAN HTTP thuần:** Trao đổi khóa lai **FIPS 203 `ML-KEM-768` + RFC 7748 `X25519` (`X-Wing`)** thuần JS không phụ thuộc thư viện ngoài; tự động đàm phán **WebCrypto `AES-256-GCM`** khi có HTTPS/`localhost` hoặc **`ChaCha20-Poly1305` (RFC 8439)** khi mở qua `http://192.168.1.x:54321`.
   - Chống tấn công xen giữa (MITM) bằng chữ ký HMAC trên WebRTC SDP DTLS Fingerprint và mã đối chiếu **SAS 6 ký tự**.
3. **Tự động Kế nhiệm Chủ phòng (`Automatic Host Failover`)**
   - Nếu Chủ phòng (Host) đóng tab hoặc mất mạng, máy chủ tín hiệu và mạng lưới P2P tự động bầu thành viên hợp lệ lâu nhất kế nhiệm vương miện Host mà **không làm hỏng đường link phòng, mật khẩu phòng hay luồng tải file**.
4. **LAN Radar kiểu AirDrop (Kết nối 1 chạm trong cùng Wi-Fi/LAN)**
   - Tự động phát hiện các thiết bị mở Tether trong cùng mạng nội bộ và gửi lời mời phòng được niêm phong khóa công khai `X25519` (Zero-Knowledge Sealed Invite).
5. **Xem trực tiếp P2P trước khi tải (`Live P2P Preview`), Copy ảnh 1 chạm & Tải gói `.ZIP`**
   - Stream bản xem thử E2EE trực tiếp từ máy người gửi cho **Ảnh (kèm nút Sao chép ảnh / `Ctrl+C`), Video, Âm thanh, PDF, Markdown và Mã nguồn (tô màu cú pháp)** trước khi quyết định tải file lớn.
   - Kéo thả đệ quy cả thư mục, tự động tiếp tục tải (`Auto-Resume` + `Byte-Offset Resume` qua OPFS / File System Access API), kiểm tra toàn vẹn `SHA-256` theo luồng, và gom nhiều file tải về thành 1 file `.ZIP` ngay trên trình duyệt.
6. **Không gian làm việc đa năng & Kiểm soát bảo mật nâng cao**
   - **Chat E2EE, Code Snippets tự nhận diện ngôn ngữ, Gửi nhanh Clipboard 1 chạm, Dán trực tiếp ảnh chụp màn hình (`Ctrl+V`)**, và **Chia sẻ màn hình + âm thanh hệ thống P2P (`getDisplayMedia`)** kèm chế độ Hình-trong-hình (PiP).
   - **Bảo mật phòng:** Phòng chờ duyệt khách (`Knock-to-Join`), Mật khẩu phòng `PBKDF2-SHA256` (210.000 vòng) Challenge-Response chống brute-force, Giới hạn số thành viên, Khóa phòng, Hẹn giờ tự hủy phòng (`TTL`), và Tự hủy file sau `N` lượt tải (`Burn after N downloads`).
   - Giao diện **Song ngữ Việt / Anh (`VI` / `EN`)** & **Tự động / Tối / Sáng (`Auto` / `Dark` / `Light`)** tức thì.

### Cài đặt (Windows & Linux)

- **Windows**: Chạy bộ cài `Tether-Setup-1.0.0.exe` (hoặc giải nén bản portable `tether-1.0.0-windows-x86_64.zip`).
- **Ubuntu / Debian (`.deb`)**:
  ```bash
  sudo apt install ./tether_1.0.0_amd64.deb
  # Chế độ Desktop App:
  tether --app
  # Hoặc chạy nền dạng dịch vụ systemd (cấu hình tại /etc/default/tether):
  sudo systemctl enable --now tether
  ```
- **Linux tổng quát (Fedora, Arch, Alpine, RHEL, WSL — static binary)**:
  ```bash
  tar -xzf tether-1.0.0-linux-x86_64.tar.gz && cd tether-1.0.0-linux-x86_64
  ./install.sh              # Cài cho user hiện tại (~/.local/bin)
  # hoặc cài toàn hệ thống + bật systemd service:
  sudo ./install.sh --systemd
  ```

### Cách chạy nhanh (Windows / Linux / macOS)

```powershell
# Chạy ngay file thực thi đã biên dịch sẵn (mặc định cổng 54321):
.\tether.exe

# Chạy dưới dạng cửa sổ Desktop App gọn nhẹ:
.\tether.exe --app

# Gắn tên miền public (khi chạy sau Cloudflare Tunnel / Nginx / Caddy):
.\tether.exe --public-url https://tether.example.com --trust-proxy

# Đổi cổng hoặc tắt tính năng quét LAN Radar (khi triển khai công cộng):
.\tether.exe --port 9000 --no-lan-radar
```

Trên Windows, bản phát hành `tether.exe` chạy nền, không hiện cửa sổ console. Mở `http://localhost:54321` trên máy tính hoặc dùng `--app` hay `--open` để mở giao diện. Trên điện thoại cùng Wi-Fi, dùng địa chỉ LAN của máy tính, ví dụ `http://192.168.1.10:54321`. Để dừng máy chủ trên Windows, chọn `tether.exe` trong Task Manager rồi chọn **End task**.

---

## 🌐 English Overview

**Tether** is a zero-cloud, peer-to-peer E2EE file transfer and real-time collaboration studio compiled into a **single ~1.1 MB Rust binary** with zero external runtime dependencies.

### Tether on mobile

| Share a room | Exchange files and code | Preview before downloading |
| :---: | :---: | :---: |
| ![Room link and QR code with two devices connected](docs/screenshots/mobile-room.png) | ![Shared files and a JavaScript snippet in the room chat](docs/screenshots/mobile-chat.png) | ![Preview of a shared PNG with copy and download controls](docs/screenshots/mobile-preview.png) |

### Key Capabilities

| Area | Details |
| :--- | :--- |
| **Runtime Footprint** | Single Rust executable (`axum` + `tokio`), ~1.1 MB binary, ~4 MB idle RAM, zero external static files needed. |
| **E2EE Protocol (`TH03`)** | Post-Quantum Hybrid **X-Wing (`ML-KEM-768` + `X25519`)** KEM + `#key` URL fragment HKDF binding + dual `AES-256-GCM` / `ChaCha20-Poly1305` AEAD with 21-byte AAD headers & strict sequence counters. |
| **File Engine** | Credit-windowed (`16 MiB` window, `48 KiB` chunks) WebRTC DataChannels, 3-tier FS/OPFS/Blob sink with automatic exponential-backoff resume & 20s stall watchdog, streaming `SHA-256` integrity check, folder hierarchy preservation, and pure-JS `.zip` archiving. |
| **Live Preview** | Byte-range E2EE preview streaming for Images (with 1-click Copy Image / `Ctrl+C`), Video, Audio, PDF, Markdown, and Syntax-Highlighted Source Code before downloading full multi-GB files. |
| **Live Workspace** | E2EE Chat, Syntax-Highlighted Code Snippets, 1-click Clipboard Sharing, global `Ctrl+V` Screenshot Paste, and E2EE-renegotiated P2P WebRTC Screen & Audio Sharing. |
| **Resilience & Security** | Deterministic **Automatic Host Failover**, AirDrop-style **X25519 Sealed LAN Radar**, Waiting Room Knock-to-Join, rate-limited 210k-iter `PBKDF2-SHA256` Room Password, Room Self-Destruct TTL, and Burn-after-N-downloads. |

### CLI Options & Environment Variables

| CLI Flag | Environment Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `-p, --port <PORT>` | `TETHER_PORT` | `54321` | HTTP & WebSocket listening port |
| `-H, --host <IP>` | `TETHER_HOST` | `0.0.0.0` | Bind address (`127.0.0.1` for local-only) |
| `--public-url <URL>` | `TETHER_PUBLIC_URL` | — | Canonical domain/URL for QR & share links behind a proxy/tunnel |
| `--open` | — | `false` | Automatically open default browser on startup |
| `--app` | — | `false` | Launch in frameless Desktop App mode (Edge/Chrome `--app`) |
| `--no-lan-radar` | `TETHER_LAN_RADAR=false` | enabled | Disable same-subnet AirDrop-style LAN discovery |
| `--trust-proxy` | `TETHER_TRUST_PROXY=true` | `false` | Trust `CF-Connecting-IP` / `X-Forwarded-For` & emit HSTS behind HTTPS proxy |
| `--max-ws <N>` | `TETHER_MAX_WS` | `10000` | Maximum concurrent WebSocket peers |
| `--turn-host <HOST>` | `TETHER_TURN_HOST` | — | Optional Coturn server hostname/IP |
| `--turn-port <PORT>` | `TETHER_TURN_PORT` | `3478` | Optional Coturn port |
| `--turn-secret <STR>` | `TETHER_TURN_SECRET` | — | Coturn `--static-auth-secret` for ephemeral HMAC-SHA1 credentials |

### Build & Test From Source

```powershell
# Run JavaScript cryptography, QR, ZIP & highlighter unit tests
node --test tests/js/tether.test.mjs tests/js/e2e_server.test.mjs

# Run Rust signaling, Host Failover & TURN unit tests
cargo test

# Build size-optimized single release binary
cargo build --release
```

### Self-Hosting with Docker, Coturn & Caddy HTTPS

```bash
# Minimal single-container deployment on port 54321
docker compose up -d --build

# Full production stack with Coturn TURN relay + Caddy automatic HTTPS
TETHER_TRUST_PROXY=true \
TETHER_DOMAIN=tether.example.com \
TETHER_TURN_HOST=tether.example.com \
TETHER_TURN_SECRET=$(openssl rand -hex 32) \
docker compose --profile turn --profile https up -d --build
```
