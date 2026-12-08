#include <Wire.h>
#include <Adafruit_MPU6050.h> //gyro-sensor library
#include <Adafruit_Sensor.h>

Adafruit_MPU6050 mpu;

const uint8_t motorPin = A0;

const float DEADBAND = 5.0;    // degrees of tilt ignored around level
const float TILT_MAX = 60.0;   // tilt at which the motor hits full speed
const int   MIN_PWM  = 70;     // overcomes static friction; tune for your motor
const float ALPHA    = 0.1;    // low-pass filter (smaller = smoother, slower)

float rollF = 0, pitchF = 0;

void setup() {
  Serial.begin(115200);
  pinMode(motorPin, OUTPUT);

  if (!mpu.begin()) {
    Serial.println("MPU6050 not found");
    while (1) delay(10);
  }
  mpu.setAccelerometerRange(MPU6050_RANGE_4_G);
  mpu.setFilterBandwidth(MPU6050_BAND_21_HZ);
}

void loop() {
  sensors_event_t a, g, temp;
  mpu.getEvent(&a, &g, &temp);

  float ax = a.acceleration.x, ay = a.acceleration.y, az = a.acceleration.z;
  float roll  = atan2(ay, az) * RAD_TO_DEG;
  float pitch = atan2(-ax, sqrt(ay * ay + az * az)) * RAD_TO_DEG;

  rollF  += ALPHA * (roll  - rollF);
  pitchF += ALPHA * (pitch - pitchF);

  // Distance from neutral on whichever axis is tilted more
  float tilt = max(fabs(rollF), fabs(pitchF));

  int pwm = 0;
  if (tilt > DEADBAND) {
    float t = constrain((tilt - DEADBAND) / (TILT_MAX - DEADBAND), 0.0, 1.0);
    pwm = MIN_PWM + (int)(t * (255 - MIN_PWM));
  }
  analogWrite(motorPin, pwm);

  Serial.print("roll: ");  Serial.print(rollF);
  Serial.print("  pitch: "); Serial.print(pitchF);
  Serial.print("  pwm: ");   Serial.println(pwm);
  delay(10);
}
