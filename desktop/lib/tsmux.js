'use strict';
// Простейший мультиплексор MPEG-TS: одна видеодорожка H.264 или H.265.
// Телефон присылает уже сжатые кадры (Annex-B) со временем съёмки; здесь они
// упаковываются в поток MPEG-TS, который FFmpeg читает из stdin и складывает
// в файл без пересжатия. MPEG-TS выбран потому, что одинаково несёт и H.264, и H.265
// и хранит точное время каждого кадра.

const PID_PAT = 0x0000;
const PID_PMT = 0x1000;
const PID_VIDEO = 0x0100;
const STREAM_TYPE = { h264: 0x1b, hevc: 0x24 };
/** Начало времени в потоке (1 с, в единицах 90 кГц); FFmpeg всё равно отсчитывает от первого кадра. */
const TS_START = 90000;
/** Часы потока (PCR) идут на 100 мс раньше кадров. */
const PCR_LEAD = 9000;

/** Типы NAL-блоков, которые нужны при упаковке. */
const NAL = {
  h264: {
    type: (b) => b & 0x1f,
    isParam: (t) => t === 7 || t === 8,          // SPS, PPS
    isKey: (t) => t === 5,                       // IDR
    isAud: (t) => t === 9,
  },
  hevc: {
    type: (b) => (b >> 1) & 0x3f,
    isParam: (t) => t >= 32 && t <= 34,          // VPS, SPS, PPS
    isKey: (t) => t >= 16 && t <= 21,            // BLA, IDR, CRA
    isAud: (t) => t === 35,
  },
};

// «Разделитель кадров» (AUD): по стандарту MPEG-TS с него начинается каждый кадр.
const AUD = {
  h264: Buffer.from([0, 0, 0, 1, 0x09, 0xf0]),
  hevc: Buffer.from([0, 0, 0, 1, 0x46, 0x01, 0x50]),
};
const START_CODE = Buffer.from([0, 0, 0, 1]);
const SC3 = Buffer.from([0, 0, 1]);

/** Делит данные Annex-B на NAL-блоки (без стартовых кодов и хвостовых нулей). */
function splitAnnexB(buf) {
  const out = [];
  let i = buf.indexOf(SC3);
  if (i < 0) return buf.length ? [buf] : [];
  while (i >= 0) {
    const s = i + 3;
    const j = buf.indexOf(SC3, s);
    let e = j < 0 ? buf.length : j;
    while (e > s && buf[e - 1] === 0) e--;
    if (e > s) out.push(buf.subarray(s, e));
    i = j;
  }
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let k = 0; k < 8; k++) c = (c & 0x80000000) ? ((c << 1) ^ 0x04c11db7) : (c << 1);
    t[i] = c >>> 0;
  }
  return t;
})();

/** CRC-32 таблиц MPEG-2. */
function crc32(buf) {
  let crc = 0xffffffff;
  for (const b of buf) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ b) & 0xff]) >>> 0;
  return crc >>> 0;
}

function section(bytes) {
  const body = Buffer.from(bytes);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([body, crc]);
}

function psiPacket(pid, cc, sec) {
  const p = Buffer.alloc(188, 0xff);
  p[0] = 0x47;
  p[1] = 0x40 | ((pid >> 8) & 0x1f);
  p[2] = pid & 0xff;
  p[3] = 0x10 | (cc & 0x0f);
  p[4] = 0; // pointer_field
  sec.copy(p, 5);
  return p;
}

/** Метка времени PES (33 бита) с маркерными битами. */
function writeTimestamp(buf, off, prefix, ts) {
  buf[off] = (prefix << 4) | ((Math.floor(ts / 2 ** 30) & 0x07) << 1) | 1;
  const mid = Math.floor(ts / 2 ** 15) & 0x7fff;
  buf[off + 1] = mid >> 7;
  buf[off + 2] = ((mid & 0x7f) << 1) | 1;
  const lo = ts % 2 ** 15;
  buf[off + 3] = lo >> 7;
  buf[off + 4] = ((lo & 0x7f) << 1) | 1;
}

/** Часы программы (PCR): 33 бита основы, 6 резервных, 9 бит расширения. */
function writePcr(buf, off, base) {
  buf[off] = Math.floor(base / 2 ** 25) & 0xff;
  buf[off + 1] = Math.floor(base / 2 ** 17) & 0xff;
  buf[off + 2] = Math.floor(base / 2 ** 9) & 0xff;
  buf[off + 3] = Math.floor(base / 2) & 0xff;
  buf[off + 4] = ((base % 2) << 7) | 0x7e;
  buf[off + 5] = 0;
}

function pesHeader(pts90) {
  const h = Buffer.alloc(14);
  h[2] = 1;
  h[3] = 0xe0;  // видеопоток; длина PES = 0 («не указана» — для видео так можно)
  h[6] = 0x84;  // данные выровнены по началу кадра
  h[7] = 0x80;  // есть только PTS (B-кадров нет, DTS = PTS)
  h[8] = 5;
  writeTimestamp(h, 9, 0x2, pts90);
  return h;
}

class TsMuxer {
  /** @param {'h264'|'hevc'} codec */
  constructor(codec) {
    if (!STREAM_TYPE[codec]) throw new Error(`Неизвестное сжатие: ${codec}`);
    this.codec = codec;
    this.cc = { pat: 0, pmt: 0, video: 0 };
    this.tablesSent = false;
    this.pat = section([0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00,
      0x00, 0x01, 0xe0 | (PID_PMT >> 8), PID_PMT & 0xff]);
    this.pmt = section([0x02, 0xb0, 0x12, 0x00, 0x01, 0xc1, 0x00, 0x00,
      0xe0 | (PID_VIDEO >> 8), PID_VIDEO & 0xff, 0xf0, 0x00,
      STREAM_TYPE[codec], 0xe0 | (PID_VIDEO >> 8), PID_VIDEO & 0xff, 0xf0, 0x00]);
  }

  _next(name) {
    const v = this.cc[name];
    this.cc[name] = (v + 1) & 0x0f;
    return v;
  }

  /**
   * Один кадр. @param pts90 время в единицах 90 кГц (от TS_START), @param key ключевой кадр,
   * @param nals NAL-блоки кадра без стартовых кодов. @return Buffer — пакеты MPEG-TS.
   */
  frame(pts90, key, nals) {
    const out = [];
    if (key || !this.tablesSent) {
      out.push(psiPacket(PID_PAT, this._next('pat'), this.pat));
      out.push(psiPacket(PID_PMT, this._next('pmt'), this.pmt));
      this.tablesSent = true;
    }
    const parts = [pesHeader(pts90), AUD[this.codec]];
    for (const n of nals) parts.push(START_CODE, n);
    const pes = Buffer.concat(parts);

    let pos = 0;
    let first = true;
    while (pos < pes.length) {
      const pkt = Buffer.alloc(188, 0xff);
      pkt[0] = 0x47;
      pkt[1] = (first ? 0x40 : 0x00) | ((PID_VIDEO >> 8) & 0x1f);
      pkt[2] = PID_VIDEO & 0xff;
      // Поле адаптации: в первом пакете кадра — часы (PCR) и признак ключевого кадра,
      // в последнем — заполнитель до 188 байт.
      let afLen = first ? 7 : -1;
      const room = 184 - (afLen >= 0 ? afLen + 1 : 0);
      const left = pes.length - pos;
      if (left < room) {
        const stuff = room - left;
        afLen = afLen >= 0 ? afLen + stuff : stuff - 1;
      }
      pkt[3] = (afLen >= 0 ? 0x30 : 0x10) | this._next('video');
      let off = 4;
      if (afLen >= 0) {
        pkt[4] = afLen;
        if (afLen > 0) {
          pkt[5] = first ? (0x10 | (key ? 0x40 : 0)) : 0x00;
          if (first) writePcr(pkt, 6, Math.max(0, pts90 - PCR_LEAD));
        }
        off = 5 + afLen;
      }
      const n = 188 - off;
      pes.copy(pkt, off, pos, pos + n);
      pos += n;
      first = false;
      out.push(pkt);
    }
    return Buffer.concat(out);
  }
}

module.exports = { TsMuxer, splitAnnexB, NAL, TS_START, crc32 };
