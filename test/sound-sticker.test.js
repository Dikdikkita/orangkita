import test from 'node:test';
import assert from 'node:assert/strict';
import { proto } from '@whiskeysockets/baileys';
import { patchSoundStickerProtobuf } from '../lib/sound-sticker.js';

test('sound-sticker protobuf patch round-trips wrapper 134 and audio field 26', () => {
  patchSoundStickerProtobuf();
  const message = proto.Message.fromObject({
    audioStickerMessage: {
      message: {
        stickerMessage: {
          mimetype: 'image/webp',
          isAnimated: true,
          width: 512,
          height: 512,
          audioMessage: {
            mimetype: 'audio/ogg; codecs=opus',
            seconds: 4,
          },
        },
      },
    },
  });

  const encoded = proto.Message.encode(message).finish();
  const decoded = proto.Message.decode(encoded);
  const audio = decoded.audioStickerMessage?.message?.stickerMessage?.audioMessage;

  assert.ok(encoded.length > 0);
  assert.equal(audio?.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(Number(audio?.seconds), 4);
});
