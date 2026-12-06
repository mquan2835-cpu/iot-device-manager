import { useEffect, useState, useCallback, useRef } from 'react';
import client from '../api/client';
import { socket } from '../api/socket';
import Layout from '../components/Layout';
import TimeChart from '../components/TimeChart';
import { deviceIcon, deviceIconBg, IconThermometer, IconDroplet, IconSun, IconRandom } from '../components/Icons';

// =====================================================================
//  DASHBOARD — code xếp theo LUỒNG, mỗi luồng nằm gọn 1 khối:
//   LUỒNG 1. 4 ô cảm biến      (hàng 1 trên giao diện)
//   LUỒNG 2. Biểu đồ           (hàng 2)
//   LUỒNG 3. Bật/tắt thiết bị  (hàng 3)
//   PHẦN CHUNG. Tải dữ liệu lần đầu + dự phòng khi mất realtime
//  "Ngẫu nhiên" (sensor_id 4) do Backend tự sinh số 0..100 mỗi lần board gửi dữ liệu.
// =====================================================================

// ---------- LUỒNG 1: cấu hình 4 ô cảm biến ----------
const SENSOR_CARDS = [
  { sensorId: 1, label: 'NHIỆT ĐỘ',   unit: '°C',  digits: 1, Icon: IconThermometer, bg: '#FFE4E6' },
  { sensorId: 2, label: 'ĐỘ ẨM',      unit: '%',   digits: 1, Icon: IconDroplet,     bg: '#DBEAFE' },
  { sensorId: 3, label: 'ÁNH SÁNG',   unit: 'lux', digits: 0, Icon: IconSun,         bg: '#FEF3C7' },
  { sensorId: 4, label: 'NGẪU NHIÊN', unit: '',    digits: 0, Icon: IconRandom,      bg: '#EDE9FE' },
];

// ---------- LUỒNG 2: cấu hình biểu đồ ----------
const CHART_POINTS = 30;   // số lần đo gần nhất vẽ trên biểu đồ
// Mỗi biểu đồ 2 đại lượng: đại lượng thứ nhất dùng trục TRÁI, thứ hai dùng trục PHẢI (thang đo riêng)
const CHARTS = [
  {
    title: 'Nhiệt độ & Độ ẩm',
    series: [
      { key: 'temperature', label: 'Nhiệt độ', unit: '°C', color: '#E11D48', axis: 'left', digits: 1 },
      { key: 'humidity', label: 'Độ ẩm', unit: '%', color: '#2563EB', axis: 'right', digits: 1 },
    ],
  },
  {
    title: 'Ánh sáng & Ngẫu nhiên',
    series: [
      { key: 'light', label: 'Ánh sáng', unit: 'lux', color: '#D97706', axis: 'left', digits: 0 },
      { key: 'random', label: 'Ngẫu nhiên', unit: '', color: '#7C3AED', axis: 'right', digits: 0 },
    ],
  },
];

// ---------- LUỒNG 3: cấu hình bật/tắt ----------
// Lưới an toàn: bấm công tắc mà sau 8 giây vẫn chưa nhận được kết quả qua realtime
// (mất kết nối socket, backend lỗi...) thì bỏ "Đang chờ" và hỏi lại backend trạng thái thật
const PENDING_TIMEOUT_MS = 8000;

export default function Dashboard() {
  // ===================================================================
  // LUỒNG 1. 4 Ô CẢM BIẾN
  //   Lần đầu: PHẦN CHUNG gọi GET /api/sensors/latest -> setSensors
  //   Realtime: Backend phát "sensor:update" -> thay giá trị của đúng ô đó
  // ===================================================================
  const [sensors, setSensors] = useState({});       // { sensor_id: { value, unit, ... } } giá trị mới nhất

  useEffect(() => {
    function onSensorUpdate(payload) {
      setSensors((prev) => ({ ...prev, [payload.sensor_id]: payload }));
    }
    socket.on('sensor:update', onSensorUpdate);
    return () => socket.off('sensor:update', onSensorUpdate);
  }, []);

  // ===================================================================
  // LUỒNG 2. BIỂU ĐỒ
  //   GET /api/sensors/search (không phân trang) -> 30 lần đo gần nhất -> TimeChart vẽ
  //   Realtime: "sensor:update" -> đợi 300 ms -> tải lại 1 lần
  // ===================================================================
  const [chartRows, setChartRows] = useState([]);   // các lần đo gần nhất để vẽ biểu đồ
  const chartTimer = useRef(null);

  // Lấy các lần đo gần nhất (mỗi dòng: thời gian | nhiệt độ | độ ẩm | ánh sáng | ngẫu nhiên), cũ -> mới
  const loadChart = useCallback(async () => {
    const { data } = await client.get('/sensors/search');
    setChartRows(data.slice(0, CHART_POINTS).reverse());
  }, []);

  useEffect(() => {
    function onSensorUpdate() {
      // 1 lần board gửi = 4 sự kiện (mỗi cảm biến 1 cái) -> chỉ tải lại biểu đồ 1 lần
      clearTimeout(chartTimer.current);
      chartTimer.current = setTimeout(() => { loadChart().catch(() => {}); }, 300);
    }
    socket.on('sensor:update', onSensorUpdate);
    return () => {
      socket.off('sensor:update', onSensorUpdate);
      clearTimeout(chartTimer.current);
    };
  }, [loadChart]);

  // Dữ liệu biểu đồ: mỗi lần đo = giờ đo + 4 giá trị (thiếu giá trị nào thì để null)
  const toNum = (v) => (v === null || v === undefined ? null : Number(v));
  const chartData = chartRows.map((r) => ({
    t: String(r.recorded_at).slice(11, 19),   // "2026-10-29 14:30:05" -> "14:30:05"
    temperature: toNum(r.temperature),
    humidity: toNum(r.humidity),
    light: toNum(r.light),
    random: toNum(r.random),
  }));

  // ===================================================================
  // LUỒNG 3. BẬT/TẮT THIẾT BỊ
  //   Bấm công tắc -> toggleDevice -> POST /api/devices/:id/action
  //   -> chờ "device:update" (thành công) hoặc "action:update" timeout/failed (trả công tắc về cũ)
  // ===================================================================
  const [devices, setDevices] = useState([]);
  const [deviceError, setDeviceError] = useState(null); // lệnh bật/tắt bị lỗi / quá thời gian
  const [pendingIds, setPendingIds] = useState(() => new Set()); // thiết bị đang chờ phần cứng phản hồi
  const rollbackRef = useRef({});     // trạng thái cũ của công tắc, để trả lại nếu lệnh lỗi
  const pendingTimers = useRef({});   // hẹn giờ lưới an toàn của từng thiết bị

  // Bước 1: bấm công tắc -> đổi ngay + "Đang chờ" -> gửi lệnh
  async function toggleDevice(device) {
    const prevState = device.current_state;
    const nextState = prevState === 'ON' ? 'OFF' : 'ON';

    // Đổi công tắc ngay + đánh dấu "đang chờ"; trạng thái thật được xác nhận qua socket device:update
    rollbackRef.current[device.id] = prevState;
    setDevices((prev) => prev.map((d) => (d.id === device.id ? { ...d, current_state: nextState } : d)));
    setPendingIds((prev) => new Set(prev).add(device.id));

    try {
      await client.post(`/devices/${device.id}/action`, { action: nextState });

      // Lưới an toàn: quá PENDING_TIMEOUT_MS mà vẫn "Đang chờ" -> lấy lại trạng thái thật từ backend
      clearTimeout(pendingTimers.current[device.id]);
      pendingTimers.current[device.id] = setTimeout(async () => {
        delete pendingTimers.current[device.id];
        if (rollbackRef.current[device.id] === undefined) return;   // đã có kết quả rồi -> thôi
        delete rollbackRef.current[device.id];
        setPendingIds((prev) => { const next = new Set(prev); next.delete(device.id); return next; });
        try {
          const res = await client.get('/devices');
          setDevices(res.data);
        } catch { /* backend cũng không trả lời -> giữ nguyên */ }
        setDeviceError(`Không nhận được phản hồi cho "${device.name}" — đã cập nhật lại trạng thái thật của thiết bị.`);
      }, PENDING_TIMEOUT_MS);
    } catch (err) {
      // Không gửi được lệnh (400 / 404 / 503...) -> trả công tắc về như cũ ngay
      setDevices((prev) => prev.map((d) => (d.id === device.id ? { ...d, current_state: prevState } : d)));
      setPendingIds((prev) => { const next = new Set(prev); next.delete(device.id); return next; });
      delete rollbackRef.current[device.id];
      setDeviceError(err.response?.data?.message || `Không gửi được lệnh tới "${device.name}", vui lòng thử lại.`);
    }
  }

  // Bước 2: nhận kết quả từ Backend qua Socket.io
  useEffect(() => {
    function clearPending(deviceId) {
      setPendingIds((prev) => {
        if (!prev.has(deviceId)) return prev;
        const next = new Set(prev);
        next.delete(deviceId);
        return next;
      });
      delete rollbackRef.current[deviceId];
      clearTimeout(pendingTimers.current[deviceId]);
      delete pendingTimers.current[deviceId];
    }
    function onDeviceUpdate({ device_id, state }) {
      // Phần cứng đã phản hồi -> chốt trạng thái thật
      setDevices((prev) => prev.map((d) => (d.id === device_id ? { ...d, current_state: state } : d)));
      clearPending(device_id);
    }
    function onActionUpdate(payload) {
      // Luồng ngoại lệ: quá thời gian (timeout) hoặc board báo lỗi (failed) -> trả công tắc về như cũ
      const isError = payload && (payload.status === 'timeout' || payload.status === 'failed');
      if (isError && rollbackRef.current[payload.device_id] !== undefined) {
        const prevState = rollbackRef.current[payload.device_id];
        setDevices((prev) => prev.map((d) => (d.id === payload.device_id ? { ...d, current_state: prevState } : d)));
        clearPending(payload.device_id);
        setDeviceError(payload.status === 'timeout'
          ? 'Thiết bị không phản hồi — đã trả công tắc về trạng thái trước đó.'
          : `Thiết bị báo lỗi: ${payload.message || 'không rõ nguyên nhân'} — đã trả công tắc về trạng thái trước đó.`);
      }
    }
    function onDeviceError(payload) { setDeviceError(`Thiết bị báo lỗi: ${payload.message}`); }

    socket.on('device:update', onDeviceUpdate);
    socket.on('action:update', onActionUpdate);
    socket.on('device:error', onDeviceError);
    return () => {
      socket.off('device:update', onDeviceUpdate);
      socket.off('action:update', onActionUpdate);
      socket.off('device:error', onDeviceError);
      Object.values(pendingTimers.current).forEach(clearTimeout);
    };
  }, []);

  // Thông báo lỗi tự ẩn sau 8 giây
  useEffect(() => {
    if (!deviceError) return undefined;
    const t = setTimeout(() => setDeviceError(null), 8000);
    return () => clearTimeout(t);
  }, [deviceError]);

  // Số cột hàng công tắc = số thiết bị (4 đèn -> 4 cột)
  const deviceCols = { gridTemplateColumns: `repeat(${Math.max(devices.length, 1)}, minmax(0, 1fr))` };

  // ===================================================================
  // PHẦN CHUNG. TẢI DỮ LIỆU LẦN ĐẦU + DỰ PHÒNG KHI MẤT REALTIME
  //   GET /api/devices (luồng 3) + GET /api/sensors/latest (luồng 1) + biểu đồ (luồng 2)
  // ===================================================================
  const [socketOnline, setSocketOnline] = useState(true);

  const loadAll = useCallback(async () => {
    const [devicesRes, latestRes] = await Promise.all([
      client.get('/devices'),
      client.get('/sensors/latest'),
      loadChart(),
    ]);
    setDevices(devicesRes.data);
    const latestMap = {};
    latestRes.data.forEach((s) => { latestMap[s.sensor_id] = s; });
    setSensors(latestMap);
  }, [loadChart]);

  useEffect(() => { loadAll(); }, [loadAll]);

  // Theo dõi kết nối realtime (Socket.io)
  useEffect(() => {
    function onConnect() { setSocketOnline(true); }
    function onDisconnect() { setSocketOnline(false); }
    setSocketOnline(socket.connected);
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
    };
  }, []);

  // Mất kết nối realtime thì tự tải lại dữ liệu mỗi 5 giây
  useEffect(() => {
    if (socketOnline) return undefined;
    const timer = setInterval(() => { loadAll().catch(() => {}); }, 5000);
    return () => clearInterval(timer);
  }, [socketOnline, loadAll]);

  // ===================================================================
  // GIAO DIỆN (3 hàng, vừa 1 màn hình, không cuộn)
  // ===================================================================
  return (
    <Layout title="Dashboard" subtitle="Tổng quan cảm biến & thiết bị thời gian thực" fit>
      {/* Thông báo lỗi bật/tắt (luồng 3) nổi ở góc phải dưới, không chiếm chỗ nên trang không bị cuộn */}
      {deviceError && (
        <div className="toast-stack">
          <div className="toast">
            <span><strong>Lỗi điều khiển:</strong> {deviceError}</span>
            <button type="button" onClick={() => setDeviceError(null)}>×</button>
          </div>
        </div>
      )}

      {/* Hàng 1 — LUỒNG 1: 4 ô cảm biến */}
      <div className="dash-row dash-sensors">
        {SENSOR_CARDS.map((c) => {
          const reading = sensors[c.sensorId];
          return (
            <div className="card dash-sensor" key={c.sensorId}>
              <div className="sensor-head">
                <div className="sensor-icon" style={{ background: c.bg }}><c.Icon /></div>
                <span className="sensor-label">{c.label}</span>
              </div>
              <div className="dash-sensor-value">
                {reading ? Number(reading.value).toFixed(c.digits) : '--'}
                {c.unit && <span>{c.unit}</span>}
              </div>
            </div>
          );
        })}
      </div>

      {/* Hàng 2 — LUỒNG 2: 2 biểu đồ, mỗi biểu đồ 2 loại cảm biến */}
      <div className="dash-charts">
        {CHARTS.map((ch) => (
          <TimeChart
            key={ch.title}
            title={`${ch.title} (${CHART_POINTS} lần đo gần nhất)`}
            rows={chartData}
            series={ch.series}
            xTickCount={5}
            fill
          />
        ))}
      </div>

      {/* Hàng 3 — LUỒNG 3: công tắc bật/tắt 4 đèn LED */}
      <div className="dash-row dash-devices" style={deviceCols}>
        {devices.map((device) => {
          const DeviceIcon = deviceIcon(device.device_type);
          const isOn = device.current_state === 'ON';
          const isPending = pendingIds.has(device.id);
          return (
            <div className="card dash-device" key={device.id}>
              <div className="device-icon" style={{ background: deviceIconBg(device.device_type) }}>
                <DeviceIcon />
              </div>
              <div className="combo-info">
                <div className="device-name">{device.name}</div>
                <span className={`badge ${isOn ? 'on' : 'off'}`}>
                  {isPending ? '… Đang chờ' : isOn ? '● ON' : '○ OFF'}
                </span>
              </div>
              <button
                className={`switch ${isOn ? 'on' : 'off'}`}
                onClick={() => toggleDevice(device)}
                disabled={isPending}
                style={isPending ? { opacity: 0.5, cursor: 'wait' } : undefined}
                title={isPending ? 'Đang chờ phần cứng phản hồi...' : `Bấm để ${isOn ? 'tắt' : 'bật'}`}
              >
                <span className="knob" style={isOn ? { right: 3 } : { left: 3 }} />
              </button>
            </div>
          );
        })}
        {!devices.length && <div className="empty-state">Chưa có thiết bị nào.</div>}
      </div>
    </Layout>
  );
}
