// Tether Bilingual Dictionary (VI / EN) + Reactive Theme (Auto / Dark / Light) & Language Manager

const DICT = {
  vi: {
    'meet.mic': 'Bật mic',
    'meet.mute': 'Tắt mic',
    'meet.camera': 'Bật camera',
    'meet.hide': 'Tắt camera',
    'meet.call': 'Mic & camera',
    'meet.listen': 'Bật âm thanh',
    'meet.join': 'Hãy vào phòng trước khi bật mic hoặc camera.',
    'meet.secure': 'Cần HTTPS hoặc localhost để dùng mic và camera.',
    'meet.denied': 'Quyền truy cập bị từ chối. Kiểm tra quyền mic và camera.',
    'meet.device': 'Không mở được thiết bị. Kiểm tra kết nối và thử lại.',
    'meet.failed': 'Không thể kết nối mic hoặc camera với thiết bị này.',
    'meet.live': 'Mic bật',
    'meet.silent': 'Mic tắt',
    'meet.pointer': 'Con trỏ',
    'meet.record': 'Ghi hình',
    'meet.finish': 'Dừng ghi',
    'meet.recording': 'Bạn đang ghi hình',
    'meet.recordBy': '{name} đang ghi hình',
    'meet.recError': 'Không thể ghi video trong trình duyệt này.',
    'meet.limit': 'Đã dừng và lưu bản ghi khi đạt 512 MiB. Bạn có thể bắt đầu bản ghi mới.',
    'meet.consent': 'Ghi màn hình đang chọn và âm thanh đang bật vào tệp trên máy này? Hãy xin phép mọi người trước. Cả phòng sẽ thấy thông báo ghi hình.',
    'meet.request': 'Xin điều khiển',
    'meet.control': 'Điều khiển',
    'meet.stopControl': 'Ngắt quyền',
    'meet.pending': 'Đã gửi yêu cầu. Chờ người chia sẻ xác nhận trên Windows.',
    'meet.timeout': 'Yêu cầu đã hết hạn sau 30 giây. Hãy gửi lại.',
    'meet.desktop': 'Máy chia sẻ cần mở Tether từ khay hệ thống Windows và chia sẻ từ cửa sổ ứng dụng.',
    'meet.monitor': 'Hãy nhờ người chia sẻ chọn Toàn bộ màn hình thay vì một cửa sổ hoặc tab.',
    'meet.displays': 'Máy chia sẻ cần dùng một màn hình duy nhất.',
    'meet.hiddenHost': 'Hãy nhờ người chia sẻ mở lại Tether từ khay hệ thống Windows.',
    'meet.connection': 'Chưa kết nối được với máy chia sẻ. Hãy mở lại phòng trên cả hai thiết bị.',
    'meet.unavailable': 'Máy chia sẻ chưa sẵn sàng. Cần Tether trên Windows và chia sẻ toàn bộ màn hình.',
    'meet.busy': 'Đang có yêu cầu khác hoặc vừa gửi yêu cầu. Hãy thử lại sau 15 giây.',
    'meet.hotkey': 'Windows không đăng ký được Ctrl + Alt + F9. Hãy kiểm tra xung đột phím tắt trên máy chia sẻ.',
    'meet.declined': 'Người chia sẻ đã từ chối yêu cầu.',
    'meet.approved': 'Đã cấp quyền. Chạm vào hình để nhấp chuột, bấm Ngắt quyền để dừng.',
    'meet.pointOnly': 'Con trỏ chỉ dùng để đánh dấu. Chọn Điều khiển để xin quyền dùng chuột.',
    'meet.revoke': 'Ngắt quyền · Ctrl+Alt+F9',
    'meet.release': 'Ngừng điều khiển',
    'meet.cancel': 'Hủy yêu cầu',
    'meet.driving': 'Đã cấp quyền. Nhấn Esc để ngắt kết nối điều khiển.',
    'meet.ended': 'Quyền điều khiển đã kết thúc hoặc bị từ chối.',
    'app.subtitle': 'Truyền file P2P hậu lượng tử từ một thiết bị đến nhiều thiết bị theo thời gian thực.',
    'nav.ws_online': 'Trực tuyến',
    'nav.ws_offline': 'Đang kết nối...',
    'nav.e2ee_verified': 'E2EE Hậu lượng tử (#key)',
    'nav.e2ee_unverified': 'Phòng chưa có #key',
    'nav.theme_auto': 'Tự động',
    'nav.theme_dark': 'Tối',
    'nav.theme_light': 'Sáng',
    'nav.theme_toggle': 'Đổi giao diện Tự động / Tối / Sáng',
    'nav.lang_toggle': 'Chuyển ngôn ngữ VI / EN',
    'nav.new_room': 'Phòng mới',
    'nav.join_room': 'Vào phòng',
    'nav.security': 'Bảo mật',

    'profile.your_name': 'Tên thiết bị',
    'profile.rename': 'Đổi tên',
    'profile.save': 'Lưu',
    'profile.cancel': 'Hủy',
    'profile.radar_label': 'Hiển thị trên LAN',
    'profile.radar_sub': 'Cho phép máy cùng Wi-Fi/LAN tìm thấy 1 chạm (kiểu AirDrop)',

    'radar.title': 'LAN Radar quanh đây',
    'radar.scanning': 'Đang quét mạng Wi-Fi/LAN… Mở Tether trên thiết bị khác cùng mạng để kết nối 1 chạm.',
    'radar.found': 'Tìm thấy {count} thiết bị cùng mạng Wi-Fi/LAN',
    'radar.disabled': 'Đã tắt hiển thị LAN Radar trên máy này.',
    'radar.invite_btn': 'Kết nối ngay',
    'radar.invite_sent': 'Đã gửi lời mời E2EE tới {name}!',
    'radar.incoming_title': '{name} muốn mở kết nối P2P với bạn',
    'radar.accept': 'Chấp nhận',
    'radar.decline': 'Bỏ qua',

    'room.connecting': 'Đang khởi tạo phòng bảo mật…',
    'room.waiting_peers': 'Đang chờ thiết bị tham gia…',
    'room.connected_peers': '{count} thiết bị đang kết nối · E2EE Hậu lượng tử',
    'room.share_hint': 'Chia sẻ link hoặc quét mã QR trên thiết bị cần nhận / gửi file.',
    'room.host_badge': 'CHỦ PHÒNG',
    'room.member_badge': 'THÀNH VIÊN',
    'room.waiting_badge': 'PHÒNG CHỜ',
    'room.epoch': 'Epoch #{epoch}',
    'room.ttl_left': 'Tự hủy sau {time}',
    'room.locked': 'Đã khóa phòng',
    'room.pw_on': 'Có mật khẩu',
    'room.approval_on': 'Phòng chờ',
    'room.copy_link': 'Sao chép link E2EE',
    'room.copied': 'Đã sao chép link E2EE!',
    'room.include_key': 'Đính kèm khóa #key trong QR & Link',
    'room.net_label': 'Địa chỉ chia sẻ (tự nhận diện):',
    'room.net_auto': 'Tự động',
    'room.net_local': 'Chỉ máy này',
    'room.net_public': 'Domain / Public',
    'room.join_modal_title': 'Tham gia phòng có sẵn',
    'room.join_desc': 'Dán đường dẫn phòng đầy đủ (kèm #key) hoặc mã slug phòng.',
    'room.join_placeholder': 'Ví dụ: abc-defg-hij#key hoặc đường dẫn phòng...',
    'room.join_btn': 'Vào phòng',
    'room.join_invalid': 'Mã phòng hoặc đường dẫn không hợp lệ.',

    'waiting.knocking_title': 'Đang đợi Chủ phòng phê duyệt…',
    'waiting.knocking_desc': 'Kênh mã hóa hậu lượng tử đã thiết lập. Chủ phòng sẽ đối chiếu mã SAS của bạn để duyệt vào.',
    'waiting.knocks_header': 'Yêu cầu xin vào phòng ({count})',
    'waiting.approve': 'Cho vào',
    'waiting.deny': 'Từ chối',

    'actions.send_files': 'Gửi file',
    'actions.send_folder': 'Chọn thư mục',
    'actions.security': 'Bảo mật',
    'actions.chat_code': 'Chat & Code',
    'actions.send_clipboard': 'Gửi Clipboard',
    'actions.screen_share': 'Chia sẻ màn hình',
    'actions.stop_screen': 'Dừng chia sẻ',

    'drop.overlay_title': 'Thả File hoặc Thư mục vào đây',
    'drop.overlay_sub': 'Truyền trực tiếp P2P · Mã hóa hậu lượng tử · Không lưu trên máy chủ',

    'files.title': 'Kho File',
    'files.download_all_zip': 'Tải tất cả (.ZIP)',
    'files.empty': 'Chưa có file nào. Kéo thả file, thư mục hoặc dán Ctrl+V bất cứ đâu trên trang này.',
    'files.owner_you': 'Bạn',
    'files.burn_badge': 'Tự hủy: {used}/{max}',
    'files.downloads_count': '{count} lượt tải',
    'files.preview': 'Xem thử',
    'files.download': 'Tải về',
    'files.cancel': 'Hủy',
    'files.remove': 'Gỡ',
    'files.queued': 'Đang xếp hàng (#{pos})…',
    'files.retrying': 'Tự nối lại ({attempt}/{max})…',
    'files.burned_toast': 'File "{name}" đã tự động hủy sau khi đủ số lượt tải!',
    'files.zipping': 'Đang gom và đóng gói thành tệp ZIP…',
    'files.zip_done': 'Đã đóng gói xong {count} file thành tệp ZIP!',

    'save.btn_title': 'Cài đặt thư mục hoặc cách lưu file tải về',
    'save.btn_default': 'Nơi lưu: Mặc định',
    'save.btn_folder': 'Lưu vào: {name}',
    'save.btn_ask': 'Nơi lưu: Hỏi mỗi lần',
    'save.modal_title': 'Cài đặt nơi lưu file',
    'save.modal_desc': 'Chọn cách lưu file tải về trên thiết bị này. Cài đặt được nhớ tự động cho các lần sau.',
    'save.unsupported_hint': 'Trình duyệt hoặc kết nối HTTP LAN hiện tại không hỗ trợ chọn thư mục trực tiếp (chỉ hỗ trợ trên Chrome/Edge qua localhost hoặc HTTPS). File tải về sẽ nằm trong thư mục Tải về mặc định (iPhone: App Tệp → Tải về).',
    'save.mode_folder_title': 'Lưu thẳng vào thư mục tự chọn',
    'save.mode_folder_desc': 'Ghi trực tiếp xuống ổ đĩa, giữ nguyên cấu trúc thư mục con và không cần chọn lại mỗi lần tải.',
    'save.no_folder': 'Chưa chọn thư mục',
    'save.pick_folder': 'Chọn thư mục…',
    'save.reset_folder': 'Gỡ',
    'save.mode_ask_title': 'Hỏi nơi lưu mỗi lần tải (Save As)',
    'save.mode_ask_desc': 'Mở hộp thoại chọn thư mục và tên file trước khi bắt đầu tải bất kỳ file nào.',
    'save.mode_default_title': 'Thư mục mặc định của trình duyệt',
    'save.mode_default_desc': 'Tải 1 chạm vào thư mục Downloads mặc định (file ≥ 100 MB tự hỏi nơi lưu để tiết kiệm RAM).',
    'save.folder_selected_toast': 'Đã chọn thư mục lưu: {name}',
    'save.folder_cleared_toast': 'Đã đặt lại về thư mục mặc định của trình duyệt.',
    'save.permission_denied': 'Chưa được cấp quyền ghi vào thư mục "{name}" — chuyển sang tải mặc định.',
    'save.saved_to_folder': 'Đã lưu "{file}" vào thư mục "{folder}"!',
    'save.saved_disk': 'Đã lưu "{file}" xuống ổ đĩa thành công!',

    'screen.title': 'Phát trực tiếp Màn hình & Âm thanh P2P',
    'screen.fullscreen': 'Toàn màn hình',
    'screen.exit_fullscreen': 'Thoát toàn màn hình',
    'screen.play': 'Phát video',
    'screen.resume': 'Chạm vào video để xem tiếp',
    'screen.pause': 'Tạm dừng video',
    'screen.mute': 'Tắt âm thanh',
    'screen.unmute': 'Bật âm thanh',
    'screen.volume': 'Âm lượng',
    'screen.fill': 'Phóng kín màn hình',
    'screen.fit': 'Xem nguyên khung',
    'screen.pip': 'PiP',
    'screen.local_tag': 'Màn hình của bạn',
    'screen.settings': 'Cài đặt chia sẻ màn hình',
    'screen.quality': 'Chất lượng',
    'transfer.paused': 'Đã tạm dừng truyền tệp',
    'transfer.resume_now': 'Tiếp tục',
    'screen.resolution': 'Độ phân giải',
    'screen.adaptive': 'Tự điều chỉnh theo kết nối của từng người xem. FPS đã chọn là giới hạn tối đa.',
    'screen.fixed': 'Giới hạn áp dụng cho tất cả người xem. Chất lượng thực tế phụ thuộc nguồn phát và kết nối.',
    'screen.wait': 'Chờ người xem để đo tốc độ video và độ trễ.',
    'screen.sent': 'Gửi tới',
    'screen.received': 'Nhận từ',
    'screen.loss': 'Mất gói',
    'screen.unsupported': 'Trình duyệt tự quản lý chất lượng',
    'room.left': 'Đã rời phòng. Chọn Phòng mới hoặc Vào phòng để tiếp tục.',
    'screen.remote_tag': 'Màn hình từ {name}',

    'feed.title': 'Chat · Code · Clipboard · Ảnh dán',
    'feed.hide': 'Thu gọn',
    'feed.mode_chat': 'Tin nhắn',
    'feed.mode_code': 'Đoạn Code',
    'feed.placeholder_chat': 'Nhập tin nhắn E2EE hoặc nhấn Ctrl+V để dán ảnh chụp màn hình / code…',
    'feed.placeholder_code': 'Dán mã nguồn vào đây — tự động nhận diện ngôn ngữ & tô màu cú pháp…',
    'feed.send': 'Gửi',
    'feed.empty': 'Mọi tin nhắn, clipboard, đoạn code và ảnh chụp đều truyền thẳng P2P có mã hóa.',
    'feed.copy': 'Chép',
    'feed.copy_image': 'Chép ảnh',
    'feed.kind_clipboard': 'CLIPBOARD',
    'feed.kind_screenshot': 'ẢNH DÁN',
    'feed.kind_code': 'CODE',

    'members.title': 'Thiết bị trong phòng',
    'members.you': '(Bạn)',
    'members.kick': 'Đuổi',
    'members.sas_hint': 'Mã xác thực SAS 6 số chống nghe lén MITM',

    'sec.modal_title': 'Chính sách Bảo mật Phòng (Host)',
    'sec.require_approval': 'Phòng chờ (Knock-to-Join — Host phải duyệt khách mới)',
    'sec.locked': 'Khóa phòng (Chặn mọi người mới tham gia)',
    'sec.password_label': 'Mật khẩu phòng (PBKDF2-SHA256 · 210.000 vòng)',
    'sec.password_placeholder': 'Để trống nếu giữ nguyên / nhập mật khẩu mới…',
    'sec.clear_password': 'Gỡ mật khẩu hiện tại',
    'sec.max_downloads': 'Giới hạn lượt tải mỗi file (0 = Không giới hạn, tự hủy khi đủ)',
    'sec.max_members': 'Số thiết bị tối đa trong phòng',
    'sec.ttl_label': 'Hẹn giờ tự hủy phòng (TTL)',
    'sec.ttl_keep': 'Giữ nguyên hiện tại',
    'sec.ttl_none': 'Không tự hủy (Vô thời hạn)',
    'sec.ttl_15m': '15 phút',
    'sec.ttl_1h': '1 giờ',
    'sec.ttl_6h': '6 giờ',
    'sec.ttl_24h': '24 giờ',
    'sec.apply': 'Áp dụng',
    'sec.close': 'Đóng',
    'sec.saved_toast': 'Đã cập nhật chính sách bảo mật cho toàn phòng!',

    'pw.modal_title': 'Phòng yêu cầu Mật khẩu E2EE',
    'pw.desc': 'Xác thực Challenge-Response PBKDF2 trực tiếp với Chủ phòng (máy chủ không biết mật khẩu).',
    'pw.placeholder': 'Nhập mật khẩu phòng…',
    'pw.submit': 'Mở khóa vào phòng',
    'pw.invalid': 'Mật khẩu không đúng, vui lòng thử lại!',
    'pw.rate_limited': 'Thử sai quá nhiều lần — vui lòng đợi {sec} giây rồi thử lại!',

    'preview.modal_title': 'Xem trực tiếp P2P trước khi tải',
    'preview.loading': 'Đang stream bản xem thử E2EE trực tiếp từ máy người gửi…',
    'preview.truncated': 'Đang hiển thị {shown} đầu tiên trên tổng {total} — bấm Tải về để lấy trọn file.',
    'preview.unsupported': 'Định dạng này chưa hỗ trợ xem trực tiếp. Bạn có thể tải trọn file về máy.',
    'preview.download_full': 'Tải trọn file',
    'preview.copy_image': 'Sao chép ảnh',
    'preview.copy_image_ok': 'Đã sao chép ảnh vào Clipboard!',
    'preview.copy_image_http_hint': 'Trình duyệt chỉ hỗ trợ sao chép ảnh 1 chạm trên localhost hoặc HTTPS — trên HTTP LAN hãy chuột phải hoặc nhấn giữ ảnh để sao chép.',
    'preview.copy_image_fail': 'Không thể sao chép ảnh vào Clipboard trên trình duyệt này.',

    'footer.privacy': 'Tệp và tin nhắn dùng TH03. Video và âm thanh trực tiếp dùng WebRTC DTLS-SRTP. Máy chủ không lưu nội dung.',

    'toast.failover_you': 'Chủ phòng cũ đã thoát — Bạn đã tự động kế nhiệm làm Chủ phòng!',
    'toast.failover_other': 'Chủ phòng cũ đã thoát — {name} đã tự động kế nhiệm làm Chủ phòng!',
    'toast.kicked': 'Bạn đã bị từ chối hoặc mời rời khỏi phòng.',
    'toast.expired': 'Phòng đã hết thời gian tồn tại (TTL) và tự động hủy.',
    'toast.clipboard_empty': 'Clipboard trống hoặc trình duyệt chưa cấp quyền đọc Clipboard.',
    'toast.clipboard_sent': 'Đã gửi nội dung Clipboard vào phòng!',
    'toast.screenshot_sent': 'Đã dán và gửi ảnh chụp màn hình E2EE!',
    'toast.security_alert': 'Cảnh báo bảo mật: Sai lệch chữ ký DTLS SDP từ {peerId}!',
    'toast.renamed': 'Đã cập nhật tên thiết bị!',
    'toast.new_room': 'Đã tạo phòng mới và sao chép link E2EE!',
  },

  en: {
    'meet.mic': 'Turn on mic',
    'meet.mute': 'Mute mic',
    'meet.camera': 'Start camera',
    'meet.hide': 'Stop camera',
    'meet.call': 'Voice & video',
    'meet.listen': 'Play audio',
    'meet.join': 'Join a room before turning on the mic or camera.',
    'meet.secure': 'Mic and camera require HTTPS or localhost.',
    'meet.denied': 'Access denied. Check microphone and camera permissions.',
    'meet.device': 'Device unavailable. Check the connection and try again.',
    'meet.failed': 'Could not connect audio or video with this device.',
    'meet.live': 'Mic on',
    'meet.silent': 'Mic off',
    'meet.pointer': 'Pointers',
    'meet.record': 'Record',
    'meet.finish': 'Stop recording',
    'meet.recording': 'You are recording',
    'meet.recordBy': '{name} is recording',
    'meet.recError': 'Video recording is unavailable in this browser.',
    'meet.limit': 'Recording stopped and saved at 512 MiB. You can start another recording.',
    'meet.consent': 'Save the selected screen and active audio locally? Ask everyone first. All room members will see a recording notice.',
    'meet.request': 'Request control',
    'meet.control': 'Control',
    'meet.stopControl': 'Release',
    'meet.pending': 'Request sent. Waiting for confirmation on Windows.',
    'meet.timeout': 'The request expired after 30 seconds. Try again.',
    'meet.desktop': 'The presenter must open Tether from the Windows tray and share from that app.',
    'meet.monitor': 'Ask the presenter to share their entire screen instead of a tab or window.',
    'meet.displays': 'The presenter needs a single display to allow control.',
    'meet.hiddenHost': 'Ask the presenter to reopen Tether from the Windows tray.',
    'meet.connection': 'The presenter is disconnected. Reopen the room on both devices.',
    'meet.unavailable': 'Control requires the Windows app sharing an entire monitor.',
    'meet.busy': 'Another request is pending or was recently sent. Try again in 15 seconds.',
    'meet.hotkey': 'Windows could not register Ctrl + Alt + F9. Check for a conflicting shortcut on the presenter’s computer.',
    'meet.declined': 'The presenter declined your request.',
    'meet.approved': 'Control granted. Tap the picture to click and select Release to stop.',
    'meet.pointOnly': 'Pointers only mark a location. Select Control to request mouse access.',
    'meet.revoke': 'Revoke · Ctrl+Alt+F9',
    'meet.release': 'Release control',
    'meet.cancel': 'Cancel request',
    'meet.driving': 'Control granted. Press Esc to release.',
    'meet.ended': 'Control ended or was declined.',
    'app.subtitle': 'Post-quantum P2P file transfer from one device to many in real time.',
    'nav.ws_online': 'Online',
    'nav.ws_offline': 'Connecting…',
    'nav.e2ee_verified': 'PQ E2EE Verified (#key)',
    'nav.e2ee_unverified': 'Unkeyed Room',
    'nav.theme_auto': 'Auto',
    'nav.theme_dark': 'Dark',
    'nav.theme_light': 'Light',
    'nav.theme_toggle': 'Switch Theme Auto / Dark / Light',
    'nav.lang_toggle': 'Switch Language VI / EN',
    'nav.new_room': 'New room',
    'nav.join_room': 'Join room',
    'nav.security': 'Security',

    'profile.your_name': 'Device name',
    'profile.rename': 'Change name',
    'profile.save': 'Save',
    'profile.cancel': 'Cancel',
    'profile.radar_label': 'Discoverable on LAN',
    'profile.radar_sub': 'Allow 1-click nearby discovery on the same Wi-Fi/LAN (AirDrop style)',

    'radar.title': 'Nearby LAN Radar',
    'radar.scanning': 'Scanning local Wi-Fi/LAN… Open Tether on another device on the same network for 1-click pairing.',
    'radar.found': '{count} nearby device(s) on your Wi-Fi/LAN',
    'radar.disabled': 'LAN Radar discovery is turned off on this device.',
    'radar.invite_btn': 'Send invite',
    'radar.invite_sent': 'Sent sealed E2EE invite to {name}!',
    'radar.incoming_title': '{name} wants to open a P2P link with you',
    'radar.accept': 'Accept',
    'radar.decline': 'Dismiss',

    'room.connecting': 'Setting up encrypted room…',
    'room.waiting_peers': 'Waiting for people to join…',
    'room.connected_peers': '{count} connected · Post-Quantum E2EE',
    'room.share_hint': 'Share the link or scan the QR code on the devices you want to send files to.',
    'room.host_badge': 'HOST',
    'room.member_badge': 'MEMBER',
    'room.waiting_badge': 'WAITING',
    'room.epoch': 'Epoch #{epoch}',
    'room.ttl_left': 'Expires in {time}',
    'room.locked': 'Locked',
    'room.pw_on': 'Password',
    'room.approval_on': 'Lobby',
    'room.copy_link': 'Copy E2EE link',
    'room.copied': 'Copied E2EE link!',
    'room.include_key': 'Include #key secret in QR & link',
    'room.net_label': 'Share address (auto-detected):',
    'room.net_auto': 'Auto',
    'room.net_local': 'This device only',
    'room.net_public': 'Domain / Public',
    'room.join_modal_title': 'Join an existing room',
    'room.join_desc': 'Paste the full room link (with #key) or a room slug.',
    'room.join_placeholder': 'e.g. abc-defg-hij#key or full room URL…',
    'room.join_btn': 'Join room',
    'room.join_invalid': 'Invalid room slug or URL.',

    'waiting.knocking_title': 'Waiting for Host approval…',
    'waiting.knocking_desc': 'Post-quantum encrypted channel is ready. The Host can verify your SAS code and admit you.',
    'waiting.knocks_header': 'Waiting Room Requests ({count})',
    'waiting.approve': 'Admit',
    'waiting.deny': 'Deny',

    'actions.send_files': 'Send files',
    'actions.send_folder': 'Send folder',
    'actions.security': 'Security',
    'actions.chat_code': 'Chat & Code',
    'actions.send_clipboard': 'Send clipboard',
    'actions.screen_share': 'Screen share',
    'actions.stop_screen': 'Stop sharing',

    'drop.overlay_title': 'Drop Files or Folders Anywhere',
    'drop.overlay_sub': 'Direct P2P streaming · Post-quantum E2EE · Zero cloud storage',

    'files.title': 'Files',
    'files.download_all_zip': 'Download all (.ZIP)',
    'files.empty': 'No files yet. Drop files, folders, or paste screenshots via Ctrl+V anywhere on this page.',
    'files.owner_you': 'You',
    'files.burn_badge': 'Burn: {used}/{max}',
    'files.downloads_count': '{count} downloads',
    'files.preview': 'Preview',
    'files.download': 'Download',
    'files.cancel': 'Cancel',
    'files.remove': 'Remove',
    'files.queued': 'Queued (#{pos})…',
    'files.retrying': 'Auto-resuming ({attempt}/{max})…',
    'files.burned_toast': '"{name}" reached its download limit and auto-destructed!',
    'files.zipping': 'Streaming and archiving files into ZIP…',
    'files.zip_done': 'Archived {count} files into ZIP!',

    'save.btn_title': 'Configure download folder or save behavior',
    'save.btn_default': 'Save to: Default',
    'save.btn_folder': 'Save to: {name}',
    'save.btn_ask': 'Save to: Ask each time',
    'save.modal_title': 'Download Save Location',
    'save.modal_desc': 'Choose where downloaded files are saved on this device. Your choice is remembered automatically.',
    'save.unsupported_hint': 'Direct folder picking is unavailable in this browser or plain-HTTP LAN context (requires Chrome/Edge on localhost or HTTPS). Downloads go to your browser default Downloads folder (iPhone: Files app → Downloads).',
    'save.mode_folder_title': 'Save directly to a chosen folder',
    'save.mode_folder_desc': 'Streams straight to disk, preserves subfolders, and skips repeated Save dialogs.',
    'save.no_folder': 'No folder selected',
    'save.pick_folder': 'Choose folder…',
    'save.reset_folder': 'Clear',
    'save.mode_ask_title': 'Ask where to save every file (Save As)',
    'save.mode_ask_desc': 'Opens the Save dialog before downloading any file.',
    'save.mode_default_title': 'Browser default Downloads folder',
    'save.mode_default_desc': '1-click download to your browser Downloads folder (files ≥ 100 MB prompt Save As to stay zero-RAM).',
    'save.folder_selected_toast': 'Save folder set to: {name}',
    'save.folder_cleared_toast': 'Reset to browser default Downloads folder.',
    'save.permission_denied': 'Write permission for "{name}" was denied — falling back to default download.',
    'save.saved_to_folder': 'Saved "{file}" into "{folder}"!',
    'save.saved_disk': 'Saved "{file}" directly to disk!',

    'screen.title': 'Live P2P Screen & Audio Stream',
    'screen.fullscreen': 'Fullscreen',
    'screen.exit_fullscreen': 'Exit fullscreen',
    'screen.play': 'Play video',
    'screen.resume': 'Tap the video to resume',
    'screen.pause': 'Pause video',
    'screen.mute': 'Mute video',
    'screen.unmute': 'Unmute video',
    'screen.volume': 'Volume',
    'screen.fill': 'Fill screen',
    'screen.fit': 'Show entire frame',
    'screen.pip': 'PiP',
    'screen.local_tag': 'Your screen',
    'screen.settings': 'Screen sharing settings',
    'screen.quality': 'Quality',
    'transfer.paused': 'File transfers paused',
    'transfer.resume_now': 'Resume',
    'screen.resolution': 'Resolution',
    'screen.adaptive': 'Adapts to each viewer’s connection. Your FPS selection sets an upper limit.',
    'screen.fixed': 'Limits apply to all viewers. Actual quality depends on the source and connection.',
    'screen.wait': 'Waiting for a viewer to measure video bitrate and latency.',
    'screen.sent': 'To',
    'screen.received': 'From',
    'screen.loss': 'Loss',
    'screen.unsupported': 'Browser manages quality',
    'room.left': 'You left the room. Create or join a room to continue.',
    'screen.remote_tag': 'Screen from {name}',

    'feed.title': 'Chat · Code · Clipboard · Screenshots',
    'feed.hide': 'Hide',
    'feed.mode_chat': 'Message',
    'feed.mode_code': 'Code Snippet',
    'feed.placeholder_chat': 'Type an E2EE message or press Ctrl+V to paste a screenshot / code…',
    'feed.placeholder_code': 'Paste source code here — automatic language detection & syntax highlighting…',
    'feed.send': 'Send',
    'feed.empty': 'Messages, clipboard text, highlighted code, and screenshots travel directly P2P over AEAD.',
    'feed.copy': 'Copy',
    'feed.copy_image': 'Copy image',
    'feed.kind_clipboard': 'CLIPBOARD',
    'feed.kind_screenshot': 'SCREENSHOT',
    'feed.kind_code': 'CODE',

    'members.title': 'People',
    'members.you': '(You)',
    'members.kick': 'Kick',
    'members.sas_hint': '6-digit anti-MITM SAS verification code',

    'sec.modal_title': 'Room Security Policy (Host)',
    'sec.require_approval': 'Waiting Room (Knock-to-Join — Host must approve new guests)',
    'sec.locked': 'Lock Room (Reject all new join attempts)',
    'sec.password_label': 'Room Password (PBKDF2-SHA256 · 210,000 iterations)',
    'sec.password_placeholder': 'Leave blank to keep current / enter new password…',
    'sec.clear_password': 'Remove existing password',
    'sec.max_downloads': 'Per-file download limit (0 = Unlimited, auto-burn on limit)',
    'sec.max_members': 'Maximum devices in room',
    'sec.ttl_label': 'Room Self-Destruct Timer (TTL)',
    'sec.ttl_keep': 'Keep current timer',
    'sec.ttl_none': 'Never expire',
    'sec.ttl_15m': '15 minutes',
    'sec.ttl_1h': '1 hour',
    'sec.ttl_6h': '6 hours',
    'sec.ttl_24h': '24 hours',
    'sec.apply': 'Apply policy',
    'sec.close': 'Close',
    'sec.saved_toast': 'Security policy updated and replicated to peers!',

    'pw.modal_title': 'E2EE Room Password Required',
    'pw.desc': 'Zero-knowledge PBKDF2 challenge-response directly with the Host.',
    'pw.placeholder': 'Enter room password…',
    'pw.submit': 'Unlock room',
    'pw.invalid': 'Incorrect password, please try again!',
    'pw.rate_limited': 'Too many wrong attempts — please wait {sec}s and try again!',

    'preview.modal_title': 'Live P2P Preview Before Download',
    'preview.loading': 'Streaming E2EE preview slice directly from sender…',
    'preview.truncated': 'Showing first {shown} of {total} — click Download for the full file.',
    'preview.unsupported': 'Live preview is unavailable for this format. Download the full file below.',
    'preview.download_full': 'Download full file',
    'preview.copy_image': 'Copy image',
    'preview.copy_image_ok': 'Image copied to clipboard!',
    'preview.copy_image_http_hint': '1-click image copy requires localhost or HTTPS — on plain HTTP LAN, right-click or long-press the image to copy.',
    'preview.copy_image_fail': 'Could not copy image to clipboard in this browser.',

    'footer.privacy': 'Files and messages use TH03. Live video and audio use WebRTC DTLS-SRTP. The server stores no shared content.',

    'toast.failover_you': 'Previous Host disconnected — You automatically inherited the Host Crown!',
    'toast.failover_other': 'Previous Host disconnected — {name} automatically became the new Host!',
    'toast.kicked': 'You were denied entry or removed from the room.',
    'toast.expired': 'Room TTL expired and self-destructed.',
    'toast.clipboard_empty': 'Clipboard is empty or clipboard read permission was denied.',
    'toast.clipboard_sent': 'Sent clipboard content to the room!',
    'toast.screenshot_sent': 'Pasted and sent E2EE screenshot!',
    'toast.security_alert': 'Security Alert: DTLS SDP signature mismatch from {peerId}!',
    'toast.renamed': 'Device name updated!',
    'toast.new_room': 'Created new room and copied E2EE link!',
  },
};

const THEME_CYCLE = ['auto', 'dark', 'light'];

function safeStorageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

let currentLang = safeStorageGet('tether.lang') ||
  ((navigator.language || '').toLowerCase().startsWith('vi') ? 'vi' : 'en');
if (!DICT[currentLang]) currentLang = 'vi';

let currentTheme = safeStorageGet('tether.theme') || 'auto';
if (!THEME_CYCLE.includes(currentTheme)) currentTheme = 'auto';

export function getLang() {
  return currentLang;
}

export function getTheme() {
  return currentTheme;
}

export function t(key, vars = {}) {
  const table = DICT[currentLang] || DICT.vi;
  let str = table[key] ?? DICT.en[key] ?? key;
  for (const [k, v] of Object.entries(vars)) {
    str = str.replaceAll(`{${k}}`, String(v));
  }
  return str;
}

export function applyI18nToDom(root = document) {
  document.documentElement.lang = currentLang;
  for (const el of root.querySelectorAll('[data-i18n]')) {
    el.textContent = t(el.getAttribute('data-i18n'));
  }
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    el.setAttribute('placeholder', t(el.getAttribute('data-i18n-placeholder')));
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    el.setAttribute('title', t(el.getAttribute('data-i18n-title')));
  }
  const langLabel = document.getElementById('lang-label');
  if (langLabel) langLabel.textContent = currentLang.toUpperCase();
  applyThemeToDom();
}

export function setLang(lang) {
  if (!DICT[lang]) return;
  currentLang = lang;
  try { localStorage.setItem('tether.lang', lang); } catch {}
  applyI18nToDom();
}

export function toggleLang() {
  setLang(currentLang === 'vi' ? 'en' : 'vi');
}

export function applyThemeToDom() {
  document.documentElement.setAttribute('data-theme', currentTheme);
  const labelEl = document.getElementById('theme-label');
  if (labelEl) {
    labelEl.textContent = t(`nav.theme_${currentTheme}`);
  }
  const iconUse = document.getElementById('theme-icon-use');
  if (iconUse) {
    const iconId = currentTheme === 'dark' ? '#i-moon' : currentTheme === 'light' ? '#i-sun' : '#i-auto';
    iconUse.setAttribute('href', iconId);
  }
}

export function toggleTheme() {
  const nextIdx = (THEME_CYCLE.indexOf(currentTheme) + 1) % THEME_CYCLE.length;
  currentTheme = THEME_CYCLE[nextIdx];
  try { localStorage.setItem('tether.theme', currentTheme); } catch {}
  applyThemeToDom();
}
