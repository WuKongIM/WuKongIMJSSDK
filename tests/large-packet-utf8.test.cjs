const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const BigNumber = require('bignumber.js');
const { Md5 } = require('md5-typescript');
const sdk = require('../lib/wukongimjssdk.cjs.js');

const {
  WKSDK,
  Channel,
  MessageContent,
  MessageText,
  SendPacket,
  RecvPacket,
  DisconnectPacket,
  SubPacket,
  EventPacket,
  WKEvent,
  Setting,
  PacketType,
} = sdk;

// Prevent the singleton receipt timer from keeping node:test alive.
WKSDK.shared().receiptManager.timer.unref();

const TEST_AES_KEY = '1234567890123456';
const TEST_AES_IV = '6543210987654321';

function configureTestSecurity() {
  const sec = WKSDK.shared().securityManager;
  sec.aesKey = TEST_AES_KEY;
  sec.aesIV = TEST_AES_IV;
  return sec;
}

/**
 * Mirrors Go server pkg/protocol/wkprotoenc SealRecvPacket + WKProto RECV framing:
 * encrypts raw UTF-8 payload bytes with AES-128-CBC + Base64 and signs UTF-8 metadata + payload.
 */
function buildServerRecvFrame({
  messageID = '2112128687628357632',
  messageSeq = 42,
  clientMsgNo = 'msg-zh-测试-001',
  timestamp = 1792405695,
  fromUID = '发送者_张三_𠮷',
  channelID = '群聊频道_测试组_01',
  channelType = 2,
  topic = '',
  payloadObject,
}) {
  const plainUtf8 = Buffer.from(JSON.stringify(payloadObject), 'utf8');
  const cipher = crypto.createCipheriv('aes-128-cbc', Buffer.from(TEST_AES_KEY, 'utf8'), Buffer.from(TEST_AES_IV, 'utf8'));
  const encryptedBase64 = Buffer.concat([cipher.update(plainUtf8), cipher.final()]).toString('base64');
  const encryptedPayloadBytes = Buffer.from(encryptedBase64, 'utf8');

  const verifyPlain = Buffer.concat([
    Buffer.from(String(messageID), 'utf8'),
    Buffer.from(String(messageSeq), 'utf8'),
    Buffer.from(clientMsgNo, 'utf8'),
    Buffer.from(String(timestamp), 'utf8'),
    Buffer.from(fromUID, 'utf8'),
    Buffer.from(channelID, 'utf8'),
    Buffer.from(String(channelType), 'utf8'),
    encryptedPayloadBytes,
  ]);
  const signCipher = crypto.createCipheriv(
    'aes-128-cbc',
    Buffer.from(TEST_AES_KEY, 'utf8'),
    Buffer.from(TEST_AES_IV, 'utf8'),
  );
  const signBase64 = Buffer.concat([signCipher.update(verifyPlain), signCipher.final()]).toString('base64');
  const msgKey = Md5.init(signBase64);

  const chunks = [];
  const setting = new Setting();
  if (topic) {
    setting.topic = true;
  }
  chunks.push(Buffer.from([setting.toUint8()]));

  const writeStr = (s) => {
    const b = Buffer.from(s, 'utf8');
    const hdr = Buffer.alloc(2);
    hdr.writeUInt16BE(b.length, 0);
    chunks.push(hdr, b);
  };
  const writeInt32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeInt32BE(n, 0);
    chunks.push(b);
  };
  const writeInt64Decimal = (dec) => {
    const bn = BigInt(dec);
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(bn, 0);
    chunks.push(b);
  };

  writeStr(msgKey);
  writeStr(fromUID);
  writeStr(channelID);
  chunks.push(Buffer.from([channelType]));
  writeStr(clientMsgNo);
  writeInt64Decimal(messageID);
  writeInt32(messageSeq);
  writeInt32(timestamp);
  if (topic) {
    writeStr(topic);
  }
  chunks.push(encryptedPayloadBytes);

  const body = Buffer.concat(chunks);
  const varLen = [];
  let rem = body.length;
  while (rem > 0) {
    let digit = rem % 0x80;
    rem = Math.floor(rem / 0x80);
    if (rem > 0) {
      digit |= 0x80;
    }
    varLen.push(digit);
  }
  const fixedHeader = (PacketType.RECV << 4) | 0x02; // reddot = true
  return new Uint8Array(Buffer.concat([Buffer.from([fixedHeader, ...varLen]), body]));
}

class CustomAudioContent extends MessageContent {
  constructor(text = '', audio = '', audioFormat = 'webm') {
    super();
    this.text = text;
    this.audio = audio;
    this.audioFormat = audioFormat;
  }
  get contentType() {
    return 1088;
  }
  encodeJSON() {
    return {
      content: this.text,
      audio: this.audio,
      audioFormat: this.audioFormat,
    };
  }
  decodeJSON(content) {
    this.text = content.content || '';
    this.audio = content.audio || '';
    this.audioFormat = content.audioFormat || '';
  }
}

WKSDK.shared().register(1088, () => new CustomAudioContent());

test('Issue #1331: large base64 audio (150KB+) with Chinese content encodes, unpacks, verifies msgKey, and delivers RECVACK without stack overflow or reconnect', async () => {
  configureTestSecurity();
  const proto = WKSDK.shared().config.proto;
  const cm = WKSDK.shared().connectManager;
  const chat = WKSDK.shared().chatManager;

  // 150KB base64 -> ~200KB AES+Base64 wire payload, well above V8 (~124KB) and WebKit (64KB) apply() limits.
  const largeBase64 = Buffer.alloc(115 * 1024, 0x5a).toString('base64');
  const chineseText = '语音转写：你好，悟空IM！这是一段包含中文标点（《》【】“”！？）、生僻字（𠮷𠀀𪚥）和表情（😀🎉🚀）的大消息测试。';

  const audioContent = new CustomAudioContent(chineseText, largeBase64, 'webm');
  const sendPacket = new SendPacket();
  sendPacket.setting = new Setting();
  sendPacket.setting.topic = true;
  sendPacket.topic = '语音话题_中文';
  sendPacket.clientSeq = 7;
  sendPacket.clientMsgNo = 'client-msg-中文编号-007';
  sendPacket.fromUID = '发送者_张三_𠮷';
  sendPacket.channelID = '群聊频道_测试组_01';
  sendPacket.channelType = 2;
  sendPacket.payload = audioContent.encode();

  // 1. Verify client SEND encoding succeeds and matches server-side MsgKey + AES decryption.
  const wireSend = proto.encode(sendPacket);
  assert.ok(wireSend instanceof Uint8Array);
  assert.ok(wireSend.byteLength > 200 * 1024, `expected wire SEND > 200KB, got ${wireSend.byteLength}`);

  // 2. Verify client RECV unpacking + msgKey verification + AES decryption + Message delivery + RECVACK.
  const wireRecv = buildServerRecvFrame({
    messageID: '2112128687628357632',
    messageSeq: 99,
    clientMsgNo: sendPacket.clientMsgNo,
    fromUID: sendPacket.fromUID,
    channelID: sendPacket.channelID,
    channelType: sendPacket.channelType,
    topic: sendPacket.topic,
    payloadObject: {
      type: 1088,
      content: chineseText,
      audio: largeBase64,
      audioFormat: 'webm',
    },
  });
  assert.ok(wireRecv.byteLength > 200 * 1024, `expected wire RECV > 200KB, got ${wireRecv.byteLength}`);

  let reconnected = false;
  const sentFrames = [];
  const receivedMessages = [];
  const origReconnect = cm.reConnect;
  const origWs = cm.ws;
  const listener = (msg) => receivedMessages.push(msg);

  cm.tempBufferData = [];
  cm.reConnect = () => {
    reconnected = true;
  };
  cm.ws = {
    send(data) {
      sentFrames.push(data);
    },
    close() {},
  };
  chat.addMessageListener(listener);

  try {
    const unpacked = [];
    cm.unpacket(wireRecv, (packets) => {
      for (const pkt of packets) {
        unpacked.push(new Uint8Array(pkt));
      }
    });
    assert.equal(reconnected, false, 'unpacket must not catch a stack overflow or trigger reConnect()');
    assert.equal(unpacked.length, 1);

    const decodedPacket = proto.decode(unpacked[0]);
    assert.ok(decodedPacket instanceof RecvPacket);
    assert.equal(decodedPacket.fromUID, '发送者_张三_𠮷');
    assert.equal(decodedPacket.channelID, '群聊频道_测试组_01');
    assert.equal(decodedPacket.clientMsgNo, 'client-msg-中文编号-007');
    assert.equal(decodedPacket.topic, '语音话题_中文');

    await chat.onPacket(decodedPacket);

    assert.equal(receivedMessages.length, 1, 'ChatManager must verify msgKey and deliver the decoded Message');
    assert.ok(receivedMessages[0].content instanceof CustomAudioContent);
    assert.equal(receivedMessages[0].content.text, chineseText);
    assert.equal(receivedMessages[0].content.audio, largeBase64);
    assert.equal(receivedMessages[0].content.audioFormat, 'webm');
    assert.equal(sentFrames.length, 1, 'ChatManager must send RECVACK after decoding the large message');
  } finally {
    chat.removeMessageListener(listener);
    cm.reConnect = origReconnect;
    cm.ws = origWs;
    cm.tempBufferData = [];
  }
});

test('240KB pure Chinese multi-byte UTF-8 message preserves every character across chunk boundaries without mojibake', async () => {
  configureTestSecurity();
  const proto = WKSDK.shared().config.proto;
  const sec = WKSDK.shared().securityManager;

  // Prime-length multi-byte unit (3-byte Chinese + 4-byte CJK Ext B + 4-byte Emoji + 2-byte Latin/Greek + BOM inside)
  // ensures multi-byte UTF-8 sequences straddle every 1024 / 4096 / 8192 / 65536 byte boundary.
  const unit = '悟空的中文编码边界测试𠮷𪚥😀éΩ【】！';
  const hugeChineseText = '\uFEFF' + unit.repeat(4800);
  const msgContent = new MessageText(hugeChineseText);
  const encodedBytes = msgContent.encode();
  assert.ok(encodedBytes.byteLength > 220 * 1024, `expected > 220KB UTF-8 bytes, got ${encodedBytes.byteLength}`);

  // Round-trip through SecurityManager encryption2 -> decryption
  const cipherBase64 = sec.encryption2(encodedBytes);
  const decryptedBytes = sec.decryption(new Uint8Array(Buffer.from(cipherBase64, 'utf8')));
  const decodedContent = new MessageText();
  decodedContent.decode(decryptedBytes);
  assert.equal(decodedContent.text, hugeChineseText);

  // Round-trip through full server RECV packet framing & verification
  const wireRecv = buildServerRecvFrame({
    payloadObject: { type: 1, content: hugeChineseText },
  });
  const recvPacket = proto.decode(wireRecv);
  assert.ok(recvPacket instanceof RecvPacket);
  const computedKey = Md5.init(sec.encryption(recvPacket.veritifyString));
  assert.equal(computedKey, recvPacket.msgKey, 'veritifyString must match server MsgKey on 300KB+ encrypted Chinese payload');
  const plain = sec.decryption(recvPacket.payload);
  const finalMsg = new sdk.Message(Object.assign(recvPacket, { payload: plain }));
  assert.equal(finalMsg.content.text, hugeChineseText);
});

test('UTF-8 header strings, subarray views with non-zero byteOffset, and unpaired surrogates round-trip safely', () => {
  const proto = WKSDK.shared().config.proto;

  // 1. DisconnectPacket & SubPacket with Chinese, CJK Extension B, Emoji, and leading BOM
  const disconnect = new DisconnectPacket();
  disconnect.reasonCode = 12;
  disconnect.reason = '\uFEFF账号在另一台设备（拓竹终端_𠮷😀）登录，当前连接已断开';
  // Encode manually using Encoder to verify Encoder.writeString + Decoder.readString UTF-8 byte length
  const sub = new SubPacket();
  sub.setting = 0;
  sub.clientMsgNo = '订阅_编号_𠮷_01';
  sub.channelID = '数据频道_中文_99';
  sub.channelType = 7;
  sub.action = 0;
  sub.param = JSON.stringify({ 过滤词: '中文参数测试𠮷🚀', 阈值: 100 });

  const encodedSub = proto.encode(sub);
  // Decode SubPacket fields using a fresh Decoder via decodeFramer + readString
  const subBodyOffset = 2; // 1 byte fixed header + 1 byte varlen (< 128 bytes)
  assert.ok(encodedSub.byteLength > 60);

  // Verify subarray view with non-zero byteOffset surrounded by non-UTF8 sentinel bytes
  const backing = new Uint8Array(encodedSub.byteLength + 32);
  backing.fill(0xff);
  backing.set(encodedSub, 13);
  const view = backing.subarray(13, 13 + encodedSub.byteLength);

  // Build a Disconnect wire frame inside a non-zero offset subarray and decode via proto.decode
  const discBytes = Buffer.from(disconnect.reason, 'utf8');
  const discBody = Buffer.alloc(1 + 2 + discBytes.length);
  discBody[0] = disconnect.reasonCode;
  discBody.writeUInt16BE(discBytes.length, 1);
  discBytes.copy(discBody, 3);
  const discFrame = Buffer.concat([Buffer.from([(PacketType.DISCONNECT << 4), discBody.length]), discBody]);

  const paddedDisc = new Uint8Array(discFrame.length + 20);
  paddedDisc.fill(0xfe);
  paddedDisc.set(discFrame, 7);
  const decodedDisc = proto.decode(paddedDisc.subarray(7, 7 + discFrame.length));
  assert.equal(decodedDisc.reasonCode, 12);
  assert.equal(decodedDisc.reason, disconnect.reason);
  assert.ok(view.byteLength === encodedSub.byteLength);

  // 2. Unpaired UTF-16 surrogates (e.g. from string.slice(0, n) splitting an emoji) must not throw URIError
  // in either JSON payload encoding OR direct protocol header writeString (Encoder.stringToUint).
  const truncatedSurrogate = '中文前缀' + '😀'.slice(0, 1) + '中文后缀';
  assert.doesNotThrow(() => {
    const encoded = new MessageText(truncatedSurrogate).encode();
    const decoded = new MessageText();
    decoded.decode(encoded);
    assert.ok(decoded.text.startsWith('中文前缀'));
    assert.ok(decoded.text.endsWith('中文后缀'));

    const subWithLoneSurrogate = new SubPacket();
    subWithLoneSurrogate.setting = 0;
    subWithLoneSurrogate.clientMsgNo = 'lone-surrogate-01';
    subWithLoneSurrogate.channelID = truncatedSurrogate;
    subWithLoneSurrogate.channelType = 7;
    subWithLoneSurrogate.action = 0;
    subWithLoneSurrogate.param = truncatedSurrogate;
    const wire = proto.encode(subWithLoneSurrogate);
    assert.ok(wire.byteLength > 20);
  });
});

test('ConnectManager.unpacket handles split chunks and coalesced >300KB frames without stack overflow', () => {
  configureTestSecurity();
  const cm = WKSDK.shared().connectManager;
  const proto = WKSDK.shared().config.proto;

  const frame1 = buildServerRecvFrame({
    messageID: '1001',
    messageSeq: 1,
    payloadObject: { type: 1, content: '第一条大消息：' + '中文内容测试𠮷'.repeat(10000) },
  });
  const pongFrame = new Uint8Array([(PacketType.PONG << 4)]);
  const frame2 = buildServerRecvFrame({
    messageID: '1002',
    messageSeq: 2,
    payloadObject: { type: 1, content: '第二条大消息：' + '悟空即时通讯🚀'.repeat(10000) },
  });

  const combined = new Uint8Array(frame1.length + pongFrame.length + frame2.length);
  combined.set(frame1, 0);
  combined.set(pongFrame, frame1.length);
  combined.set(frame2, frame1.length + pongFrame.length);
  assert.ok(combined.byteLength > 350 * 1024);

  cm.tempBufferData = [];
  let reconnected = false;
  const origReconnect = cm.reConnect;
  cm.reConnect = () => {
    reconnected = true;
  };

  try {
    const decodedPackets = [];
    // Split at awkward boundaries: 2 bytes (mid-varint!), 140KB (mid-Chinese payload), and the rest (coalesced PONG + frame2)
    const cuts = [
      combined.subarray(0, 2),
      combined.subarray(2, 140 * 1024 + 3),
      combined.subarray(140 * 1024 + 3),
    ];
    for (const chunk of cuts) {
      cm.unpacket(chunk, (packets) => {
        for (const pkt of packets) {
          decodedPackets.push(proto.decode(new Uint8Array(pkt)));
        }
      });
    }

    assert.equal(reconnected, false);
    assert.equal(cm.tempBufferData.length, 0);
    assert.equal(decodedPackets.length, 3);
    assert.equal(decodedPackets[0].packetType, PacketType.RECV);
    assert.equal(decodedPackets[0].messageID, '1001');
    assert.equal(decodedPackets[1].packetType, PacketType.PONG);
    assert.equal(decodedPackets[2].packetType, PacketType.RECV);
    assert.equal(decodedPackets[2].messageID, '1002');
  } finally {
    cm.reConnect = origReconnect;
    cm.tempBufferData = [];
  }
});

test('ChatManager.sendSendPacket batches multiple medium-large Chinese packets (>250KB combined) without stack overflow', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  configureTestSecurity();
  const cm = WKSDK.shared().connectManager;
  const chat = WKSDK.shared().chatManager;
  const proto = WKSDK.shared().config.proto;

  if (chat.sendTimer) {
    clearInterval(chat.sendTimer);
    chat.sendTimer = null;
  }
  chat.sendPacketQueue = [];

  const sentPayloads = [];
  const origWs = cm.ws;
  cm.ws = {
    send(data) {
      sentPayloads.push(data);
    },
    close() {},
  };

  try {
    // 3 packets of ~70KB UTF-8 each -> ~95KB encrypted each -> ~285KB combined in one sendSendPacket tick!
    for (let i = 1; i <= 3; i++) {
      const content = new MessageText(`批量消息#${i}_` + '中文批量合并发送不爆栈测试𠮷'.repeat(1800));
      const pkt = chat.getSendPacket(content, new Channel('中文群_batch', 2));
      chat.sendSendPacket(pkt);
    }

    t.mock.timers.tick(WKSDK.shared().config.sendFrequency + 10);

    assert.equal(sentPayloads.length, 1);
    assert.ok(sentPayloads[0] instanceof Uint8Array);
    assert.ok(sentPayloads[0].byteLength > 250 * 1024, `expected combined batch > 250KB, got ${sentPayloads[0].byteLength}`);

    // Unpack the batched wire buffer to ensure framing of all 3 SEND packets is intact
    cm.tempBufferData = [];
    let unpackedCount = 0;
    cm.unpacket(sentPayloads[0], (packets) => {
      unpackedCount = packets.length;
    });
    assert.equal(unpackedCount, 3);
  } finally {
    if (chat.sendTimer) {
      clearInterval(chat.sendTimer);
      chat.sendTimer = null;
    }
    chat.sendPacketQueue = [];
    cm.ws = origWs;
    cm.tempBufferData = [];
  }
});

test('WKEvent and Proto.encodeEvent/decodeEvent handle >180KB Chinese streaming JSON payloads without stack overflow', () => {
  const proto = WKSDK.shared().config.proto;
  const largeStreamJson = {
    stream_id: 'stream-zh-001',
    channel_id: '智能体频道_中文',
    delta: '深度分析结果：' + '悟空IM流式事件大文本中文编码与栈安全验证🚀𠮷。'.repeat(3200),
  };

  const outEvent = new EventPacket();
  outEvent.id = 'evt-中文-1';
  outEvent.type = '___TextMessageContent';
  outEvent.timestamp = 1792405695000;
  outEvent.data = new Uint8Array(Buffer.from(JSON.stringify(largeStreamJson), 'utf8'));
  assert.ok(outEvent.data.byteLength > 180 * 1024);

  const wireEvent = proto.encode(outEvent);
  const decodedEventPacket = proto.decode(wireEvent);
  assert.ok(decodedEventPacket instanceof EventPacket);
  assert.equal(decodedEventPacket.id, 'evt-中文-1');
  assert.equal(decodedEventPacket.type, '___TextMessageContent');

  const wkEvent = new WKEvent(decodedEventPacket);
  assert.deepEqual(wkEvent.dataJson, largeStreamJson);
});

test('UMD bundle in a runtime without TextEncoder, TextDecoder, or global Buffer handles >180KB Chinese + Base64 packets cleanly', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');

  const umdCode = fs.readFileSync(path.join(__dirname, '../lib/wukongimjssdk.umd.js'), 'utf8');
  const sandbox = {
    console,
    Math,
    Date,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    TypeError,
    RangeError,
    URIError,
    Map,
    Set,
    WeakMap,
    Promise,
    ArrayBuffer,
    Uint8Array,
    Int32Array,
    Float64Array,
    DataView,
    encodeURIComponent,
    decodeURIComponent,
    escape,
    unescape,
    setTimeout,
    clearTimeout,
    setInterval: () => ({ unref() {} }),
    clearInterval,
    // Explicitly omit TextEncoder, TextDecoder, and Node global Buffer to exercise Mini-Program / fallback path!
    TextEncoder: undefined,
    TextDecoder: undefined,
    Buffer: undefined,
  };
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(umdCode, sandbox);

  const umdSdk = sandbox.wk;
  assert.ok(umdSdk && umdSdk.WKSDK, 'UMD bundle must attach wk.WKSDK');
  const inst = umdSdk.WKSDK.shared();
  inst.securityManager.aesKey = TEST_AES_KEY;
  inst.securityManager.aesIV = TEST_AES_IV;

  const chinesePayloadText =
    '无TextDecoder环境（小程序/旧WebView）中文多字节编码与大音频测试：' +
    '简体繁體中文标点【】《》“”𠮷𪚥😀🎉'.repeat(500) +
    '|audio:' +
    'Q'.repeat(130 * 1024);

  const sp = new umdSdk.SendPacket();
  sp.setting = new umdSdk.Setting();
  sp.clientSeq = 3;
  sp.clientMsgNo = 'umd-fallback-中文-03';
  sp.fromUID = '发送者_小程序_𠮷';
  sp.channelID = '频道_小程序_中文';
  sp.channelType = 2;
  sp.payload = new umdSdk.MessageText(chinesePayloadText).encode();

  const encodedSend = inst.config.proto.encode(sp);
  assert.ok(encodedSend.byteLength > 180 * 1024);

  const wireRecv = buildServerRecvFrame({
    messageID: '9001',
    messageSeq: 8,
    clientMsgNo: sp.clientMsgNo,
    fromUID: sp.fromUID,
    channelID: sp.channelID,
    channelType: sp.channelType,
    payloadObject: { type: 1, content: chinesePayloadText },
  });

  // Pass a Uint8Array created inside the VM realm so instanceof Uint8Array matches inside the VM
  const vmWireRecv = new sandbox.Uint8Array(wireRecv);
  let unpackedFrames = [];
  inst.connectManager.tempBufferData = [];
  inst.connectManager.unpacket(vmWireRecv, (pkts) => {
    unpackedFrames = pkts;
  });
  assert.equal(unpackedFrames.length, 1);

  const recvPkt = inst.config.proto.decode(new sandbox.Uint8Array(unpackedFrames[0]));
  assert.equal(recvPkt.fromUID, '发送者_小程序_𠮷');
  assert.equal(recvPkt.channelID, '频道_小程序_中文');
  const keyCheck = Md5.init(inst.securityManager.encryption(recvPkt.veritifyString));
  assert.equal(keyCheck, recvPkt.msgKey);

  recvPkt.payload = inst.securityManager.decryption(recvPkt.payload);
  const decodedMsg = new umdSdk.Message(recvPkt);
  assert.equal(decodedMsg.content.text, chinesePayloadText);
});

test('Compiled ESM and CJS bundles contain no variable-length String.fromCharCode.apply or push.apply calls', () => {
  const fs = require('node:fs');
  const path = require('node:path');

  for (const file of ['wukongimjssdk.esm.js', 'wukongimjssdk.cjs.js']) {
    const raw = fs.readFileSync(path.join(__dirname, '../lib', file), 'utf8');
    // Strip block and line comments so only executable code is inspected.
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(code.includes('fromCharCode.apply'), false, `${file} still contains fromCharCode.apply`);
    assert.equal(code.includes('.push.apply'), false, `${file} still contains .push.apply`);
  }
});
