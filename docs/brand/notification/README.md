# Tukyr notification sound

The editable project is a Python script. It builds the entire sound from the three MP3 files in `source`. No DAW or external sound libraries are required.

## Rebuild

Install an FFmpeg build with libsoxr and libmp3lame and make sure `ffmpeg` is on your PATH. In a Python 3.12 or 3.13 environment, start in the project directory and run

```sh
python -m pip install -r requirements.txt
cd source
python notification.py
```

Each run writes or overwrites two files in `source`:

- `notification.wav`: 48 kHz, 24-bit stereo PCM, 39,840 frames (0.83 seconds).
- `notification.mp3`: 48 kHz stereo at 192 kbps, encoded from the same render.

The untouched copies in `reference/` are separate. The script prints the output standard deviation and stereo correlation. It renders at 96 kHz internally.

The references were rendered with Python 3.13.18, NumPy 2.5.3, SciPy 1.18.1, and FFmpeg 6.1.1 on Linux. To compare a rebuild with them from the source directory, run

```sh
python -c "from pathlib import Path as P; [print(n, 'Identical' if P(n).read_bytes()==(P('../reference')/n).read_bytes() else 'Different') for n in ('notification.wav','notification.mp3')]"
```

Other software versions and platforms may change rounding, the MP3 encoding or file metadata.

MP3 files carry a short encoder delay. Players that honour the file's gapless information play exactly 0.83 seconds; others add roughly 25 to 50 ms of silence at the start. Use the WAV where timing matters.

## Editing guide

- The tunable values sit in the parameter blocks at the top of `notification.py`: `N1` for the first note, `N2` for the second, then the mix and master values.
- The two calls to `note` on the `dry` line set nominal pitch (392 and 523.25 Hz), owl sample position and playback rate. `GAP` sets the 173 ms between onsets and `DUR` the length.
- Inside `note`, the owl supplies the opening pitch inflection and texture. The wooden tap supplies the attack. The bell supplies the octave partial's slow motion and the glint near 2.6 kHz.
- `g1` sets the level of each note's fundamental. Phone speakers cannot reproduce 392 or 523 Hz well and distort when driven hard there, so it is held at half. Raise it for more warmth on full-range speakers, at the cost of more strain on phones.
- `g2`, `g3` and `g4` set the level of harmonics 2 to 4, and `r2`, `r3`, `r4` their decay per second. Lower them for a rounder, darker sound; raise them for more presence on phone speakers.
- `droop`, `droop_at` and `droop_len` set the falling pitch at the end of the first note (cents, start time, length), copied from how the owl recording's own hoots end. `depth` sets how much of the owl's pitch movement the note keeps. `att`, `att_h` and `att_2` set how softly the first note and its harmonics start. Together these are the hoot controls.
- `fast`, `r_fast` and `r_body` shape the second note: the share and decay of the strike, and the decay of the ring. A smaller `r_body` rings longer.
- `shim_ms` smooths the bell's phase motion. Values near 9 let the bell recording's 28 Hz flutter through.
- `GLINT` sets the pitch of the bell glint as a multiple of the note. At 5 it sits exactly on the fifth harmonic; slightly off, it beats against that harmonic.
- `WIDTH` scales the stereo ambience. The final stage applies saturation, a high-pass, the end fade, resampling and peak normalization to `PEAK`. `MP3_KBPS` sets the MP3 bitrate.

## Source recordings

These are the exact compressed Freesound previews used in the render. The source pages listed all three as CC0.

| Local file | Recording | Creator |
|---|---|---|
| owl.mp3 | [owl.wav](https://freesound.org/people/Anthousai/sounds/398734/) | Anthousai |
| wood.mp3 | [Stiff wooden tap](https://freesound.org/people/Raclure/sounds/405550/) | Raclure |
| bell.mp3 | [service bell ring](https://freesound.org/people/AlaskaRobotics/sounds/221515/) | AlaskaRobotics |
