# YouTube Music 日區原曲名輸出 (給 Lyricify / SMTC)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Greasy Fork](https://img.shields.io/badge/Greasy%20Fork-612529-670000.svg)](https://greasyfork.org/zh-TW/scripts/612529-youtube-music-%E6%97%A5%E5%8D%80%E5%8E%9F%E6%9B%B2%E5%90%8D%E8%BC%B8%E5%87%BA-%E7%B5%A6-lyricify-smtc)
[![Issues](https://img.shields.io/github/issues/weizaiqq/ytm-ja-smtc)](https://github.com/weizaiqq/ytm-ja-smtc/issues)

一個輕量的油猴（Tampermonkey）使用者腳本：自動攔截 **YouTube Music** 傳給 Windows **SMTC（系統媒體傳輸控制）** 的英文／羅馬音曲名，轉換為**日文原曲名**後再輸出，讓 **Lyricify Fusion** 等桌面歌詞軟體可以直接自動匹配網易雲音樂／QQ 音樂的原文歌詞與翻譯，不需要再逐首手動搜尋導入。

---

## 安裝與下載連結

> 請先在瀏覽器安裝 **[Tampermonkey](https://www.tampermonkey.net/)**（Chrome 新版需於 `chrome://extensions/` 開啟「開發人員模式」或允許「使用者腳本」）。安裝後 Chrome / Edge 的 **YouTube Music PWA 獨立視窗**也會自動套用。

| 安裝方式 | 連結 | 說明 |
| :--- | :--- | :--- |
| **Greasy Fork（推薦）** | 👉 [前往 Greasy Fork 安裝頁面](https://greasyfork.org/zh-TW/scripts/612529-youtube-music-%E6%97%A5%E5%8D%80%E5%8E%9F%E6%9B%B2%E5%90%8D%E8%BC%B8%E5%87%BA-%E7%B5%A6-lyricify-smtc) / [一鍵直接安裝](https://update.greasyfork.org/scripts/612529/YouTube%20Music%20%E6%97%A5%E5%8D%80%E5%8E%9F%E6%9B%B2%E5%90%8D%E8%BC%B8%E5%87%BA%20%28%E7%B5%A6%20Lyricify%20%20SMTC%29.user.js) | 最方便自動更新 |
| **GitHub 一鍵安裝（Raw）** | 👉 [點擊直接安裝 `ytm-ja-smtc.user.js`](https://raw.githubusercontent.com/weizaiqq/ytm-ja-smtc/main/ytm-ja-smtc.user.js) | 裝有油猴時點擊會直接跳出安裝確認頁 |
| **GitHub Release 下載** | 👉 [下載最新版 Release](https://github.com/weizaiqq/ytm-ja-smtc/releases/latest/download/ytm-ja-smtc.user.js) | 適合手動備份或離線匯入 |

---

## 工作原理與功能特色

```text
YouTube Music 網頁 / PWA
  └─▶ 寫入 navigator.mediaSession.metadata（英文 / 羅馬音曲名）
        └─▶ 【本腳本攔截並查日文原名 + 本地快取】
              └─▶ 送出日文原名至 Windows SMTC
                    └─▶ Lyricify Fusion 自動抓到網易雲 / QQ 音樂原文歌詞
```

* **三段式查詢引擎（完全免費、免 API Key）**：
  1. **YouTube Music 日區 API（`hl: "ja", gl: "JP"`）**：不帶登入 Cookie 直接以 `videoId` 精準查詢日區原名，並自動清理重複英文尾巴（如 `ピースサイン - Peace Sign` → `ピースサイン`）與中文化後綴（如 `(合作演出：...)`）。
  2. **VocaDB / UtaiteDB 備援**：當 YTM 日區仍為英文或羅馬音時，優先以 YouTube `videoId` 反查，其次比對曲名、P 主別名與曲長，涵蓋 Vocaloid／SynthV／UTAU／唱見／VTuber。
  3. **iTunes 日本區 API 備援**：補齊商業日文歌（J-Pop、動畫歌等，如 `Kaikai Kitan` → `廻廻奇譚`），並內建**防鋼琴／翻唱版誤抓**與**防歐美英文歌誤轉片假名**過濾。
* **`localStorage` 永久快取**：每首歌只有第一次播會查詢，之後重播 **0ms 同步轉換**。
* **防抖過濾「未知專輯」重複條目**：等待 YTM 補齊專輯資訊再推給 SMTC，減少 Lyricify 曲目列表出現重複的「未知專輯」紀錄。
* **不改動 YTM 網頁介面**：僅調整輸出到 Windows SMTC 的 Metadata，不受 YouTube Music 前端改版影響。

---

## 油猴選單設定項

點擊瀏覽器右上角 Tampermonkey 圖示，可在選單中直接調整：

* `🔁 同時替換歌手名`（預設開啟，例如將 `siinamota` → `椎名もた`、`夏娃` → `イヴ`）
* `🌐 多源備援 (VocaDB + iTunes JP)`（預設開啟）
* `🧹 過濾「未知專輯」重複送出`（預設開啟）
* `✏️ 手動指定目前歌曲的日文名`（遇到極冷門歌時一鍵永久綁定）
* `🚫 排除目前歌曲（保留原英文名）`（遇到西洋歌被 YTM 日區轉片假名時一鍵排除）
* `🗑️ 清除自動查詢快取`（不會清除手動指定與排除清單）
* `🐛 回報 Bug / 曲名轉換異常`（快速開啟 GitHub Issue 回報頁面）

---

## Bug 回報與曲名異常反饋

如果遇到腳本異常、無法觸發或特定歌曲轉換錯誤，歡迎透過以下入口提交回報：

* 🐛 **[提交 Bug 回報（GitHub Issues）](https://github.com/weizaiqq/ytm-ja-smtc/issues/new?template=bug_report.yml)**
* 🎵 **[回報曲名未轉換 / 轉換錯誤](https://github.com/weizaiqq/ytm-ja-smtc/issues/new?template=song_mismatch.yml)**
* 📋 **[查看所有已知問題與討論](https://github.com/weizaiqq/ytm-ja-smtc/issues)**
* 💬 **[Greasy Fork 意見回饋頁](https://greasyfork.org/zh-TW/scripts/612529-youtube-music-%E6%97%A5%E5%8D%80%E5%8E%9F%E6%9B%B2%E5%90%8D%E8%BC%B8%E5%87%BA-%E7%B5%A6-lyricify-smtc/feedback)**（沒有 GitHub 帳號可用此處）

> 提示：回報時若能按 `F12` 附上 Console 裡 `[YTM-JA-SMTC]` 開頭的日誌，會大幅加快排查速度。

---

## License

本專案以 [MIT License](LICENSE) 釋出。
