# MOSBOL

MOSBOL turns squeeze, tilt and spin into music. A battery-powered Adafruit Feather ESP32 V2 sends FSR and MPU6050 readings to the browser over Bluetooth LE. The computer plays the Sonic Pi score through its selected audio output.

## Play

Power on the ball in its dish and open [MOSBOL](https://mossboll.vercel.app/) in desktop Chrome on macOS or Windows, or in Edge on Windows. Click **Connect Feather (Bluetooth)** and choose **MOSBOL** or **Party Moss Ball**, the name used by existing boards. Tap the FSR once to start the arpeggio and chords at a fixed level, then tap again to stop. Tilt for a swelling pad, or spin for drums. The combined Feather sketch sends its motor command with each reading. The pad follows that command on every laptop. Older firmware uses the browser’s tilt calibration. Sensor setup shows the motor command when available and can zero a preloaded FSR. USB and the mouse-driven demo are also available.

Brief Bluetooth gaps keep the last gesture playing. If readings stop for more than 2.5 seconds, the instrument quiets the voices and restores the tap selection when readings return. If the browser pauses computer audio and asks for another click, use **Resume sound** on the instrument. The ball can stay connected.

## Deploy

Use this repository root as Vercel's Root Directory. Select the Other preset and leave Build Command empty. The single vercel.json publishes public/, which contains index.html, the score and the audio runtime. For a local preview, run `python -m http.server 8080 --directory public` and open http://localhost:8080. Run `node --test` from the repository root to check the connections, gestures and audio.

## Firmware

Upload `firmware/MOSBOL/MOSBOL.ino` once with **Adafruit Feather ESP32 V2** selected in Arduino IDE. A Vercel deployment updates the website only. The main MOSBOL sketch reads the FSR on Feather A4 (GPIO36) and drives the tilt motor through its driver on Feather A0 (GPIO26). It streams sensor readings over USB and Bluetooth. MOSBOL_Haptics is the standalone motor test and uses the same A0 output.

Third-party software and notices ship alongside the runtime in public/vendor/.
