# Bật thanh toán tự động (SePay + Cloudflare Worker)

Khi xong: khách quét QR → chuyển khoản → SePay báo về Worker → đơn được xác nhận, số suất +1,
trang tự hiện nút **Tải skill**. Hết suất → nút "Đã bán hết", không tạo được đơn. Skill giá 0đ → tải ngay.

## 1. SePay (my.sepay.vn)
1. Đăng ký, vào **Ngân hàng → Thêm tài khoản**: chọn **BIDV – cá nhân**, số 8834469979, kết nối API.
2. Tạo **tài khoản ảo (VA)**. BIDV cá nhân bắt buộc khách chuyển vào số VA thì SePay mới báo về. Ghi lại **số VA**.
3. **Công ty → Cấu hình chung → Cấu trúc mã thanh toán**: tiền tố `QS`, phần sau là **6 chữ số** (mã đơn dạng `QS482913`).

## 2. Cloudflare (dash.cloudflare.com, miễn phí)
1. **Storage & Databases → D1 → Create**: tên `h2dv`.
2. **Storage & Databases → KV → Create**: tên `h2dv-files`.
3. **Workers & Pages → Create → Worker**, tên `h2dv-shop` → **Deploy** → **Edit code**: xoá hết, dán toàn bộ `server/worker.js` → **Deploy**.
4. Mở Worker → **Settings → Bindings → Add**:
   - D1 database: tên biến `DB`, chọn `h2dv`
   - KV namespace: tên biến `FILES`, chọn `h2dv-files`
5. **Settings → Variables and Secrets → Add**:
   - `VA_NUMBER` (Text): số VA ở bước 1.2
   - `ADMIN_KEY` (Secret): mật khẩu trang quản trị, tự đặt
   - `SEPAY_SECRET` (Secret): lấy ở bước 3.2
6. Ghi lại địa chỉ Worker, dạng `https://h2dv-shop.<tên-bạn>.workers.dev`.

## 3. Webhook SePay
1. SePay → **Webhooks → Thêm webhook**:
   - URL: `https://h2dv-shop.<tên-bạn>.workers.dev/webhook/sepay`
   - Loại giao dịch: Tiền vào · Tài khoản: BIDV (VA vừa tạo)
   - Kiểu xác thực: **HMAC-SHA256**
2. Sao chép **Secret Key** (chỉ hiện 1 lần) → dán vào `SEPAY_SECRET` (bước 2.5) → Deploy lại Worker.
3. Bấm **Gửi thử** trong SePay: kết quả phải là thành công (`{"success": true}`).

## 4. Tải file plugin lên kho kín
Mở `https://h2dv-shop.<tên-bạn>.workers.dev/admin` → nhập `ADMIN_KEY` → chọn `quansu` → chọn file
`quansu-studio-plugin.zip` → **Tải lên**. Bấm **Xem** để kiểm tra: "file: có", "đã bán 7/15".

## 5. Bật trên trang web
Gửi địa chỉ Worker cho Claude (hoặc tự sửa `const SHOP_API = '';` trong `index.html` thành địa chỉ Worker, không có `/` ở cuối).

## Quản lý về sau
- Trang `/admin`: xem đơn, sửa số đã bán, tải bản plugin mới.
- Đổi giá / số suất / thêm skill: sửa khối `PLUGINS` đầu file `worker.js` và mảng `PLUGINS` trong `index.html`.
- Skill miễn phí: `price: 0` → bấm "Nhận skill" là tải ngay.

## Đăng nhập bằng email (mã xác minh, quên mật khẩu)
1. Tạo tài khoản **resend.com** → **Domains → Add domain** `h2dv.site` → thêm các bản ghi DNS (TXT/MX) mà Resend hiển thị vào trang quản lý DNS của nhà cung cấp tên miền (Tenten) → bấm **Verify**.
2. Resend → **API Keys → Create API key** (quyền Sending access).
3. Cloudflare → Worker `h2dv-shop` → Settings → Variables and Secrets:
   - `RESEND_API_KEY` (Secret): khoá API vừa tạo
   - `MAIL_FROM` (Text): `h2dv.site <no-reply@h2dv.site>`
4. Dán `server/worker.js` mới vào Worker → Deploy, rồi đưa `index.html` mới lên.
