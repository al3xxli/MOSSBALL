// MOSBOL: Adafruit ESP32 Feather V2.
// Sends every reading over USB (a JSON line) and Bluetooth LE (a 17-byte packet),
// so the MOSBOL page can connect either way:
//   FSR (A4)            -> "fsr"   -> browser pinch -> arpeggio
//   MPU6050 accel       -> "a"     -> browser tilt  -> swelling pad
//   MPU6050 gyro (yaw)  -> "touch" -> browser touch -> drums
// Tilt also drives the motor locally, including on battery with Bluetooth disconnected.
// Set the ball down at power-up for its neutral pose. Serial Monitor: 115200, send m for a short motor test.
// Wiring: MPU6050 on the STEMMA QT port. FSR from 3V3 to A4, 10k from A4 to GND.
// The gyro learns its bias during quiet samples without interrupting the stream.
// Bluetooth: the ball advertises as "MOSBOL"; one laptop or phone at a time.
#include <Wire.h>
#include <esp_arduino_version.h>
#if ESP_ARDUINO_VERSION_MAJOR >= 4
#include <BLE.h>
#else
#include <atomic>
#include <BLEDevice.h>
#include <BLE2902.h>
#endif

constexpr uint8_t FORCE_PIN = A4;
// Set this to the Feather pad connected to the driver's active-high PWM input.
// The motor uses a driver with a common ground; the GPIO supplies only its signal.
constexpr uint8_t MOTOR_PWM_PIN = A0;
constexpr uint8_t MIN_MOTOR_PWM = 70;
constexpr uint32_t MOTOR_TEST_MS = 300;
constexpr uint32_t GRAVITY_GRACE_MS = 100;
uint8_t motorPwm = 0, tiltPwm = 0;
bool motorTest = false, haveRestPose = false;
uint32_t motorTestStart = 0, lastReliableGravity = 0;
float restGravity[3] = {}, tiltDegrees = 0;
constexpr uint32_t SAMPLE_MS = 10, SEND_MS = 20, RETRY_MS = 2000;

// Yaw -> drums tuning.
constexpr float GYRO_LSB_PER_DPS = 131.0f;  // ±250 °/s range: 131 counts per °/s
constexpr float SPIN_ON_DPS = 60.0f;        // spin faster than this to start the drums
constexpr float SPIN_OFF_DPS = 30.0f;       // the drums stop once spin stays below this...
constexpr uint32_t SPIN_HOLD_MS = 600;      // ...for this long (covers back-and-forth twists)
constexpr float SPIN_SMOOTH = 0.3f;         // 0-1: larger reacts faster, smaller is steadier
constexpr float STILL_DPS = 10.0f;          // calibration fails if the gyro wobbles more than this

float forceValue;
uint32_t lastSample = 0, lastSend = 0, lastRetry = 0, sequence = 0;
uint8_t mpuAddress = 0x68;
bool mpuConfigured = false, imuReady = false;
uint32_t mpuStarted = 0;
int16_t accel[3] = {}, gyro[3] = {};

float gyroBias[3] = {};
uint8_t quietSamples = 0;
int32_t biasSum[3] = {};
float spinRate = 0;
bool spinning = false;
uint32_t lastFastSpin = 0;

// Bluetooth LE. The page looks for this service and subscribes to this characteristic.
// These IDs must match BLE_SERVICE and BLE_READINGS in the page's connection.js.
static const BLEUUID BLE_SERVICE_UUID("2b282183-b383-4466-82bf-590c4f313309");
static const BLEUUID BLE_READINGS_UUID("74f478bb-8a74-4da3-90b3-2cf77eb1df89");
#if ESP_ARDUINO_VERSION_MAJOR >= 4
BLECharacteristic bleReadings;
#else
BLECharacteristic* bleReadings = nullptr;
BLEServer* bleServer = nullptr;
std::atomic<bool> advertiseAgain{false};
class ConnectionCallbacks : public BLEServerCallbacks {
  void onDisconnect(BLEServer*) override { advertiseAgain.store(true); }
};
ConnectionCallbacks connectionCallbacks;
#endif
bool bleReady = false;

bool readRegisters(uint8_t address, uint8_t reg, uint8_t* data, uint8_t count) {
  Wire.beginTransmission(address);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(address, count) != count) {
    while (Wire.available()) Wire.read();
    return false;
  }
  for (uint8_t i = 0; i < count; ++i) data[i] = Wire.read();
  return true;
}

bool writeMPU(uint8_t reg, uint8_t value) {
  Wire.beginTransmission(mpuAddress);
  Wire.write(reg);
  Wire.write(value);
  return Wire.endTransmission() == 0;
}

bool startMPU() {
  for (uint8_t address = 0x68; address <= 0x69; ++address) {
    uint8_t id = 0;
    if (!readRegisters(address, 0x75, &id, 1) || id != 0x68) continue;
    mpuAddress = address;
    // Awake, gyro clock, all axes on, no FIFO. ±2g, ±250 °/s, 21 Hz filter, 100 Hz sampling.
    // The browser's tilt calibration expects ±2g (16384 counts = 1 g).
    if (writeMPU(0x6B, 0x01) && writeMPU(0x6C, 0) && writeMPU(0x6A, 0) &&
        writeMPU(0x23, 0) && writeMPU(0x1C, 0) && writeMPU(0x1B, 0) &&
        writeMPU(0x1A, 4) && writeMPU(0x19, 9)) {
      mpuStarted = millis();
      return true;
    }
  }
  return false;
}

bool readMPU(uint32_t now) {
  if (!mpuConfigured || uint32_t(now - mpuStarted) < 100) return false;
  uint8_t bytes[14];
  if (!readRegisters(mpuAddress, 0x3B, bytes, 14)) {
    mpuConfigured = false;
    return false;
  }
  for (uint8_t axis = 0; axis < 3; ++axis) {
    accel[axis] = int16_t((uint16_t(bytes[axis * 2]) << 8) | bytes[axis * 2 + 1]);
    gyro[axis] = int16_t((uint16_t(bytes[8 + axis * 2]) << 8) | bytes[9 + axis * 2]);
  }
  return true;
}

// Learn offset only from near-stationary readings. Motion still works with the
// nominal zero bias immediately after power-up.
void trackGyroBias() {
  const float gravity = sqrtf(float(accel[0])*accel[0] + float(accel[1])*accel[1] + float(accel[2])*accel[2]);
  bool quiet = imuReady && fabsf(gravity - 16384) < 1000;
  for (uint8_t axis = 0; axis < 3; ++axis)
    quiet = quiet && fabsf(gyro[axis]) < STILL_DPS * GYRO_LSB_PER_DPS;
  if (!quiet) {
    quietSamples = 0;
    memset(biasSum, 0, sizeof(biasSum));
    return;
  }
  for (uint8_t axis = 0; axis < 3; ++axis) biasSum[axis] += gyro[axis];
  if (++quietSamples < 100) return;
  for (uint8_t axis = 0; axis < 3; ++axis) gyroBias[axis] = biasSum[axis] / 100.0f;
  quietSamples = 0;
  memset(biasSum, 0, sizeof(biasSum));
}

// Yaw = spin around true vertical, whichever way the ball happens to be sitting.
// The accelerometer says which way is down; the gyro's rotation along that direction is yaw.
void updateSpin(uint32_t now) {
  if (!imuReady) {
    spinRate = 0;
    spinning = false;
    return;
  }
  const float magnitude = sqrtf(float(accel[0]) * accel[0] + float(accel[1]) * accel[1] +
                                float(accel[2]) * accel[2]);
  // Far from 1 g means the ball is being thrown or shaken, so "down" is unreliable.
  if (magnitude < 8192 || magnitude > 24576) return;
  float yaw = 0;
  for (uint8_t axis = 0; axis < 3; ++axis) yaw += (gyro[axis] - gyroBias[axis]) * accel[axis];
  yaw = yaw / magnitude / GYRO_LSB_PER_DPS;  // °/s; the sign is direction, which we ignore
  spinRate += SPIN_SMOOTH * (fabsf(yaw) - spinRate);

  if (spinRate >= (spinning ? SPIN_OFF_DPS : SPIN_ON_DPS)) {
    spinning = true;
    lastFastSpin = now;
  } else if (spinning && uint32_t(now - lastFastSpin) >= SPIN_HOLD_MS) {
    spinning = false;
  }
}

// Use the first reliable gravity vector as neutral, regardless of mounting.
// Motor vibration may briefly distort acceleration. Keep the previous tilt demand
// for up to 100 ms on those samples. A missing IMU immediately clears tilt demand.
void updateHaptics(uint32_t now) {
  const float x = accel[0], y = accel[1], z = accel[2];
  const float length = sqrtf(x*x + y*y + z*z);
  if (imuReady && length > 12288 && length < 20480) {
    lastReliableGravity = now;
    const float gravity[] = {x/length, y/length, z/length};
    if (!haveRestPose) {
      memcpy(restGravity, gravity, sizeof(restGravity));
      haveRestPose = true;
    }
    const float dot = gravity[0]*restGravity[0] + gravity[1]*restGravity[1] + gravity[2]*restGravity[2];
    const float angle = acosf(constrain(dot, -1.0f, 1.0f)) * RAD_TO_DEG;
    tiltDegrees += 0.1f * (angle - tiltDegrees);
    tiltPwm = 0;
    if (tiltDegrees > 5.0f) {
      const float level = constrain((tiltDegrees - 5.0f) / 55.0f, 0.0f, 1.0f);
      tiltPwm = MIN_MOTOR_PWM + uint8_t(level * (255 - MIN_MOTOR_PWM));
    }
  } else if (!imuReady || uint32_t(now - lastReliableGravity) >= GRAVITY_GRACE_MS) {
    tiltDegrees = 0;
    tiltPwm = 0;
  }
  if (motorTest && uint32_t(now - motorTestStart) >= MOTOR_TEST_MS) motorTest = false;
  const uint8_t next = motorTest ? 170 : tiltPwm;
  if (next != motorPwm) {
    motorPwm = next;
    analogWrite(MOTOR_PWM_PIN, motorPwm);
  }
}

// Start the Bluetooth server: one service with one notify characteristic, then advertise.
// The 128-bit service ID fills most of the 31-byte advertisement, so the library puts
// the name in the scan response. Advertising restarts whenever a laptop disconnects.
bool startBluetooth() {
#if ESP_ARDUINO_VERSION_MAJOR >= 4
  if (!BLE.begin("MOSBOL")) return false;
  BLEServer server = BLE.createServer();
  if (!server) return false;
  server.onDisconnect([](BLEServer, const BLEConnInfo&, uint8_t) { BLE.startAdvertising(); });
  BLEService service = server.createService(BLE_SERVICE_UUID);
  if (!service) return false;
  bleReadings = service.createCharacteristic(BLE_READINGS_UUID,
    BLEProperty::Read | BLEProperty::Notify, BLEPermission::ReadOpen);
  if (!bleReadings || !server.start()) return false;
  BLEAdvertising advertising = BLE.getAdvertising();
  advertising.addServiceUUID(BLE_SERVICE_UUID);
  advertising.setScanResponse(true);
  return bool(advertising.start());
#else
  if (!BLEDevice::init("MOSBOL")) return false;
  bleServer = BLEDevice::createServer();
  if (!bleServer) return false;
  bleServer->setCallbacks(&connectionCallbacks);
  BLEService* service = bleServer->createService(BLE_SERVICE_UUID);
  if (!service) return false;
  bleReadings = service->createCharacteristic(BLE_READINGS_UUID,
    BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_NOTIFY);
  if (!bleReadings) return false;
  bleReadings->addDescriptor(new BLE2902());
  service->start();
  BLEAdvertising* advertising = BLEDevice::getAdvertising();
  advertising->addServiceUUID(BLE_SERVICE_UUID);
  advertising->setScanResponse(true);
  return advertising->start();
#endif
}

// Pack one reading into 17 bytes, little-endian (low byte first):
//   0-1 seq (uint16, wraps)   2-3 fsr (uint16)   4 flags: bit0 spinning, bit1 MPU6050 ok,
//   bits 2-6 commanded motor PWM (0-31), bit7 set when motor telemetry is available.
//   5-10 accel x,y,z (int16)  11-16 gyro x,y,z (int16)
// Sent only while a laptop or phone has subscribed.
void sendBluetooth(uint32_t seq, int fsr) {
  if (!bleReady) return;
#if ESP_ARDUINO_VERSION_MAJOR >= 4
  if (bleReadings.getSubscribedCount() == 0) return;
#else
  if (bleServer->getConnectedCount() == 0) return;
#endif
  uint8_t packet[17];
  auto put16 = [&](uint8_t at, uint16_t value) {
    packet[at] = value & 0xFF;
    packet[at + 1] = value >> 8;
  };
  put16(0, uint16_t(seq));
  put16(2, uint16_t(fsr));
  const uint8_t motorLevel = (uint16_t(motorPwm) * 31 + 127) / 255;
  packet[4] = 0x80 | (motorLevel << 2) | (spinning ? 1 : 0) | (imuReady ? 2 : 0);
  for (uint8_t axis = 0; axis < 3; ++axis) {
    put16(5 + axis * 2, uint16_t(accel[axis]));
    put16(11 + axis * 2, uint16_t(gyro[axis]));
  }
#if ESP_ARDUINO_VERSION_MAJOR >= 4
  bleReadings.setValue(packet, sizeof(packet));
  bleReadings.notify();
#else
  bleReadings->setValue(packet, sizeof(packet));
  bleReadings->notify();
#endif
}

// Discard the first reading, then average four, to steady the FSR divider.
int readSensor(uint8_t pin) {
  analogRead(pin);
  int sum = 0;
  for (uint8_t i = 0; i < 4; ++i) sum += analogRead(pin);
  return (sum + 2) / 4;
}

void setup() {
  pinMode(MOTOR_PWM_PIN, OUTPUT);
  analogWrite(MOTOR_PWM_PIN, 0);
  Serial.setTxBufferSize(512);
  Serial.begin(115200);
  analogReadResolution(10);  // the browser expects 0-1023, the ESP32 defaults to 0-4095
#if defined(NEOPIXEL_I2C_POWER)
  pinMode(NEOPIXEL_I2C_POWER, OUTPUT);  // the Feather V2 switches STEMMA QT power on this pin
  digitalWrite(NEOPIXEL_I2C_POWER, HIGH);
  delay(10);
#endif
  Wire.begin();
  Wire.setClock(100000);
  Wire.setTimeOut(25);
  mpuConfigured = startMPU();
  forceValue = readSensor(FORCE_PIN);
  bleReady = startBluetooth();
}

void loop() {
  const uint32_t now = millis();
#if ESP_ARDUINO_VERSION_MAJOR < 4
  if (bleReady && advertiseAgain.exchange(false)) BLEDevice::startAdvertising();
#endif
  if (Serial.available() && Serial.read() == 'm') {
    motorTest = true;
    motorTestStart = now;
  }

  if (uint32_t(now - lastRetry) >= RETRY_MS) {
    lastRetry = now;
    if (!mpuConfigured) mpuConfigured = startMPU();
  }

  if (uint32_t(now - lastSample) >= SAMPLE_MS) {
    lastSample = now;
    forceValue += 0.25f * (readSensor(FORCE_PIN) - forceValue);
    imuReady = readMPU(now);
    if (!imuReady) {
      for (uint8_t i = 0; i < 3; ++i) accel[i] = gyro[i] = 0;
    }
    trackGyroBias();
    updateSpin(now);
    updateHaptics(now);
  }

  if (uint32_t(now - lastSend) < SEND_MS) return;
  lastSend = now;

  // One JSON line per send. pot is unused. "mpr" must be true or the browser
  // ignores "touch"; here touch carries the yaw spin, not a capacitive sensor.
  const uint32_t seq = sequence++;
  const int fsr = int(forceValue + 0.5f);
  sendBluetooth(seq, fsr);
  char packet[224];
  const int length = snprintf(packet, sizeof(packet),
    "{\"type\":\"plantband\",\"v\":2,\"seq\":%lu,\"fsr\":%d,\"pwm\":%u,\"touch\":%u,\"pot\":0,\"mpr\":true,\"imu\":%s,\"a\":[%d,%d,%d],\"g\":[%d,%d,%d]}\n",
    (unsigned long)seq, fsr, (unsigned)motorPwm, (unsigned)spinning,
    imuReady ? "true" : "false", int(accel[0]), int(accel[1]), int(accel[2]),
    int(gyro[0]), int(gyro[1]), int(gyro[2]));
  if (length > 0 && length < int(sizeof(packet)) && Serial.availableForWrite() >= length)
    Serial.write((const uint8_t*)packet, length);
}
