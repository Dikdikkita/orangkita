import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

// ENV dibaca saat modul di-import, jadi file ini terpisah (tiap file tes berjalan di proses sendiri).
process.env.ALLOWED_CHATS = '628123456789@s.whatsapp.net,120363000000000000@g.us';
process.env.ALLOW_GROUPS = 'true';

const { handleMessage } = await import('../lib/handler.js');

const realLog = console.log;

function makeSock() {
  const sent = [];
  return { sent, sendMessage: async (jid, content) => sent.push({ jid, content }) };
}

let seq = 0;
const msg = (remoteJid, body, key = {}) => ({
  key: { remoteJid, id: `id-${++seq}`, fromMe: false, participant: `6280000${seq}@s.whatsapp.net`, ...key },
  message: { conversation: body },
});

describe('ALLOWED_CHATS', () => {
  beforeEach(() => { console.log = () => {}; });
  afterEach(() => { console.log = realLog; });

  it('mengizinkan JID yang terdaftar', async () => {
    const sock = makeSock();
    await handleMessage(sock, msg('628123456789@s.whatsapp.net', '.menu', { participant: undefined }));
    await handleMessage(sock, msg('120363000000000000@g.us', '.menu'));
    assert.equal(sock.sent.length, 2);
  });

  it('mengizinkan chat berformat @lid jika nomor aslinya (remoteJidAlt) terdaftar', async () => {
    const sock = makeSock();
    await handleMessage(
      sock,
      msg('99999999999@lid', '.menu', { participant: undefined, remoteJidAlt: '628123456789@s.whatsapp.net' }),
    );
    assert.equal(sock.sent.length, 1);
    assert.equal(sock.sent[0].jid, '99999999999@lid', 'balasan tetap ke JID asli chat');
  });

  it('mengabaikan chat yang tidak terdaftar, termasuk @lid dengan alt asing', async () => {
    const sock = makeSock();
    await handleMessage(sock, msg('628999999999@s.whatsapp.net', '.menu', { participant: undefined }));
    await handleMessage(sock, msg('120363111111111111@g.us', '.menu'));
    await handleMessage(
      sock,
      msg('88888888888@lid', '.menu', { participant: undefined, remoteJidAlt: '628000000000@s.whatsapp.net' }),
    );
    assert.equal(sock.sent.length, 0);
  });
});