# Bilibili Random Feed

[简体中文](README.md) · **English**

[Download v0.4.5 (ZIP)](https://github.com/Spage-y/bilibili-random-feed/releases/download/v0.4.5/bilibili-random-feed-v0.4.5.zip) · [Release notes](https://github.com/Spage-y/bilibili-random-feed/releases/tag/v0.4.5) · [Changelog (Chinese)](CHANGELOG.md)

Rediscover older videos from creators you follow, revisit your favorites, or pick a video from a collection you subscribe to. The extension stores video metadata locally and opens videos on Bilibili.

This Manifest V3 extension supports Chrome and Edge 102 or later. The interface is in Simplified Chinese. The instructions below include the original button labels.

## Features

- Browse all sources together, just creator uploads, or selected favorites and collections.
- Import your following list or enter creator UIDs manually.
- Pick a random video or choose a creator at random first. Scroll to load more videos without repeats in the same round.
- Pause recommendations from individual folders and collections, hide a video or creator, and add videos to Bilibili Watch Later.
- Resume interrupted syncs, fetch new uploads, or recheck a creator's full upload history.
- Export UIDs as text and back up or restore your local data as JSON.
- Switch between light and dark themes. Drag the floating button to a screen edge or hide it in settings.

## Install or update

1. Download the ZIP above and extract it to a permanent folder. You can also use the extracted repository source directly. No build step is required.
2. Open `chrome://extensions/` in Chrome or `edge://extensions/` in Edge.
3. Enable **Developer mode**, choose **Load unpacked**, and select the folder containing `manifest.json`.
4. Refresh Bilibili and click the floating button at the edge of the page or the extension icon in your browser toolbar.

**To upgrade**, finish or stop any active sync and close the feed. Copy the new files into the **original installation folder**, then click **Reload** on the extensions page. Keeping the same folder preserves the extension ID and local database. Loading a separate folder creates a separate installation with its own database.

## Get started

1. Open **管理中心** (Management) and choose **导入关注列表** (Import following list). The extension can detect your signed-in account, or you can enter the account UID yourself. Importing this list adds creators to your library.
2. Choose **同步全部投稿** (Sync all uploads) to fetch videos. To add specific creators, enter their UIDs under **导入指定 UP 主** and select **同步这些 UP 主的投稿**. Separate UIDs with spaces, commas, or line breaks.
3. Keep the feed tab open. You can close the management window and start browsing as soon as the first videos arrive.
4. Open **关注投稿** (Creator uploads). Hover over the button and click the three dots to choose **视频随机** (random video) or **UP 主随机** (random creator first). Click the pink ↻ at the top to start a new round.
5. Use a card's three-dot menu to add a video to Watch Later, hide the video, or hide its creator. Restore hidden items under **管理中心 → 屏蔽管理**.

## Favorites and collections

1. Sign in to Bilibili. Open **收藏与合集** (Favorites and collections) and click **读取我的列表** (Load my lists).
2. Select a personal favorites folder, a subscribed folder, or a collection. Choose **同步所选** (Sync selection). To fetch all lists, select **全部收藏与合集** and click **同步全部列表**.
3. Switch between synced lists or choose **全部** (All) to mix uploads and enabled lists. Videos with the same BV ID appear only once per round.
4. Under **管理中心 → 合集管理** (List management), search by name and clear **参与推荐** to pause a list. Check it again to resume recommendations.

The card menu also offers **暂停推荐此合集** (Pause this collection) or **暂停推荐此收藏夹** (Pause this folder) when the current feed includes that source. If several lists apply, choose one by name. These actions are hidden in the uploads-only view.

Paused lists remain part of a full list sync. A video may still appear through another enabled list or a creator's uploads. After switching accounts or unsubscribing on Bilibili, use **收藏与合集 → 刷新列表** (Refresh lists). Removed lists leave the recommendation pool, and their cached data stays local.

## Sync and recovery

The main sync button resumes pending creators first. Once all creators have been processed, it updates their uploads. Use **停止同步** to stop a running job. Under **更多操作** (More actions), you can retry failed creators, recheck count mismatches, verify older uploads, update all uploads immediately, or run a full check from page one.

Each saved page includes a checkpoint. When resuming, the extension checks page fingerprints and restarts a source if its history has changed. An incremental update can stop early when it confirms new uploads against a recent, complete baseline. A full check is required if the baseline is over seven days old or the match is uncertain.

If all pages were read but counts differ, the extension keeps the records, shows a warning, and continues. Incomplete pagination is marked as unfinished or failed. A verification prompt, a network-wide failure, or three consecutive source failures pauses the job.

## Export and backup

Open **设置与备份** (Settings and backup) to export a TXT file with one UID per line. You can paste it back into the import field.

A JSON backup includes videos, creators, sync progress, list preferences, hidden items, and appearance settings. Restoring replaces the current database after validation and confirmation. The extension keeps a downloadable snapshot of the data from before the last restore. Keep backups private.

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
