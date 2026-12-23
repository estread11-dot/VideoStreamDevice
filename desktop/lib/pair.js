'use strict';
// Подключение по QR-коду. Окно показывает код с адресами компьютера и одноразовым ключом. Телефон считывает его камерой и
// отправляет на эти адреса пакет UDP «VSDQR1 ключ порт». По адресу отправителя компьютер подключается к телефону и предъявляет
// тот же ключ: человек навёл камеру на код сам, поэтому разрешения телефон уже не спрашивает.

const { randomBytes } = require('node:crypto');

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 знака; без похожих друг на друга I, O, 0, 1
const KEY_LENGTH = 12;
const MAX_ADDRESSES = 4;

const newKey = () => [...randomBytes(KEY_LENGTH)].map((b) => LETTERS[b & 31]).join('');

/**
 * В код помещаются четыре адреса, а сетевых адаптеров бывает больше: виртуальные машины, WSL, VPN. Настоящие сети — первыми.
 * @param list [{ name, address }], name — название адаптера в Windows
 */
function pickAddresses(list) {
  const rank = ({ name, address }) => (/vEthernet|virtual|vmware|hyper-v|wsl|docker|vpn|tailscale|zerotier|hamachi|radmin/i.test(name) ? 10 : 0)
    + (address.startsWith('192.168.') ? 0 : address.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(address) ? 2 : 3);
  const real = list.filter((i) => !i.address.startsWith('169.254.')).sort((a, b) => rank(a) - rank(b));
  return [...new Set(real.map((i) => i.address))].slice(0, MAX_ADDRESSES);
}

/** Текст QR-кода; только знаки, для которых код получается мелким: цифры, заглавные буквы и «:./». '' — показывать нечего. */
function codeText(key, port, addresses) {
  const list = pickAddresses(addresses);
  return port && list.length ? `VSD1:${key}:${port}:${list.join('/')}` : '';
}

/** Пакет с телефона. @return { key, port } или null */
function parsePacket(msg) {
  const m = msg.length < 60 && /^VSDQR1 ([A-Z2-9]{12}) (\d{1,5})$/.exec(msg.toString('latin1'));
  const port = m ? Number(m[2]) : 0;
  return port > 0 && port < 65536 ? { key: m[1], port } : null;
}

module.exports = { newKey, codeText, parsePacket, pickAddresses };
