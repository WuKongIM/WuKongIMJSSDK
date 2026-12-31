# Channel History Sync (`ChatManager.syncMessages`) & `PullMode` Pagination

`wukongimjssdk` does not maintain a built-in persistent browser database. Channel history pagination runs through `WKSDK.shared().chatManager.syncMessages(channel, opts)`, which delegates to your application-supplied `syncMessagesCallback` (backed by your trusted backend calling WuKongIM `POST /channel/messagesync`).

## Exact TypeScript Signatures (`1.3.5` & `1.4.0`)

```ts
// src/chat_manager.ts
class ChatManager {
  async syncMessages(channel: Channel, opts: SyncOptions): Promise<Message[]>;
}

// src/model.ts
export enum PullMode {
  Down = 0, // Pull older messages at or before startMessageSeq
  Up = 1,   // Pull newer messages at or after startMessageSeq
}

export class SyncOptions {
  /** Optional cancellation signal for providers supporting AbortSignal (1.4.0+). */
  signal?: AbortSignal;
  /** Inclusive starting sequence boundary. 0 with endMessageSeq=0 selects the newest page. */
  startMessageSeq: number = 0;
  /** Exclusive ending sequence boundary. 0 means unbounded. */
  endMessageSeq: number = 0;
  /** Maximum messages requested per page. */
  limit: number = 30;
  /** Pull direction: PullMode.Down (0) for older history, PullMode.Up (1) for newer catch-up. */
  pullMode: PullMode = PullMode.Down;
}

// src/provider.ts
export type SyncMessageCallback = (
  channel: Channel,
  opts: SyncOptions,
) => Promise<Message[] | ContentResponse<Message[]>>;
```

### Result Fields on Each `Message`

`ChatManager.syncMessages` resolves to `Message[]` (unwrapping `.data` if your callback returns `ContentResponse<Message[]>`). Each `Message` instance exposes:

| Field | Type | Description |
| --- | --- | --- |
| `messageID` | `string` | 63-bit Snowflake message ID (**always populate from backend `message_idstr`** to avoid IEEE-754 precision loss) |
| `messageSeq` | `number` | Monotonic per-channel sequence number used for pagination bounds |
| `clientMsgNo` | `string` | Client-assigned idempotency key |
| `clientSeq` | `number` | Local client sequence (for outgoing correlation) |
| `fromUID` | `string` | Sender UID (`message.send` getter returns `fromUID === config.uid`) |
| `channel` | `Channel` | `Channel(channelID, channelType)` |
| `timestamp` | `number` | Unix timestamp (seconds) |
| `content` | `MessageContent` | Decoded payload (`contentType` getter reads `content.contentType`) |
| `header` | `MessageHeader` | `{ reddot, noPersist, syncOnce, dup }` |
| `setting` | `Setting` | Bitmask flags (including stream/receipt settings) |
| `status` | `MessageStatus` | `Wait (0)`, `Normal (1)`, `Fail (2)` |
| `isDeleted` | `boolean` | Local/soft-delete marker |
| `reactions` | `Reaction[]` | Message reactions |
| `remoteExtra` | `MessageExtra` | Read/revoke/edit metadata (`readed`, `revoke`, `contentEdit`, `extraVersion`) |
| `streamText` | `string \| undefined` | Concatenated stream text when applicable |
| `contentVersion` / `contentEpoch` / `contentStale` | `string` / `string?` / `boolean` | Message editing metadata (`1.4.0+`) |

## `PullMode.Down` vs `PullMode.Up` Boundary Semantics & Ordering

WuKongIM's `/channel/messagesync` endpoint always returns messages in **ascending `messageSeq` order** (oldest at index `0`, newest at index `messages.length - 1`), regardless of `pullMode`:

| Scenario | `pullMode` | `startMessageSeq` (inclusive) | `endMessageSeq` (exclusive, `0` = none) | Matching Range | Result Order | Next Page Cursor |
| --- | --- | --- | --- | --- | --- | --- |
| **Initial newest page** | `PullMode.Down` (`0`) | `0` | `0` | Latest `limit` visible messages | Ascending (`oldest → newest`) | Older page: `startMessageSeq = messages[0].messageSeq - 1` |
| **Load older history (scroll up)** | `PullMode.Down` (`0`) | `> 0` (e.g. `oldestSeq - 1`) | `0` or lower exclusive floor | `endMessageSeq < seq <= startMessageSeq` | Ascending (`oldest → newest`) | If `messages[0].messageSeq > 1`, next `startMessageSeq = messages[0].messageSeq - 1`; **stop when `messages[0].messageSeq <= 1` or `messages.length === 0`** (do not pass `0` or you will re-fetch the newest page) |
| **Catch up newer messages** | `PullMode.Up` (`1`) | `> 0` (e.g. `newestSeq + 1`) | `0` or upper exclusive cap | `startMessageSeq <= seq < endMessageSeq` | Ascending (`oldest → newest`) | Next `startMessageSeq = messages[messages.length - 1].messageSeq + 1`; stop when `messages.length < limit` |

## Page Continuation & Error Handling

- **Page continuation**: `ChatManager.syncMessages` returns `Message[]` directly (not the backend's `more` boolean). Determine continuation by checking `messages.length === opts.limit` AND `messages[0].messageSeq > 1` (for `PullMode.Down`), or track the backend `more` flag alongside your callback state if you need exact lookahead across deleted/hidden records.
- **Error handling**:
  - If `WKSDK.shared().config.provider.syncMessagesCallback` is unset, `syncMessages` rejects immediately with `Error('没有设置WKSDK.shared().config.provider.syncMessagesCallback')`.
  - Any HTTP/network error thrown by your callback rejects the returned `Promise<Message[]>`; handle retries or UI error banners in `try / catch`.
  - In `1.4.0` when `enableMessageEditing()` is enabled, your callback **must** return `ContentResponse<Message[]>` (`{ contentEpoch, data }`); returning a plain array throws `MessageUpdateError('content_epoch_missing')`, while transient `503`/network/timeout errors are retried with bounded backoff.

## Complete Example: Fetch Newest Page First, Then Request Older Pages

```ts
import WKSDK, {
  Channel,
  ChannelTypePerson,
  Message,
  MessageStatus,
  PullMode,
  SyncOptions,
  decodePayload,
} from 'wukongimjssdk';

// 1. Wire syncMessagesCallback to your trusted backend (never call WuKongIM :5001 from browsers)
WKSDK.shared().config.provider.syncMessagesCallback = async (
  channel: Channel,
  opts: SyncOptions,
): Promise<Message[]> => {
  const res = await fetch('/api/messages/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: opts.signal,
    body: JSON.stringify({
      channel_id: channel.channelID,
      channel_type: channel.channelType,
      start_message_seq: opts.startMessageSeq,
      end_message_seq: opts.endMessageSeq,
      limit: opts.limit,
      pull_mode: opts.pullMode,
    }),
  });
  if (!res.ok) {
    throw new Error(`History sync failed: HTTP ${res.status}`);
  }
  const body = await res.json();
  return (body.messages ?? []).map((row: any) => {
    const msg = new Message();
    msg.messageID = String(row.message_idstr ?? row.message_id); // Always prefer message_idstr
    msg.messageSeq = Number(row.message_seq);
    msg.clientMsgNo = row.client_msg_no;
    msg.fromUID = row.from_uid;
    msg.channel = new Channel(channel.channelID, channel.channelType);
    msg.timestamp = Number(row.timestamp);
    msg.status = MessageStatus.Normal;
    // Decode Base64 payload bytes returned by WuKongIM /channel/messagesync
    const bytes = Uint8Array.from(atob(row.payload), (c) => c.charCodeAt(0));
    msg.content = decodePayload(bytes);
    return msg;
  });
};

// 2. Fetch the newest page first, then paginate backward to older messages
async function loadNewestThenOlder(peerUid: string) {
  const channel = new Channel(peerUid, ChannelTypePerson);

  // Page 1: newest 30 messages (startMessageSeq=0, endMessageSeq=0)
  const firstOpts = new SyncOptions();
  firstOpts.startMessageSeq = 0;
  firstOpts.endMessageSeq = 0;
  firstOpts.limit = 30;
  firstOpts.pullMode = PullMode.Down;

  const newestPage = await WKSDK.shared().chatManager.syncMessages(channel, firstOpts);
  // newestPage is sorted ascending: newestPage[0] is oldest, newestPage[last] is newest
  if (newestPage.length === 0 || newestPage[0].messageSeq <= 1) {
    return newestPage;
  }

  // Page 2: older messages immediately before newestPage[0]
  const olderOpts = new SyncOptions();
  olderOpts.startMessageSeq = newestPage[0].messageSeq - 1; // inclusive upper bound
  olderOpts.endMessageSeq = 0;                              // unbounded lower bound
  olderOpts.limit = 30;
  olderOpts.pullMode = PullMode.Down;

  const olderPage = await WKSDK.shared().chatManager.syncMessages(channel, olderOpts);
  return [...olderPage, ...newestPage];
}
```
