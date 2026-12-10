# MOSBOL for Sonic Pi
#
# MOSBOL edition. It plays by itself, cycling through all three parts,
# until the moss ball's first reading arrives. Every cue uses 0-1:
#
#   Squeeze the ball  /mosbol/pinch  plays the chord progression and arpeggio; firmer is louder
#   Tilt the ball     /mosbol/tilt   a swelling pad that follows the motor level
#   Spin the ball     /mosbol/touch  kick, clap and hi-hat pattern
#
# Every part shares one tempo and chord progression, so they always fit together.
# Change the settings below and press Run again while it plays.

use_bpm 96
progression = (ring chord(:a3, :minor), chord(:f3, :major), chord(:c3, :major), chord(:g3, :major))

# true: play a 16-bar performance until the ball connects.
# false: stay silent until the ball sends readings.
play_by_itself = !get[:browser_manual]

# Schedule notes 200 ms ahead so brief browser scheduling delays have room to recover.
# Gesture listeners below still use real time.
set_sched_ahead_time! 0.2

# Starting values: every part is quiet until something sets them.
set :pinch, 0
set :tilt, 0
set :touch, 0
set :chord, progression[0]
set :mosbol_heard, false

# Shape every pad voice and its reverb together. A tilt can start and end between
# musical beats; its level changes are sent straight to this bus from the cue.
define :mosbol_pad_tilt do |level|
  set :tilt, level
  gate = get[:tilt_gate]
  control gate, amp: level if gate
end

# ---- Listen for the bridge ----------------------------------------------
# The first reading also tells the self-playing performance below to stop.
live_loop :hear_pinch do
  use_real_time
  value = (sync "/osc*/mosbol/pinch")[0]
  set :mosbol_heard, true
  set :pinch, value
end

live_loop :hear_tilt do
  use_real_time
  value = (sync "/osc*/mosbol/tilt")[0]
  set :mosbol_heard, true
  mosbol_pad_tilt value
end

live_loop :hear_touch do
  use_real_time
  value = (sync "/osc*/mosbol/touch")[0]
  set :mosbol_heard, true
  set :touch, value
end

# Browser mixer. Unity gains preserve the original balance.
mix = get[:browser_mix] || [1, 1, 1]
live_loop :hear_mix do
  levels = sync "/osc*/mosbol/mix"
  [:keys_level, :pad_level, :drums_level].each_with_index do |key, i|
    bus = get[key]
    control bus, amp: levels[i] if bus && levels[i]
  end
end

# ---- Playing by itself ----------------------------------------------------
# Stands in for three players, setting the same values the moss ball would send.
# Each pass is 16 bars: drums, then the arpeggio, the bloom, everything
# together, and a quiet ending. It stops once the moss ball connects.
live_loop :self_play do
  stop if get[:mosbol_heard] || !play_by_itself
  bar = tick % 16
  set :touch, (bar < 12 ? 1 : 0)
  set :pinch, (bar < 2 ? 0 : bar < 4 ? 0.5 : bar < 14 ? 0.8 : 0)
  mosbol_pad_tilt (bar < 6 ? 0 : bar < 12 ? 0.7 : 0.9 - 0.2 * (bar - 12))
  16.times do |step|
    stop if get[:mosbol_heard]
    cue :mosbol_visual, get[:pinch], get[:tilt], get[:touch]
    sleep 0.25
  end
end

# ---- Shared chord clock: one chord per bar ------------------------------
live_loop :clock do
  set :chord, progression.tick
  sleep 4
end

# ---- Squeeze: chord progression and arpeggio ------------------------------
with_fx :level, amp: mix[0], amp_slide: 0.02 do |bus|
  set :keys_level, bus
  live_loop :arpeggio do
    step = tick
    pinch = get[:pinch]
    if pinch > 0
      chord_notes = get[:chord]
      pattern = (ring chord_notes[0], chord_notes[1], chord_notes[2], chord_notes[0] + 12,
                 chord_notes[2] + 12, chord_notes[0] + 12, chord_notes[2], chord_notes[1])
      note = pattern[step]
      # A firm pinch also sounds the whole chord at the start of each bar.
      if step % 16 == 0 && pinch > 0.4
        synth :prophet, notes: chord_notes, release: 3, cutoff: 80, amp: 0.25 * pinch
      end
      synth :tb303, note: note, release: 0.25, cutoff: 60, res: 0.8, amp: 0.25 + 0.45 * pinch
    end
    sleep 0.25
  end
end

# ---- Tilt: slow bloom (swelling pad) ------------------------------------------------
with_fx :level, amp: mix[1], amp_slide: 0.02 do |bus|
  set :pad_level, bus
  with_fx :level, amp: get[:tilt], amp_slide: 0.08 do |gate|
    set :tilt_gate, gate
    with_fx :reverb, room: 0.9, mix: 0.6 do
      live_loop :bloom do
        # The voices follow the shared chord clock. The gate follows the hand
        # independently, with a short fade to keep starts and stops smooth.
        tilt = get[:tilt]
        pad = get[:chord].map do |n|
          synth :blade, note: n, attack: 0.2, sustain: 4, release: 3, amp: 0.3,
            cutoff: 70 + 40 * tilt, cutoff_slide: 0.5
        end
        4.times do
          tilt = get[:tilt]
          pad.each { |voice| control voice, cutoff: 70 + 40 * tilt }
          sleep 1
        end
      end
    end
  end
end

# ---- Spin: drums -----------------------------------------------------------
with_fx :level, amp: mix[2], amp_slide: 0.02 do |bus|
  set :drums_level, bus
  live_loop :drums do
    step = tick % 16
    if get[:touch] > 0
      sample :bd_haus, amp: 1.6 if [0, 6, 8].include?(step)
      if [4, 12].include?(step)   # a snap and a snare together stand in for a clap
        sample :perc_snap, amp: 1.2
        sample :elec_hi_snare, amp: 0.5, rate: 1.1
      end
      sample :drum_cymbal_closed, amp: (step.even? ? 0.5 : 0.25)
    end
    sleep 0.25
  end
end
