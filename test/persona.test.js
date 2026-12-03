import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { AI_NAME, SYSTEM_PROMPT, formatReply, stripThinking } from '../lib/persona.js';

describe('persona', () => {
  it('memakai nama Ambatron dan tidak menyisakan nama lama', () => {
    assert.equal(AI_NAME, 'Ambatron');
    assert.match(SYSTEM_PROMPT, /Ambatron/);
    assert.doesNotMatch(SYSTEM_PROMPT, /\bAmba\b|Andaru|Xie Liet/);
  });
});

describe('pengetahuan tentang pemilik', () => {
  it('mengenal Dika Haryanda Pratama sebagai pemilik bot', () => {
    assert.match(SYSTEM_PROMPT, /Dika Haryanda Pratama/);
    assert.match(SYSTEM_PROMPT, /pemilik sekaligus pembuat/);
  });

  it('memerintahkan bantahan tegas terhadap fitnah dan melarang mengarang fakta', () => {
    assert.match(SYSTEM_PROMPT, /bantah dengan TEGAS dan KERAS/);
    assert.match(SYSTEM_PROMPT, /jangan mengarang/i);
  });

  it('tidak lagi menyebut perintah lama .tiktok', () => {
    assert.doesNotMatch(SYSTEM_PROMPT, /`\.tiktok`/);
    assert.match(SYSTEM_PROMPT, /`\.vid`/);
  });
});

describe('stripThinking', () => {
  it('membuang blok lengkap, banyak blok, dan penutup/pembuka yatim', () => {
    assert.equal(stripThinking('<think>x</think> jawaban'), 'jawaban');
    assert.equal(stripThinking('a <think>1</think> b <think>2</think> c'), 'a  b  c');
    assert.equal(stripThinking('pikir</think>hasil'), 'hasil');
    assert.equal(stripThinking('hasil<think>terpotong'), 'hasil');
    assert.equal(stripThinking('<think>hanya pikiran'), '');
  });

  it('aman untuk null/undefined', () => {
    assert.equal(stripThinking(null), '');
    assert.equal(stripThinking(undefined), '');
  });
});

describe('formatReply', () => {
  it('menambah awalan nama dan mengubah Markdown ke gaya WhatsApp', () => {
    assert.equal(formatReply('Halo **dunia**'), '*Ambatron*: Halo *dunia*');
    assert.equal(formatReply('# Judul\nisi'), '*Ambatron*: *Judul*\nisi');
  });

  it('membuang awalan nama ganda dalam berbagai bentuk', () => {
    assert.equal(formatReply('Ambatron: ya'), '*Ambatron*: ya');
    assert.equal(formatReply('**Ambatron**: ya'), '*Ambatron*: ya');
    assert.equal(formatReply('*Ambatron*: ya'), '*Ambatron*: ya');
  });

  it('membuang blok <think> sebelum memformat', () => {
    assert.equal(formatReply('<think>rahasia</think>**Ambatron**: oke'), '*Ambatron*: oke');
  });
});