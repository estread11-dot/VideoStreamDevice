"""Генерирует тихие сигналы начала и конца записи (WAV, 44.1 кГц, моно, 16 бит).

Два мягких тона с плавным затуханием («динь-дон»): вверх — запись началась,
вниз — запись остановлена. Пиковая громкость около -10 дБ полной шкалы.

Запуск из корня проекта:  python tools/make_chimes.py
Файлы кладутся в app/src/main/res/raw/ (телефон и планшет) и desktop/public/sounds/ (компьютер).
"""
import math
import os
import struct
import wave

RATE = 44100
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TARGETS = [
    os.path.join(ROOT, "app", "src", "main", "res", "raw"),
    os.path.join(ROOT, "desktop", "public", "sounds"),
]


def tone(freq, duration, amp, decay=0.11, attack=0.006):
    """Синус с лёгким вторым обертоном и экспоненциальным затуханием (как у колокольчика)."""
    out = []
    for i in range(int(RATE * duration)):
        t = i / RATE
        env = min(1.0, t / attack) * math.exp(-t / decay)
        s = math.sin(2 * math.pi * freq * t) + 0.18 * math.sin(4 * math.pi * freq * t) * math.exp(-t / 0.04)
        out.append(amp * env * s / 1.18)
    return out


def mix(parts):
    total = max(int(off * RATE) + len(s) for off, s in parts)
    buf = [0.0] * total
    for off, s in parts:
        o = int(off * RATE)
        for i, v in enumerate(s):
            buf[o + i] += v
    # Мягкий спад последних 15 мс, чтобы не было щелчка.
    fade = int(0.015 * RATE)
    for i in range(fade):
        buf[-1 - i] *= i / fade
    return buf


def write(name, samples):
    for folder in TARGETS:
        os.makedirs(folder, exist_ok=True)
        path = os.path.join(folder, name)
        with wave.open(path, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(RATE)
            w.writeframes(b"".join(struct.pack("<h", int(max(-1.0, min(1.0, v)) * 32767)) for v in samples))
        print("written", path)


E5, B5 = 659.25, 987.77
write("chime_start.wav", mix([(0.0, tone(E5, 0.42, 0.30)), (0.10, tone(B5, 0.46, 0.25))]))
write("chime_stop.wav", mix([(0.0, tone(B5, 0.42, 0.25)), (0.10, tone(E5, 0.46, 0.30))]))
