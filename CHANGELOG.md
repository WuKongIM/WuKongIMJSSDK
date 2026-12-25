# Changelog

## Unreleased

## 1.4.0 - 2026-12-25

- Fix `RangeError: Maximum call stack size exceeded` when encoding, unpacking, verifying `msgKey`, or decrypting large WebSocket messages and events (such as inline Base64 audio or large streaming payloads) by replacing `String.fromCharCode.apply` and spread/`.push.apply` byte expansion across `ConnectManager`, `Encoder`, `Decoder`, `SecurityManager`, `Proto`, `ChatManager`, `MessageContent`, and `WKEvent` with stack-safe UTF-8 and binary buffer helpers (`WuKongIM/WuKongIM#1331`).

## 1.4.0-beta.2 - 2026-11-30

- Gracefully fall back to `UnknownContent` (`[未知消息]`) in `decodePayload` and `Reply.decode` when a message payload is not a valid JSON object or its decoder throws, preventing malformed messages from failing conversation list or history sync.

## 1.4.0-beta.1 - 2026-09-15

- Add pull-request and main-branch CI for the SDK build, type checks, lint and unit tests, plus `test:unit` for testing an existing build.

- Add opt-in message editing with automatic visible-channel update sync, version/restore-epoch merging, and latest conversation previews. Includes an authenticated HTTP adapter and a two-client browser example. CMD, SyncOnce, nonpersistent and stream messages remain non-editable.

- Publish prereleases under the npm `next` dist-tag, keeping stable `latest` unchanged. Requires WuKongIM v3.0.0-beta.17 for the complete companion release.
