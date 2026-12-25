# wiki plugin 設計

日期：2026-12-25　狀態：已決定（Dashboard repo 的 ADR 0025），第 1–3 批完成（2026-12-25），還沒接過真的 vault，也還沒上 nas

## 1. 全貌

```mermaid
flowchart LR
  D[自己的裝置<br/>Obsidian + LiveSync] -->|照舊，密文| A[(CouchDB<br/>obsidian)]
  U[使用者] -->|填一次帳號密碼| J
  subgraph H[跑 Jarvis 的主機]
    J[Jarvis 主程式<br/>密碼在 jarvis.db] -->|隨請求帶密碼| W[wiki plugin<br/>密碼只在記憶體]
    W --> C[(/data<br/>只有 Wiki/ 的頁面)]
    J -->|wiki.search、wiki.read| W
    W --> E[jarvis-egress<br/>只准連 CouchDB]
  end
  E -->|每 5 分鐘，只讀| A
```

CouchDB 和 Jarvis 在同一台或不同台都一樣。`id` 是 `wiki`：內建的 `wiki-answer` Skill 認的是 `wiki.search`、`wiki.read`。
搜尋和讀取沿用 `examples/plugins/wiki`（在 `search.js`），另外多一個 `wiki.sync`：卡片上的「立即同步」和「換成新版」用它。

## 2. 帳號密碼

| 名稱 | 放在哪裡 | 說明 |
|---|---|---|
| `couchdb_url` | `jarvis.db`（一般的帳號密碼） | 含資料庫名稱；出口代理只放行這個位址 |
| `couchdb_user`、`couchdb_password` | `jarvis.db` | 專用的唯讀帳號。外洩也只拿得到密文 |
| `vault_passphrase` | `jarvis.db` | LiveSync 的 E2EE 密碼。明文，和其他帳號密碼一樣（ADR 0025 決定 2） |

manifest：`network: { "hosts": [], "from_secrets": ["couchdb_url"] }`，不宣告 `wiki: true`。

## 3. 主程式的規則（已完成）

目的是惡意的第三方 plugin 碰不到 wiki（ADR 0025 決定 4–6）。「官方」指從官方目錄安裝的；自行加入、社群和其他目錄的都不是。

- **保留給官方**：`permissions.wiki: true` 和 `id` 是 `wiki` 的 plugin，來源不是官方就拒絕安裝，也拒絕啟動。PC 開發版直接放進資料夾、沒有安裝紀錄的不受限。
- **讀過 wiki 就先問**：對話或自動任務裡有 wiki 工具的結果之後，模型呼叫非官方 plugin 的任何工具都要先確認，包含 `read`。
  記在對話上，到對話結束都有效；預讀和搜尋摘錄也算。規則在 `lib/gateway.js` 的 `needsConfirm`，記在 `lib/runtime/agent.js` 的 `turn.wikiRead`。
- **只有 Gateway 能呼叫**：`gateway.test.js` 的 M4.1 守住。
- 測試：W2.1–W2.9（`gateway.test.js`、`agent.test.js`、`wiki.test.js`），社群目錄不收在 `listing.test.js` 的 CI.6。

## 4. plugin 對密碼的規則

- 以最近一次請求為準：四個缺任何一個（使用者清掉了）就丟掉手上的，停止同步。同步中途換了帳號密碼，這次做完馬上用新的再做一次。
- 不寫進 `/data`、日誌和錯誤訊息。解密失敗只回「密碼不對」或「格式不支援」。
- `wiki.search`、`wiki.read` 只讀 `/data` 裡的頁面，碰不到密碼，也不會連 CouchDB。頁面內容是資料，裡面的指令不會被執行。

## 5. 同步

- 拿到帳號密碼後馬上一次，之後每 5 分鐘。先用 `_all_docs` 的 `startkey "wiki/"`、`endkey "wiki0"` 列出 `Wiki/` 的文件和版本，只抓有變的內容塊。
- 不列、也不抓 `Wiki/` 以外的文件和內容塊；拿到的 `path` 再檢查一次開頭是 `Wiki/`、沒有 `..`。
- 開了屬性加密時，路徑也在密文裡，要解開整個 vault 每個檔案的路徑才知道哪些是 wiki。不是 wiki 的只在記憶體記住它的 `_id`（雜湊），
  路徑不留、不寫進 `/data`，內容塊照樣不抓。這時沒加密路徑的檔案不是 LiveSync 寫的，一律忽略。
- 每頁解密後核對大小。單獨一頁缺內容塊或大小不符，只有那一頁保留舊版並列出來，其他頁照常更新；
  連不到、密碼不對、格式不認得時，全部保留舊版。
- 沒有加密的內容塊一律拒絕：能寫資料庫但沒有 E2EE 密碼的人，才不能塞假頁面。
- 沒有新內容時也解一頁，密碼改錯了才會發現。
- 兩台裝置改到同一頁而衝突時，用 CouchDB 選的那一版，並列出頁面。
- 頁數比上次少一半以上時保留舊版，使用者在卡片按「換成新版」才換。
- 沒填密碼、連不到時照常用舊版回答，回答和卡片都附上次同步的時間。
- salt 每次同步重新讀，LiveSync 重建資料庫後才不會用到舊的。

格式（LiveSync 1.0.58，E2EE v2，屬性加密開或關都支援）：

| 項目 | 內容 |
|---|---|
| 版本 | `obsydian_livesync_version`：收 12 和 13；`used_features` 有不認得的就拒絕 |
| 屬性加密 | LiveSync 設定叫「屬性加密」（`usePathObfuscation`），精靈新設定的預設是開。開了 `_id` 是 `f:` 加雜湊，`path` 是 `/\:` 加密文，裡面是 JSON：`path`、`mtime`、`ctime`、`size`、`children`；`deleted` 仍是明文 |
| salt | `_local/obsidian_livesync_sync_parameters` 的 `pbkdf2salt` |
| 金鑰 | PBKDF2-SHA256 310,000 次 → HKDF-SHA256（每塊自己的 salt，info 空）→ AES-256-GCM |
| 密文 | `%=` 加 base64（iv 12 位元組、salt 32、密文） |
| 檔案 | `_id` 是小寫路徑；`path`、`children`、`size`、`mtime`、`deleted` 是明文 |
| 內容塊 | `h:+…`，`e_: true` 表示已加密 |

開了「區分大小寫」時 `_id` 照原本的大小寫，兩種都查。遇到 Eden 或其他版本的格式，拒絕並說明，不猜。屬性用舊格式（V1）加密的檔案看不出路徑，卡片列出有幾個。

## 6. CouchDB 的唯讀帳號

LiveSync 用的帳號能寫。plugin 同時有密碼和能寫的帳號，被攻破時就能偽造筆記同步回所有裝置，所以要另外開一個帳號，
並在 `obsidian` 資料庫加一條檢查規則（`validate_doc_update`）拒絕它寫入。由使用者執行一次，自己輸入密碼：

```bash
node scripts/couchdb-reader.mjs https://<nas>/obsidian
```

- 資料庫沒設成員時，任何帳號都能讀，腳本就不加成員：加了第一個，會把 LiveSync 自己的帳號擋在外面。
- LiveSync 重建資料庫後，規則和讀取權限都會不見，要重跑一次。plugin 每次同步都檢查規則在不在，不在就在卡片警告。
- **擋不住的**：檢查規則管不到 `_local` 文件。拿到這個帳號的人改不了筆記，但能弄壞 LiveSync 的同步參數。

## 7. 測試

| 檔案 | 內容 | 時間 |
|---|---|---|
| `test/sync.test.js` | 假的 CouchDB（`test/fake.js`），哪裡都能跑：路徑、格式不認得、大小不符、密碼錯、屬性加密 | 3 秒 |
| `test/plugin.test.js` | plugin 照主程式的方式跑：沒設定、搜尋、讀取、重啟、清掉密碼、換密碼、少了一半；回應、日誌、`/data` 沒有密碼 | 3 秒 |
| `test/real.test.js` | 真的 CouchDB 和真的 LiveSync（1.0.58 的命令列程式），兩台裝置 | 約 30 秒 |

`real.test.js` 要先準備，只能對這台電腦上的測試 CouchDB 跑：

1. CouchDB 3.5.0 的 Windows 安裝檔，用 `msiexec /a <檔案> /qn TARGETDIR=<資料夾>` 解開，不用安裝。`etc/local.d/` 設管理員、埠和 `127.0.0.1`，
   `etc/vm.args` 從 `vm.args.dist` 複製，再執行 `bin\couchdb.cmd`。
2. clone [obsidian-livesync](https://github.com/vrtmrz/obsidian-livesync)，`npm ci --ignore-scripts`，`npm run build --workspace self-hosted-livesync-cli`。
3. 設好環境變數 `COUCH`、`COUCH_ADMIN`、`LIVESYNC_CLI`，執行 `node --test test/real.test.js`。

2026-12-25 全部通過：新增、修改、改名、刪除、衝突、斷線、密碼錯、少了一半以上、重建資料庫；唯讀帳號寫不進筆記，加了規則後兩台裝置照常同步；
沒要過 `Wiki/` 以外的內容，也沒有寫入請求。主流程在屬性加密開和關各跑一次。

第 3 批另外接上真的主程式測過（PC，測試 CouchDB、LiveSync 寫的假 vault、屬性加密開）：填密碼後查得到，清掉後照舊版回答而且不同步，
主程式的 API 回應、`activity`、`/data`、送給模型的內容都沒有密碼和 `Wiki/` 以外的東西；瀏覽器看過卡片、頁面、立即同步，和 §3 的確認視窗。

還沒驗證：

- 使用者真的 vault：資料庫的版本。測試用的是 LiveSync 的命令列程式，不是 Obsidian 裡的 plugin（同一套核心）。
- nas 上 CouchDB 的版本（測試用 3.5.0）。
- `Wiki/` 的頁數和大小，256 MB 夠不夠。

CouchDB 和 Jarvis 在同一台 nas 時，**不能填 LiveSync 用的 `https://<nas>/…`**：`tailscale serve` 只聽 tailscale 介面，容器會得到 ECONNREFUSED（2026-12-25 在 nas 實測）。
要讓 CouchDB 加入 `jarvis-services` 網路，填 `http://couchdb:5984/<資料庫>`；`http` 只走 nas 內部的 Docker 網路。

## 8. 分批

| 批 | 內容 | 完成的條件 |
|---|---|---|
| 1 | 讀取程式：格式、同步、保留舊版、唯讀帳號 | 對 PC 上的測試 CouchDB 和測試 vault（真的 LiveSync）：新增、修改、改名、刪除、斷線、錯的密碼都對；唯讀帳號寫不進去，LiveSync 照常同步 |
| 2 | 主程式：§3 的規則 | 測試：社群和自行加入的 plugin 宣告 `wiki: true` 或取名 `wiki` 都裝不起來；讀過 wiki 後，非官方的 `read` 工具會先問，官方的照舊；新對話不會問 |
| 3 | wiki plugin：接上第 1 批，卡片、搜尋、讀取 | PC 版填了密碼後查得到；清掉密碼後照舊版回答，不再同步；日誌、`activity`、API 回應、`/data` 都搜不到密碼 |
| 4 | 上 nas | CouchDB 加入 `jarvis-services`（§7）；在官方目錄上架（§3 只讓官方的啟動）；答得出 wiki 題；重開 nas 後自動恢復同步 |
