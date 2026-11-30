const test = require('node:test');
const assert = require('node:assert/strict');
const sdk = require('../lib/wukongimjssdk.cjs.js');
const {
  Channel,
  MessageContent,
  MessageContentType,
  MessageText,
  UnknownContent,
  decodePayload,
  messageFromHTTP,
  conversationFromHTTP,
} = sdk;

// Prevent the singleton receipt timer from keeping the node:test runner alive.
sdk.WKSDK.shared().receiptManager.timer.unref();

test('decodePayload falls back to UnknownContent ([未知消息]) for non-JSON or primitive payloads', () => {
  const invalidPayloads = [
    'test2',
    'hello from system',
    '{truncated',
    '123',
    '"plain-json-string"',
    'null',
    '[1,2,3]',
  ];

  for (const raw of invalidPayloads) {
    const content = decodePayload(Buffer.from(raw, 'utf8'));
    assert.ok(content instanceof UnknownContent, `expected UnknownContent for ${raw}`);
    assert.equal(content.contentType, MessageContentType.unknown);
    assert.equal(content.conversationDigest, '[未知消息]');
  }
});

test('decodePayload falls back to UnknownContent when a registered decoder throws', () => {
  class BrokenContent extends MessageContent {
    get contentType() { return 99991; }
    decodeJSON() { throw new Error('broken custom decoder'); }
  }
  sdk.WKSDK.shared().register(99991, () => new BrokenContent());

  const content = decodePayload(Buffer.from(JSON.stringify({ type: 99991, content: 'x' }), 'utf8'));
  assert.ok(content instanceof UnknownContent);
  assert.equal(content.contentType, MessageContentType.unknown);
  assert.equal(content.conversationDigest, '[未知消息]');
});

test('decodePayload preserves valid JSON messages', () => {
  const content = decodePayload(Buffer.from(JSON.stringify({ type: 1, content: '你好' }), 'utf8'));
  assert.ok(content instanceof MessageText);
  assert.equal(content.text, '你好');
  assert.equal(content.conversationDigest, '你好');
});

test('conversationFromHTTP and messageFromHTTP gracefully decode non-JSON payloads as [未知消息]', () => {
  const convRow = {
    channel_id: 'ch47048',
    channel_type: 2,
    unread: 2,
    timestamp: 1792405695,
    last_msg_seq: 2,
    last_client_msg_no: 'm47048c',
    recents: [
      {
        header: { no_persist: 0, red_dot: 0, sync_once: 0 },
        setting: 0,
        message_id: 2112128687628357632,
        message_idstr: '2112128687628357632',
        client_msg_no: 'm47048c',
        message_seq: 2,
        from_uid: 'random999',
        channel_id: 'ch47048',
        channel_type: 2,
        timestamp: 1792405695,
        payload: 'dGVzdDI=', // "test2"
      },
      {
        header: { no_persist: 0, red_dot: 0, sync_once: 0 },
        setting: 0,
        message_id: 2112127357715222528,
        message_idstr: '2112127357715222528',
        client_msg_no: 'm47048a',
        message_seq: 1,
        from_uid: '',
        channel_id: 'ch47048',
        channel_type: 2,
        timestamp: 1792405378,
        payload: 'aGVsbG8gZnJvbSBzeXN0ZW0=', // "hello from system"
      },
    ],
  };

  const conv = conversationFromHTTP(convRow);
  assert.equal(conv.channel.channelID, 'ch47048');
  assert.ok(conv.lastMessage);
  assert.ok(conv.lastMessage.content instanceof UnknownContent);
  assert.equal(conv.lastMessage.content.conversationDigest, '[未知消息]');

  const msg1 = messageFromHTTP(convRow.recents[1], new Channel('ch47048', 2));
  assert.ok(msg1.content instanceof UnknownContent);
  assert.equal(msg1.content.conversationDigest, '[未知消息]');
});
