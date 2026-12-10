# MOSBOL

MOSBOL turns squeeze, tilt and spin into music. A battery-powered Adafruit Feather ESP32 V2 sends FSR and MPU6050 readings to the browser over Bluetooth LE. The computer plays the Sonic Pi score through its selected audio output.

## Play

Power the ball and open the site in desktop Chrome or Edge. Click **Connect Feather (Bluetooth)** and choose **MOSBOL** or **Party Moss Ball**, the name used by existing boards. Tap the FSR once to start the arpeggio and chords at a fixed level, then tap again to stop. Tilt for a swelling pad, or spin for drums. The first quiet resting pose is learned automatically. For a pressure sensor under preload, rest the ball in its dish and use **Sensor setup → Zero sensors**. USB and the mouse-driven demo are also available.

Brief Bluetooth gaps keep the last gesture playing. If readings stop for more than 2.5 seconds, the instrument quiets the voices and restores the tap selection when readings return. If the browser pauses computer audio and asks for another click, use **Resume sound** on the instrument. The ball can stay connected.

## Deploy

Use this repository root as Vercel's Root Directory. Select the Other preset and leave Build Command empty. The single vercel.json publishes public/, which contains index.html, the score and the audio runtime. For a local preview, run `python -m http.server 8080 --directory public` and open http://localhost:8080. Run `node --test tests/mosbol.test.cjs tests/score-host.test.cjs` to check the connections and gestures.

## Firmware

The main MOSBOL sketch reads the FSR on Feather A4 (GPIO36) and drives the tilt motor through its driver on Feather A0 (GPIO26). It streams sensor readings over USB and Bluetooth. MOSBOL_Haptics is the standalone motor test and uses the same A0 output.

Third-party software and notices ship alongside the runtime in public/vendor/.
