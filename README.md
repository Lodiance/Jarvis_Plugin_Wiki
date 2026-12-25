# wiki

Jarvis plugin：定期從使用者自己的 Obsidian 同步資料庫（CouchDB，Self-hosted LiveSync）讀出 `Wiki/`，給 Jarvis 搜尋和回答。只讀，不寫回。

- 全部在 nas 上完成，不經過桌機，不用裝 Obsidian plugin。
- LiveSync 的 E2EE 密碼由 Jarvis 保管（`jarvis.db`），plugin 自己不寫進硬碟和日誌。

狀態：能在 PC 上跑，還沒上 nas（2026-12-25）。設計和分批在 `spec/wiki-spec.md`，決定在 Dashboard repo 的 ADR 0025。

## 設定

1. 建一個只能讀的 CouchDB 帳號。在自己的電腦上執行，管理員密碼和新帳號的密碼由你輸入：`node scripts/couchdb-reader.mjs https://<主機>/<資料庫>`
2. CouchDB 和 Jarvis 在同一台 nas，而且用 `tailscale serve` 對外的話，plugin 連不到那個 `https://` 網址。在 CouchDB 的 compose 檔讓它加入 Jarvis 的內部網路，網址就填 `http://couchdb:5984/<資料庫>`（`couchdb` 是 compose 裡的服務名稱）：

   ```yaml
   services:
     couchdb:
       networks: [default, jarvis-services]
   networks:
     jarvis-services:
       external: true
   ```

3. 從 Jarvis 的官方目錄安裝，填四個值：CouchDB 網址、唯讀帳號、它的密碼、LiveSync 的 E2EE 密碼。
4. LiveSync 重建資料庫之後，第 1 步要重做一次。

## 開發

測試：`npm test`，沒有準備 CouchDB 時只跳過 `test/real.test.js`；對真的 CouchDB 和 LiveSync 的測試見 `spec/wiki-spec.md` §7。
