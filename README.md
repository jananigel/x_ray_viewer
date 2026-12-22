# X 光觀片燈

依拍攝日期瀏覽 DICOM X 光影像的靜態網站，可以架在 GitHub Pages，再用 iframe 嵌入 HackMD 筆記。

## 功能

- 直接在瀏覽器解析原始 `.dcm`，保留 14-bit 完整灰階，可自由調整窗寬與窗位
- 下方膠片帶依日期排列所有影像，並標出兩次拍攝之間隔了幾天
- 移動與縮放（滾輪、雙指）、調窗（調窗工具或右鍵拖曳）、量測距離（mm）、反相、旋轉
- 比較模式：左右並排兩個日期，可同步縮放、移動與調窗
- 網址會記住目前畫面，「嵌入」按鈕會產生可以直接貼進 HackMD 的程式碼

### 快捷鍵

| 按鍵 | 作用 |
| --- | --- |
| ← → | 上一張／下一張 |
| ↑ ↓ | 上一次／下一次拍攝 |
| V / W / M | 移動／調窗／量測 |
| I / R / 0 | 反相／旋轉／重設 |
| C | 比較模式 |
| F | 全螢幕 |
| + / - | 放大／縮小 |
| Esc | 清除目前影像的量測線 |

## 資料夾結構

```
assets/x_ray/{病患編號}_{名字}_{yyyymmddhhmmss}/…/*.dcm   DICOM 原始影像
assets/x_ray/{病患編號}_{名字}_{yyyymmddhhmmss}/*.png|jpg  一般圖檔（螢幕截圖、照片）
data/manifest.json   影像清單（由建置腳本產生）
thumbs/              縮圖（由建置腳本產生）
index.html, css/, js/   網站本體
scripts/build.mjs    掃描 assets 產生清單與縮圖
scripts/serve.mjs    本機預覽伺服器
```

## 新增影像

1. 把新的資料夾放進 `assets/x_ray/`，命名格式和現有的一樣，例如 `1_皮皮_20261105103000`
2. 執行 `node scripts/build.mjs`（需要 Node.js 20 以上，不需要安裝任何套件）
3. 推送到 GitHub。若使用下方的 GitHub Actions 部署，第 2 步可省略，Actions 會自動重建

## 本機預覽

```
node scripts/serve.mjs
```

打開 http://localhost:8080/ 。直接雙擊 `index.html` 無法讀取影像，一定要透過伺服器開啟。

## 部署到 GitHub Pages

1. 在 GitHub 建立新的 repository，把這個資料夾推上去（分支名稱用 `main`）
2. 到 repository 的 **Settings → Pages**，把 **Source** 設成 **GitHub Actions**
3. 等 Actions 跑完，網址會是 `https://<帳號>.github.io/<repository 名稱>/`

注意：免費方案的 GitHub Pages 需要公開的 repository，影像會公開在網路上。

## 嵌入 HackMD

在網站上按「嵌入」複製程式碼，貼進 HackMD 筆記即可，例如：

```html
<iframe src="https://<帳號>.github.io/<repository 名稱>/?study=20260912142435&image=1" width="100%" height="640" frameborder="0" allowfullscreen></iframe>
```

網址參數：

| 參數 | 說明 |
| --- | --- |
| `study` | 拍攝時間戳，例如 `20260912142435` |
| `image` | 該次拍攝中的影像編號 |
| `compare` | 並排比較的另一張，格式 `時間戳~編號` |
| `invert` | `1` 表示反相 |
| `patient` | 有多位病患時指定病患編號 |

不帶參數時會顯示最近一次拍攝。

## 一般圖檔

資料夾裡也可以放 PNG、JPEG、GIF、WebP、BMP。格式依檔案內容判斷，副檔名寫錯也沒關係。一般圖檔的編號接在同資料夾的 DICOM 之後，依檔名排序。

一般圖檔只有 8-bit 色彩，調窗的調整範圍有限。檔案裡也沒有像素間距資訊，量測結果只能以像素（px）顯示。

## 去識別化

螢幕截圖上常印有病歷號、名字、醫院名稱。處理方式：

1. 把原圖放在 `private/`（已加入 `.gitignore`，不會被推上 GitHub）
2. 在 `scripts/redact.json` 設定每張圖要塗黑的方框 `[x, y, 寬, 高]`（像素）
3. 執行 `node scripts/redact.mjs --preview`，到 `private/redact-preview/` 檢查方框位置
4. 執行 `node scripts/redact.mjs`，去識別化後的 PNG 會輸出到 `assets/`，再執行 `node scripts/build.mjs`

方框以外的像素完全不變。輸出的 PNG 不帶 EXIF 等中繼資料。這個工具需要 Edge 或 Chrome。

## 量測說明

距離依 DICOM 的像素間距（0.14 mm）計算，代表偵測器平面上的尺寸。動物離偵測器有一段距離，實際尺寸會因放大率略小一些，僅供參考。
