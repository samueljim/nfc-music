'use strict';
// Reads NTAG213/215/216 (MIFARE Ultralight) cards on an ACR122U and passes the
// text/URI stored on the card to process_sonos_command.
//
// Cards have no password, so no PWD_AUTH is sent (a failed PWD_AUTH halts the
// card and makes the following read come back empty).

const { NFC } = require('nfc-pcsc');
const process_sonos_command = require('./process_sonos_command');

const FIRST_USER_PAGE = 4;
const READ_ATTEMPTS = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// NDEF URI record prefixes (NFC Forum URI RTD)
const URI_PREFIXES = [
  '', 'http://www.', 'https://www.', 'http://', 'https://', 'tel:', 'mailto:',
  'ftp://anonymous:anonymous@', 'ftp://ftp.', 'ftps://', 'sftp://', 'smb://',
  'nfs://', 'ftp://', 'dav://', 'news:', 'telnet://', 'imap:', 'rtsp://', 'urn:',
  'pop:', 'sip:', 'sips:', 'tftp:', 'btspp://', 'btl2cap://', 'btgoep://',
  'tcpobex://', 'irdaobex://', 'file://', 'urn:epc:id:', 'urn:epc:tag:',
  'urn:epc:pat:', 'urn:epc:raw:', 'urn:epc:', 'urn:nfc:',
];

// Find the NDEF message TLV (type 0x03). Returns { start, length } or null.
function findNdefTlv(data) {
  let i = 0;
  while (i < data.length) {
    const type = data[i];
    if (type === 0x00) { i++; continue; } // NULL TLV
    if (type === 0xfe) return null; // terminator
    if (i + 1 >= data.length) return null;
    let length = data[i + 1];
    let header = 2;
    if (length === 0xff) {
      if (i + 3 >= data.length) return null;
      length = data.readUInt16BE(i + 2);
      header = 4;
    }
    if (type === 0x03) return { start: i + header, length };
    i += header + length; // skip lock/memory control or proprietary TLVs
  }
  return null;
}

// Parse NDEF records and return the first text or URI found
function parseNdefMessage(msg) {
  let i = 0;
  while (i < msg.length) {
    const flags = msg[i++];
    const tnf = flags & 0x07;
    const shortRecord = flags & 0x10;
    const hasId = flags & 0x08;
    const typeLength = msg[i++];
    let payloadLength;
    if (shortRecord) {
      payloadLength = msg[i++];
    } else {
      payloadLength = msg.readUInt32BE(i);
      i += 4;
    }
    const idLength = hasId ? msg[i++] : 0;
    const type = msg.slice(i, i + typeLength).toString('ascii');
    i += typeLength + idLength;
    const payload = msg.slice(i, i + payloadLength);
    i += payloadLength;

    if (tnf === 0x01 && type === 'T' && payload.length) {
      const status = payload[0];
      const langLength = status & 0x3f;
      const encoding = status & 0x80 ? 'utf16le' : 'utf8';
      return payload.slice(1 + langLength).toString(encoding);
    }
    if (tnf === 0x01 && type === 'U' && payload.length) {
      return (URI_PREFIXES[payload[0]] || '') + payload.slice(1).toString('utf8');
    }
    if (flags & 0x40) break; // ME (message end)
  }
  return null;
}

// The old parser: strip everything up to the "en" language code. Kept as a
// fallback for any cards that don't have a proper NDEF structure.
function legacyParse(data) {
  const t = data.toString('ascii').trim();
  const [, ...message] = t.split('en');
  return message.join('en');
}

// Cleanup that the original code applied (cards were written this way)
const clean = (text) =>
  text
    .split('~')[0]
    .replace(/[^\x20-\x7E]/g, '') // drop control / non-ascii bytes
    .replaceAll('=', '')
    .replaceAll(' ', '')
    .replaceAll(';', ':');

// FAST_READ pages 4..40 in one command (148 bytes, enough for NTAG213 and any
// album/track id). Same command bytes as the original code, which are known to
// work on this ACR122U.
async function fastRead(reader) {
  const cmd = Buffer.from([0xff, 0x00, 0x00, 0x00, 0x07, 0xd4, 0x42, 0x3a, FIRST_USER_PAGE, 40]);
  const length = 3 + (40 - FIRST_USER_PAGE + 1) * 4 + 2;
  const response = await reader.transmit(cmd, length);
  if (response.length < length) throw new Error(`FAST_READ returned ${response.length} bytes`);
  return response.slice(3, -2);
}

const parseCard = (data) => {
  const tlv = findNdefTlv(data);
  let text = null;
  if (tlv) {
    try {
      text = parseNdefMessage(data.slice(tlv.start, tlv.start + tlv.length));
    } catch (err) {
      // fall through to the legacy parser
    }
  }
  if (!text) text = legacyParse(data);
  return text ? clean(text) : '';
};

const cardGone = (err) => /no card|connection|removed/i.test(err.message || '');

async function readCardText(reader) {
  let lastError;
  for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt++) {
    for (const read of [() => fastRead(reader), () => reader.read(FIRST_USER_PAGE, 144, 4, 16)]) {
      try {
        const data = await read();
        const text = parseCard(data);
        if (text) return text;
        lastError = new Error(`no text on card (raw: ${data.toString('hex').slice(0, 80)}...)`);
      } catch (err) {
        if (cardGone(err)) throw new Error('card was removed before it could be read, hold it a moment longer');
        lastError = err;
      }
    }
    await sleep(50);
  }
  throw lastError || new Error('could not read card');
}

// The ACR122U beeps as soon as it detects a card, which makes people lift the
// card before it has been read. The setting resets whenever the reader loses
// power (e.g. the Pi reboots), so we switch it off on the first card we see
// (before reading) and then beep ourselves after every successful read.
let detectBeepDisabled = false;

async function disableDetectBeep(reader) {
  if (detectBeepDisabled) return;
  try {
    await reader.transmit(Buffer.from([0xff, 0x00, 0x52, 0x00, 0x00]), 2);
    detectBeepDisabled = true;
  } catch (err) {
    // try again on the next card
  }
}

async function beepAfterRead(reader) {
  try {
    // LED/buzzer control: one 100ms beep, green LED blink
    await reader.transmit(Buffer.from([0xff, 0x00, 0x40, 0x2e, 0x04, 0x01, 0x00, 0x01, 0x01]), 2);
  } catch (err) {
    // not fatal, the card was already read
  }
}

const nfc = new NFC();

nfc.on('reader', (reader) => {
  const name = reader.reader.name;
  console.info(`${name}: reader attached`);
  detectBeepDisabled = false;

  // we read the card ourselves; skipping nfc-pcsc's UID lookup means the read
  // starts as soon as the card is detected, so quick taps still get read
  reader.autoProcessing = false;

  reader.on('card', async (card) => {
    await disableDetectBeep(reader);
    try {
      const text = await readCardText(reader);
      console.info(`card read: ${text}`);
      await beepAfterRead(reader);
      process_sonos_command(text);
    } catch (err) {
      console.error(`card read failed: ${err.message}`);
    }
  });

  reader.on('error', (err) => console.error(`${name}: reader error: ${err.message}`));
  reader.on('end', () => console.info(`${name}: reader removed`));
});

nfc.on('error', (err) => console.error(`NFC error: ${err.message}`));
