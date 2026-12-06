/*
 * Firmware cho board NodeMCU ESP8266 (bộ mạch mượn của bạn) - CÙNG GIAO THỨC với board ESP32-C3,
 * nên Backend / Web / Broker của Bài 3 giữ nguyên, không phải sửa gì.
 *
 *  - Nhận lệnh   : home/device/{id}/set      {"action":"ON"} / {"action":"OFF"}   (id 1 = Đèn, 2 = Quạt, 3 = Điều hòa)
 *  - Gửi lại     : home/device/{id}/status   {"device_id":1,"state":"ON"}
 *  - Báo lỗi     : home/device/error         {"error":"...","topic":"..."}
 *  - Cảm biến    : home/sensor/data          {"temperature":30.5,"humidity":62.0,"light":180}   mỗi 5 giây
 *
 * Phần cứng (giữ nguyên cách cắm của bạn mượn):
 *  - DHT11 (nhiệt độ + độ ẩm) : D5
 *  - Cảm biến ánh sáng (quang trở, analog) : A0
 *  - LED01 D2 = Đèn, LED02 D1 = Quạt, LED03 D6 = Điều hòa, LED04 D7 = không dùng (luôn tắt)
 *
 * Arduino IDE:
 *  - Board: "NodeMCU 1.0 (ESP-12E Module)" (gói "esp8266 by ESP8266 Community")
 *  - Thư viện: PubSubClient (Nick O'Leary), DHT sensor library (Adafruit), Adafruit Unified Sensor
 */
#include <ESP8266WiFi.h>
#include <PubSubClient.h>
#include <DHT.h>

// ================= WIFI + MQTT (laptop chạy Mosquitto) =================
const char* ssid        = "TEN_WIFI";
const char* password    = "MAT_KHAU_WIFI";
const char* mqtt_server = "172.20.10.3";   // IP laptop (xem bằng lệnh ipconfig, dòng IPv4)
const int   mqtt_port   = 1999;
const char* mqtt_user   = "Do Minh Quan";
const char* mqtt_pass   = "MAT_KHAU_MQTT";

// ================= CHÂN =================
#define DEN       D2    // LED01 - thiết bị id 1
#define QUAT      D1    // LED02 - thiết bị id 2
#define DIEU_HOA  D6    // LED03 - thiết bị id 3
#define LED_DU    D7    // LED04 - chưa dùng, luôn tắt
#define DHT_PIN   D5
#define DHT_TYPE  DHT11
#define ANH_SANG  A0

DHT dht(DHT_PIN, DHT_TYPE);
WiFiClient espClient;
PubSubClient client(espClient);

bool denBat = false;
bool quatBat = false;
bool dieuHoaBat = false;

unsigned long lanGuiTruoc = 0;
const unsigned long CHU_KY_GUI = 5000;   // gửi cảm biến mỗi 5 giây

// Gửi trạng thái thực tế của 1 thiết bị cho Backend
void guiTrangThai(int id, bool bat) {
  String topic   = "home/device/" + String(id) + "/status";
  String payload = "{\"device_id\":" + String(id) + ",\"state\":\"" + (bat ? "ON" : "OFF") + "\"}";
  client.publish(topic.c_str(), payload.c_str());
  Serial.println("Gui: " + topic + " " + payload);
}

// Bật/tắt LED rồi báo lại trạng thái
void dieuKhien(int id, bool bat) {
  if (id == 1) { digitalWrite(DEN, bat ? HIGH : LOW);      denBat = bat; }
  if (id == 2) { digitalWrite(QUAT, bat ? HIGH : LOW);     quatBat = bat; }
  if (id == 3) { digitalWrite(DIEU_HOA, bat ? HIGH : LOW); dieuHoaBat = bat; }
  guiTrangThai(id, bat);
}

// Báo lỗi cho Backend (lệnh sai, thiết bị không tồn tại...)
void baoLoi(String loi, String topic) {
  Serial.println(loi);
  String payload = "{\"error\":\"" + loi + "\",\"topic\":\"" + topic + "\"}";
  client.publish("home/device/error", payload.c_str());
}

// Nhận lệnh từ Broker
void nhanLenh(char* topic, byte* payload, unsigned int length) {
  String t = String(topic);
  String msg = "";
  for (unsigned int i = 0; i < length; i++) msg += (char)payload[i];
  Serial.println("Nhan: " + t + " " + msg);

  String lenh = msg;
  lenh.replace("action", "");
  lenh.toUpperCase();

  bool bat;
  if (lenh.indexOf("\"ON\"") >= 0)       bat = true;
  else if (lenh.indexOf("\"OFF\"") >= 0) bat = false;
  else {
    baoLoi("Lenh khong hop le, hay nhap lai!", t);
    return;
  }

  if (t == "home/device/1/set")      dieuKhien(1, bat);
  else if (t == "home/device/2/set") dieuKhien(2, bat);
  else if (t == "home/device/3/set") dieuKhien(3, bat);
  else if (t == "home/device/multi/set") {
    int viTri = lenh.indexOf("DEVICES");
    if (viTri < 0) {
      baoLoi("Thieu danh sach devices!", t);
      return;
    }
    String ds = lenh.substring(viTri);
    bool tatCa = ds.indexOf("ALL") >= 0;
    int soThietBi = 0;
    if (tatCa || ds.indexOf("1") >= 0) { dieuKhien(1, bat); soThietBi++; }
    if (tatCa || ds.indexOf("2") >= 0) { dieuKhien(2, bat); soThietBi++; }
    if (tatCa || ds.indexOf("3") >= 0) { dieuKhien(3, bat); soThietBi++; }
    if (soThietBi == 0) baoLoi("Khong co thiet bi hop le trong devices!", t);
  }
  else {
    baoLoi("Thiet bi khong ton tai!", t);
  }
}

void ketNoiWiFi() {
  Serial.print("Ket noi Wi-Fi");
  WiFi.mode(WIFI_STA);
  WiFi.begin(ssid, password);
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
  }
  Serial.print(" OK, IP board: ");
  Serial.println(WiFi.localIP());
}

void ketNoiMQTT() {
  Serial.print("Ket noi MQTT... ");
  String clientId = "esp8266-" + String(ESP.getChipId(), HEX);
  if (client.connect(clientId.c_str(), mqtt_user, mqtt_pass)) {
    Serial.println("OK");
    client.subscribe("home/device/+/set");
    guiTrangThai(1, denBat);         // báo trạng thái hiện tại để Backend đồng bộ
    guiTrangThai(2, quatBat);
    guiTrangThai(3, dieuHoaBat);
  } else {
    int rc = client.state();
    Serial.print("LOI rc=");
    Serial.print(rc);
    if (rc == -2)      Serial.print(" -> khong toi duoc Broker (sai IP/cong, Broker chua chay, tuong lua chan, khac mang Wi-Fi)");
    else if (rc == -4) Serial.print(" -> Broker khong tra loi (het thoi gian cho)");
    else if (rc == 4)  Serial.print(" -> SAI user hoac password");
    else if (rc == 5)  Serial.print(" -> KHONG DUOC PHEP (thieu/sai tai khoan)");
    Serial.println(". Thu lai sau 3 giay");
    Serial.print("   (Broker: "); Serial.print(mqtt_server); Serial.print(":"); Serial.print(mqtt_port);
    Serial.print(" | IP board: "); Serial.print(WiFi.localIP()); Serial.println(")");
    delay(3000);
  }
}

// Đọc cảm biến và gửi 1 bản tin gộp; ô nào đọc lỗi thì bỏ ô đó
void guiCamBien() {
  float nhietDo = dht.readTemperature();
  float doAm    = dht.readHumidity();
  int raw = analogRead(ANH_SANG);                                      // 0..1023
  int anhSang = map(1023 - raw, 0, 1023, 0, 1000);                    // càng sáng số càng lớn
  anhSang = constrain(anhSang, 0, 1000);

  String payload = "{";
  if (!isnan(nhietDo)) payload += "\"temperature\":" + String(nhietDo, 1) + ",";
  if (!isnan(doAm))    payload += "\"humidity\":" + String(doAm, 1) + ",";
  payload += "\"light\":" + String(anhSang) + "}";
  if (isnan(nhietDo) || isnan(doAm)) Serial.println("Khong doc duoc DHT11 (kiem tra day chan D5)");

  client.publish("home/sensor/data", payload.c_str());
  Serial.println("Gui: home/sensor/data " + payload);
}

void setup() {
  Serial.begin(115200);
  delay(1000);
  Serial.println();
  Serial.println("=== NodeMCU ESP8266 - SmartHome IoT ===");

  pinMode(DEN, OUTPUT);
  pinMode(QUAT, OUTPUT);
  pinMode(DIEU_HOA, OUTPUT);
  pinMode(LED_DU, OUTPUT);
  digitalWrite(DEN, LOW);
  digitalWrite(QUAT, LOW);
  digitalWrite(DIEU_HOA, LOW);
  digitalWrite(LED_DU, LOW);

  dht.begin();
  ketNoiWiFi();

  client.setServer(mqtt_server, mqtt_port);
  client.setCallback(nhanLenh);
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) ketNoiWiFi();
  if (!client.connected()) ketNoiMQTT();
  client.loop();

  if (millis() - lanGuiTruoc >= CHU_KY_GUI) {
    lanGuiTruoc = millis();
    guiCamBien();
  }
}
