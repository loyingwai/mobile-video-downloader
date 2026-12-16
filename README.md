# 串流影片下載器（Android Chrome 書籤版）

## 這是甚麼

這是一個書籤小程式（bookmarklet），即是一個以 `javascript:` 開頭的 Chrome 書籤。你在影片頁面打開這個書籤，頁面底部就會彈出下載面板。面板會列出頁面載入了的串流影片，讓你揀畫質，然後把影片儲存成一個 MP4 檔案。功能參考了瀏覽器擴充功能 HLS Downloader。

建立者：Lo Sir（由 Claude Code 協助編寫），2026-12-16。目前版本：0.3.0。

## 三個提醒

1. **這個工具只可以下載沒有 DRM 保護的影片。** DRM 是版權加密，例如 Netflix、Disney+ 和 YouTube 付費內容都有 DRM。工具遇到 DRM 會停止，並顯示原因；工具不會嘗試破解 DRM。
2. **更新下載器之後，要 build 兩次，手機上的書籤也要貼上新代碼。** 載入器書籤從 jsDelivr 載入某一個固定 commit 的 `dist/bookmarklet-full.js`，而 build script 只能指向已經 commit 了這個檔案的 commit。所以修改 `src/` 內的程式後，要按這個次序做：`npm run build` → commit → `npm run build` → commit。第二次 build 會把新 commit 寫進 `dist/loader.txt` 和 `dist/install.html`。之後你要把新的載入器代碼貼到手機書籤的網址欄。精簡版和完整版書籤保存的是整份代碼，所以這兩個版本也要重新安裝書籤。⚠️ 如果你改了 mux.js 的版本，也要同步更新 `src/bookmarklet/mux-cdn.js` 內的 `MUX_URL` 和 `MUX_INTEGRITY`，否則精簡版會載入不到轉換程式。
3. **工具先把整條影片存在手機記憶體，然後才儲存成檔案。** 所以影片超過 1.5 GB 時，Chrome 分頁有可能當機。

## 依賴

| 依賴 | 用途 |
|---|---|
| Node.js 18 或以上 | 執行 build script 和測試。 |
| esbuild（npm） | 把 `src/` 的程式打包成一段書籤代碼。目的：書籤只能保存一段代碼，不能載入多個檔案。 |
| mux.js 6.3.0（npm，Apache-2.0） | 把 TS 片段轉換成 MP4，不重新編碼。目的：Android 相簿 App 多數播放不到 TS 檔，但是可以播放 MP4。完整版把 mux.js 打包進書籤；精簡版在轉換時才從 jsDelivr 載入 mux.js。 |
| ffmpeg 和 Playwright | 只有端對端測試需要。ffmpeg 產生測試影片，Playwright 用 Chromium 模擬 Android 手機執行書籤。 |

## 為甚麼是書籤，而不是擴充功能？

Android 版 Chrome 不支援擴充功能（2026 年 12 月仍然如此），所以 HLS Downloader 這類擴充功能在 Android Chrome 裝不到。書籤小程式可以在 Android Chrome 執行，所以這個工具做成書籤。

## 三個版本的書籤

`npm run build` 會產生三個版本的書籤代碼。我建議用載入器，因為 Android Chrome 的書籤網址欄有長度上限，只有載入器的代碼短得可以貼上。

| 版本 | 檔案 | 大小 | 分別 |
|---|---|---|---|
| 載入器（建議） | `dist/loader.txt` | 453 個字 | 書籤只負責從 jsDelivr 載入某一個固定 commit 的 `dist/bookmarklet-full.js`，再在頁面執行。因為 commit 建立後不會再改變，所以載入器執行的程式也不會被人替換。⚠️ 這個做法需要 repo 是公開的，因為 jsDelivr 讀取不到私人 repo 的檔案。如果網站的安全設定禁止載入 jsDelivr 的程式，載入器會顯示「載入不到下載器（網站禁止或網絡問題）」，整個工具都不會運作。repo 未公開時，載入器也會顯示同一句提示，因為 jsDelivr 讀取不到私人 repo 的檔案。 |
| 精簡版 | `dist/bookmarklet.txt` | 大約 31 KB | 工具要把 TS 轉換成 MP4 時，才從 jsDelivr 載入 mux.js。瀏覽器會用 SRI 雜湊值核對這個檔案，即是如果 jsDelivr 上的檔案被人改動過，瀏覽器就會拒絕執行。如果網站的安全設定禁止載入 jsDelivr 的程式，工具會改為儲存 TS 檔，並在面板說明原因。 |
| 完整版 | `dist/bookmarklet-full.txt` | 大約 96 KB | mux.js 已經在書籤代碼內，所以在任何網站都可以轉換成 MP4。但是代碼很長，第一次安裝時未能由電腦 Chrome 同步到手機。 |

精簡版和完整版的代碼太長，手機的書籤網址欄貼不上，所以這兩個版本只能在電腦 Chrome 安裝，再同步到手機。這兩個版本的用處是作後備：如果某個網站禁止載入 jsDelivr 的程式，載入器在那個網站不會運作，但是這兩個版本的下載器程式已經在書籤代碼內，所以仍然可以執行。

## 安裝

1. 執行以下指令，產生 `dist/install.html`（安裝頁）和 `dist/bookmarklet.txt`（書籤代碼）：

   ```bash
   npm install
   ```

   ```bash
   npm run build
   ```

2. 用手機或電腦打開 `dist/install.html`，按頁面上的步驟建立書籤。安裝頁先列出載入器，讓你在手機直接貼上；精簡版和完整版放在頁面下方的摺疊區。

## 使用

1. 在 Android Chrome 打開影片頁面，播放影片幾秒。
2. 按網址列，輸入書籤名稱（例如 `vdl`），然後在建議清單中按書籤。⚠️ Android Chrome 只會在網址列的建議清單執行書籤代碼，在書籤管理頁面按書籤是沒有作用的。
3. 在下載面板揀影片和畫質，再按「開始下載」。
4. 下載完成後，如果 Chrome 底部彈出「下載檔案？」的提示，就按「下載」，否則檔案不會儲存。檔案會存到手機的「Download」（下載）資料夾；你可以在 Chrome 按 `⋮` →「下載」查看。如果下載清單沒有這個檔案，就按面板上的「儲存檔案」。如果 Chrome 顯示「下載操作失敗」，就按「分享到其他 App」，再選 Google Drive 或「檔案」App 等可以儲存檔案的 App。⚠️ 請等 Chrome 的下載清單顯示下載完成，才關閉面板，因為關閉面板會清除影片。

## 工具支援甚麼

| 項目 | 支援情況 |
|---|---|
| HLS 主清單（多個畫質） | 支援。面板會列出每個畫質，讓你揀。 |
| AES-128 加密 | 支援。工具會自動下載金鑰並解密。 |
| TS 片段 | 支援。工具預設轉換成 MP4；如果轉換失敗（例如影片是 HEVC 編碼，或者精簡版載入不到 mux.js），工具會改為儲存 TS 檔。 |
| fMP4 片段 | 支援。工具直接合併成 MP4。 |
| 直播 | 支援。工具會一直錄影，直到你按「停止並儲存」。 |
| 插入了廣告的影片（`#EXT-X-DISCONTINUITY`） | 支援。工具會把每一段接駁成一條連續的影片。 |
| 聲音和畫面分開存放的影片 | 部分支援。工具會儲存兩個檔案（一個只有畫面，一個只有聲音），因為工具未能把兩者合併成一個檔案。 |
| 直接的影片檔（.mp4、.webm） | 支援。 |
| DASH（.mpd） | 不支援。 |
| DRM（Widevine、FairPlay、PlayReady、SAMPLE-AES） | 不支援，而且工具不會嘗試下載。 |

## 已知限制

- 下載回來的檔名由頁面標題、畫質和下載時間組成，例如「某某影片_720p_20261216-1530.mp4」。標題部分最多 90 bytes（大約 30 個中文字），因為 Android 不接受超過 255 bytes 的檔名；長的中文標題曾經令 Chrome 顯示「下載操作失敗」。
- 「分享到其他 App」只支援 Android Chrome 准許分享的檔案類型，例如 MP4、WebM 和 M4A。TS、MKV 和 MOV 檔不能分享，所以面板不會為這些檔案顯示這個按鈕。

- 如果影片播放器放在另一個網站的框架（iframe）內，工具讀取不到播放器載入的影片。面板會列出這些框架的連結，讓你在新分頁開啟播放器，然後再執行一次書籤。
- 如果網站的安全設定（Content Security Policy）禁止書籤執行，按書籤之後不會有面板彈出。這種情況工具處理不到。
- Android Chrome 的書籤網址欄有長度上限，所以 31 KB 的精簡版和 96 KB 的完整版都不能在手機直接貼上。我查不到這個上限的準確數字。
- 三個版本都在電腦版 Chromium 模擬手機測試過，但是未在實體 Android 手機測試過。

## 檔案結構

| 檔案 | 內容和目的 |
|---|---|
| `src/core/m3u8.js` | 解析 M3U8 播放清單。目的：找出畫質、片段網址、加密金鑰和 DRM 標記，讓下載程式知道要下載甚麼。 |
| `src/core/engine.js` | 下載程式：同時下載多個片段、失敗時重試、AES-128 解密、直播錄影、把片段合併成一個檔案。 |
| `src/core/mp4.js` | 用 mux.js 把 TS 片段轉換成 MP4。目的：讓手機相簿可以直接播放下載回來的影片。 |
| `src/bookmarklet/mux-cdn.js` | 精簡版載入 mux.js 的程式：從 jsDelivr 載入，並用 SRI 雜湊值核對檔案。 |
| `src/bookmarklet/mux-bundled.js` | 完整版載入 mux.js 的程式：mux.js 已經打包在書籤代碼內。目的：build script 按版本選用 `mux-cdn.js` 或這個檔案，其餘程式兩個版本共用。 |
| `src/bookmarklet/detect.js` | 偵測頁面載入了的影片。目的：讓你不用自己找 .m3u8 網址。例如工具會讀取瀏覽器記錄的網絡請求，找出以 .m3u8 結尾的網址。 |
| `src/bookmarklet/main.js` | 下載面板的介面。 |
| `src/bookmarklet/style.js` | 下載面板的樣式。樣式放在 Shadow DOM 內，所以網頁本身的 CSS 不會影響面板。 |
| `src/install.html` | 安裝頁的範本。`npm run build` 會把書籤代碼填入這個範本，產生 `dist/install.html`。 |
| `scripts/build.mjs` | 打包三個版本的書籤代碼，並產生 `dist/` 內的安裝頁。⚠️ 載入器的 jsDelivr 網址寫在這個檔案內；如果 repo 改名或轉移，要同步修改這個網址。 |
| `tests/core.test.mjs` | 單元測試：播放清單解析、解密、重試和合併。 |
| `tests/e2e/` | 端對端測試：用 ffmpeg 產生 8 種測試影片，再用 Chromium 模擬 Android 手機（Pixel 7）執行書籤，並用 ffprobe 檢查下載回來的檔案。 |

## 測試

單元測試：

```bash
npm test
```

端對端測試（需要 ffmpeg 和 Playwright）：

```bash
npm run test:e2e
```

端對端測試會分別測試三個版本：精簡版 23 項，完整版 21 項，載入器 23 項。三個版本都會檢查偵測影片、揀畫質、AES-128 解密、fMP4、聲音和畫面分開的影片、廣告插入、DRM 拒絕下載、直播錄影、直接影片檔（包括 MKV），以及儲存檔案：測試頁會攔截頁面上所有連結的點擊，用來模擬會攔截連結的網站，而工具仍然要儲存得到檔案。測試也會檢查很長的中文標題會不會產生過長的檔名，以及「分享到其他 App」按鈕交出的檔案是否正確。精簡版另外檢查兩項：工具有沒有從 jsDelivr 載入 mux.js，以及 jsDelivr 被封鎖時工具會不會改為儲存 TS 檔並說明原因。載入器另外檢查兩項：載入器有沒有從 jsDelivr 載入下載器，以及 jsDelivr 被封鎖時載入器會不會顯示提示。測試的截圖存在 `.e2e-out/`。
