# Tether — Single-Binary P2P E2EE File Transfer, LAN Radar & Live Workspace

> **Zero-Cloud · Single Rust Executable · Post-Quantum Hybrid E2EE (`TH03`: `X-Wing` ML-KEM-768 + X25519) · Automatic Host Failover · AirDrop-Style LAN Radar · Live Media/Code Preview · P2P Screen Share**

![Phòng Tether trên máy tính ở chế độ tối, hiển thị mã QR, hai thiết bị kết nối qua LAN và hai tệp được chia sẻ](docs/screenshots/desktop.png)

*Mã QR trong ảnh chỉ dùng để minh họa và không chứa khóa phòng.* · [Xem giao diện di động](#tether-on-mobile)

---

## 🇻🇳 Giới thiệu (Tiếng Việt)

**Tether** là ứng dụng truyền file, thư mục, clipboard, đoạn code và chia sẻ màn hình **ngang hàng (Peer-to-Peer WebRTC)** siêu nhẹ, được đóng gói toàn bộ máy chủ điều phối tín hiệu (Signaling Server) và giao diện Web PWA vào **duy nhất 1 file thực thi Rust (`tether.exe`)**.

Tệp, tin nhắn và ảnh chụp màn hình được mã hóa bằng `TH03` trên kênh dữ liệu WebRTC. Video và âm thanh trực tiếp dùng DTLS-SRTP của WebRTC. Máy chủ Tether không lưu nội dung chia sẻ.

### Cộng tác trực tiếp trong Tether 1.2

![Hai thành viên dùng con trỏ có tên trên cùng màn hình, phía trên có thông báo ghi hình](docs/screenshots/meeting.png)

*Ảnh chụp một phòng thử nghiệm với dữ liệu minh họa. Bình và Linh có thể cùng chỉ lên biểu đồ mà không cần quyền điều khiển máy.*

- **Mic và webcam** mặc định tắt. Chọn **Bật mic** hoặc **Bật camera** trong phòng và cấp quyền cho từng thiết bị. Dùng ứng dụng Windows, localhost hoặc HTTPS. Nếu chưa nghe thấy người khác, chọn **Bật âm thanh**.
- **Con trỏ** cho phép từng người đánh dấu vị trí trên màn hình đang xem. Nhấp để tạo vòng sáng. Con trỏ tự ẩn khi ngừng di chuyển.
- **Ghi hình** lưu màn hình đang chọn và âm thanh đang phát trong phiên vào máy người ghi. Hãy xin phép các thành viên trước khi ghi. Tether hiện thông báo cho cả phòng. Chọn **Dừng ghi** và chờ tệp WebM hoặc MP4 tải xong trước khi thoát. Bản ghi tự kết thúc khi đổi nguồn, dừng chia sẻ hoặc đạt khoảng 512 MiB. Khung webcam và con trỏ phủ trên video không được ghép vào bản ghi.
- **Điều khiển từ xa** yêu cầu người chia sẻ mở Tether trên Windows với một màn hình và chọn chia sẻ toàn bộ màn hình. Người xem chọn **Điều khiển** trên thanh video. Nếu chưa đủ điều kiện, Tether sẽ giải thích ngay trên video. Đối chiếu tên và mã SAS trước khi đồng ý trong hộp thoại Windows. Chỉ cấp quyền cho người tin cậy vì họ có thể nhấp chuột, cuộn, gõ phím và thay đổi dữ liệu trên máy.

Mỗi lần cấp quyền có hiệu lực tối đa **5 phút** cho một người, kể cả khi thu nhỏ Tether xuống khay. Hộp thoại xác nhận yêu cầu điều khiển cũng hiện nổi trực tiếp trên màn hình ngay cả khi Tether đang ẩn ở khay hệ thống. Để ngắt ngay, bấm thanh báo ở đầu màn hình Windows, nhấn **Ctrl + Alt + F9** hoặc nhấp phải biểu tượng Tether và chọn **Thu hồi quyền điều khiển**. Người điều khiển có thể chọn **Ngắt quyền** hoặc nhấn **Esc**. Dừng chia sẻ, mất kết nối hoặc rời phòng cũng thu hồi quyền.

Trên điện thoại, nếu trình duyệt chặn phát có âm thanh, video sẽ bắt đầu ở chế độ tắt tiếng. Chạm biểu tượng loa để bật tiếng. Khi hình đang dừng, lần chạm đầu tiên chỉ tiếp tục phát video. Trong chế độ điều khiển, xoay ngang để hiện đủ các góc màn hình máy tính. Chọn biểu tượng mũi tên hai chiều để giữ tỷ lệ gốc.

### Chất lượng chia sẻ màn hình

Khi đang xem trên điện thoại, xoay ngang để phóng toàn màn hình, xoay dọc để trở về phòng. Bạn cũng có thể chạm trực tiếp vào video khi không dùng con trỏ hoặc điều khiển từ xa. Thanh điều khiển dưới video tự ẩn sau 2,5 giây. Chạm hoặc rê chuột để hiện lại và chọn biểu tượng thu nhỏ ở cuối thanh để thoát. Nếu trình duyệt giới hạn chế độ toàn màn hình, video sẽ phủ vùng hiển thị của trang. Thanh thông báo chia sẻ của trình duyệt có nút **Hide** riêng.

1. Chọn **Chất lượng** trước hoặc trong lúc chia sẻ. Ở chế độ **Tự động**, Tether điều chỉnh riêng cho từng người xem khi độ trễ, tỷ lệ mất gói, băng thông hoặc tải bộ mã hóa thay đổi.
2. Để giới hạn chất lượng gửi, chọn độ phân giải từ **480p đến 2160p** và tốc độ từ **10 đến 60 FPS**. Tether lưu lựa chọn trên thiết bị này. Kích thước nguồn và khả năng của trình duyệt có thể làm chất lượng thực tế thấp hơn.
3. Nhấn **Chia sẻ màn hình** và chọn nội dung muốn chia sẻ. Dưới video, mỗi kết nối hiển thị kích thước hình, FPS, tốc độ video (Mbps), độ trễ khứ hồi (RTT) và tỷ lệ mất gói. Dấu `—` cho biết chưa có số liệu. Đây là tốc độ video của phiên hiện tại, không phải tốc độ tối đa của đường truyền Internet.

Trên điện thoại nằm ngang, video toàn màn hình tự phóng để lấp viền đen. Tether giữ đúng tỷ lệ nên có thể cắt bớt hình ở mép. Chạm vào video và chọn biểu tượng mũi tên hai chiều cạnh nút thoát toàn màn hình để xem nguyên khung. Thay đổi này chỉ áp dụng cho người xem, không ảnh hưởng đến bản ghi hoặc người khác.

### Điểm nổi bật của Tether

1. **Siêu nhẹ — 1 File thực thi duy nhất (`Single Binary`)**
   - Không cần cài Python, Node.js hay Nginx để chạy. Toàn bộ HTML/CSS/JS/SVG/PWA được nhúng sẵn vào binary lúc biên dịch (`include_str!`) kèm `ETag` SHA-256 và `Content-Security-Policy` nghiêm ngặt.
   - Chạy chế độ **Desktop App** chỉ với `tether.exe --app` hoặc mở trình duyệt với `tether.exe --open`.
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

- **Windows**: Chạy bộ cài `Tether-Setup-1.2.5.exe` (hoặc giải nén bản portable `tether-1.2.5-windows-x86_64.zip`).
- **Ubuntu / Debian (`.deb`)**:
  ```bash
  sudo apt install ./tether_1.2.5_amd64.deb
  # Chế độ Desktop App:
  tether --app
  # Hoặc chạy nền dạng dịch vụ systemd (cấu hình tại /etc/default/tether):
  sudo systemctl enable --now tether
  ```
- **Linux tổng quát (Fedora, Arch, Alpine, RHEL, WSL — static binary)**:
  ```bash
  tar -xzf tether-1.2.5-linux-x86_64.tar.gz && cd tether-1.2.5-linux-x86_64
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

**Khay hệ thống trên Windows**

- Chạy `tether.exe` để khởi động máy chủ trong khay hệ thống, không hiện console. Nhấp trái vào biểu tượng Tether hoặc chạy `tether.exe --app` để mở cửa sổ.
- Windows chỉ chạy một Tether trong mỗi phiên đăng nhập. Mở lại từ shortcut, bản portable hoặc cổng khác sẽ đưa cửa sổ hiện có lên trước và giữ nguyên phòng. Muốn đổi cổng, chọn **Thoát** trước khi chạy lại. Tùy chọn `--open` mở trình duyệt với cổng của phiên đang chạy.
- Bấm **X** hoặc **Thu nhỏ** để ẩn cửa sổ và giữ kết nối với phòng. Nhấp lại biểu tượng để tiếp tục. Nếu chưa thấy biểu tượng, hãy mở mục **^** cạnh đồng hồ.
- **Ẩn cửa sổ vẫn tiếp tục phát màn hình.** Nhấp phải để kiểm tra trạng thái, dừng chia sẻ, mở cài đặt chất lượng, sao chép liên kết, hiện mã QR hoặc rời phòng. Các lệnh này áp dụng cho cửa sổ ứng dụng, độc lập với các tab trình duyệt.
- Mic, webcam và ghi hình đang bật vẫn hoạt động khi ẩn cửa sổ. Nhấp phải để tắt từng thiết bị, dừng và lưu bản ghi hoặc thu hồi quyền điều khiển.
- Khi cả hai máy dùng Tether 1.1 trở lên, chọn **Tạm dừng truyền tệp** hoặc **Tiếp tục truyền tệp** trong menu. Một phần dữ liệu đã gửi vào bộ đệm có thể vẫn đến đích sau khi tạm dừng.
- Nhấp phải vào biểu tượng rồi chọn **Thoát** để đóng cửa sổ, ngắt kết nối và dừng máy chủ.

Cửa sổ ứng dụng dùng Microsoft Edge WebView2 Runtime. Nếu thiếu WebView2, Tether mở giao diện bằng trình duyệt. Khi dùng trình duyệt (kể cả `--open`), đóng tab sẽ kết thúc phiên của tab đó. Máy chủ vẫn chạy trong khay hệ thống.

Truy cập `http://localhost:54321` trên máy tính hoặc dùng địa chỉ LAN của máy tính trên điện thoại cùng Wi-Fi, ví dụ `http://192.168.1.10:54321`.

---

## 🌐 English Overview

**Tether** is a zero-cloud, peer-to-peer E2EE file transfer and real-time collaboration studio compiled into a **single Rust binary** with an embedded web interface.

### Tether on mobile

| Share a room | Exchange files and code | Preview before downloading |
| :---: | :---: | :---: |
| ![Room link and QR code with two devices connected](docs/screenshots/mobile-room.png) | ![Shared files and a JavaScript snippet in the room chat](docs/screenshots/mobile-chat.png) | ![Preview of a shared PNG with copy and download controls](docs/screenshots/mobile-preview.png) |

### Key Capabilities

| Area | Details |
| :--- | :--- |
| **Runtime Footprint** | Single Rust executable (`axum` + `tokio`), with embedded assets. The Windows desktop window uses WebView2. |
| **E2EE Protocol (`TH03`)** | Post-Quantum Hybrid **X-Wing (`ML-KEM-768` + `X25519`)** KEM + `#key` URL fragment HKDF binding + dual `AES-256-GCM` / `ChaCha20-Poly1305` AEAD with 21-byte AAD headers & strict sequence counters. |
| **File Engine** | Credit-windowed (`16 MiB` window, `48 KiB` chunks) WebRTC DataChannels, 3-tier FS/OPFS/Blob sink with automatic exponential-backoff resume & 20s stall watchdog, streaming `SHA-256` integrity check, folder hierarchy preservation, and pure-JS `.zip` archiving. |
| **Live Preview** | Byte-range E2EE preview streaming for Images (with 1-click Copy Image / `Ctrl+C`), Video, Audio, PDF, Markdown, and Syntax-Highlighted Source Code before downloading full multi-GB files. |
| **Live Workspace** | Encrypted chat, syntax-highlighted code, clipboard sharing and screenshot paste. Live screen and audio use WebRTC DTLS-SRTP. |
| **Screen quality** | Per-viewer adaptation, manual resolution and FPS limits, live video bitrate, round-trip time and packet loss. |
| **Meetings** | Opt-in microphone and webcam over WebRTC, named pointers and local recording of the selected screen with audio. Ask participants first. The room sees a recording notice. Recordings stop at about 512 MiB or on a source change. |
| **Attended control** | Share an entire monitor from the single-monitor Windows desktop app. Verify the requester’s SAS and approve each session locally (the consent popup also appears topmost when Tether is minimized to the tray). The five-minute grant stays active in the tray while the stop bar is visible. Click that bar or press Ctrl + Alt + F9 to revoke. |
| **Windows tray** | Closing the desktop window keeps sharing active. Right-click to stop sharing, pause or resume file transfers, leave the room or quit. |
| **Resilience & Security** | Deterministic **Automatic Host Failover**, AirDrop-style **X25519 Sealed LAN Radar**, Waiting Room Knock-to-Join, rate-limited 210k-iter `PBKDF2-SHA256` Room Password, Room Self-Destruct TTL, and Burn-after-N-downloads. |

### CLI Options & Environment Variables

| CLI Flag | Environment Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `-p, --port <PORT>` | `TETHER_PORT` | `54321` | HTTP & WebSocket listening port |
| `-H, --host <IP>` | `TETHER_HOST` | `0.0.0.0` | Bind address (`127.0.0.1` for local-only) |
| `--public-url <URL>` | `TETHER_PUBLIC_URL` | — | Canonical domain/URL for QR & share links behind a proxy/tunnel |
| `--open` | — | `false` | Automatically open default browser on startup |
| `--app` | — | `false` | Open or restore the desktop window. On Windows with WebView2, close or minimize to hide it in the tray. Right-click the tray icon and choose **Thoát** to quit. |
| `--no-lan-radar` | `TETHER_LAN_RADAR=false` | enabled | Disable same-subnet AirDrop-style LAN discovery |
| `--trust-proxy` | `TETHER_TRUST_PROXY=true` | `false` | Trust `CF-Connecting-IP` / `X-Forwarded-For` & emit HSTS behind HTTPS proxy |
| `--max-ws <N>` | `TETHER_MAX_WS` | `10000` | Maximum concurrent WebSocket peers |
| `--turn-host <HOST>` | `TETHER_TURN_HOST` | — | Optional Coturn server hostname/IP |
| `--turn-port <PORT>` | `TETHER_TURN_PORT` | `3478` | Optional Coturn port |
| `--turn-secret <STR>` | `TETHER_TURN_SECRET` | — | Coturn `--static-auth-secret` for ephemeral HMAC-SHA1 credentials |

### Build & Test From Source

```powershell
# Run JavaScript cryptography, QR, ZIP & highlighter unit tests
node --test tests/js/*.test.mjs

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
