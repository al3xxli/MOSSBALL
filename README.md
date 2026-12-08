# MOSBOL

MOSBOL turns squeeze, tilt and spin into music. A battery-powered Adafruit Feather ESP32 V2 sends FSR and MPU6050 readings to the browser over Bluetooth LE. The computer plays the Sonic Pi score through its selected audio output.

## Play

Power the ball and open the site in desktop Chrome or Edge. Click **Connect Feather (Bluetooth)** and choose **MOSBOL** or **Party Moss Ball**, the name used by existing boards. Squeeze for chords, tilt for a swelling pad, or spin for drums. The first quiet resting pose is learned automatically. For a pressure sensor under preload, rest the ball in its dish and use **Sensor setup → Zero sensors**. USB and the mouse-driven demo are also available.

## Deploy

Use this repository root as Vercel's Root Directory. Select the Other preset and leave Build Command empty. The single vercel.json publishes public/, which contains index.html, the score and the audio runtime. For a local preview, run `python -m http.server 8080 --directory public` and open http://localhost:8080. Run `node --test tests/mosbol.test.cjs` to check the connections and gestures.

## Firmware

The web app works with the Feather already in the ball. Keep its installed firmware for an assembled unit with working haptics. The MOSBOL sketch reads sensors and exposes the USB and Bluetooth protocols. It requires the ESP32 Arduino board package version 4 used by the original sketch. MOSBOL_Haptics is the separate motor prototype from the project. Uploading either sketch replaces the program on the board. The BLE service identifiers and existing USB packet format have been retained for compatibility.

Third-party software and notices ship alongside the runtime in public/vendor/.
