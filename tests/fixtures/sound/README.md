# Sound fixtures

- `tone.*`: the app's own chime in three formats.
- `speech-16k.wav`: six seconds of a person reading, 16 kHz 16-bit mono, from 13.0 s of `ss078_04_various_64kb.mp3` in LibriVox's Short Story Collection 078 (archive.org item `shortstory078_1902_librivox`), in the public domain.
- `room-tone-16k.wav`: eight seconds of "R10-03 Noisy Room Tone", 16 kHz 16-bit mono, from the USC Cinema Red Library collection on archive.org (item `Red_Library_Ambience_2`), under CC0 1.0.
- `fair-winds.wav` and `tavern-embers.wav`: thirty seconds of the Fair winds and Tavern embers styles from 4 s, the app's own player rendered offline at crew level 2 with seed 7 at 24 kHz, both channels mixed to one, then 11,025 Hz 8-bit mu-law mono (ffmpeg's `pcm_mulaw`).
