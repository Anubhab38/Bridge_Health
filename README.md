# Bridge Health Monitor — IoT Dashboard

A responsive, single-page structural health monitoring dashboard built with **vanilla HTML, CSS, and JavaScript** (plus Chart.js via CDN). Designed for an **ESP32-S3 (N16R8) + MPU6050** prototype monitoring **Bridge 1** in **Bhubaneswar, Odisha, India**.

---

## Quick Start

No build tools or `npm install` required.

### Option 1: Open directly
Double-click `index.html` to open it in any modern browser. It starts in **Demo Mode** by default with realistic simulated vibration, tilt, and occasional warning/critical spikes.

### Option 2: Local HTTP Server (recommended)
```bash
# Python 3
python -m http.server 8000
```
Then open `http://localhost:8000` in your browser.

---

## Switching from Demo Mode to Real ESP32-S3 Hardware

1. **In the UI:**
   - Click **ESP32 URL** in the header, enter your ESP32's IP endpoint (e.g. `http://192.168.1.100/data`), and click **Save & Apply**.
   - Turn **Demo Mode** **OFF** using the toggle in the header.
2. **Or in `app.js`:**
   - Edit `CONFIG.ESP32_URL` at the top of `app.js`.
   - You can also adjust `POLL_INTERVAL_MS`, `OFFLINE_TIMEOUT_MS`, `DEFAULT_THRESHOLD`, and `evaluateStatus(score, threshold)`.

> **Note on HTTPS vs HTTP:** If you host this dashboard on HTTPS, browsers block requests to `http://<ESP32_IP>/data` (mixed content). Open the dashboard over `http://localhost` or `file://` when talking to a local HTTP ESP32.

---

## Expected ESP32 JSON Format

The dashboard polls `GET http://<ESP32_IP>/data` every 2 seconds and expects:

```json
{
  "bridge_id": "Bridge 1",
  "score": 87.5,
  "threshold": 60,
  "status": "NORMAL",
  "ax": 0.02,
  "ay": -0.01,
  "az": 0.98,
  "rms": 0.04,
  "peak": 0.12,
  "pitch": 1.2,
  "roll": -0.8,
  "dominant_freq": 12.5,
  "rssi": -58,
  "uptime": 3600,
  "fw": "1.0.0"
}
```

- `dominant_freq` is optional; if omitted or `null`, its metric card is automatically hidden.
- If no response arrives for 10 seconds, the dashboard marks the device **OFFLINE** and displays an alert banner.

---

## Example ESP32-S3 Arduino Snippet (with CORS)

Your ESP32 web server **must** include `Access-Control-Allow-Origin: *` so the browser allows cross-origin `fetch()` requests.

```cpp
#include <WiFi.h>
#include <WebServer.h>

const char* ssid = "YOUR_WIFI_SSID";
const char* password = "YOUR_WIFI_PASSWORD";

WebServer server(80);

void handleData() {
  // Enable CORS so the browser dashboard can read /data
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.sendHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  server.sendHeader("Access-Control-Allow-Headers", "Content-Type");

  // Replace these with your live MPU6050 readings
  float score = 87.5;
  int threshold = 60;
  const char* status = (score < threshold) ? "CRITICAL" : (score < threshold + 15 ? "WARNING" : "NORMAL");

  String json = "{";
  json += "\"bridge_id\":\"Bridge 1\",";
  json += "\"score\":" + String(score, 1) + ",";
  json += "\"threshold\":" + String(threshold) + ",";
  json += "\"status\":\"" + String(status) + "\",";
  json += "\"ax\":0.02,\"ay\":-0.01,\"az\":0.98,";
  json += "\"rms\":0.04,\"peak\":0.12,";
  json += "\"pitch\":1.2,\"roll\":-0.8,";
  json += "\"dominant_freq\":12.5,";
  json += "\"rssi\":" + String(WiFi.RSSI()) + ",";
  json += "\"uptime\":" + String(millis() / 1000) + ",";
  json += "\"fw\":\"1.0.0\"";
  json += "}";

  server.send(200, "application/json", json);
}

void setup() {
  Serial.begin(115200);
  WiFi.begin(ssid, password);
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
  }
  Serial.println("\nESP32 IP: " + WiFi.localIP().toString());

  server.on("/data", HTTP_GET, handleData);
  server.on("/data", HTTP_OPTIONS, []() {
    server.sendHeader("Access-Control-Allow-Origin", "*");
    server.sendHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    server.send(204);
  });
  server.begin();
}

void loop() {
  server.handleClient();
}
```
