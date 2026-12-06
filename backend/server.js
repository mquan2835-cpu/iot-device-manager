// =====================================================================
//  BACKEND — IoT Device Manager (Bài 3) — toàn bộ trong 1 file, xếp theo LUỒNG
//  Chạy:  cd /d D:\iot-device-manager\backend   rồi   node server.js
//  Chế độ giả lập (không cần board): node server.js --demo
//
//  Mục lục (tìm nhanh bằng Ctrl+F gõ tên mục, vd "LUỒNG 3"):
//   PHẦN A. NỀN TẢNG DÙNG CHUNG
//     A1. Cấu hình (.env, thư viện)        A2. Bắt lỗi async của mọi API
//     A3. Kết nối MySQL                     A4. Đăng nhập: JWT + requireAuth
//     A5. Phân trang                        A6. Tìm theo thời gian
//     A7. Kết nối MQTT (Mosquitto) + phân loại bản tin đến
//   LUỒNG 0. Đăng ký / Đăng nhập                       POST /api/auth/...
//   LUỒNG 1. Dữ liệu cảm biến -> 4 ô Dashboard         MQTT home/sensor/data, GET /api/sensors/latest
//   LUỒNG 2 + 5. Biểu đồ Dashboard + trang Data Sensor  GET /api/sensors/search
//   LUỒNG 3. Bật/tắt thiết bị                          POST /api/devices/:id/action, MQTT .../set, .../status
//   LUỒNG 4. Trang Action History                      GET /api/actions
//   LUỒNG 6. Trang Profile                             GET/PUT /api/users/me
//   PHẦN Z. KHỞI ĐỘNG SERVER: Express + Socket.io + giao diện web (cổng 3000)
// =====================================================================

// =====================================================================
// PHẦN A. NỀN TẢNG DÙNG CHUNG
// =====================================================================

// ---------- A1. Cấu hình — đọc file .env (phải chạy lệnh ở thư mục backend) ----------
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const mysql = require('mysql2/promise');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const mqttLib = require('mqtt');

const ACTION_TIMEOUT_MS = Number(process.env.ACTION_TIMEOUT_MS) || 5000;

// ---------- A2. Bắt lỗi async của mọi API ----------
// Express 4 KHÔNG tự bắt lỗi xảy ra trong hàm async (vd: quên Start MySQL trong XAMPP)
// -> request bị treo, web quay mãi, terminal in ra cả trang lỗi dài.
// Đoạn này bọc mọi hàm xử lý của router: có lỗi thì chuyển vào middleware báo lỗi ở PHẦN Z,
// web nhận được câu báo lỗi dễ hiểu ngay lập tức.
// Phải chạy TRƯỚC khi tạo các router ở các LUỒNG bên dưới.
function wrap(fn) {
  // Bỏ qua: không phải hàm, middleware báo lỗi (4 tham số), router con (có .stack)
  if (typeof fn !== 'function' || fn.length === 4 || fn.stack) return fn;
  return function wrapped(req, res, next) {
    try {
      const result = fn(req, res, next);
      if (result && typeof result.catch === 'function') result.catch(next);
    } catch (err) {
      next(err);
    }
  };
}

for (const method of ['get', 'post', 'put', 'patch', 'delete', 'use']) {
  const original = express.Router[method];
  express.Router[method] = function patched(...args) {
    return original.apply(this, args.map(wrap));
  };
}

// ---------- A3. Kết nối MySQL (XAMPP) ----------
const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: process.env.DB_PORT || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'iot_device_manager',
  waitForConnections: true,
  connectionLimit: 10,
  dateStrings: true,
});

// ---------- A4. Đăng nhập: JWT + kiểm tra token (requireAuth) ----------
const SECRET = process.env.JWT_SECRET || 'dev_secret_change_me';
const EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';

function signToken(payload) {
  return jwt.sign(payload, SECRET, { expiresIn: EXPIRES_IN });
}

function verifyToken(token) {
  return jwt.verify(token, SECRET);
}

function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    return res.status(401).json({ message: 'Thiếu Bearer token' });
  }

  try {
    const decoded = verifyToken(token);
    req.user = decoded; // { id, email, role }
    next();
  } catch (err) {
    return res.status(401).json({ message: 'Token không hợp lệ hoặc đã hết hạn' });
  }
}

// ---------- A5. Phân trang ----------
// ?page=2&limit=10  ->  { page: 2, limit: 10, offset: 10 }
//   - offset = số bản ghi bỏ qua = (page - 1) * limit   (trang 2, 10 dòng/trang -> bỏ 10 dòng đầu)
//   - Không gửi page -> trả null: API trả về kiểu cũ (mảng), Dashboard vẫn dùng được
const LIMITS = [10, 20, 50, 100];

function getPaging(query) {
  if (query.page === undefined) return null;
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  let limit = parseInt(query.limit, 10) || 10;
  if (!LIMITS.includes(limit)) limit = 10;
  return { page, limit, offset: (page - 1) * limit };
}

// ---------- A6. Tìm theo thời gian ----------
// Tìm theo thời gian: dạng năm/tháng/ngày giờ:phút:giây, vd "2026/10/28 22:41:18" (dấu - cũng được).
// Được bỏ bớt phần cuối: "2026/10/28" (cả ngày), "2026/10/28 22:41" (cả phút đó)...
// Dùng chung cho Data Sensor (luồng 2 + 5) và Action History (luồng 4).
const TIME_PATTERN = /^\d{4}(-\d{2}(-\d{2}( \d{2}(:\d{2}(:\d{2})?)?)?)?)?$/;
const TIME_ERROR = 'Thời gian phải nhập dạng năm/tháng/ngày giờ:phút:giây, vd: 2026/10/28 22:41:18';

// Trả về { sql, params } để ghép vào WHERE/HAVING, hoặc null nếu nhập sai dạng
function timeCondition(column, text) {
  const q = String(text).trim().replace(/\//g, '-');   // 2026/10/28 -> 2026-10-28 (dạng MySQL)
  if (!TIME_PATTERN.test(q)) return null;
  return { sql: `DATE_FORMAT(${column}, '%Y-%m-%d %H:%i:%s') LIKE ?`, params: [`${q}%`] };
}

// ---------- A7. Kết nối MQTT (Mosquitto) + phân loại bản tin đến ----------
// Bản tin đến được chuyển cho: handleSensorData (LUỒNG 1), handleDeviceStatus / handleDeviceError (LUỒNG 3)
// Broker Mosquitto chạy trên laptop (giống Bài 2): cổng 1999, bắt buộc user/password
const BROKER_URL = process.env.MQTT_BROKER_URL || 'mqtt://localhost:1999';
const MQTT_USERNAME = process.env.MQTT_USERNAME || '';
const MQTT_PASSWORD = process.env.MQTT_PASSWORD || '';
// Thêm hậu tố ngẫu nhiên để không trùng tên client (Broker sẽ đá client trùng tên ra)
const CLIENT_ID = (process.env.MQTT_CLIENT_ID || 'iot-backend-server') + '-' + Math.random().toString(16).slice(2, 6);

let client = null;
let ioRef = null;   // Socket.io, dùng cho luồng giả lập (simulateDeviceStatus)

/**
 * Khởi tạo kết nối MQTT, subscribe status/sensor, và đồng bộ 2 chiều với DB + Socket.io.
 * @param {import('socket.io').Server} io
 */
function initMqtt(io) {
  ioRef = io;
  client = mqttLib.connect(BROKER_URL, {
    clientId: CLIENT_ID,
    username: MQTT_USERNAME || undefined,
    password: MQTT_PASSWORD || undefined,
    reconnectPeriod: 3000,   // mất kết nối thì 3 giây thử lại 1 lần
  });

  let offlineLogged = false;
  let errorLogged = false;
  client.on('connect', () => {
    offlineLogged = false;
    errorLogged = false;
    console.log(`[MQTT] Backend đã kết nối broker ${BROKER_URL} (user: ${MQTT_USERNAME || 'không dùng'})`);
    // Đúng 3 topic mà board ESP32-C3 của Bài 2 publish lên
    client.subscribe(['home/device/+/status', 'home/sensor/data', 'home/device/error'], (err) => {
      if (!err) console.log('[MQTT] Subscribed: home/device/+/status, home/sensor/data, home/device/error');
    });
    io?.emit('broker:status', { online: true });
  });

  client.on('offline', () => {
    if (!offlineLogged) console.log(`[MQTT] Mất kết nối broker ${BROKER_URL} — tự thử lại mỗi 3 giây...`);
    offlineLogged = true;
    io?.emit('broker:status', { online: false });
  });

  client.on('error', (err) => {
    if (errorLogged) return;   // Broker tắt thì mỗi 3 giây lại lỗi 1 lần -> chỉ in lần đầu
    errorLogged = true;
    if (err.code === 4 || err.code === 5) {
      console.error('[MQTT] Broker từ chối đăng nhập: sai MQTT_USERNAME / MQTT_PASSWORD trong file .env');
    } else if (err.code === 'ECONNREFUSED') {
      console.error(`[MQTT] Không kết nối được ${BROKER_URL}: Broker Mosquitto chưa chạy?`);
    } else {
      console.error('[MQTT] Lỗi kết nối:', err.message);
    }
  });

  client.on('message', async (topic, payloadRaw) => {
    const payload = safeJsonParse(payloadRaw.toString());

    try {
      if (/^home\/device\/(\d+)\/status$/.test(topic)) {
        await handleDeviceStatus(topic, payload, io);
      } else if (topic === 'home/sensor/data') {
        await handleSensorData(payload, io);
      } else if (topic === 'home/device/error') {
        await handleDeviceError(payload, io);
      }
    } catch (err) {
      console.error(`[MQTT] Không lưu được bản tin ${topic}: ${err.code || err.message}`);
    }
  });

  return { publishDeviceCommand, isConnected, simulateDeviceStatus };
}

/** Backend có đang kết nối Broker không (route dùng để từ chối lệnh ngay nếu Broker tắt) */
function isConnected() {
  return Boolean(client && client.connected);
}

function safeJsonParse(str) {
  try { return JSON.parse(str); } catch { return {}; }
}

// =====================================================================
// LUỒNG 0. ĐĂNG KÝ / ĐĂNG NHẬP
// Web (Login.jsx) -> POST /api/auth/login -> kiểm tra bcrypt -> trả JWT
// =====================================================================
const authRouter = express.Router();

// POST /api/auth/register
authRouter.post('/register', async (req, res) => {
  const { full_name, email, password } = req.body;
  if (!full_name || !email || !password) {
    return res.status(400).json({ message: 'Thiếu full_name, email hoặc password' });
  }

  const [existing] = await pool.query('SELECT id FROM `User` WHERE email = ?', [email]);
  if (existing.length) {
    return res.status(409).json({ message: 'Email đã được sử dụng' });
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const [result] = await pool.query(
    'INSERT INTO `User` (full_name, email, password_hash, role) VALUES (?, ?, ?, ?)',
    [full_name, email, passwordHash, 'user']
  );

  const user = { id: result.insertId, full_name, email, role: 'user' };
  const token = signToken({ id: user.id, email: user.email, role: user.role });
  res.status(201).json({ token, user });
});

// POST /api/auth/login
authRouter.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ message: 'Thiếu email hoặc password' });
  }

  const [rows] = await pool.query('SELECT * FROM `User` WHERE email = ?', [email]);
  if (!rows.length) {
    return res.status(401).json({ message: 'Sai email hoặc mật khẩu' });
  }

  const userRow = rows[0];
  const match = await bcrypt.compare(password, userRow.password_hash);
  if (!match) {
    return res.status(401).json({ message: 'Sai email hoặc mật khẩu' });
  }

  const user = { id: userRow.id, full_name: userRow.full_name, email: userRow.email, role: userRow.role };
  const token = signToken({ id: user.id, email: user.email, role: user.role });
  res.json({ token, user });
});

// =====================================================================
// LUỒNG 1. DỮ LIỆU CẢM BIẾN -> 4 Ô TRÊN DASHBOARD
// Board publish home/sensor/data -> handleSensorData: lưu MySQL + phát "sensor:update"
// Web mở trang lần đầu -> GET /api/sensors/latest
// ("sensor:update" cũng làm biểu đồ và trang Data Sensor tự tải lại — LUỒNG 2 + 5)
// =====================================================================

// ----- [MQTT vào] Board gửi số đo -----
// Bản tin cảm biến gộp: home/sensor/data  {"temperature":30.5,"humidity":62.0,"light":180}
// -> tách thành 3 dòng DataSensor theo sensor_id (khớp dữ liệu seed trong schema.sql),
//    rồi Backend tự sinh thêm 1 số ngẫu nhiên 0..100 cho cảm biến thứ 4 (sensor_id 4).
const SENSOR_FIELDS = [
  { key: 'temperature', sensorId: 1, type: 'temperature',     unit: '°C' },
  { key: 'humidity',    sensorId: 2, type: 'humidity',        unit: '%' },
  { key: 'light',       sensorId: 3, type: 'light_intensity', unit: 'lux' },
];

async function handleSensorData(payload, io) {
  // Ô nào board không gửi (cảm biến đọc lỗi / BMP280 không có độ ẩm) thì bỏ qua
  const readings = SENSOR_FIELDS
    .map((f) => ({ ...f, value: Number(payload[f.key]) }))
    .filter((f) => payload[f.key] !== undefined && !Number.isNaN(f.value));
  if (!readings.length) return;

  // Cảm biến thứ 4 "Ngẫu nhiên": không có phần cứng, Backend tự sinh số nguyên 0..100 mỗi lần board gửi dữ liệu
  readings.push({ key: 'random', sensorId: 4, type: 'random', unit: '', value: Math.floor(Math.random() * 101) });

  // Ghi cả 4 số đo bằng 1 câu INSERT -> cùng 1 thời điểm recorded_at,
  // nhờ vậy trang Data Sensor gộp được thành 1 dòng: thời gian | nhiệt độ | độ ẩm | ánh sáng | ngẫu nhiên
  await pool.query(
    `INSERT INTO DataSensor (sensor_id, value) VALUES ${readings.map(() => '(?, ?)').join(', ')}`,
    readings.flatMap((f) => [f.sensorId, f.value])
  );

  for (const f of readings) {
    io?.emit('sensor:update', { sensor_id: f.sensorId, type: f.type, value: f.value, unit: f.unit, recorded_at: new Date().toISOString() });
  }
}

// ----- [API] Nhóm /api/sensors (dùng cho LUỒNG 1 và LUỒNG 2 + 5) -----
const sensorsRouter = express.Router();
sensorsRouter.use(requireAuth);

// GET /api/sensors/latest
sensorsRouter.get('/latest', async (req, res) => {
  const [rows] = await pool.query(`
    SELECT ds.sensor_id, s.sensor_type, ds.value, s.unit, ds.recorded_at
    FROM DataSensor ds
    JOIN Sensor s ON s.id = ds.sensor_id
    WHERE ds.id IN (SELECT MAX(id) FROM DataSensor GROUP BY sensor_id)
  `);
  res.json(rows);
});

// =====================================================================
// LUỒNG 2 + 5. BIỂU ĐỒ DASHBOARD + TRANG DATA SENSOR
// Biểu đồ:     GET /api/sensors/search          (không page -> 200 lần đo mới nhất)
// Data Sensor: GET /api/sensors/search?field=&q=&page=&limit=   (tìm kiếm + phân trang)
// =====================================================================

// GET /api/sensors/search?field=temperature|humidity|light|random|time&q=giá_trị   (trang Data Sensor)
// Gộp 3 số đo cùng 1 lần gửi của board thành 1 dòng: thời gian | nhiệt độ | độ ẩm | ánh sáng
const NUMBER_FIELDS = ['temperature', 'humidity', 'light', 'random'];

sensorsRouter.get('/search', async (req, res) => {
  const field = String(req.query.field || '');
  const q = String(req.query.q || '').trim();
  const having = [];
  const params = [];

  if (q) {
    if (NUMBER_FIELDS.includes(field)) {
      const num = Number(q.replace(',', '.'));
      if (Number.isNaN(num)) {
        return res.status(400).json({ message: 'Giá trị tìm kiếm phải là số' });
      }
      if (/^-?\d+$/.test(q)) {
        // Nhập số nguyên, vd 28 -> lấy mọi giá trị từ 28.0 đến 28.9
        having.push(`${field} >= ? AND ${field} < ?`);
        params.push(num, num + 1);
      } else {
        // Nhập số thập phân, vd 28.5 -> lấy giá trị làm tròn 1 chữ số bằng 28.5
        having.push(`ABS(${field} - ?) < 0.05`);
        params.push(num);
      }
    } else if (field === 'time') {
      const cond = timeCondition('recorded_at', q);
      if (!cond) return res.status(400).json({ message: TIME_ERROR });
      having.push(cond.sql);
      params.push(...cond.params);
    } else {
      return res.status(400).json({ message: 'Hãy chọn trường cần tìm kiếm' });
    }
  }

  const groupSql = `SELECT recorded_at,
            MAX(CASE WHEN sensor_id = 1 THEN value END) AS temperature,
            MAX(CASE WHEN sensor_id = 2 THEN value END) AS humidity,
            MAX(CASE WHEN sensor_id = 3 THEN value END) AS light,
            MAX(CASE WHEN sensor_id = 4 THEN value END) AS random
     FROM DataSensor
     GROUP BY recorded_at
     ${having.length ? `HAVING ${having.join(' AND ')}` : ''}`;

  // Không phân trang (Dashboard lấy dữ liệu vẽ biểu đồ): trả mảng 200 dòng mới nhất như cũ
  const paging = getPaging(req.query);
  if (!paging) {
    const [rows] = await pool.query(`${groupSql} ORDER BY recorded_at DESC LIMIT 200`, params);
    return res.json(rows);
  }

  // Có phân trang (trang Data Sensor): đếm tổng số dòng + lấy đúng 1 trang
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM (${groupSql}) AS t`, params);
  const [rows] = await pool.query(
    `${groupSql} ORDER BY recorded_at DESC LIMIT ? OFFSET ?`,
    [...params, paging.limit, paging.offset]
  );
  res.json({ data: rows, total: Number(total), page: paging.page, limit: paging.limit });
});

// GET /api/sensors?sensor_id=&from=&to=   (API theo thiết kế Bài 1, Dashboard dùng để vẽ biểu đồ)
sensorsRouter.get('/', async (req, res) => {
  const { sensor_id, from, to } = req.query;
  const conditions = [];
  const params = [];

  if (sensor_id) { conditions.push('ds.sensor_id = ?'); params.push(sensor_id); }
  if (from) { conditions.push('ds.recorded_at >= ?'); params.push(from); }
  if (to) { conditions.push('ds.recorded_at <= ?'); params.push(to); }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const [rows] = await pool.query(
    `SELECT ds.id, ds.sensor_id, s.sensor_type, ds.value, s.unit, ds.recorded_at
     FROM DataSensor ds JOIN Sensor s ON s.id = ds.sensor_id
     ${where}
     ORDER BY ds.recorded_at DESC
     LIMIT 500`,
    params
  );
  res.json(rows);
});

// =====================================================================
// LUỒNG 3. BẬT/TẮT THIẾT BỊ
// Bước 1  Web: POST /api/devices/:id/action  -> ghi ActionHistory 'pending'
// Bước 2  Backend publish home/device/{id}/set  -> board bật/tắt LED
// Bước 3  Board publish home/device/{id}/status -> handleDeviceStatus: chốt 'success' + phát "device:update"
// Lỗi:    quá 5 giây -> 'timeout' | board báo lỗi -> handleDeviceError: 'failed'
// =====================================================================

// ----- [API] Nhóm /api/devices -----
const devicesRouter = express.Router();
devicesRouter.use(requireAuth);

// GET /api/devices
devicesRouter.get('/', async (req, res) => {
  const [rows] = await pool.query(
    'SELECT id, name, device_type, location, current_state, created_at, updated_at FROM `Device` ORDER BY id'
  );
  res.json(rows);
});

// POST /api/devices
devicesRouter.post('/', async (req, res) => {
  const { name, device_type, location } = req.body;
  if (!name || !device_type) {
    return res.status(400).json({ message: 'Thiếu name hoặc device_type' });
  }

  const [result] = await pool.query(
    'INSERT INTO `Device` (name, device_type, location, mqtt_topic_control, mqtt_topic_status, user_id) VALUES (?, ?, ?, ?, ?, ?)',
    [name, device_type, location || null, 'placeholder/set', 'placeholder/status', req.user.id]
  );
  const id = result.insertId;
  await pool.query(
    'UPDATE `Device` SET mqtt_topic_control = ?, mqtt_topic_status = ? WHERE id = ?',
    [`home/device/${id}/set`, `home/device/${id}/status`, id]
  );

  res.status(201).json({ id, name, device_type, location });
});

// ----- Bước 1: nhận lệnh từ web -----
// POST /api/devices/:id/action  -> Bật/Tắt thiết bị (UC03)
devicesRouter.post('/:id/action', async (req, res) => {
  const deviceId = Number(req.params.id);
  const action = (req.body.action || '').toUpperCase();

  if (!['ON', 'OFF'].includes(action)) {
    return res.status(400).json({ message: 'action phải là "ON" hoặc "OFF"' });
  }

  const [deviceRows] = await pool.query('SELECT id FROM `Device` WHERE id = ?', [deviceId]);
  if (!deviceRows.length) {
    return res.status(404).json({ message: 'Không tìm thấy thiết bị' });
  }

  const { mqtt } = req.app.locals;
  const demo = req.app.locals.demo;   // true khi chạy `node server.js --demo` (luồng giả lập, không cần board)

  // Broker đang tắt thì báo lỗi ngay, không ghi lệnh "treo" vào lịch sử (chế độ demo thì bỏ qua)
  if (!demo && !mqtt.isConnected()) {
    return res.status(503).json({ message: 'Backend chưa kết nối được MQTT Broker (Mosquitto đã chạy chưa?)' });
  }

  const [result] = await pool.query(
    "INSERT INTO ActionHistory (device_id, user_id, action, status) VALUES (?, ?, ?, 'pending')",
    [deviceId, req.user.id, action]
  );
  const actionId = result.insertId;

  // Publish lệnh xuống MQTT -> phần cứng (Terminal 1 mô phỏng hoặc ESP thật)
  if (mqtt.isConnected()) mqtt.publishDeviceCommand(deviceId, action);

  // LUỒNG GIẢ LẬP: sau 0.5 giây coi như thiết bị đã phản hồi thành công (không cần đếm giờ timeout)
  if (demo) {
    setTimeout(() => {
      mqtt.simulateDeviceStatus(deviceId, action).catch((err) => console.error('[DEMO] Lỗi:', err.code || err.message));
    }, 500);
    return res.status(202).json({ action_id: actionId, status: 'pending' });
  }

  // Nếu sau ACTION_TIMEOUT_MS không nhận được phản hồi status -> đánh dấu timeout
  setTimeout(async () => {
    const [rows] = await pool.query('SELECT status FROM ActionHistory WHERE id = ?', [actionId]);
    if (rows.length && rows[0].status === 'pending') {
      await pool.query("UPDATE ActionHistory SET status = 'timeout' WHERE id = ?", [actionId]);
      req.app.locals.io.emit('action:update', { action_id: actionId, device_id: deviceId, status: 'timeout' });
      console.log(`[ACTION] #${actionId} timeout - thiết bị #${deviceId} không phản hồi`);
    }
  }, ACTION_TIMEOUT_MS);

  res.status(202).json({ action_id: actionId, status: 'pending' });
});

// ----- Bước 2: [MQTT ra] gửi lệnh xuống board -----
/** Publish lệnh điều khiển xuống phần cứng qua MQTT (dùng bởi API /api/devices) */
function publishDeviceCommand(deviceId, action) {
  if (!client) throw new Error('MQTT client chưa được khởi tạo');
  const topic = `home/device/${deviceId}/set`;
  const payload = JSON.stringify({ action });
  client.publish(topic, payload);
  console.log(`[MQTT] Publish ${topic} -> ${payload}`);
}

// ----- Bước 3: [MQTT vào] board xác nhận trạng thái -----
async function handleDeviceStatus(topic, payload, io) {
  const deviceId = Number(topic.match(/^home\/device\/(\d+)\/status$/)[1]);
  const state = (payload.state || '').toUpperCase() === 'ON' ? 'ON' : 'OFF';

  await pool.query('UPDATE `Device` SET current_state = ? WHERE id = ?', [state, deviceId]);

  // Cập nhật bản ghi ActionHistory đang pending gần nhất của thiết bị này -> success
  const [rows] = await pool.query(
    `SELECT id FROM ActionHistory WHERE device_id = ? AND status = 'pending' ORDER BY triggered_at DESC LIMIT 1`,
    [deviceId]
  );
  if (rows.length) {
    await pool.query(
      `UPDATE ActionHistory SET status = 'success', responded_at = NOW() WHERE id = ?`,
      [rows[0].id]
    );
    io?.emit('action:update', { action_id: rows[0].id, device_id: deviceId, status: 'success' });
  }

  console.log(`[MQTT] Device #${deviceId} -> ${state} (đã đồng bộ DB)`);
  io?.emit('device:update', { device_id: deviceId, state });
}

// ----- Lỗi: [MQTT vào] board báo lỗi -----
/**
 * Board báo lỗi (Bài 2): home/device/error  {"error":"Thiet bi khong ton tai!","topic":"home/device/4/set"}
 * -> nếu lỗi thuộc 1 thiết bị đang có lệnh pending thì chốt lệnh đó = 'failed' và báo xuống Frontend.
 */
async function handleDeviceError(payload, io) {
  const message = payload.error || 'Thiết bị báo lỗi không rõ nguyên nhân';
  const match = String(payload.topic || '').match(/^home\/device\/(\d+)\/set$/);
  console.log(`[MQTT] Board báo lỗi: ${message} (topic lệnh: ${payload.topic || '?'})`);

  if (!match) {
    io?.emit('device:error', { message, topic: payload.topic });
    return;
  }

  const deviceId = Number(match[1]);
  const [rows] = await pool.query(
    `SELECT id FROM ActionHistory WHERE device_id = ? AND status = 'pending' ORDER BY triggered_at DESC LIMIT 1`,
    [deviceId]
  );
  if (rows.length) {
    await pool.query(`UPDATE ActionHistory SET status = 'failed', responded_at = NOW() WHERE id = ?`, [rows[0].id]);
    io?.emit('action:update', { action_id: rows[0].id, device_id: deviceId, status: 'failed', message });
  } else {
    io?.emit('device:error', { device_id: deviceId, message, topic: payload.topic });
  }
}

// ----- Chế độ giả lập (node server.js --demo) -----
/**
 * LUỒNG GIẢ LẬP (chạy bằng `node server.js --demo`): không cần board, coi như phần cứng đã bật/tắt xong
 * và gửi lại trạng thái -> đi qua đúng hàm xử lý status như khi có board thật
 * (cập nhật Device, ActionHistory = success, đẩy realtime xuống web).
 */
async function simulateDeviceStatus(deviceId, action) {
  console.log(`[DEMO] Giả lập thiết bị #${deviceId} phản hồi: ${action}`);
  await handleDeviceStatus(`home/device/${deviceId}/status`, { device_id: deviceId, state: action }, ioRef);
}

// =====================================================================
// LUỒNG 4. TRANG ACTION HISTORY
// GET /api/actions?device_id=&action=&status=&q=&page=&limit=
// =====================================================================
const actionsRouter = express.Router();
actionsRouter.use(requireAuth);

// GET /api/actions?device_id=&action=&status=&q=&from=&to=  (UC05)
//   device_id, action (ON/OFF), status (success/pending/failed): 3 bộ lọc
//   status=failed lấy cả 'failed' (board báo lỗi) lẫn 'timeout' (quá thời gian) -> đều là Thất bại
//   q: ô tìm kiếm theo thời gian, dạng năm-tháng-ngày giờ:phút:giây, vd "2026-10-29 14:30:05"
actionsRouter.get('/', async (req, res) => {
  const { device_id, action, status, q, from, to } = req.query;
  const conditions = [];
  const params = [];

  if (device_id) { conditions.push('a.device_id = ?'); params.push(device_id); }
  if (action) { conditions.push('a.action = ?'); params.push(String(action).toUpperCase()); }
  if (status === 'failed') {
    conditions.push("a.status IN ('failed', 'timeout')");
  } else if (status) {
    conditions.push('a.status = ?');
    params.push(status);
  }
  if (q && String(q).trim()) {
    const cond = timeCondition('a.triggered_at', q);
    if (!cond) return res.status(400).json({ message: TIME_ERROR });
    conditions.push(cond.sql);
    params.push(...cond.params);
  }
  if (from) { conditions.push('a.triggered_at >= ?'); params.push(from); }
  if (to) { conditions.push('a.triggered_at <= ?'); params.push(to); }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const selectSql = `SELECT a.id, a.device_id, d.name AS device_name, a.user_id, u.full_name AS user_name,
            a.action, a.status, a.triggered_at, a.responded_at
     FROM ActionHistory a
     JOIN Device d ON d.id = a.device_id
     JOIN \`User\` u ON u.id = a.user_id
     ${where}
     ORDER BY a.triggered_at DESC, a.id DESC`;

  // Không phân trang: trả mảng 200 dòng mới nhất như cũ
  const paging = getPaging(req.query);
  if (!paging) {
    const [rows] = await pool.query(`${selectSql} LIMIT 200`, params);
    return res.json(rows);
  }

  // Có phân trang (trang Action History): đếm tổng + lấy đúng 1 trang
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM ActionHistory a ${where}`, params);
  const [rows] = await pool.query(`${selectSql} LIMIT ? OFFSET ?`, [...params, paging.limit, paging.offset]);
  res.json({ data: rows, total: Number(total), page: paging.page, limit: paging.limit });
});

// =====================================================================
// LUỒNG 6. TRANG PROFILE
// GET /api/users/me (xem)  |  PUT /api/users/me (sửa tên, đổi mật khẩu)
// =====================================================================
const usersRouter = express.Router();
usersRouter.use(requireAuth);

// GET /api/users/me
usersRouter.get('/me', async (req, res) => {
  const [rows] = await pool.query(
    'SELECT id, full_name, email, role, created_at FROM `User` WHERE id = ?',
    [req.user.id]
  );
  if (!rows.length) return res.status(404).json({ message: 'Không tìm thấy user' });
  res.json(rows[0]);
});

// PUT /api/users/me
usersRouter.put('/me', async (req, res) => {
  const { full_name, old_password, new_password } = req.body;

  if (full_name) {
    await pool.query('UPDATE `User` SET full_name = ? WHERE id = ?', [full_name, req.user.id]);
  }

  if (old_password && new_password) {
    const [rows] = await pool.query('SELECT password_hash FROM `User` WHERE id = ?', [req.user.id]);
    const match = await bcrypt.compare(old_password, rows[0].password_hash);
    if (!match) return res.status(400).json({ message: 'Mật khẩu cũ không đúng' });

    const newHash = await bcrypt.hash(new_password, 10);
    await pool.query('UPDATE `User` SET password_hash = ? WHERE id = ?', [newHash, req.user.id]);
  }

  res.json({ message: 'Cập nhật thành công' });
});

// =====================================================================
// PHẦN Z. KHỞI ĐỘNG SERVER: Express + Socket.io + giao diện web (cổng 3000)
// =====================================================================
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(cors());
app.use(express.json());

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'iot-device-manager-backend' }));

app.use('/api/auth', authRouter);
app.use('/api/users', usersRouter);
app.use('/api/devices', devicesRouter);
app.use('/api/sensors', sensorsRouter);
app.use('/api/actions', actionsRouter);
// Gọi sai đường dẫn API -> báo 404 dạng JSON (không trả về trang web)
app.use('/api', (req, res) => res.status(404).json({ message: `Không có API ${req.method} ${req.originalUrl}` }));

// Phục vụ luôn giao diện web (bản build của frontend) tại cùng cổng 3000
// -> chỉ cần chạy Backend rồi mở http://localhost:3000, không cần `npm run dev` ở frontend
const WEB_DIR = path.join(__dirname, '..', 'frontend', 'dist');
const HAS_WEB = fs.existsSync(path.join(WEB_DIR, 'index.html'));
if (HAS_WEB) {
  app.use(express.static(WEB_DIR));
  // React Router: /dashboard, /data-sensor, /profile... đều trả về index.html để React tự hiển thị đúng trang
  app.get('*', (req, res) => res.sendFile(path.join(WEB_DIR, 'index.html')));
} else {
  app.get('/', (req, res) => res.send('Chưa có giao diện web. Chạy: cd frontend rồi npm run build, sau đó khởi động lại Backend.'));
}

// Middleware báo lỗi: mọi lỗi của các route đều đi vào đây (nhờ A2)
const DB_ERRORS = ['ECONNREFUSED', 'ER_ACCESS_DENIED_ERROR', 'ER_BAD_DB_ERROR', 'ER_NO_SUCH_TABLE', 'PROTOCOL_CONNECTION_LOST'];
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (DB_ERRORS.includes(err.code)) {
    console.error(`[DB] ${req.method} ${req.originalUrl} -> lỗi ${err.code}: MySQL trong XAMPP đã Start chưa?`);
    return res.status(503).json({ message: 'Không kết nối được cơ sở dữ liệu (MySQL trong XAMPP đã bật chưa?)' });
  }
  console.error(`[LỖI] ${req.method} ${req.originalUrl}: ${err.message}`);
  res.status(500).json({ message: 'Lỗi hệ thống', detail: err.message });
});

io.on('connection', (socket) => {
  console.log(`[SOCKET] Client kết nối realtime: ${socket.id}`);
  // Báo ngay cho trang web biết Backend có đang kết nối MQTT Broker không
  socket.emit('broker:status', { online: app.locals.mqtt.isConnected() });
  socket.on('disconnect', () => console.log(`[SOCKET] Client ngắt kết nối: ${socket.id}`));
});

// app.locals để các API (LUỒNG 3) publish lệnh MQTT / emit socket
app.locals.io = io;
app.locals.mqtt = initMqtt(io);
// Chế độ demo: `node server.js --demo` -> bật/tắt thiết bị luôn thành công, không cần board và Broker
app.locals.demo = process.argv.includes('--demo') || process.env.DEMO_MODE === 'true';

process.on('unhandledRejection', (err) => {
  console.error('[LỖI NGẦM]', err?.code || err?.message || err);
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, async () => {
  console.log(`\nBackend đang chạy tại http://localhost:${PORT}`);
  console.log(HAS_WEB
    ? `   Giao diện:   http://localhost:${PORT}  (mở địa chỉ này trên trình duyệt)`
    : '   Giao diện:   CHƯA BUILD (cd frontend -> npm run build, rồi chạy lại Backend)');
  console.log(`   REST API:    http://localhost:${PORT}/api`);
  console.log(`   Realtime WS: ws://localhost:${PORT} (Socket.io)\n`);
  if (app.locals.demo) {
    console.log('[DEMO] Đang chạy CHẾ ĐỘ GIẢ LẬP: bật/tắt thiết bị luôn thành công sau 0.5 giây, không cần board.\n');
  }
  await checkDatabase();
});

// Kiểm tra CSDL lúc khởi động để báo lỗi dễ hiểu (hay gặp nhất: quên Start MySQL trong XAMPP)
async function checkDatabase() {
  try {
    const [rows] = await pool.query('SELECT COUNT(*) AS n FROM `Device`');
    console.log(`[DB] Kết nối MySQL OK — database "${process.env.DB_NAME}", có ${rows[0].n} thiết bị`);
  } catch (err) {
    if (err.code === 'ECONNREFUSED') {
      console.error('[DB] Không kết nối được MySQL: mở XAMPP Control Panel và bấm Start ở dòng MySQL.');
    } else if (err.code === 'ER_BAD_DB_ERROR' || err.code === 'ER_NO_SUCH_TABLE') {
      console.error('[DB] Chưa có database/bảng: import file backend/db/schema.sql bằng phpMyAdmin.');
    } else if (err.code === 'ER_ACCESS_DENIED_ERROR') {
      console.error('[DB] Sai DB_USER / DB_PASSWORD trong file backend/.env');
    } else {
      console.error('[DB] Lỗi CSDL:', err.code || err.message);
    }
  }
}
