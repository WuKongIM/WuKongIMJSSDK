# Channel Info, Caching, and Friend Remarks (`ChannelManager`)

## Does `wukongimjssdk` Provide a Friend-Remark Update API?

**No.** `wukongimjssdk` intentionally does **not** include a friend-remark or user-profile update API. Friend relationships, remarks, nicknames, and group metadata belong to your application's business backend.

To update a friend's remark:
1. Call your own application backend HTTP API to persist the remark change.
2. Refresh the SDK's cached `ChannelInfo` via `fetchChannelInfo(channel)` (or update the cache directly via `setChannleInfoForCache(...)` + `notifyListeners(...)`).

## `setChannleInfoForCache` vs `fetchChannelInfo`

Understanding the difference between cache-only writes and provider-backed fetches (`src/channel_manager.ts`):

| Method | Calls `channelInfoCallback`? | Updates `channelInfocacheMap`? | Notifies `addListener` Subscribers? | Deduplicates In-Flight Requests? |
| --- | --- | --- | --- | --- |
| `setChannleInfoForCache(channelInfo)` *(exact SDK spelling)* | **No** | **Yes** | **No** | N/A |
| `fetchChannelInfo(channel)` | **Yes** (`config.provider.channelInfoCallback`) | **Yes** | **Yes** (`notifyListeners(channelInfoModel)`) | **Yes** (`requestQueueMap`) |
| `getChannelInfo(channel)` | No (sync read) | No | No | N/A |
| `deleteChannelInfo(channel)` | No | Removes entry | No | N/A |

### Key Details

- **`setChannleInfoForCache(channelInfo: ChannelInfo)`** (note the exact method name `setChannleInfoForCache` in `ChannelManager`): writes `channelInfo` directly into the in-memory `channelInfocacheMap` keyed by `channelInfo.channel.getChannelKey()`. It does **not** call your backend and does **not** fire `ChannelInfoListener` callbacks. If your UI subscribes via `addListener`, call `WKSDK.shared().channelManager.notifyListeners(channelInfo)` after updating the cache.
- **`fetchChannelInfo(channel: Channel)`**: checks `requestQueueMap` to skip duplicate concurrent fetches for the same channel key, calls `await WKSDK.shared().config.provider.channelInfoCallback(channel)`, caches the returned `ChannelInfo` in `channelInfocacheMap`, and invokes `notifyListeners(channelInfoModel)` when non-null.

## TypeScript Example

```ts
import WKSDK, { Channel, ChannelInfo, ChannelTypePerson } from 'wukongimjssdk';

// 1. Register the provider callback once during initialization
WKSDK.shared().config.provider.channelInfoCallback = async (channel: Channel) => {
  // Fetch user/group profile (including friend remark) from your trusted app backend
  const profile = await myAppApi.getChannelProfile(channel.channelID, channel.channelType);
  const info = new ChannelInfo();
  info.channel = channel;
  info.title = profile.remark || profile.name;
  info.logo = profile.avatar;
  info.mute = Boolean(profile.mute);
  info.top = Boolean(profile.top);
  info.orgData = profile;
  return info;
};

// 2. Listen for channel metadata updates in your UI
const onChannelInfo = (info: ChannelInfo) => {
  renderChannelHeader(info.channel, info.title, info.logo);
};
WKSDK.shared().channelManager.addListener(onChannelInfo);

// 3. After updating a friend remark on your business backend:
async function updateFriendRemark(friendUid: string, newRemark: string) {
  await myAppApi.updateFriendRemark(friendUid, newRemark);

  const channel = new Channel(friendUid, ChannelTypePerson);

  // Recommended: re-fetch through provider -> updates cache AND notifies all listeners
  await WKSDK.shared().channelManager.fetchChannelInfo(channel);

  // Alternative (optimistic local cache update without another HTTP round-trip):
  const cached = WKSDK.shared().channelManager.getChannelInfo(channel);
  if (cached) {
    cached.title = newRemark;
    WKSDK.shared().channelManager.setChannleInfoForCache(cached);
    WKSDK.shared().channelManager.notifyListeners(cached); // Required to notify listeners
  }
}
```
