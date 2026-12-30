# Bilibili Random Feed

[简体中文](README.md) · **English**

[Download v0.4.6 (ZIP)](https://github.com/Spage-y/bilibili-random-feed/releases/download/v0.4.6/bilibili-random-feed-v0.4.6.zip) · [Release notes](https://github.com/Spage-y/bilibili-random-feed/releases/tag/v0.4.6) · [Changelog (Chinese)](CHANGELOG.md)

Rediscover older videos from creators you follow, revisit your favorites, or pick a video from a collection you subscribe to. The extension stores video metadata locally and opens videos on Bilibili.

![The All feed combines uploads, favorites and collections. All screenshots use demo data.](docs/images/feed.jpg)

This Manifest V3 extension supports Chrome and Edge 102 or later. The interface is in Simplified Chinese. The instructions below include the original button labels.

## Features

- Browse all sources together, just creator uploads, or selected favorites and collections.
- Import your following list or enter creator UIDs manually.
- Pick a random video or choose a creator at random first. Scroll to load more videos without repeats in the same round.
- Pause recommendations from individual folders and collections, hide a video or creator, and add videos to Bilibili Watch Later.
- Remove local creator records or individual hidden videos with a two-step confirmation. You can import the same creator again.
- Resume interrupted syncs, fetch new uploads, or recheck a creator's full upload history.
- Export UIDs as text and back up or restore your local data as JSON.
- Switch between light and dark themes. Drag the floating button to a screen edge or hide it in settings.

## Install or update

1. [Download the ZIP](https://github.com/Spage-y/bilibili-random-feed/releases/download/v0.4.6/bilibili-random-feed-v0.4.6.zip) and extract it to a permanent folder. You can also use the extracted repository source. No build step is required.
2. Paste `chrome://extensions/` into Chrome’s address bar or `edge://extensions/` into Edge’s. Press Enter.
3. Turn on **① Developer mode** (top right in Chrome, bottom left in Edge), then choose **② Load unpacked**. See the official [Chrome](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world) and [Edge](https://learn.microsoft.com/en-us/microsoft-edge/extensions/getting-started/extension-sideloading) guides if the labels differ.

![Developer mode and Load unpacked in Chrome and Edge](docs/images/install.png)

4. Select the folder **directly containing `manifest.json`**. Keep that folder in place. You should see the extension listed and enabled.
5. Open or refresh [Bilibili](https://www.bilibili.com/). Click the pink **↻** button on the page edge or open the extension from your browser’s extensions menu.

**To upgrade**, finish or stop any active sync and close the feed. Copy the new files into the **original installation folder**, then click **Reload** on the extensions page. Keeping the same folder preserves the extension ID and local database. Loading a separate folder creates a separate installation with its own database.

## Get started

The feed starts empty. Choose **打开数据同步** (Open sync), or **管理中心 → 数据同步** (Management → Sync). For favorites only, skip to [Favorites and collections](#favorites-and-collections).

![The empty feed with Open sync and Management highlighted](docs/images/start.png)

![Two ways to import creators, the following list on the left and individual UIDs on the right](docs/images/import.png)

- **Import your following list (① → ②).** Sign in to Bilibili in the same browser. Leave the account UID blank to detect your account, then click **① 导入关注列表**. This adds creators only. Click **② 继续同步（N 位）** to fetch their videos. The example shows eight pending creators. Once finished, the button changes to **更新全部投稿** (Update all uploads).
- **Pick individual creators (B).** Copy the number from each creator’s space URL, for example `123456` from `space.bilibili.com/123456`. Enter the numbers under **导入指定 UP 主**, separated by spaces, commas or line breaks. Choose **同步这些 UP 主的投稿** to start syncing immediately.

Keep the feed tab open during sync. Close the management window as soon as the first videos arrive, select **关注投稿** (Creator uploads) and scroll to load more. Click a title or cover to watch on Bilibili. The pink **↻** at the top starts a new round.

![A opens the randomization modes. B opens the actions for one video.](docs/images/menus.jpg)

- **A** · Hover over **关注投稿** and click **⋮**. **视频随机** picks a video directly. **UP 主随机** picks a creator first, then one of their uploads.
- **B** · Click **⋯** on a card to add the video to Watch Later or hide the video or creator. Undo a hide under **管理中心 → 屏蔽管理**.

### Remove a creator

Choose **移除** under **管理中心 → UP 主管理** or **屏蔽管理**, then confirm. This removes the local creator entry, upload checkpoint and videos found only in that creator’s uploads. Videos in favorites and collections remain available through those lists. Your Bilibili following list stays intact. Import it again or enter the UID manually to add the creator back.

Removing a single hidden video clears its local record and hide flag. A later sync may add it again.

## Favorites and collections

![Load the lists, select a folder and sync it. The lower left shows synced lists.](docs/images/library.png)

1. Sign in to Bilibili. Open **收藏与合集** (Favorites and collections) and click **① 读取我的列表** (Load my lists).
2. Select **②** a personal favorites folder, a subscribed folder, or a collection. Choose **③ 同步所选** (Sync selection). To fetch all lists, select **全部收藏与合集** and click **同步全部列表**.
3. Switch between synced lists or choose **全部** (All) to mix uploads and enabled lists. Videos with the same BV ID appear only once per round.
4. Under **管理中心 → 合集管理** (List management), search by name and clear **参与推荐** to pause a list. Check it again to resume recommendations.

![List management with recommendations paused for the second folder](docs/images/lists.png)

The card menu also offers **暂停推荐此合集** (Pause this collection) or **暂停推荐此收藏夹** (Pause this folder) when the current feed includes that source. If several lists apply, choose one by name. These actions are hidden in the uploads-only view.

Paused lists remain part of a full list sync. A video may still appear through another enabled list or a creator's uploads. After switching accounts or unsubscribing on Bilibili, use **收藏与合集 → 刷新列表** (Refresh lists). Removed lists leave the recommendation pool, and their cached data stays local.

## Sync and recovery

The main sync button resumes pending creators first. Once all creators have been processed, it updates their uploads. Use **停止同步** to stop a running job. Under **更多操作** (More actions), you can retry failed creators, recheck count mismatches, verify older uploads, update all uploads immediately, or run a full check from page one.

Each saved page includes a checkpoint. When resuming, the extension checks page fingerprints and restarts a source if its history has changed. An incremental update can stop early when it confirms new uploads against a recent, complete baseline. A full check is required if the baseline is over seven days old or the match is uncertain.

If all pages were read but counts differ, the extension keeps the records, shows a warning, and continues. Incomplete pagination is marked as unfinished or failed. A verification prompt, a network-wide failure, or three consecutive source failures pauses the job.

## Export and backup

Open **管理中心 → 设置与备份** (Management → Settings and backup).

![Export creator UIDs, download a full backup, or restore a saved file](docs/images/backup.png)

1. **下载 TXT** exports one UID per line. Paste these into the creator import field to reuse the list. The imported and pending scopes use the current local list. The last completed following list reflects the account at the time of import and may include locally removed creators.
2. **下载 JSON 备份** saves video metadata, creators, sync progress, list preferences, hidden items and appearance settings locally. Video media files are excluded. A removed creator is absent from the imported list. Their UID can still appear in a following snapshot or as the author of a saved video.
3. Select a JSON file and click **恢复备份**. After validation, confirming the restore **replaces the current database**. Use **下载上次恢复前的自动备份** to download the snapshot taken immediately before the last restore.

Keep backups private.

## Development and limitations

The extension uses browser APIs, JavaScript, CSS, and IndexedDB. Run the offline tests with Node.js 20 or later.

```sh
node --test tests/*.test.mjs
```

Coverage depends on what Bilibili makes available to the signed-in account. Changes to the website or its APIs may affect sync and Watch Later. Offline tests use simulated responses. Check live behavior in Chrome and Edge before publishing changes.

## Documentation

- [Privacy notice (Chinese)](PRIVACY.md)
- [Contributing and reporting issues (Chinese)](CONTRIBUTING.md)
- [Changelog (Chinese)](CHANGELOG.md)
- [MIT License](LICENSE)
