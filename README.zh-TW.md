# Kynro

[English](README.md) | **繁體中文**

[![Node.js >= 24.12](https://img.shields.io/badge/node-%3E%3D24.12-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Runtime Dependencies: 0](https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg)](THIRD_PARTY_NOTICES.md)
[![Status: Public Beta](https://img.shields.io/badge/status-0.1.0--beta.0-orange.svg)](docs/release-checklist.md)

**指揮一隊 AI 一起寫程式的 CLI**：在一個終端機說出你的目標，由可以隨時更換的 **Master** 統籌多個官方 AI 編程工具（**OpenAI Codex**、**Antigravity**，以及實驗性的 **Claude Code**）。成員在各自的 Git worktree 工作，互相審查，並受安全規則限制；工作記錄存放在你的電腦，當機後也可以恢復。

![左邊是 Kynro，右邊是四位成員各自的監看畫面：planner 已完成，designer 和 implementer 正在工作，reviewer 等待中](docs/images/zh-TW/team-monitors.png)

*一個團隊，每位成員各有一個監看畫面：在 tmux 內執行 `kynro --monitors`。不加這個選項，所有進度會顯示在同一個視窗。圖中 AI 的回答是示範用的預設內容。*

**第一次使用 Kynro？** 請看逐步教學：[繁體中文](docs/TUTORIAL.zh-TW.md) | [English](docs/TUTORIAL.md)

---

## 為什麼用 Kynro？

多數多代理工具要麼靠擷取終端機畫面，容易出錯；要麼要求另外的 API key，用不到你已訂閱的方案。Kynro 的做法不同：

- **Master 可以更換，也會自動接手**：任何支援的 AI 都可以帶隊、寫程式和規劃，並在中途把工作交給另一個供應方。單調遞增的 `master_epoch` 確保同一時間只有一個指揮者，舊 Master 重新連線也不會搶着派工。
- **只用官方登入**：在精簡過的環境中使用官方介面（`codex app-server`、`agy acp`、`claude stream-json`），不會注入、讀取或轉送供應方的 API key。
- **沒有第三方執行期依賴**：以嚴格模式的 TypeScript 和 Node.js `>=24.12` 內建的 `node:sqlite` 寫成，不需要 `node-gyp`。在 macOS 和 Linux 都可以用 `npm ci --ignore-scripts` 安裝。
- **預設使用標準安全模式**：讀寫專案檔案和執行認可的測試指令可以直接進行；安裝套件、`git commit`、`git push` 和破壞性指令每次都要你批准；私人憑證（`.env`、`~/.ssh`、`~/.codex`、`.git/`）和指向專案外的 symlink 一律拒絕。
- **由一句要求做到匯報**：用選單挑選團隊，然後像聊天一樣說出需求。只有答案會改變成品時，Master 才會用選項問你。之後團隊自行規劃、設計、寫程式、測試和審查，失敗會重試，最後向你匯報。
- **各自工作，安全寫入**：團隊（`/dev`）在獨立的 Git worktree 修改，檔案由中央統一分配。合併後的修改先在暫存副本驗證，再逐個檔案寫入，並留有可在當機後恢復的記錄。`HEAD`、Git staging index 和你同時做的修改都不受影響。
- **可選的背景模式**：預設在前景執行，離線就會暫停。用 `/background <分鐘> --confirm` 明確開啟後，關閉終端機仍會繼續已批准的工作，之後用 `/resume` 重新連線。

---

## 實際畫面

以下是兩個供應方的四個模型一起製作倒數頁面。畫面來自真實的 CLI；AI 的回答和額度數字是示範用的預設內容。Kynro 的介面文字是英文，AI 會用你的語言回答。

**1. 為每位成員選擇 AI 和模型。** 輸入 `/dev`。由第二位成員開始，人數足夠就可以隨時開始。

![為第三位成員選擇 AI 和模型，或以兩位成員開始](docs/images/zh-TW/choose-models.png)

**2. 為每位成員選擇角色。** 從清單選，或輸入自己取的名字。按 `Tab` 可把成員切換到 Plan mode，只做規劃。

![為第二位成員選擇角色](docs/images/zh-TW/choose-role.png)

**3. 說出你想要什麼。** 只有答案會改變成品時，Master 才會問你，並附上建議答案。

![Master 詢問頁面的日期從哪裏來，並附上建議答案](docs/images/zh-TW/questions.png)

**4. 其餘交給團隊。** 成員在各自的副本同時工作。測試通過，並由作者以外的人審查後，才會改動你的檔案。

![團隊工作中：planner 完成後，designer 和 implementer 同時進行](docs/images/zh-TW/team-parallel.png)

![reviewer 檢查一個已通過測試的任務](docs/images/zh-TW/review.png)

**想看每位成員在做什麼？** 在 macOS 用 `kynro --monitors` 啟動，每位成員會有自己的終端機視窗，各自負責不同崗位。

![主視窗下方有四個終端機視窗：planner 規劃、designer 設計、implementer 寫程式、reviewer 審查](docs/images/zh-TW/team-windows.png)

*每個視窗的內容都來自真實的監看程式；視窗外框和排列是為這張圖繪製的。*

**5. 收到匯報。** 內容包括做了什麼、怎樣執行，以及團隊沒有問你而自行決定的事情。是否 commit 由你決定。

![匯報：總結、檔案、測試和審查者](docs/images/zh-TW/done.png)

---

## 架構概覽

```text
CLI / 互動介面 (apps/cli)
  ↕  私有 Unix domain socket（資料夾 0700、socket 0600、token 驗證、單一控制者）
本機 Session Worker (apps/worker)
  ├── SessionStore      (packages/store)     單一寫入者的 SQLite、migration 與回復、outbox、artifact、防重複執行記錄
  ├── PolicyEngine      (packages/policy)    標準安全模式、封鎖憑證與 symlink、綁定批准內容、資料範圍過濾
  ├── WorkspaceManager  (packages/workspace) 獨立 Git worktree、檔案分配、三方合併暫存、有記錄的安全寫入
  ├── Core Orchestrator (packages/core)      Master epoch、/dev 團隊規劃、DAG 排程、可靠訊息、自動接手
  └── Adapter Registry  (packages/adapters)  Codex App Server | Antigravity ACP | Claude Stream JSON（實驗性）| 自訂
```

---

## 事前準備

| 需求 | 說明 |
| --- | --- |
| **作業系統** | macOS 或 Linux（WSL2 屬實驗性；原生 Windows 計劃在 beta 之後支援） |
| **Node.js** | `>=24.12`（已在 Node 24 LTS 和 Node 26 測試） |
| **Git** | `>=2.25`（團隊必需；在沒有 Git 的資料夾，`/dev` 會提供設定選項） |
| **官方 CLI** | `codex`、`agy`、`claude` 至少一個，並已用官方方式登入。建議準備兩個，方便互相審查和接手 |

### 支援的供應方

| 供應方 | CLI 介面 | Phase 5 Beta 級別 | 官方登入 | 讀取額度 |
| --- | --- | --- | --- | --- |
| **Codex** (`codex`) | `codex app-server --stdio` | **主要** | `codex login`（ChatGPT） | 支援 |
| **Antigravity** (`agy`) | `agy acp` | **主要** | `agy login`（Google OAuth） | 支援 |
| **Claude Code** (`claude`) | `claude -p --input-format stream-json` | **實驗性** | `claude auth login`（claude.ai） | 第一次對話後 |

版本範圍和條款限制，請看[供應方能力與授權表](docs/providers/matrix.md)（英文）。

---

## 安裝

### 方法 1：由原始碼安裝（目前建議）

```sh
git clone https://github.com/LucasY12138/Kynro.git
cd Kynro
npm ci --ignore-scripts
npm run build
```

想在任何資料夾都可以使用 `kynro` 指令：

```sh
npm link
kynro help
```

### 方法 2：用 npm 安裝（beta 發佈後）

```sh
npm install -g kynro@beta
```

---

## 快速開始

### 1. 檢查官方 CLI 和登入狀態

開始前先執行診斷。這不會向 AI 發送提示，也不會使用 API key：

```sh
kynro doctor
# 沒有全域指令時：npm run doctor
```

如果有 CLI 未安裝或未登入，可以查看官方登入步驟：

```sh
kynro connect codex
kynro connect agy
```

### 2. 開始互動 session

在任何專案資料夾執行 `kynro`（或加上 `--cwd <路徑>`）：

```sh
cd /path/to/your-project
kynro
```

Kynro 會以全螢幕打開，離開後終端機會恢復原來的內容。輸入框下方顯示已連線的 AI，以及 5 小時和每週的剩餘額度（`*` 是 Master，`↻` 是重設時間）。Claude Code 只會在對話期間回報額度，所以第一次對話前顯示 `—`。

| 按鍵 | 作用 |
| --- | --- |
| `Enter` / `Ctrl+J` | 送出 / 換行（終端機支援的話，也可用 `Shift+Enter`） |
| `/` | 按名稱或用途搜尋指令。用 `↑` `↓` 選擇，`Enter` 確認，`Tab` 補全 |
| `↑` `↓` | 之前的輸入（存放在 `.kynro/history`，已辨識的密鑰會被遮蓋） |
| `Esc` 或 `Ctrl+C` | 中斷正在進行的對話或團隊工作 |
| `y` / `n` / `Esc` | 允許、拒絕或稍後決定待批准的動作 |
| 滑鼠滾輪、`PgUp` / `PgDn` | 捲動對話 |
| 按兩次 `Ctrl+C`，或 `Ctrl+D` | 離開 |

如果選用的 AI 不可用，按 `Enter` 選擇另一個或查看設定步驟，草稿會保留到你送出為止。搜尋 `/login` 可以找到 `/connect`，搜尋 `/history` 可以找到 `/resume`。全螢幕的 session 選單可按要求、AI 和 session ID 篩選。用 `/approvals` 處理之前未決定的批准。

想把輸出保留在終端機的捲動記錄，用 `kynro --no-alt-screen` 或設定 `KYNRO_ALT_SCREEN=never`。在 Zellij 或小於 40×10 的終端機會自動採用這個方式。設定 `KYNRO_MOUSE=off` 後，選取文字時不用按住輔助鍵。

也可以指定開始時的 Master，或恢復之前的 session：

```sh
kynro --provider agy
kynro --session sess_xxxxxxxx
```

### 3. 單一 AI 寫程式，隨時更換 Master

```text
kynro> 修正 src/auth.ts 的差一錯誤，並執行單元測試
kynro> /model
kynro> 檢查剛才的登入修正有沒有遺漏邊界情況
kynro> /model codex
kynro> /usage
```

單獨輸入 `/model` 會列出已登入的 AI 和各帳號可用的模型；`/model <供應方>/<模型>` 則直接切換。每次切換前都會檢查登入狀態、專案的 `allowedProviders`、能力和超額費用保護。檢查不通過時，現有 Master 保持不變。

### 4. 團隊模式（`/dev`）

**組隊。** `/dev` 會先問第一位成員的模型，再問角色，然後到下一位。不需要更多人時，選 **Start with N members**；想省略問題，選最上面的 **Recommended team**。兩位成員可以使用同一個供應方（`codex#1`、`codex#2`）。

![四人團隊，每人有自己的角色和模型](docs/images/zh-TW/team-members.png)

**然後直接說出需求。** 一般文字會交給 Master，由它回答，或安排團隊工作：

1. **需要時才提問。** 如果你沒有說明某件會改變成品、而專案中又找不到答案的事情（例如用哪個資料庫），Master 會問最多三條問題，每條都有建議答案。較小的事情由它決定，並列在匯報中。
2. **規劃。** `planner` 閱讀專案的臨時副本並拆分工作。沒有 planner 時由 Master 規劃。
3. **套件。** 計劃需要新的 npm 套件時，你要先批准 `npm install` 指令。
4. **執行、測試、審查。** 成員在各自的副本寫程式並執行測試。`reviewer` 對照計劃檢查每項修改，通過後才寫入你的檔案。沒有 reviewer 時，由不是作者的 `lead` 或 `general` 成員審查；再沒有的話，由 Master 審查。
5. **修正。** 測試失敗或審查不通過，會連同原因交回作者。每個任務最多嘗試三次。由多個任務組成的工作，最後還會對照你原本的要求整體審查一次。
6. **匯報。** 檔案、測試、審查者和未完成事項都來自 Kynro 自己的記錄；Master 補上總結和執行方法。不會替你 commit。

隨時按 `Esc` 中斷。團隊提早停下時，選單會列出可以怎樣做，也可以用 `/run --all` 繼續。`/solo <訊息>` 會略過團隊，直接找 Master。

**想每次先檢查計劃？** 用 `/settings confirm-plan on`。團隊寫好計劃後會停下來，讓你閱讀、修改或放棄。

![計劃等待批准，可以執行、查看、修改或放棄](docs/images/zh-TW/master-plan.png)

**角色和 mode。** 角色決定成員怎樣工作：`planner` 只規劃，`reviewer` 只審查，`designer` 寫設計檔案供之後的任務使用，`implementer`、`frontend`、`backend` 和 `qa` 寫程式，`lead` 和 `general` 既寫程式也審查。在角色清單輸入新名字就可以自訂角色，或用 `/role add 資安審查 review 檢查注入攻擊和洩漏的密鑰`。**Plan mode** 讓任何成員只做規劃；有第二位規劃者時，會先由其對計劃提出意見才定稿。之後可用 `/team` 更改模型、角色和 mode。

同樣的步驟也可以用指令完成，適合 inline 模式或逐步操作：

```text
kynro> /dev codex:planner codex:implementer agy:backend:plan agy:reviewer
kynro> /plan --auto 在 frontend.ts 和 backend.ts 實作登入
kynro> /plan --show
kynro> /run --all
```

`/run --all` 會執行、審查並寫入整個計劃。想完全自己控制，用 `/run --ready` 執行一批、`/run <taskId>` 執行一個任務，再用 `/review <taskId> <reviewerId>` 審查並寫入。`/chat agy#1 …`、`/broadcast …` 和 `/discuss …` 可以跟成員溝通。

**團隊可以處理什麼？** Git 專案中的文字檔案，測試要在 Node 上執行。未 commit 的修改也會包括在內，所以可以連續提出要求，不用每次先 commit。

| 你的 `package.json` | Kynro 執行什麼 | 限制 |
| --- | --- | --- |
| 沒有 `test` script，或只是 `node --test …` | `node --test`，沿用你的參數 | Node 權限模型：只能讀取專案副本和 `node_modules`，不能寫檔或啟動程式。Node 24 不會封鎖網絡，較新的版本會 |
| 其他 `test` script（Vitest、Jest、先建置再測試等） | 在專案副本執行 `npm test`，最長 5 分鐘 | **沒有限制，以你的使用者權限執行**，跟單人模式相同 |

新套件用 npm 安裝。使用 pnpm、Yarn 或 Bun 的專案，Kynro 會列出需要的套件，由你自行加入。

預設在主終端機查看進度。用 `kynro --monitors` 啟動，macOS 會為每位成員開啟獨立視窗，tmux 則在旁邊分格顯示。只想這次略過，用 `/dev --no-terminal` 並指明角色。

> **驗證保證**：作者審查自己的工作（`reviewer === author`）、測試失敗、虛報完成，以及修改後已過時的 diff，全部自動拒絕。

### 5. 批准、背景模式與恢復

影響較大的動作（例如 `npm install`、`git commit`、`git push` 和破壞性指令）會先暫停，並顯示批准卡，列出完整指令、範圍和拒絕後的結果：

```text
kynro> /approve appr_xxxxxxxx
kynro> /deny appr_xxxxxxxx 還未準備好 commit
```

想關閉終端機後繼續已批准的工作（必須自行開啟）：

```text
kynro> /background 30 --confirm
```

之後在另一個終端機重新連線：

```sh
kynro sessions
kynro --session <sessionId>
```

---

## 指令參考

### 一般終端機的指令

| 指令 | 說明 |
| --- | --- |
| `kynro` | 在目前資料夾開始互動介面 |
| `kynro doctor` | 檢查官方 CLI、版本、登入、能力和額度 |
| `kynro connect [provider]` | 顯示官方登入方法並重新檢查 |
| `kynro status` | 顯示目前 session、團隊成員和待批准事項 |
| `kynro usage` | 查詢額度（沒有資料時顯示 `Unknown`） |
| `kynro sessions` | 列出專案已儲存的 session |
| `kynro run "<要求>"` | 執行一次要求並顯示總結 |
| `kynro --cwd <資料夾> ...` | 指定專案資料夾 |
| `kynro --provider <名稱>` | 選擇開始時的 Master（`codex`、`agy`、`claude`） |
| `kynro --session <id>` | 連線或恢復指定的 session |
| `kynro --no-alt-screen` | 不使用全螢幕，把輸出保留在捲動記錄 |
| `kynro --monitors` | 為每位團隊成員開啟監看畫面（macOS 或 tmux） |

### Kynro 內的指令

| 類別 | 指令 |
| --- | --- |
| **診斷與登入** | `/help`、`/doctor`、`/connect [provider]`、`/status`、`/usage` |
| **Master 與設定** | `/model [provider[/model]]`、`/settings [forbid-extra-cost on\|off \| allow-experimental on\|off \| confirm-plan on\|off \| allow-provider <name>]` |
| **團隊與規劃** | `/dev [provider[/model][:role[:plan]] ...\|--init-git]`、`/agents`、`/team [model\|role\|mode <instanceId> <value>]`、`/role [add <name> <mode> <text>\|remove <name>]`、`/solo <message>`、`/plan [--auto <goal>\|--show\|--discard\|login\|<task>]`、`/run [--all\|--ready\|<taskId> [files]]`、`/assign <taskId> <instanceId>`、`/tasks` |
| **溝通與審查** | `/chat <instanceId> <msg>`、`/broadcast <msg>`、`/discuss <topic>`、`/review <taskId> <reviewerId>` |
| **批准與生命週期** | `/approvals`、`/approve <id>`、`/deny <id> [reason]`、`/background [minutes] --confirm`、`/resume [sessionId]`、`/stop`、`/quit` |

---

## 標準模式的安全規則

| 動作 | 預設處理 | 備註 |
| --- | --- | --- |
| 讀寫專案檔案 | **允許** | 只限專案資料夾；指向外面的 symlink 會被封鎖 |
| 唯讀的 Git 指令和測試 | **允許** | 例如 `git status`、`git diff`、`npm test`、`node --test`、`tsc`、`pytest`、`go test`。專案自己的 `npm test` script 沒有沙箱 |
| 安裝套件 | **需要批准** | `npm install`、`yarn add`、`pip install`、`cargo add`、`brew install` |
| `git commit` / `git push` | **需要批准** | Kynro 只寫入未 stage 的修改；是否 commit 和 push 由你決定 |
| 破壞性指令 | **需要批准** | `rm -rf`、`git reset --hard`、`git clean -f`、`chmod 777` |
| 私人憑證和 `.git/` | **拒絕** | `.env`、`~/.ssh`、`~/.aws`、`~/.codex`、`~/.claude`、`*.pem`、`*.key` |
| 由不可信文字觸發的 shell 指令 | **拒絕** | 訊息和 artifact 一律當作不可信資料 |

每次批准**只能用一次**，並綁定 `actor`、`command`、`args`、`cwd`、`package.json` scripts 的 hash 和有效期限。任何一項改變，批准就會自動失效。

---

## 使用建議

1. **先執行 `kynro doctor`**：確認哪些 CLI 已登入、版本是否在已驗證範圍（未知版本會自動停用高風險修改），以及剩餘額度。
2. **想更快，就用 `/dev` 指明角色**：例如 `/dev codex:backend agy:frontend`，兩個 AI 在各自的 worktree 同時工作，驗證前不會碰你的檔案。
3. **需要時用同一供應方開多位成員**：`/dev codex:backend codex:frontend` 會建立 `codex#1` 和 `codex#2`，各有自己的 worktree，負責的檔案不會重疊。
4. **保持 `forbid-extra-cost on`（預設）**：避免切換 `/model` 或自動接手時意外產生超額費用。供應方不能排除超額收費時，Kynro 會略過它或安全暫停。
5. **了解 `experimental` 的意思**：Claude Code，以及不在已驗證範圍的 Codex 和 Antigravity 版本，都屬於實驗性。它們可以加入，但不能直接修改檔案或執行指令（`highRiskDisabled=true`）。在團隊中這已足夠，因為修改由 Kynro 寫入。Claude 不能閱讀專案，所以不能做 planner。請先看供應方的條款；想停用這些 AI，用 `/settings allow-experimental off`。
6. **窄視窗和螢幕閱讀器**：少於 72 欄時自動改用逐行版面，而且不會只靠顏色表達狀態（`[OK]`、`[WARN]`、`[ERR]`、`[PENDING]`）。
7. **自動備份 SQLite**：更新資料庫結構前，會先儲存 `.kynro/kynro.db.bak.<timestamp>`。資料庫損毀時會以唯讀模式打開，不會覆蓋資料。

---

## 更新、回復與移除

- **更新（原始碼）**：`git pull && npm ci --ignore-scripts && npm run build`
- **更新（npm）**：`npm install -g kynro@beta`
- **回復**：安裝之前的版本（`npm install -g kynro@<prev-version>`），或還原 `.kynro/kynro.db.bak.<timestamp>`。
- **移除**：
  ```sh
  npm unlink -g kynro   # 用 npm link 安裝的話
  # 或：npm uninstall -g kynro
  rm -rf .kynro         # 可選：刪除本機的 session 資料庫和 artifact
  ```
  > 刪除 `.kynro/` 不會刪除 `codex`、`agy` 或 `claude` 在供應方保存的記錄。

---

## 開發與驗證

```sh
npm ci --ignore-scripts   # 全新安裝，不執行原生 script
npm run build             # 以嚴格 TypeScript 建置
npm run typecheck         # 檢查所有型別，包括 Phase 0
npm run test:all          # 所有自動測試
npm run release:gate      # 完整的發佈前檢查，包括 npm pack --dry-run
```

---

## 文件

除教學外，以下文件為英文。

- [新手完整教學](docs/TUTORIAL.zh-TW.md)
- [架構概覽](docs/architecture.md)與[架構決策記錄（ADR）](docs/adr/)
- [供應方能力與授權表](docs/providers/matrix.md)
- [平台相容性與發佈](docs/compatibility.md)
- [疑難排解](docs/troubleshooting.md)
- [發佈檢查清單與已知限制](docs/release-checklist.md)
- [自訂 adapter 範例](examples/custom-adapter/)
- [Phase 0 可行性記錄](PHASE0.md)
- [安全政策](SECURITY.md) | [貢獻指南](CONTRIBUTING.md) | [第三方聲明](THIRD_PARTY_NOTICES.md)

## 授權

[MIT](LICENSE)
