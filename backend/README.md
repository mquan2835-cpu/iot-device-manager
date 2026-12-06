# Backend — IoT Device Manager (Bài 3)

Node.js + Express + MySQL + MQTT + Socket.io (đẩy dữ liệu realtime xuống Frontend).

## Cài đặt

```bash
cd /d D:\iot-device-manager\backend
npm install
```
File `.env` đã có sẵn, cấu hình cho máy dùng **XAMPP** (MySQL user `root`, không mật khẩu) và **Broker Mosquitto của Bài 2** (`mqtt://localhost:1999`, tài khoản MQTT điền vào `MQTT_USERNAME` / `MQTT_PASSWORD`).

## Tạo cơ sở dữ liệu

Mở XAMPP Control Panel → **Start** dòng MySQL → bấm **Admin** (mở phpMyAdmin) → tab **Import** → chọn `backend/db/schema.sql` → **Import**.

(Đã seed sẵn 1 user `quan@example.com` / mật khẩu `123456`, 3 thiết bị, 3 cảm biến — khớp Bài 1. Import lại nhiều lần không bị lỗi trùng.)

## Chạy server

```bash
node server.js
# (hoặc npm start — giống hệt)
# chế độ giả lập không cần board:  node server.js --demo
# khi phát triển (tự reload khi sửa code):  npm run dev
```

Server chạy tại `http://localhost:3000`:
- REST API: `http://localhost:3000/api/...` (đúng theo `docs/api-docs/openapi.yaml`)
- Kiểm tra nhanh: `curl http://localhost:3000/api/health`
- Realtime: Socket.io tại cùng cổng, các event Frontend nên lắng nghe:
  - `device:update` → `{ device_id, state }`
  - `sensor:update` → `{ sensor_id, type, value, unit, recorded_at }`
  - `action:update` → `{ action_id, device_id, status }` (`success` / `timeout` / `failed`)
  - `broker:status` → `{ online }` (Backend có đang kết nối MQTT Broker không)
  - `device:error` → `{ device_id?, message, topic }` (board báo lỗi qua `home/device/error`)

## Chạy web chung cổng 3000 (không cần `npm run dev` ở frontend)

Backend tự phục vụ luôn giao diện web nếu đã có bản build `frontend/dist`:

```bash
cd /d D:\iot-device-manager\backend
npm run web      # build giao diện rồi chạy Backend (1 lệnh)
```

Mở `http://localhost:3000` (giao diện) — API vẫn ở `http://localhost:3000/api/...`.
Sửa code giao diện xong thì chạy lại `npm run web` (hoặc `npm run build-web` rồi `npm start`).
Khi đang sửa giao diện nhiều, vẫn có thể dùng cách cũ: `npm run dev` ở frontend (cổng 5173).

## Cấu trúc thư mục

Toàn bộ code Backend nằm trong **1 file `server.js`**, chia thành 12 mục (xem mục lục ở đầu file):

```
backend/
├── db/schema.sql      # Bảng + seed (đồng bộ với docs/database-design.md)
├── .env               # Cấu hình MySQL, MQTT, JWT (copy từ .env.example)
├── package.json
└── server.js          # TẤT CẢ: cấu hình, bắt lỗi, MySQL, JWT, phân trang, MQTT,
                       #   API auth / users / devices / sensors / actions, khởi động server
```

## Luồng bật/tắt thiết bị (đúng Sequence Diagram ở Bài 1)

1. Frontend gọi `POST /api/devices/:id/action` → Backend `INSERT ActionHistory(status=pending)`.
2. Backend publish MQTT `home/device/:id/set`.
3. Hardware (thật hoặc mô phỏng ở Bài 2.1) xử lý, publish lại `home/device/:id/status`.
4. Phần MQTT trong `server.js` (mục 6) nhận được, `UPDATE Device.current_state`, `UPDATE ActionHistory` thành `success`, rồi emit `device:update` qua Socket.io để Frontend cập nhật ngay không cần tải lại trang.
5. Nếu không có phản hồi sau `ACTION_TIMEOUT_MS` (mặc định 5s), action tự chuyển sang `timeout`.
6. Nếu board báo lỗi lên `home/device/error`, action đang chờ của thiết bị đó chuyển sang `failed`.
7. Nếu Backend chưa kết nối được Broker, API trả `503` ngay, không ghi lệnh vào lịch sử.

## Test nhanh bằng Postman

Import `docs/api-docs/SmartHome_IoT.postman_collection.json`, chạy `Đăng nhập` trước để tự động lưu `token`, sau đó gọi các API khác.
