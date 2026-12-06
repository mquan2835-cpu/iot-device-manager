# Đồ án IoT và Ứng dụng — Hệ thống IoT giám sát và điều khiển thiết bị (SmartHome IoT)

Sinh viên: **Đỗ Minh Quân** — B23DCAT246 — Nhóm 13 — GVHD: TS. Nguyễn Quốc Uy

Stack: ESP32-C3 Super Mini (firmware Arduino) · MQTT Broker Mosquitto (cổng 1999, có tài khoản) ·
Backend Node.js + Express + MySQL (XAMPP) + Socket.io · Frontend React + Vite.

4 thiết bị (LED): Đèn phòng khách, Quạt phòng khách, Điều hòa phòng ngủ, Đèn phòng ngủ.
4 cảm biến: nhiệt độ, độ ẩm (I2C), ánh sáng (TEMT6000), và 1 cảm biến "ngẫu nhiên" do Backend tự sinh.

## Cấu trúc thư mục

```
iot-device-manager/
├── docs/                 # Bài 1: Use case, CSDL, Sequence Diagram, kiến trúc
│   └── api-docs/         #   openapi.yaml + SmartHome_IoT.postman_collection.json
├── design/               # Bài 1: mockup giao diện (bản Figma: xem link ở trang Profile)
├── mqtt-simulation/      # Bài 2.1: mô phỏng MQTT bằng 3 Terminal
├── hardware/             # Bài 2.2: firmware ESP32-C3 / ESP8266 + sơ đồ đấu nối (wiring.md)
├── backend/              # Bài 3: toàn bộ Backend trong 1 file server.js + db/schema.sql
├── frontend/             # Bài 3: giao diện React (Dashboard, Data Sensor, Action History, Profile)
└── report/               # Báo cáo Bài 1, Bài 2 và báo cáo tổng kết (PDF nộp bài)
```

## Cách chạy

1. XAMPP: **Start** MySQL (lần đầu: phpMyAdmin → Import `backend/db/schema.sql`).
2. Broker: `cd /d "C:\Program Files\mosquitto"` → `mosquitto -c D:\mosquitto.conf -v`
3. Giao diện (chỉ khi mới tải về hoặc vừa sửa code giao diện): `cd /d D:\iot-device-manager\frontend` → `npm run build`
4. Backend: `cd /d D:\iot-device-manager\backend` → `node server.js` → mở **http://localhost:3000**
5. Cắm board ESP32-C3, đăng nhập `quan@example.com` / `123456`.

Lần đầu: chạy `npm install` trong `backend` và `frontend`; tạo `backend/.env` từ `backend/.env.example`.
Không có board: `node server.js --demo` (bật/tắt luôn thành công, không cần Broker).

## Liên kết

- GitHub: https://github.com/mquan2835-cpu/iot-device-manager
- Figma: https://www.figma.com/design/tuaFKhQjuFKvX2I5E5g0yv/SmartHome-IoT---UI?node-id=1-26
- API: `docs/api-docs/openapi.yaml`, Postman: `docs/api-docs/SmartHome_IoT.postman_collection.json`
- Báo cáo: `report/BaoCao_BTL_IoT_DoMinhQuan_B23DCAT246.pdf`
