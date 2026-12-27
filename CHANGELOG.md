# 變更記錄

VP Studio 各版本的變更。格式依 [Keep a Changelog](https://keepachangelog.com/zh-TW/1.1.0/)：每個版本分「新增、變更、修正」，使用者看得到的改變寫在前面。尚未發布的變更放在「未發布」，發布時改成版本號與日期。

## 0.2.67（2026-12-27）

### 變更

- 釘選的 QBox 改為 VP Studio 分支的 `v7.4.5-vp19`（perf 1.15.0、sim agent 0.25.0、五個新的周邊模組、裝置發起的存取不再帶錯的延遲），內附的元件目錄由它重新產生。0.2.66 的緩衝槽與重複的幀、`dram_ctrl` 的讀寫切換與 bank group、新周邊、函式追蹤的虛擬時鐘從這個 tag 起可用。
- 獨立版（AppImage）與手冊跟上 0.2.66。

## 0.2.66（2026-12-27）

要 QBox VP Studio 分支比 `v7.4.5-vp18` 新的建置（perf 1.15.0、sim agent 0.25.0、新的周邊模組）；釘選的 QBox 還沒有改。虛擬螢幕與 Import Register Table 不需要新的 QBox。

### 新增

- **管線各級之間的緩衝區，與固定節拍的輸出**（perf 1.15.0，`traffic_gen`）：`job_slots` 是這個 master 和它前面每一級之間有幾個緩衝區（2 是雙緩衝）：前一級開始一個工作前要有空的緩衝區，否則等待；`job_repeat` 讓有 `after` 的 master 每個 `job_period_ns` 都做一個工作（顯示器的掃描輸出）：取前面完成的最新一個，更舊的略過，沒有新的就再做一次上一個（重複的一幀），判定因此不合格。Performance 面板的 Jobs 表多了 Buffers、Waited for a buffer、New、repeated、Skipped；統計檔的 `jobs` 多 `slots`、`repeat`、`shown`、`repeated`、`skipped`、`blocked`、`blockedNs`。範例 `pipeline-buffers.perfsweep.json`（Create Performance Example）：不限、雙緩衝、三緩衝各在三種 CPU 流量下重複了幾幀。
- **Import Register Table…**（Models 組）：把暫存器表（CSV 或從試算表複製的 tab 分隔文字；檔案或剪貼簿）變成平台裡的替身、建模精靈的新模型、既有模型的暫存器，或某個模組型別的暫存器描述。欄位以標題列的名稱辨認、順序不拘：`name`、`offset`（必要），`reset`、`access`（rw、ro、wo；w1c 這類當 rw 並提醒）、`size`（bytes）或 `width`（bits）、`fields`（`EN[0]; MODE[3:1]`）或一列一個欄位的 `field`＋`bits`、`description`；數字可以寫 `0x10`、`10h`、`8'h10`。替身：唯讀的暫存器與唯讀的欄位保持重置值（`writeMask`），64 位元的拆成 `_lo`、`_hi`；選 router、輸入名稱與位址（和既有的區段重疊會擋下）。取代既有替身的暫存器時，名稱沒變的保留它的反應。IP-XACT 匯入也多了這兩個去處。SystemRDL 請先用 PeakRDL 轉成 IP-XACT 或 CSV。
- **`dram_ctrl` 的讀寫切換與 bank group**（perf 1.15.0）：`tRTW`、`tWTR`（資料匯流排在讀與寫之間的空檔）、`bank_groups`、`tCCD_L`（同一組的 column 指令間隔），預設都是 0，也就是以前的行為；設了讀寫切換時排程器先挑同方向的請求（`keep_direction`、`direction_batch`）。Memory 表下方寫出匯流排轉向幾次、空檔共多久。範例 `ddr-kinds.perfsweep.json`（Create Performance Example）：同一份流量在原本的 DDR4-3200、加上這些時間的 DDR4-3200、與一組 LPDDR5-6400 的估計值上各跑一次；LPDDR5 的數字沒有對照過實際顆粒，混合流量的結果也取決於批次策略，只能當第一輪估計。
- **虛擬螢幕**（Show Virtual Screen，Analysis 組；不需要新的 QBox）：平台檔多一段 `screen`（`address`、`width`、`height`、`format`：x8r8g8b8、a8r8g8b8、x8b8g8r8、a8b8g8r8、r8g8b8、r5g6b5，選填 `stride`、`bus`），指出客體記憶體裡的一塊 frame buffer；模擬執行時經 sim agent 讀出來畫在面板上（更新頻率可選，Save PNG…）。平台裡不需要顯示器的模型。產生的 device tree 會多 `simple-framebuffer` 節點並保留那段記憶體，Linux 的主控台與 `/dev/fb0` 就在上面（Ubuntu 22.04 實測）。命令列：步驟 `--screenshot FILE`、`--screen-is FILE[,N]`（和先前的截圖比對，不同就失敗並另存 `.actual.png`）。QBox 分支的範例 `platforms/example-soc/screen.platform.json`。
- **再五個 Linux 有現成驅動的周邊**（要比 `v7.4.5-vp18` 新的 QBox 分支）：`qemu_sbsa_gwdt`（看門狗，`arm,sbsa-gwdt`）、`qemu_pl181`（SD／MMC，`blkdev_str` 是卡片的映像檔）、`qemu_imx_i2c`（I2C 主控）與掛在它上面的 `qemu_tmp105`（溫度感測器，`temperature_mc` 執行中可改）、`qemu_at24c`（EEPROM）。元件目錄有它們，device tree 節點自動產生（看門狗的兩個 frame、SD 卡的 3.3 V 電源、I2C 的子節點）。Ubuntu 22.04 實測五個驅動都載入、讀寫正確。
- **合一時間軸**（Export Unified Timeline (Perfetto)…，Analysis 組；`vp-run --save-timeline FILE`）：把 sim agent 手上的函式呼叫、例外與中斷、匯流排存取、訊號變化寫成一份 Chrome trace 檔，丟進 ui.perfetto.dev 就在同一條時間軸上：每顆 CPU 一條軌（函式是區段、例外與中斷是標記），每個探針一條存取軌，每條訊號一條電位軌。時間都是客體的虛擬時鐘；函式追蹤從 sim agent 0.25.0 起才記這個時鐘，較舊的 agent 的函式追蹤會略過並說明。Ubuntu 實測：中斷進入的標記到核心中斷處理函式的呼叫，多數相隔幾微秒。命令列加 `--probes` 時會把裝置與訊號的探針打開記錄（記憶體的不開）。
- **緩衝區水位隨時間的變化，與兩張時間圖對照**：有 `buffer_bytes` 的 master 在 Over time 多一項「buffer (lowest fill)」（統計檔 `check.buffer.level`：每個時間格的最低水位，佔緩衝區的比例；source 是最高）。Over time 旁多了 Compare with：選第二項，兩張圖上下排在同一條時間軸上，看某個 master 斷流的那一刻是誰的流量衝高。

### 修正

- 裝置自己發起的存取（`qemu_pl330` 的 DMA 經 `global_peripheral_initiator`、SMMU、PCIe host）在交易追蹤裡的時間是實際的兩倍：QBox 把 SystemC 時間當成交易的延遲傳下去，探針又加了一次。QBox 分支修正（比 `v7.4.5-vp18` 新）。

## 0.2.65（2026-12-27）

### 變更

- 釘選的 QBox 改為 VP Studio 分支的 `v7.4.5-vp18`（perf 1.14.0、sim agent 0.24.0、`panel_io` 1.0.0），內附的元件目錄由它重新產生。0.2.64 的虛擬面板、分支覆蓋率、位置無關程式的覆蓋率、跨時脈的 FIFO 從這個 tag 起可用。
- 獨立版（AppImage）與手冊跟上 0.2.64。

### 修正

- `qemu_pl061` 的輸出接到 SystemC 訊號（替身、虛擬面板）時模擬器啟動就卡住：`v7.4.5-vp18` 修正。元件目錄工具認得由訊號 socket 衍生的類別，這些輸出在目錄裡仍是訊號輸出；兩端都在 QEMU 的這種線仍不放訊號探針。

## 0.2.64（2026-12-27）

要 QBox VP Studio 分支比 `v7.4.5-vp17` 新的建置（sim agent 0.24.0、perf 1.14.0、`panel_io`）；釘選的 QBox 還沒有改。

### 新增

- **虛擬面板**（`VP Studio: Show Virtual Panel`，Analysis 組）：平台中型別 `panel_io` 的模組，`in_N` 接要看的訊號（GPIO 輸出、中斷線、替身的訊號），`out_N` 接要驅動的訊號（GPIO 輸入）。面板把前者畫成燈、後者畫成按鍵（按住才是 on）與開關，模擬執行中即時更新；兩次更新之間閃過的燈會標成 blinked。模組的 `"panel"` 段可以給名稱、顏色、`activeLow` 與說明，沒寫時每個接了線的埠各是一個燈或開關。面板讀寫的是模組的三個參數（`levels`、`edges`、`drive`），所以腳本也能按按鍵（`vp-run --exec`）。範例：QBox 分支的 `platforms/example-soc/panel.platform.json`（PL061 接四個燈、一個開關與一個按鍵）。
- **分支覆蓋率**：Code Coverage: Start Recording 多一個選擇「也記錄每個條件分支往哪邊走」（`vp-run --coverage-branches`；需 sim agent 0.24.0）。報告多出看到的分支結果數（每個條件分支有 taken 與 not taken 兩個結果）、兩邊都走過、只走過一邊與沒執行到的分支數，列出還有結果沒看到的函式與它第一個只走一邊的分支；CSV 多三欄，LCOV 檔多 `BRDA`／`BRF`／`BRH`。記錄分支時模擬會變慢；兩邊都走過的分支之後不再記錄，所以慢的程度隨時間下降。只認 A64 的條件分支（B.cond、CBZ、CBNZ、TBZ、TBNZ）。
- **位置無關的程式（PIE）與共用函式庫的覆蓋率**：「只錄一支程式」不再要求 `-no-pie`。sim agent 0.24.0 以每一頁中「別頁沒有的 16 個位元組」認出程式被載入到哪裡，記錄的是檔案裡的位址，所以報告直接對照 ELF 檔。`.so` 也可以。
- **跨時脈的 FIFO 與背壓**：`at_bus` 的 `cdc_fifo`（perf 1.14.0，配合 `cdc_cycles`）：跨時脈處的非同步 FIFO 放幾筆請求。請求過了同步器才能參加仲裁，FIFO 滿時上游的匯流排被擋住。Performance 面板的 Crossing 行寫出 FIFO 的深度、滿的時間比例與被擋的請求數；統計的 `bridges` 多 `fifo`、`held`、`fullNs`、`fullShare`、`maxFill`。
- QBox 分支的範例 `platforms/example-soc/pl330.platform.json`：裸機程式寫一段 DMA 程式、經除錯暫存器啟動 PL330 的通道 0，複製 64 KiB 後逐位元組比對。

### 修正

- `qemu_pl061` 的輸出接到 SystemC 訊號（替身、`panel_io`）時，模擬器在啟動時卡住：PL061 在 QEMU 重置時就驅動輸出，當時 SystemC 還在等 QEMU。現在重置時的電位在模擬開始後才送出（QBox 分支）。接到另一個 QEMU 裝置的線不受影響。
- 範例 SoC 的裸機程式以 `-mstrict-align` 建置：MMU 關閉時未對齊的存取會是 alignment fault。

## 0.2.63（2026-12-27）

### 變更

- 釘選的 QBox 改為 VP Studio 分支的 `v7.4.5-vp17`（perf 1.13.0、sim agent 0.23.0、`stub_copy` 1.2.0、`qemu-components/amba`），內附的元件目錄由它重新產生。0.2.62 的跨時脈與寬度轉換的延遲、替身的完整存檔、PL061／PL022／PL330 從這個 tag 起可用。
- 獨立版（AppImage）與手冊跟上 0.2.62：VCD 波形還原成 AXI 交易、跨時脈與寬度轉換、替身的完整存檔、Arm PrimeCell 周邊。

## 0.2.62（2026-12-27）

以下四項中，匯流排的跨越延遲、替身的存檔、三個 Arm 周邊需要 QBox 分支在 `v7.4.5-vp16` 之後的建置（下一個 tag）；VCD 波形不需要新的 QBox。

### 新增

- **RTL 波形（VCD）直接當匯流排 trace**：`Convert Bus Trace to Replay Files…` 與 `vp-run --bus-trace` 可以給 VCD 檔。同一個 scope 裡名稱只差在 AXI 部分的訊號（`<前綴>awvalid`、`awready`、`awaddr`、`awlen`、`awsize`、`awid`，讀取是 `ar…`）視為一個介面；valid 與 ready 在時脈上升緣同時為 1 是一筆交易（取邊緣之前的值）。時脈自動在同一個或上層的 scope 找（`aclk`、`clk`…），也可以用 `--clock` 指定。有 R、B 通道時，每筆交易另外算出「位址握手到回應結束」的時間，摘要列出各介面的平均值，可以當作校正（Calibrate）的目標。還原出來的交易表寫在 `<名稱>.transactions.csv`。只讀 VCD；FST、FSDB 請先以 `fst2vcd`、`fsdb2vcd` 轉換。
- **匯流排之間的寬度轉換與跨時脈延遲**（perf 1.13.0）：`at_bus` 的 `cdc_cycles`（存取來自時脈不同的匯流排時，請求多等這麼多個本匯流排的週期，回應多等同樣數目的來源匯流排週期）與 `width_cycles`（來自 `data_bytes` 不同的匯流排時同樣計算），預設 0。Performance 面板的 Buses 表下方多一行 Crossing：從哪條匯流排來、時脈與寬度怎麼變、幾筆、每筆多多少 ns。拍數本來就由每條匯流排依自己的寬度計算，不需要參數。
- **替身裝置完整存檔**（sim agent 0.23.0、`stub_copy` 1.2.0）：存檔時連同替身「還在等的延遲動作」、它驅動的訊號電位、搬移器「進行到一半的複製」一起保存；從存檔啟動後延遲動作在原定的模擬時間發生，複製從中斷的地方接著做。以前只存暫存器，要在替身閒置時存檔。
- **Arm PrimeCell 周邊：PL061 GPIO、PL022 SPI（含 SPI flash）、PL330 DMA**：QBox 分支新增 `qemu_pl061`、`qemu_pl022`、`qemu_spi_flash`、`qemu_pl330`（QEMU 的模型），Add Module 可以選。Linux 的驅動程式（`gpio-pl061`、`spi-pl022`、`spi-nor`、`pl330`）不必修改：VP Studio 產生 device tree 時自動寫出對應的節點，包含 SPI 控制器的 `cs-gpios`（flash 的 `cs` 接到哪一條 GPIO）與每顆 flash 的子節點。Peripheral Registers 檢視有 PL061 與 PL022 的暫存器描述。

### 修正

- `docs/features.md`「這一版沒有什麼」裡建模精靈與遠端模擬兩條過時的說明（建模精靈早已能產生計時、DMA 與主動存取；模型可以在遠端建置）。

## 0.2.61（2026-12-26）

### 變更

- 獨立版（AppImage）與手冊跟上 0.2.60：兩個架構方案的比較、報告裡的圖、執行歷史、掃描檔與評估流程檔的編輯輔助。釘選的 QBox 不變（`v7.4.5-vp16`）。

## 0.2.60（2026-12-26）

### 新增

- **兩個架構方案的比較**：`VP Studio: Compare Two Platforms…` 與 `vp-run --perf-compare-platforms A B`。選兩個平台檔（兩塊板子、兩種匯流排拓撲…），先列出結構上的差異：只有一邊有的模組、設定不同的參數與接線（同樣的修改合併成一列，匯流排的 QoS 逐項比），再各跑一次並列出結果的差異，寫成一份「A 與 B」的報告。
- **報告裡的圖**：一次實驗、掃描、敏感度、不確定性、歷史與評估流程的報告現在帶圖：一筆存取的時間分段、掃描的折線、影響最大的參數、各 master 合格的比例、各指標相對現況的分布。圖是獨立的 SVG 檔（Markdown 預覽看得到），也內嵌進 HTML；HTML 仍是自足的一頁、沒有 script。
- **執行歷史**：每次 Run Performance Experiment 把數字、誰合格、當時的平台記進平台旁的 `<名稱>.perf-history.jsonl`（設定 `vpStudio.perf.history`；命令列是 `vp-run --perf --history`，`--note` 加一句說明）。`VP Studio: Performance History`（`vp-run --perf-history`）寫出報告：各 master 頻寬與延遲的趨勢圖，以及每一次平台改了什麼、哪些數字跟著動。
- 掃描檔與評估流程檔在編輯時即時檢查：模組、參數與指標的名稱對照它的平台，流程檔引用的掃描檔與基準線是否存在；寫錯就在「問題」面板指出位置，不必等到執行。評估流程檔有 JSON schema，編輯時有自動完成與欄位說明。

## 0.2.59（2026-12-26）

### 變更

- 獨立版（AppImage）與手冊跟上 0.2.58：從表格建立效能平台、評估流程檔、錄到的軟體流量放進架構模型、敏感度的兩個參數一起調。釘選的 QBox 不變（`v7.4.5-vp16`）。

## 0.2.58（2026-12-26）

### 新增

- **從表格建立效能平台**：`VP Studio: New Performance Platform from a Table…` 與 `vp-run --from-table`。一份 CSV（或從試算表貼上的文字）列出各 master、匯流排、記憶體、快取與位址轉換：接到誰、位址與大小、需求、匯流排上的 QoS，其餘欄位就是模型的參數。表格改了重新產生即可，不必手寫 JSON。`Export Performance Platform as a Table`（`vp-run --to-table`）把既有的平台寫成這樣的表格當起點；內附的範例平台來回一次完全相同。表格有錯時逐列指出。
- **評估流程檔**：`*.perfstudy.json` 列出一次評估要做的事（平台原樣並對照基準線、掃描或情境、找門檻、敏感度、不確定性、架構文件），`VP Studio: Run Evaluation Study…` 與 `vp-run --perf-study` 依序做完，寫成一份合併的報告（Markdown 與自足的 HTML），最前面是每一步成立與否的總表。平台改了之後重跑同一個流程就是最新的評估；`--junit` 讓每一步成為 CI 的一個測試。`New Evaluation Study` 產生範本。
- **錄到的軟體流量放進架構模型**：`VP Studio: Run with Recorded Software Traffic…` 與 `vp-run --perf-with-traffic`。選一份記憶體流量的記錄（或重播檔）與平台中代表處理器的 master，平台照原樣與換成錄到的流量各跑一次，列出差異：假設的流量是太保守還是太樂觀，其他 master 還合不合格。記錄比其他 master 執行的時間長時，取其中最忙的一段。
- **敏感度：兩個參數一起調**：敏感度分析之後可以再把影響最大的幾個參數兩兩一起調（`vp-run --perf-sensitivity --pairs N`），找出「單獨調都沒事、一起調才不合格」或互相抵消的組合，並列出一起調時比兩者相加多出或少掉多少。

## 0.2.57（2026-12-26）

### 變更

- 獨立版（AppImage）與手冊跟上 0.2.56：不確定性分析、找最省的合格組合、掃描的二維格子圖與切換各次結果、架構文件。釘選的 QBox 不變（`v7.4.5-vp16`）。

## 0.2.56（2026-12-26）

### 新增

- **不確定性分析**：`VP Studio: Uncertainty Analysis…` 與 `vp-run --perf-uncertainty`。參數還是假設值時，給每個不確定的參數一個範圍（上下各多少百分比，或個別指定），抽出幾十到幾百種組合全部跑過，回答「所有假設一起偏掉時，結論還站不站得住」：每個 master 都合格的組合占多少、各 master 各占多少、每個指標的分布與它跟著哪些參數走，以及不合格的組合有什麼共同點。抽樣是 Latin hypercube，同一個 seed 的結果可以重現。
- **找最省的合格組合**：`VP Studio: Find the Least That Works…` 與 `vp-run --perf-minimize`（可重複）。選幾個「越小越省」的參數（匯流排的時脈與寬度、快取大小、TLB 頁數…）與各自的下限，依序把每個降到所有 master 仍合格的最低值，反覆幾輪到都不動為止；結果可以寫回平台。是「找門檻」的多參數版：先做的參數拿到最多空間。
- **掃描的二維格子圖**：掃兩個參數時，Performance 面板在折線圖下方多一張格子圖，每格是指標值、底色依數值加深，不成立的組合（執行失敗、有 master 不合格、檢查沒過）標 ✗，合格的區域一眼看得出來。
- 平台檢視的 Results 旁多一個選單：方塊圖上的結果可以換成這個平台最近兩次掃描（或情境）中任一次執行的。
- **架構文件**：`VP Studio: Export Architecture Document`（Platform 組）與 `vp-run --architecture`。把平台寫成可以交給別人的文件：方塊圖（SVG）、每個 master 的流量與需求、匯流排、快取與位址轉換、記憶體、位址配置、未解決的問題，平台有上一次效能結果時一併附上。Markdown 之外另有自足的一頁 HTML（不連網、沒有 script），對方不必安裝任何工具。

## 0.2.55（2026-12-26）

### 變更

- 獨立版（AppImage）與手冊跟上 0.2.54：效能結果疊在方塊圖上、效能基準線、校正到量測值、敏感度分析。釘選的 QBox 不變（`v7.4.5-vp16`）。

## 0.2.54（2026-12-26）

### 新增

- **效能結果疊在方塊圖上**：平台跑過 Run Performance Experiment 後，平台檢視的方塊圖直接標出上一次的結果。每個 master 上方是「拿到／需要的 MB/s」與合格與否（不合格的以紅框標出），每條匯流排標出最忙的通道與使用率、底色依使用率加深（拖住不合格 master 的那一條另外標示），記憶體標頻寬與資料匯流排使用率，快取與位址轉換標命中率；滑鼠停在標籤上看細節。工具列的 Results 可以關掉。平台在那次執行之後改過時會註明；跑完新的一次自動更新。
- **效能基準線**：`VP Studio: Save Performance Baseline` 把一次執行存成平台旁的 `<名稱>.perf-baseline.json`（數字與容許誤差，可以編輯、適合跟平台一起進版本庫）。之後這個平台每次執行都自動對照：變差超過容許誤差、或原本合格的 master 變成不合格時警告，並寫出對照表。命令列是 `vp-run --perf --baseline FILE`（偏離時結束碼 1）與 `--save-baseline FILE`。設定 `vpStudio.perf.baselineStrict`／`--strict`：變好也算偏離。
- **校正到量測值**：`VP Studio: Calibrate to a Measured Value…` 與 `vp-run --perf-calibrate MODULE.PARAM=LOW..HIGH --target METRIC=NUMBER`。給一個量測到的數字（例如實測的記憶體頻寬）與一個要調的參數，找出讓模型結果等於量測值的參數值（預設 1% 內），幾次執行就收斂；可以直接寫回平台。量測值不在範圍內時說明兩端各是多少。
- **敏感度分析**：`VP Studio: Sensitivity Analysis…` 與 `vp-run --perf-sensitivity`。把選定的參數各自上下調一個比例（預設 20%），一次只動一個，列出哪些參數會改變「誰合格」、哪些對頻寬與延遲影響最大、哪些幾乎沒有影響（不必精確知道）。結果是 Markdown、HTML 與 CSV。

## 0.2.53（2026-12-26）

### 變更

- 獨立版（AppImage）與手冊跟上 0.2.52：匯流排 trace 轉重播檔、結果比較與報告、找門檻、平台檢視的資料流向穿過快取與位址轉換。釘選的 QBox 不變（`v7.4.5-vp16`）。

## 0.2.52（2026-12-26）

### 新增

- **匯流排 trace 轉重播檔**：`VP Studio: Convert Bus Trace to Replay Files…`（Performance 組）與 `vp-run --bus-trace`。文字的 AXI（或類似）trace，一列一筆交易（時間、讀或寫、位址、長度；長度可以是 bytes，或 AXI 的 len 與 size；可以有 id 或 master 的名稱），依 master 拆成 `traffic_gen` 的重播檔（各檔的時間從同一刻起算，可以一起跑），並寫一份摘要：各 master 的平均與尖峰頻寬、常見長度、循序的比例，以及「看起來像它」的 `traffic_gen` 參數。欄位依標題名稱辨認，辨認不出來會問；時間單位、位址是十六或十進位、依什麼拆、位址搬到哪裡都可以指定。有 AR／AW 列的 trace 只取這兩種列。格式是通用的；拿到實際的 trace 後可能還要調整。
- **兩次效能結果的比較**：Performance 面板的 Compare…（`VP Studio: Compare Performance Results…`、`vp-run --perf-compare A B`）。列出每個 master 的頻寬與延遲 p99 的變化、合格與否有沒有翻轉、一筆存取的時間主要花在哪、每條匯流排最忙的通道、每顆記憶體，最前面是變化最大的幾項。Run Performance Experiment 會把上一次的統計留成 `<名稱>.previous.perf.json`，改了平台再跑一次就能直接和上一次比；掃描的結果可以挑其中兩次。命令列在原本合格的 master 變成不合格時結束碼為 1。
- **效能報告**：面板的 Report（`VP Studio: Performance Report`、`vp-run --perf-report`）把一次實驗或一次掃描寫成 Markdown 與一頁自足的 HTML（不連網、沒有 script），可以直接交給別人。
- **找門檻**：`VP Studio: Find a Limit…`（Performance 組）與 `vp-run --perf-find MODULE.PARAM=LOW..HIGH`。選一個參數與範圍，找出「每個 master 仍然合格」（可另加 `指標>=數字` 的條件）的最後一個值，逐步縮小範圍而不是整段掃描：例如 SMMU 範例的 TLB 從 0 到 2048、要求 GPU 至少 2,900 MB/s，15 次執行找到 56 頁。假設合格與否在範圍內只翻轉一次。
- 平台檢視跟上效能模型：`at_cache`、`at_smmu` 前面的 master，Data flow 分頁列出它經過快取或位址轉換後到得了的目標（以前是空的），路徑高亮會連同中間的快取或位址轉換一起亮；快取與位址轉換自己的 Data flow 列出它替誰轉送，位址轉換另外列出頁表的位置。`at_bus` 設了 `interleave` 時，同組的目標顯示為共用整段範圍、輪流各拿 `interleave_bytes`；Find address 會算出該位址輪到哪一個目標、送到目標的是哪個位址。

## 0.2.51（2026-12-26）

### 變更

- 釘選的 QBox 改為 `v7.4.5-vp16`（perf 1.12.0、sim agent 0.22.0、`stub_copy` 1.1.0），元件目錄重新產生：0.2.50 的功能不必再用開發中的 QBox。獨立版（AppImage）與手冊跟上 0.2.50。

### 修正

- Performance 面板的掃描結果把 `translations.<名稱>.hitRate` 這類指標標成「ns」（名稱以 ns 結尾被誤認為時間）；現在顯示為百分比。

## 0.2.50（2026-12-26）

### 新增

- **位址轉換（SMMU）的代價**（perf 1.12.0）：新的模型 `at_smmu` 放在 master（或匯流排）與後面的匯流排之間。每筆存取先查 TLB；沒命中要走訪頁表，那些讀取經過後面的匯流排與記憶體，和其他流量競爭。參數 `tlb_entries`、`tlb_ways`、`page_bytes`、`walk_levels`、`walk_cache_entries`、`table_address`、`table_bytes`、`max_walks`。Performance 面板多一張 Address translation 表（TLB 命中率、走訪次數、讀了幾個項目、走訪與等待的時間），「Where an access spends its time」多一段 Address translation，不合格時的說明會指出時間花在位址轉換。指標 `translations.<名稱>.hitRate`、`.walkNs.mean` 等可用在掃描。Create Performance Example 多 `smmu` 平台與 `smmu-tlb` 掃描。
- **存檔涵蓋自訂模型**（sim agent 0.21.0）：建模精靈產生的模型現在會交出自己的完整狀態，Save Checkpoint 與 `vp-run --save-checkpoint` 一起存、還原時放回去：所有暫存器（不論存取型別）、模型描述 `"state"` 列的變數（產生成 `s_<名稱>` 成員）、正在跑的計時器（還原後在原本的時間到期）。還原後呼叫可覆寫的 `after_restore()`，讓模型依狀態重新驅動輸出。既有的模型要重新 Generate Model Code 並 Build Model；自己在 `<name>.h` 加的成員不會被存，要存的請改列在 `"state"`。存檔的 Details 會列出哪些模型是這樣存的。
- **New Model… 多四個低速 I/O 起點**，產生後不必改就能建置使用：GPIO（4 支腳位以訊號進出、輸入變化發中斷）、PWM（依 PERIOD 與 DUTY 起伏的訊號）、I2C master（逐位元組的命令；裡面有一顆位址 0x50、256 bytes 的 EEPROM 可以對話）、SPI master（逐位元組傳輸；裡面有一顆會回 JEDEC ID 與讀取命令的 flash）。暫存器配置是為了示範而定的，不是任何廠商的 IP；要驗證真實驅動程式，請改成實際裝置的暫存器。
- **只錄一支使用者程式的覆蓋率**（sim agent 0.22.0）：「Code Coverage: Start Recording」先問要錄什麼：全部（核心、裸機軟體），或客體裡的某一支程式（選它的 ELF 檔）。選程式時，只保留那支程式的區塊：別的行程在相同位址的程式碼、核心與函式庫都排除，報告直接對照那個 ELF 檔。程式必須連結在固定位址（`-no-pie` 或 `-static`）；位置無關（PIE）的程式會被拒絕並說明原因。命令列：`vp-run --coverage-program FILE`。
- **覆蓋率在命令列自動處理 KASLR**：`vp-run --save-coverage … --coverage-elf vmlinux` 不必再寫 `+0x位移`，位移由執行中的核心讀出（和 VS Code 裡相同）。
- **替身搬移器支援 scatter-gather**（`stub_copy` 1.1.0）：`"fromList": true` 時 `from` 是一張區塊表的位址（每項 16 bytes：位址 8、長度 4、旗標 4，最後一項旗標 bit 0 為 1），依序讀各區塊；`"toList": true` 則依序填入各區塊。用了清單時 `bytes` 可以不寫。QBox 的 `platforms/example-soc/dma.platform.json` 多了一個集中三塊資料的例子。
- **遠端模擬也能存檔**：記憶體流量、程式碼覆蓋率、函式追蹤在模擬主機上錄製時，檔案先寫在主機的暫存檔，再經 ssh 取回本機並刪除（以前會說「還不能存」）。
- **多個 master 共用一個快取**：`at_cache` 的 `target_socket` 可以接多個 master 或匯流排，Caches 表分別列出各自的命中率。

### 修正

- **暫停時模型的計時器不再提早到期**（sim agent 0.21.0）：以前按下暫停的瞬間，模擬時間會直接跳到 SystemC 模型下一個排定的事件，例如設 5 秒的計時器在第 1 秒暫停時立刻到期。現在先凍結模擬時間再停客體。沒有這類事件的平台（Ubuntu 範例）不受影響。
- 替身裝置存檔時，Details 與 `vp-run` 會說明它只存了暫存器、沒存正在等待的動作（延遲的寫入、進行中的複製），請在它閒置時存檔。
- 「可重複的時序」加「從存檔啟動」仍不提供，但訊息改為實測的原因：能跑、客體時間正確，但還原後客體閒置時的時間比實際慢約 27 倍。

## 0.2.49（2026-12-26）

### 變更

- 釘選的 QBox 改為 `v7.4.5-vp15`（`stub_copy` 1.0.0、sim agent 0.20.0、perf 1.11.0），元件目錄重新產生：0.2.48 的四項功能不必再用開發中的 QBox。獨立版（AppImage）與手冊跟上 0.2.48。

### 修正

- 替身搬移器的 `from`、`to`、`bytes` 寫暫存器名稱時，編輯器不再出現「Expected integer」的 schema 警告（0.2.48 的 schema 只允許數字；產生與執行不受影響）。

## 0.2.48（2026-12-26）

### 新增

- **替身裝置可以搬資料（DMA）**：`"stub"` 多了 `movers`（搬移器）與動作 `{"copy": "<名稱>"}`。搬移器的 `from`、`to`、`bytes` 可以是數字，或替身自己的暫存器名稱（開始搬的那一刻才讀），`fromHigh`／`toHigh` 是位址高 32 位元的暫存器；`mbps` 是速度（0 表示不花時間）、`setupNs` 是開始前的延遲；搬完做 `onDone` 的動作、存取失敗做 `onError` 的動作。所以不寫 C++ 就能做出「驅動程式寫入來源、目的、長度後啟動，完成時設狀態位元」的 DMA 裝置。需要 QBox VP Studio 分支的 `stub_copy`（`v7.4.5-vp15` 起）；範例 `platforms/example-soc/dma.platform.json`。平台檢視的 Behavior 分頁會列出搬移器。
- **建模精靈的模型可以自己存取匯流排、可以計時**：模型描述多了 `"bus": true`（產生的類別有一個名為 `bus` 的 initiator socket，以及 `bus_read`、`bus_write`、`bus_copy`）與 `"timers"`（每個計時器有 `start_<名稱>()`／`start_<名稱>_ns()`、`cancel_<名稱>()`，時間到時呼叫 `on_<名稱>()`）。自我測試會檢查 bus socket 的讀、寫、複製。
- **記憶體流量包含指令擷取**（sim agent 0.19.0）：快取模型多了每顆 CPU 的指令快取（預設 32 KiB，和資料快取一樣大；選快取大小時兩者一起設），客體執行的程式碼沒有命中時也算一次對記憶體的讀取。摘要多一欄 Instruction-cache misses。用舊的 agent（0.18.0）錄的檔照樣能讀，摘要會註明不含指令擷取。line 大小下限改為 64 bytes。
- **匯流排更接近 AXI**（perf 1.11.0，`at_bus`）：`burst_max_bytes`（超過就拆成多個 burst）、`burst_boundary_bytes`（跨過這個數的倍數就切開，AXI 是 4096）、`interleave_split`（跨過交錯邊界就切開，各段送到所屬的目標）、`ordering: "id"`（同一個 master 的回應依請求順序送出；`masters` 的 `ids=N` 讓它輪流用 N 個 ID）。每個 burst 各自仲裁、各自占用位址週期與資料拍。預設都關閉，原有平台的數字不變。Performance 面板：Buses 表標出「in order by id」與 burst 的切法，Masters on each bus 表多 Bursts an access、Held for order、Order wait ns 三欄（有用到才出現）。存檔時會檢查 `ordering` 的值。
- **程式碼覆蓋率（Code Coverage）**（sim agent 0.20.0）：不必重新編譯客體軟體，也不拖慢模擬。模擬執行中選「Code Coverage: Start Recording」，跑完要看的部分後「Code Coverage: Stop and Save」：記錄存到平台旁的 `traces/`（`.vpcov`），並對照 ELF 檔（平台的 `debug.symbols`、上次用的，或自選）寫出報告 `.md`（執行過的函式數與程式碼比例、只跑了一部分的函式與第一段沒跑到的位址、完全沒跑的函式）、每個函式一列的 `.csv`，以及在 `readelf` 找得到行號表時的 `.info`（LCOV：每一行原始碼有沒有執行，`genhtml` 與編輯器的覆蓋率擴充都能讀）。核心開了 KASLR 時位移由執行中的核心取得。「Code Coverage: Report from a Recording…」可對既有的 `.vpcov` 重做報告。設定 `vpStudio.coverage.ready`（預設開；沒有在錄製時不花時間）、`vpStudio.coverage.readelf`。
- `vp-run --coverage`、步驟 `--cov-record`、`--save-coverage FILE`、`--coverage-elf FILE[+0x位移]`：在命令列錄製並產生報告。沒有 `--cov-record` 時從第一道指令開始錄；會自己結束模擬的裸機程式，記錄在模擬結束時寫出。
- **New Model… 可以選起點**：Registers only（原本的）、DMA engine、Timer。後兩者產生出來就能用：DMA engine 依 `mbps` 計時後複製並設 STATUS、發中斷；Timer 倒數到 0 設 STATUS.EXPIRED，可週期重複。

## 0.2.47（2026-12-26）

### 變更

- 釘選的 QBox 改為 `v7.4.5-vp14`（sim agent 0.18.0：記憶體流量的快取模型），元件目錄重新產生。獨立版（AppImage）與手冊跟上 0.2.46。

## 0.2.46（2026-12-26）

### 新增

- **記憶體流量（Memory Traffic）**：把真實軟體對記憶體的存取變成效能平台的流量。模擬執行中選「Memory Traffic: Start Recording…」，sim agent（0.18.0）把客體每一次讀寫送進一個快取模型（每顆 CPU 一個第一級快取、全部 CPU 共用一個末級快取，大小在開始錄製時選，可在執行中更換），快取接不住而落到記憶體的讀取與寫回就是記錄。「Memory Traffic: Stop and Save」把記錄存到平台旁的 `traces/`，並轉成 `traffic_gen` 的重播檔（`.replay.csv`）與一份摘要（每顆 CPU 的指令數、第一級 miss 率、每千個指令的讀取次數、頻寬）；重播檔的時間以每顆 CPU 執行的指令數換算（可設每秒幾百萬個指令），位址由客體的 RAM 搬到效能平台的範圍。「Memory Traffic: Convert to a Replay File…」可用別的速度或位址重新轉換。
- 快取模型隨每次啟動備妥（設定 `vpStudio.memTraffic.model`，預設開）：沒有在錄製時不花任何時間，錄製期間模擬會慢好幾倍。`vpStudio.memTraffic.buffer` 是保留的記錄數（預設 4,000,000，保留最新的）。
- `vp-run --mem-traffic[=L1,LLC]`、步驟 `--mem-record`、`--save-mem-traffic FILE`：在命令列錄製並存檔。

## 0.2.45（2026-12-26）

### 變更

- 獨立版（AppImage）與手冊跟上 0.2.44：交易追蹤標出被注入故障的記錄。釘選的 QBox 不變（`v7.4.5-vp13`）。

### 修正

- Transaction Trace 面板在已經有記錄時才打開，有時每筆記錄會出現兩次（筆數也加倍）：面板載入期間收到的記錄，載入完成後又被整批送一次。現在載入完成時送的那一批會取代頁面上已有的。

## 0.2.44（2026-12-26）

### 新增

- 交易追蹤標出被注入故障的記錄：Transaction Trace 面板與平台檢視的 Transactions 分頁中，被故障作用到的存取（或訊號變化）在 Access 欄多一個「fault N」的標籤（N 是 Faults… 清單裡的故障編號），那一列左緣有一條色帶。Access 篩選多一個「with a fault」只看這些記錄；有這種記錄時，面板的摘要列多一格「With a fault」的筆數。匯出的 CSV 多一欄 `fault`。需要 sim agent 0.17.0。

## 0.2.43（2026-12-26）

### 變更

- 釘選的 QBox 改為 `v7.4.5-vp13`（探針 1.1.0、sim agent 0.17.0：錯誤注入、暫停時撐住模擬、`start_paused`；範例故障檔 `platforms/example-soc/stub.faults.json`），元件目錄由它重新產生。0.2.42 的錯誤注入從這一版起用發布分支的 QBox 就能用。
- Faults… 的清單把每個故障作用了幾次放在第二行；以前接在說明後面，說明一長就被截掉。

## 0.2.42（2026-12-26）

### 新增

- **錯誤注入（需要 sim agent 0.17.0，QBox 的 VP Studio 分支）**：在執行中的模擬注入硬體故障，看軟體怎麼反應。
  - `VP Studio: Faults…`（Analysis 選單）：列出目前的故障與各自作用了幾次；可以新增、點一個移除、全部清除、從 `*.faults.json` 載入。
  - 裝置（匯流排探針）：存取回錯誤（裝置看不到這次存取，CPU 收到 external abort）、資料位元翻轉（讀到的值或寫給裝置的值）、寫入被丟掉。可限定讀或寫、位址範圍、次數、先放過幾次、模擬時間範圍。
  - 訊號（訊號探針，例如中斷線）：卡在高或低，直到移除故障。
  - 記憶體：「Flip bits in memory…」做一次性的位元翻轉（讀出、翻轉、寫回），不影響執行速度。
  - 故障檔 `*.faults.json` 有 schema（自動完成與即時檢查）。
  - `vp-run --faults FILE`：模擬一啟動就暫停，故障設好才繼續，第一次存取就算數；結束前列出每個故障作用了幾次。
  - Python 用戶端（`tools/vp-py/vpstudio.py` 0.6.0）：`set_faults`、`faults`、`clear_faults`；追蹤記錄多 `fault` 欄。
  - 範例：QBox 分支的 `platforms/example-soc/stub.faults.json`（要求供電的寫入被丟掉一次，程式因為沒有逾時而一直輪詢）。
- 替身裝置驅動或接收的訊號現在可以放訊號探針（追蹤、卡住）。

### 修正

- sim agent 0.17.0：沒有 `keep_alive` 的平台（例如單核心的裸機程式）一暫停模擬就結束；現在暫停期間由 agent 撐住模擬，繼續之後才放手。
- QBox 的探針：交易追蹤記錄的位址改在存取前取得；`generic_lua_model`（替身裝置）會改掉交易的位址，以前記錄到的位址是錯的。

### 限制

- 故障注入在探針上，所以只有能放探針的地方才行：接在 router 上、有位址的埠，以及至少一端是 SystemC 模型的訊號。兩端都在 QEMU 內的訊號（GIC 到 CPU）不行。
- 對記憶體探針設持續的故障（或不指定探針）會收回那塊記憶體的 DMI，模擬慢很多。

## 0.2.41（2026-12-26）

### 變更

- 釘選的 QBox 改為 `v7.4.5-vp12`：多了替身裝置的範例 `platforms/example-soc/stub.platform.json` 與它的程式 `sw/stub.c`；元件目錄由它重新產生（內容不變）。

## 0.2.40（2026-12-26）

### 變更

- 平台檢視的兩排分頁改成真正的分頁外觀：每個分頁有外框，選到的那一頁上緣是強調色並與內容相連，一律排在同一列、不再折成兩行。排不下的分頁收進列尾的「⋯」（旁邊的數字是收起來的個數），點它列出選單；從選單選的分頁會換到列上。這包括檢視器的 Parameters、Connections、Data flow、Behavior，以及方塊圖下方的 Memory map、Software images、Problems、Signals and other connections、Variables、Device tree、Transactions。

## 0.2.39（2026-12-26）

### 新增

- **替身裝置：不寫 C++、不用建置的裝置模型**。軟體會去讀寫、但還沒有模型的裝置，可以直接寫在平台檔裡：模組型別 `generic_lua_model` 加上 `"stub"`。
  - `registers`：每個暫存器的名稱、位移（`address`）、重設值（`reset`）、可寫的位元（`writeMask`，`"0x0"` 是唯讀），以及 `reactions`：在讀寫之前或之後（`on`：`pre_read`、`pre_write`、`post_read`、`post_write`），可只在某個值時（`if`），改暫存器的值（`set`、`mask`），並做一串動作（`then`）。
  - 動作有兩種：往某個位址寫一個 32 位元的值（`write`、`data`），或驅動一條訊號（`signal`、`level`）；都可以延後（`afterNs`）。往自己的暫存器位址寫，就是「過一段時間後狀態位元才變」。
  - `signals`：替身接收的訊號，變高（`onTrue`）或變低（`onFalse`）時做的動作；`atStart`：模擬開始後做的動作。
  - QBox 的 `generic_lua_model` 需要的暫存器路由與存值的記憶體，產生 Lua 時自動補上（`vp_stub_regs`、`vp_stub_memory`）；模組自己寫了 `args` 就照它的。
  - `Add Module…` 選 `generic_lua_model` 不再問建構參數，並先放三個暫存器（id、ctrl、status）當起點。
  - 平台檢視：檢視器多一個 **Behavior** 分頁，以文字列出每個暫存器、訊號與啟動動作做什麼；替身驅動與接收的訊號列在 Connections，可以連線。
  - Peripheral Registers 檢視直接列出替身的暫存器，不必另寫描述檔。
  - 寫錯的地方在「問題」面板：位址不是 4 的倍數、兩個暫存器同名或同位址、超出 `target_socket` 的大小、動作缺欄位、要寫記憶體卻沒接 `initiator_socket`、驅動的訊號沒有接、埠名不是替身的訊號等。
  - 範例在 QBox 分支的 `platforms/example-soc/stub.platform.json`（程式 `sw/stub.c`）：電源控制器 `pwr`，寫 CTRL 後 20 ms STATUS 的 READY 才變 1。
  - 限制：暫存器一律 32 位元；一個暫存器同一種時機、同一個 `if` 值只能有一個反應；經 sim agent（Peripheral Registers）讀寫不會觸發反應。行為超出這些的裝置請用建模精靈。

### 變更

- 元件目錄無法自省 `generic_lua_model`，以前它的埠不檢查、Connections 是空的；現在它固定的三個埠（`target_socket`、`initiator_socket`、`reset`）照常檢查與連線。

## 0.2.38（2026-12-26）

### 變更

- 釘選的 QBox 改為 `v7.4.5-vp11`（perf 1.10.0：接在記憶體前面的快取 `at_cache`、隨機流量的常用資料 `hot_bytes`／`hot_ratio`、範例 `platforms/perf/cache.platform.json`），元件目錄由它重新產生。0.2.37 的快取模型從這一版起不必另外建置 QBox 的開發分支。

## 0.2.37（2026-12-26）

### 新增

- **快取模型（需要 QBox 的 perf 1.10.0）**：新的模組型別 `at_cache`，接在 master（或一條匯流排）與後面的匯流排之間，回答「加一塊快取能替 DDR 分擔多少」。命中的存取在 `hit_latency_ns` 後回應、不往後送；沒命中的 line 從後面讀進來，換掉該組最久沒用的 line（`size_bytes`、`line_bytes`、`ways`）；寫過的 line 被換掉時寫回（`write_policy` 為 `back`），或每次寫入都往後送（`through`）。`size_bytes` 為 0 時所有存取原樣通過，同一個平台可以拿來對照「沒有快取」。快取往後送的存取仍帶著原本 master 的身分，後面匯流排的 QoS 與統計照樣分得出是誰。
- `traffic_gen` 的隨機樣式可以有常用資料：`hot_bytes` 與 `hot_ratio`（多少比例的存取落在範圍最前面的那一段）。沒有它，隨機存取沒有區域性，快取幾乎不會命中。
- Performance 面板多一張 **Caches** 表：命中率、命中與未命中數、master 要的流量（Asked）、快取往後送的流量（Passed on）、省下的比例（Kept off）、補讀與寫回數、回應時間；一個快取前面有多個 master 時各列一行。新指標 `caches.<名稱>.hitRate`、`.bandwidthBehindMBps` 等可用在掃描與門檻。
- 平台檢視把接在快取前面的 master 畫在快取後面那條匯流排的 initiators 裡（連線的提示寫「cpu → llc (cache) → bus」），不再列為「不在匯流排上」；匯流排的 `masters`（QoS）檢查也認得快取前面的 master。
- 範例 `cache.platform.json` 與 `cache-size.perfsweep.json`（Create Performance Example 會一起建立）：CPU 要 6,000 MB/s、八成存取落在 512 KiB 的常用資料。快取由無到 1 MiB，CPU 往 DDR 的流量由 5,999 降到 1,819 MB/s，DDR 資料匯流排使用率由 59% 降到 42%；再加大到 4 MiB 幾乎沒有差別。

## 0.2.36（2026-12-26）

### 變更

- 釘選的 QBox 改為 `v7.4.5-vp10`（perf 1.9.0），元件目錄由它重新產生。0.2.35 的任務相依流量（工作、`after`、Jobs 表）從這一版起用發布的 QBox 就能用；QBox 分支的 `platforms/perf/` 也附了 `pipeline` 範例。
- 獨立版（AppImage）跟上 0.2.34（Repeatable timing）與 0.2.35。

## 0.2.35（2026-12-26）

### 新增

- **任務相依的流量（需要 QBox 的 perf 1.9.0）**：`traffic_gen` 可以用「工作」為單位（`job_bytes`，一張畫面或一個 slice 的 bytes）。工作由週期放出（`job_period_ns`），或等別的 master 的工作做完才放出（`after`，寫模組名稱或 label，多個以 `;` 分隔），所以可以寫出管線：解碼器寫完一張，畫質引擎才讀；畫質引擎寫完，顯示才讀。上游被別的流量拖慢時，下游跟著晚，這是原本各自照速率送的流量看不到的。`job_deadline_ns`（一個工作從放出到做完的期限）與 `chain_deadline_ns`（從鏈的第一個工作放出算起的期限）超過就不合格；另有 `job_delay_ns`、`job_count`。
- Performance 面板多一張 **Jobs** 表，依管線順序列出每個 master：一個工作多大、由什麼放出、做了幾個、等待與完成的時間、期限與遲到數、從鏈起點算的最長時間、最多積了幾個工作。有工作遲到時，表下方指出是鏈上的哪一級拖住的（`vp-run --perf` 也印出同一句）。
- 新指標：`initiators.<名稱>.jobs.timeNs.max`、`.jobs.chainNs.max`、`.jobs.maxBacklog`、`.jobs.late` 等，可以用在掃描的 `metrics` 與 `checks`。
- 平台檢查：`after` 寫了不存在的名稱、對象沒有 `job_bytes`、同時寫了 `job_period_ns`、或繞回自己，都在執行前報錯。
- 範例 `pipeline.platform.json` 與 `pipeline-cpu.perfsweep.json`（Create Performance Example 會一起建立）：vdec、pq、display 三級與一個搶同一個 DDR 通道的 CPU。CPU 在途 4 到 32 筆時每張畫面都準時；64 筆時 pq 跟不上、積了 6 張，display 的 20 張全部遲到，而三級的平均頻寬幾乎沒變。

## 0.2.34（2026-12-26）

### 新增

- **可重複的時序（Repeatable timing）**：「Start Simulation with Options…」多一項，`vp-run` 多 `--repeatable`。啟動時把平台的每個 QEMU instance 改成單一執行緒（QBox 的 coroutine 模式，`sync_policy` 為 `tlm2`）並打開指令計數（`icount`）：客體看到的時間由它執行的指令數決定（每個指令 1 ns），不再跟著主機的快慢，偶發的時序問題比較容易再遇到。平台檔不會被改，只是這次啟動覆寫參數。實測的程度（各跑兩次比對）：Ubuntu 範例改成一顆 CPU 時，主控台輸出連核心的時間戳完全相同，直到第一次讀磁碟（客體時間約 14 秒、417 行）；之後訊息相同、時間戳差在一毫秒以內。8 顆 CPU 時訊息相同、時間戳差零點幾毫秒到 0.1 秒：QEMU 在 CPU 之間切換的時機仍受主機影響，啟動時會提示。所以它讓兩次執行接近很多，但不保證完全相同；從外面進來的東西（鍵盤輸入的時機、網路、磁碟完成的時間）本來就不在控制之內。暫停、執行指定時間、例外記錄在這個模式下都正常；不能和「從存檔繼續」並用（沒有試過）。開機速度和平常相近（Ubuntu 一顆 CPU 280 秒到登入）。

## 0.2.33（2026-12-26）

### 變更

- 釘選的 QBox 改為 `v7.4.5-vp9`，元件目錄由它重新產生。這一版 QBox 的 `dramsys_ctrl` 是 1.1.0，0.2.31 加入的記憶體功耗統計（DRAM power、pJ/bit）從這一版起用發布的 QBox 就看得到；目標 SoC 的 LPDDR4 規格檔補上電流（暫用另一顆 LPDDR4 的值，兩塊板子的功耗還不能互相比較）。
- 獨立版（AppImage）跟上 0.2.31 與 0.2.32。

### 修正

- Performance 面板的 Memory 表在記憶體模型是 DRAMSys 時不再列 Conflicts 與 Refreshes 兩欄（DRAMSys 不回報這兩個數字，一律是 0）；面板開在編輯器旁邊時，新增的 Power mW 與 pJ/bit 兩欄因此不必往右捲才看得到。

## 0.2.32（2026-12-26）

### 修正

- 設定 `vpStudio.remote.executable` 的說明不再提到已移除的「在遠端建置 sim agent」，改為說明它是 QBox 建置的 `platforms-vp`，Build Model on Remote Host 會用到旁邊的 `compile_commands.json`。
- 變更記錄補回遺漏的 0.2.28 與 0.2.30 兩個版本標題（內容原本就在，被併到相鄰的版本下）。

## 0.2.31（2026-12-26）

### 新增

- **記憶體的功耗**（需要 QBox 的 `dramsys_ctrl` 1.1.0）：以 DRAMSys 當記憶體模型時，同時以 DRAMPower 依記憶體規格檔的電流與電壓算出耗能。Performance 面板的摘要多一格「DRAM power」（平均功率 mW、每搬一個 bit 的能量 pJ/bit），Memory 表多 Power mW 與 pJ/bit 兩欄，Scenarios 表多一列 DRAM power；`vp-run --perf` 印出同樣的數字。`memories.<名稱>.powerMw`、`.energyUj`、`.energyPerBitPj` 可以當掃描的指標與 `checks` 的門檻，例如比較 open page 與 closed page 的功耗，或訂功率上限。`dramsys_ctrl` 的新參數 `power`（預設開）與 `data_toggling`（資料線翻轉率，預設 0.5）。規格檔的電流全為 0 時（DRAMSys 內附的通用 JEDEC LPDDR4 規格檔多半如此）不顯示功耗並說明原因，不會顯示一個只含資料線耗能的數字。數字的準度取決於規格檔裡的電流值。

## 0.2.30（2026-12-25）

### 變更

- 釘選的 QBox 改為 `v7.4.5-vp8`，元件目錄由它重新產生。這一版 QBox 的目標 SoC 平台（`platforms/perf/soc-*.platform.json`）把八條 AXI 列在每個 MAU 的 `bind` 清單裡，不再有 `arb` 模組，需要 VP Studio 0.2.27 以後才讀得懂；另有兩塊板子並排比較的情境檔 `soc-boards.perfsweep.json`，以及 perf 模型的回歸測試（`ctest -R perf_check`）。
- 獨立版（AppImage）跟上 0.2.24 到 0.2.29 的全部功能。

## 0.2.29（2026-12-25）

### 新增

- **Start Simulation with Options…**：一個指令涵蓋所有啟動方式。列出可以開啟的項目（目標除錯埠、從一開始就追蹤、剖析、函式追蹤、從存檔繼續），可以任意複選，例如同時開除錯埠與剖析；需要再問的項目（追蹤哪些埠、哪一個存檔）接著詢問。上次的選擇會記住。
- 設定 `vpStudio.experimental`（預設關）：保留但不再開發與測試的功能只在打開它時出現：OpenOCD 除錯埠（「Start Simulation with Options…」裡的一項）、「Third-Party Debugger Setup…」、「Import IP-XACT…」。

### 變更

- **選單**：效能實驗（架構評估）獨立成第一組「Performance」。Simulation 組只剩「Start Simulation」與「Start Simulation with Options…」兩種啟動；原本各自一個的啟動指令（with Target Debug Port、with Tracing…、with Profiling、with Function Trace、Start from Checkpoint…）不再列在選單裡，命令面板與快速鍵仍可使用。
- 不再支援 0.14.0 以前的 sim agent（自帶 `vp_tracer` 等模組、函式庫名為 `vp_sim_agent.so` 的版本）；sim agent 現在隨 QBox 的 VP Studio 分支建置。

## 0.2.28（2026-12-25）

### 新增

- **效能實驗與掃描可以在模擬主機上跑**：設了 `vpStudio.remote.host` 時，「Run Performance Experiment」與「Run Performance Sweep…」改在那台主機執行，掃描的各次執行在主機上平行跑（預設用滿主機的處理器，`vpStudio.perf.jobs` 可限制）。每次執行的設定在本機產生後一次上傳，主機只需要 QBox 的建置與一般的 shell，不需要 Node 或 VP Studio；跑完一次取回統計，結果與面板和在本機跑相同，主機上不留檔案。平台引用的檔案（DRAM 規格、重播檔）主機上沒有或大小不同時自動上傳。Windows 上的 VS Code 因此也能跑效能實驗。

### 變更

- 「Run Performance Experiment」與「Run Performance Sweep…」在 Windows 的選單裡不再隱藏；沒有設模擬主機時會提示先選一台。

## 0.2.27（2026-12-25）

### 新增

- **一個埠可以接到多個對象**：平台檔中埠的 `bind` 可以是一個名稱，也可以是名稱的清單，例如一個 MAU 的 `target_socket` 列出八條 AXI 匯流排的 `initiator_socket`：每一條都以同一個位址範圍看到它，MAU 因此有八個輸入埠，不必再靠中間一個只做位址解碼的模組。產生的 Lua 以 QBox 的寫法（`;` 分隔）輸出。平台檢視、資料流向、問題檢查都照每一條連線處理；Connections 分頁對清單裡的每一項各有一個 Disconnect；把一條匯流排接到已經有連線的匯流排埠時，可以選擇「Add」加到清單而不是取代；刪除模組、替換模型、群組成子系統時，清單裡的名稱會跟著移除或改寫。既有的平台檔不受影響。

## 0.2.26（2026-12-25）

### 變更

- Performance 面板圖表的計算（時段的切分、哪個情境最差）移到 `lib/analysis/perfchart.js` 並加上測試；畫面沒有改變。

## 0.2.25（2026-12-25）

### 變更

- 釘選的 QBox 改為 `v7.4.5-vp7`（perf 1.8.1：`traffic_gen` 的 `enabled`、使用情境的範例 `platforms/perf/soc-usecases.perfsweep.json`），元件目錄由它重新產生。0.2.24 的使用情境從這一版起用發布分支的建置就能執行。

### 修正

- Performance 面板 Buses 表中 crossbar 的回應通道名稱（需要 perf 1.8.1）：接在另一條匯流排後面的埠以前標成第一個經過的 master（例如「to osd」），現在標成接上來的匯流排（「to axi0」）。

## 0.2.24（2026-12-23）

### 新增

- **使用情境（scenarios）**（關掉 master 需要 QBox 的 perf 1.8.0）：掃描檔（`*.perfsweep.json`）可以寫 `scenarios`，把同一個平台的幾種用法並排比較，例如 4K 播放、錄影、全部開啟。每個情境有名稱，`off` 列出這個情境裡關掉的 master（`traffic_gen` 的新參數 `enabled` 設為 false：不送存取、不列入合格判斷），`set` 列出要改的參數；可以和 `sweep` 並用。以「Run Performance Sweep…」或 `vp-run --perf-sweep` 執行。Performance 面板多一張「Scenarios」表：每個情境一欄、每個 master 一列，格子是「拿到的／需要的 MB/s」與合格與否（關掉的寫 off），第一列是每個情境的結果並標出最差的一個，最下面是最忙的匯流排通道與記憶體；表下方是各情境的說明與每個不合格 master 的原因。每個情境等於一項檢查：有 master 不合格時 `vp-run` 的結束碼為 1，JUnit 也各有一個 test case。用較舊的 perf.so 跑有 `off` 的情境會報錯，不會默默把該關的 master 也跑進去。

### 修正

- 掃描結果的 Runs 表欄位很多時超出面板：改為在自己的框內水平捲動。

## 0.2.23（2026-12-23）

### 變更

- **QBox 釘選改為 `v7.4.5-vp6`**（`8888bd6fd2aa`）：VP Studio 分支多了 perf 1.7.0（一筆存取的時間花在哪，見 0.2.22）。內附的元件目錄由這個 tag 重新產生。以這個建置開 Ubuntu 平台到 `login:` 驗證過。
- 獨立版（AppImage）與手冊跟著更新到這個版本：手冊新增 15.11「瓶頸歸因」。

## 0.2.22（2026-12-23）

### 新增

- **瓶頸歸因：一筆存取的時間花在哪**（需要 QBox 的 perf 1.7.0）：Performance 面板在 Initiators 表下方多一張「Where an access spends its time」表。每個 master 一列，把一筆存取從「該送」到「回應回來」的平均時間拆成：等著送出（自己的 `max_outstanding` 用滿）、被 `max_mbps` 限速、等仲裁、目標還不收、在記憶體裡、等回應通道、匯流排本身的傳輸；長條與數字並列，最大的一項以粗體標出。不合格的 master 在表下方各有一句話寫出原因，包含是哪一條匯流排、同一條匯流排上最忙的是誰；等著送出只是結果，句子會接著寫在途的存取主要在等什麼。`vp-run --perf` 在每個 `FAIL` 的下一行印出同一句話。統計檔的 initiator 與每條匯流排的每個 master 多了 `timeNs`，可以當掃描的指標（例如 `initiators.pq.timeNs.target`）。

## 0.2.21（2026-12-23）

### 變更

- **QBox 釘選改為 `v7.4.5-vp5`**（`591627950a68`）：VP Studio 分支多了 perf 1.6.0（`at_bus` 的 `channels: axi` 與 `interleave`，見 0.2.20），`platforms/perf/` 的兩個目標 SoC 平台改為「每個 MAU 有 8 個埠、一個埠對一條 AXI」（拿掉仲裁器到 MAU 的兩條連線 `link0`、`link1`；`arb` 只做位址解碼），`SOC-GUIDE.md` 跟著改寫。內附的元件目錄由這個 tag 重新產生（122 種型別）。以這個建置開 Ubuntu 平台到 `login:` 驗證過。
- 獨立版（AppImage）與手冊跟著更新到這個版本：手冊第 15 章的 SoC 範例改為新的架構，15.9 的時間圖說明改為固定 10 µs 的時段，新增 15.10「AXI 讀寫通道與 DDR 通道交錯」。

## 0.2.20（2026-12-23）

### 新增

- **AXI 的讀寫通道分開**（需要 QBox 的 perf 1.6.0）：`at_bus` 的新參數 `channels`。`combined`（預設）是原本的模型，讀和寫共用一條請求通道與一條回應通道；`axi` 讓讀、寫各走各的通道並同時進行（讀：位址在 AR 占 1 個週期、資料在 R；寫：資料在 W、回應在 B 占 1 個週期）。讀位址不再排在寫入資料後面，寫入回應不再排在讀取資料後面。Performance 面板的 Buses 表在 Topology 欄標出 `AXI`，每條通道分成 read、write 兩列；「Over time」選單也各有一項。
- **目標交錯（interleave）**（perf 1.6.0）：`at_bus` 的新參數 `interleave`（例如 `"ddr0_ch0 ddr0_ch1"`，多組以 `;` 分開）與 `interleave_bytes`（預設 4096）：同一組的目標輪流分擔合起來的位址範圍，用來表示一顆 DDR 的兩個通道交錯。平台檢查會在執行前報出寫錯的名稱、範圍不相等或不相連、大小不是 `interleave_bytes` 的倍數；Buses 表下方列出交錯的組合。一筆存取整筆送到它第一個 byte 所屬的目標，所以 `interleave_bytes` 要是每筆存取長度的倍數（不是時模擬器會提示一次）。平台檢視的 Data flow 與 Find address 仍依各目標自己的位址範圍顯示，不知道交錯。

## 0.2.19（2026-12-22）

### 變更

- **Performance 面板「Over time」的時段改為固定長度**：master 有需求時畫的「和需求的差額」圖，以前把量測的時間切成最多 16 個時段（格數只會是 16、8、4…，每個 master 可能不同）；現在每個時段固定 10 µs，所有 master 相同，P7 在每個 master 都是同一段時間。圖上方多一項 `PERIOD` 寫出時段長度。只有兩種情況會改用較長的時段（20、50、100 µs…）：時段多到畫不下（每個不到約 8 px），或模擬器記錄的時間格比 10 µs 粗。時段多時只標出部分名稱（P1、P3…）與時間，滑鼠指到的那個仍會顯示；最後不到半個時段的零頭不算。
- **需求很低的 master 沒有存取的時段留空**：需求低到一個時段分不到一筆存取的 master（例如 2 MB/s、每筆 64 bytes，約 32 µs 才一筆），沒有存取的時段不畫、也不算不足；圖上方改寫「有存取的時段數」與它大約多久需要一筆，不再標 MET／SHORT（單看一個時段，一筆存取就遠超過需求，無法逐時段判斷；是否跟得上看平均頻寬與 lag）。需求夠高、該有存取卻沒有的時段仍算不足。

## 0.2.18（2026-12-22）

### 新增

- **效能實驗自動判斷每個 master 是否合格**（需要 QBox 的 perf 1.4.0）：`traffic_gen` 可以寫出它的需求，結果標出 PASS 或 FAIL 與原因。
  - **需求的寫法**：`min_required_mbps`（至少要拿到的頻寬；沒寫時以 `rate_mbps` 為準，所以固定速率的 master 不用另外寫，不限速的 CPU 可以用它訂最低要求）、`max_latency_ns`（一筆存取最長可以花多久）、`buffer_bytes` 與 `drain_mbps`（master 自己的緩衝區：以讀為主時由讀回的資料填入、以固定速率取出，空了算 underrun；以寫為主時以固定速率填入、由寫出去的資料清空，滿了算 overflow）。
  - **落後時間（lag）**：有速率或重播檔的 master，一筆存取「該送的時間」到「實際送出」之間的等待（`max_outstanding` 滿了送不出去）另外統計為 lag；`max_latency_ns` 從該送的時間起算。以前這段時間不在延遲裡，被擋住的 master 延遲數字反而好看。
  - **Performance 面板**：摘要多一格 Requirements（幾個不合格、是誰）；Initiators 表多 Check 欄，Needs MB/s 欄緊鄰在 MB/s 左邊，有落後時多 Lag p99、Lag max 欄；頻寬不足直接由相鄰的 Needs MB/s 與 MB/s 看出，其他原因（延遲超過上限、緩衝區空了或滿了、存取失敗）與緩衝區的最低／最高水位列在表格下方。掃描結果的 Runs 表多一欄 Check。
  - **`vp-run --perf`**：印出每個 master 的 PASS／FAIL，有不合格時結束碼為 1。掃描（`--perf-sweep`）的結束碼仍只看掃描檔的 `checks`；可以用 `initiators.<名稱>.check.failedChecks` 這個指標設上限 0。
  - 都沒寫需求、也沒有 `rate_mbps` 的平台，結果與以前相同。

- **一陣一陣的流量**（perf 1.5.0）：`traffic_gen` 的 `on_ns`、`off_ns`、`peak_mbps`。送 `on_ns` 這麼久、停 `off_ns`，周而復始；送的時候速率是 `peak_mbps`，沒寫時由 `rate_mbps` 換算（`rate_mbps × (on_ns + off_ns) ÷ on_ns`），所以 `rate_mbps` 仍是平均值。顯示、影像這類一條線一條線送的 master 不必再準備重播檔。合格判斷以平均值為需求，緩衝區以平均值取出。

- **時間曲線**（perf 1.5.0）：Performance 面板多一張「Over time」圖，從選單選一個 master 或一顆記憶體（MB/s）、或一條匯流排通道（使用率），看它在整段模擬中每個時間格的值；master 有需求時改畫「和需求的差額」：把量測的時間分成最多 16 個時段（period：P1、P2…），需求是中央的水平線，每個時段多拿的往上畫藍色柱、少拿的往下畫紅色斜線柱並標出差額，差距在 5% 內的標 OK；圖上方一行寫出需求、達標的時段比例與不足的時段數，滑鼠移到某個時段（或用左右方向鍵）時下方一行讀出它的數值。沒有需求的 master、記憶體與匯流排通道仍是折線，滑鼠移上去有十字線與數值；存取很少的 master 會自動放寬每個點涵蓋的時間（每點約四筆存取），不會畫成一筆存取一根尖柱。整段平均看不到的尖峰與斷流在這裡看得到。時間格的長度隨模擬長度自動調整（最多 256 格）。

- **量測視窗**（perf 1.5.0）：頻寬與通道使用率不再把收尾算進去。最後一個 master 停止送出之後、只剩在途存取陸續回來的那一段不計入，以前它會把使用率拉低一點。`perf_stats` 的 `warmup_ns` 可以另外排除開頭的暖機時間。時間曲線仍涵蓋整段模擬，被排除的區段以灰底標出。結果檔多 `window`（`fromNs`、`untilNs`）。

### 變更

- **QBox 釘選改為 VP Studio 分支的 `v7.4.5-vp4`**（commit `7e2f02f7`）：perf 1.5.0。模擬器與 sim agent（0.16.1）的程式沒有變，但 QBox 要換到這個 tag 重建，上面的新功能才有，Check QBox Version 也才會顯示一致。發布資料夾的 bundle 改為 `qbox-vp-v7.4.5-vp4.bundle`。內附的元件目錄由這個 tag 重新產生。
- **`vp-run --perf` 的結束碼**：固定速率（`rate_mbps`）的 master 現在自動以它為需求，所以原本結束碼 0、但其實供不上的平台，現在會回 1。

## 0.2.17（2026-12-21）

### 變更

- **QBox 釘選改為 VP Studio 分支的 `v7.4.5-vp3`**（commit `75b13543`）：比 `v7.4.5-vp1` 多了效能元件 perf 1.3.0、以 DRAMSys 當 DRAM 模型的 `dramsys_ctrl`（QBox 以 `-DENABLE_DRAMSYS=ON` 建置才有）、`platforms/perf/` 的範例平台（DRAMSys、MAU，以及一顆 SoC 兩種板子的平台與說明 `SOC-GUIDE.md`）、QBox 建模指南與範例 SoC。模擬器與 sim agent（0.16.1）的程式沒有變，但 QBox 要換到這個 tag 重建，Check QBox Version 才會顯示一致。發布資料夾的 bundle 改為 `qbox-vp-v7.4.5-vp3.bundle`。
- **內附的元件目錄由 `v7.4.5-vp3` 重新產生**：122 個型別，多了 `example_timer`。
- **INSTALL.md**：改為從新的 bundle 取得 `v7.4.5-vp3`，並說明 `-DENABLE_DRAMSYS=ON`（設定時要能連外下載 DRAMSys 等套件）。獨立版同步為 0.2.17。

## 0.2.16（2026-12-20）

### 變更

- **Data flow 分頁依位址範圍列出**：`traffic_gen` 有 `address`、`size`（不是重播檔）時，它的清單只列這個範圍碰得到的目標，目標的「Reached from」也只列位址範圍落在這裡的 `traffic_gen`（以前依接線列出所有到得了的）。其他種類的發起者（CPU 等）不變。

## 0.2.15（2026-12-20）

### 修正

- **平台檢視的路徑**：經過多條匯流排時，路徑線在第一條匯流排沿上緣、在最後一條沿下緣走，不再橫切過匯流排的名稱。

## 0.2.14（2026-12-20）

### 變更

- **Performance 面板的「Masters on each bus」表**：在自己的框內捲動（最高為視窗的七成），表頭固定在框的上緣，匯流排多、列數多時仍看得到欄位名稱；其他表不變。

### 修正

- **多條 `at_bus` 接到同一個 `at_bus`**（例如 8 條 AXI 匯流排接到一個仲裁器，各自以 `initiator_socket` 綁到它）：平台檢查不再警告「takes approximately-timed initiators only」，`masters` 的檢查也認得經這些匯流排進來的 traffic_gen。平台檢視把每一條都畫成接到後面那條匯流排（以前只畫宣告位址的那一條，其餘看起來沒有接），匯流排列寫「from 8 buses (axi0 … axi7)」，資料流向也沿著它們走。
- **平台檢視的路徑**：經過多條串接的匯流排時，路徑線沿左側的匯流排連線走，不再直直穿過每條匯流排的名稱；從匯流排自己的位址解碼表點出的路徑從該匯流排開始，不再點亮上游任意一條匯流排。

## 0.2.13（2026-12-20）

### 新增

- **整數的建構參數**：平台描述的 `args` 可以寫數字，例如 `cpu_riscv64` 的 hart id：`"args": [{ "ref": "qemu_inst" }, 0]`。產生的 Lua 會寫成數字。
  - **依元件目錄檢查**：建構參數是整數，卻寫成字串（例如 `"0"`）時，會報錯。QBox 無法把字串轉成整數，以前要到模擬啟動才會失敗。
  - **Add Module 與 Replace Model**：在整數參數輸入 `3` 或 `0x10`，會寫成數字。

- **DRAMSys 當 DRAM 模型（`dramsys_ctrl`）**：效能實驗的平台可以用 `dramsys_ctrl` 取代 `dram_ctrl`，由 [DRAMSys](https://github.com/tukl-msd/DRAMSys) 5.7.0 依 JEDEC 時序模擬 DDR3、DDR4、LPDDR4 等記憶體（公開版不含 DDR5、LPDDR5）。接法與 `dram_ctrl` 相同：`target_socket` 綁到 `at_bus`。
  - **需要另外建置**：QBox 以 `-DENABLE_DRAMSYS=ON` 設定後建置才有 `dramsys_ctrl.so`（會下載 DRAMSys 與它需要的套件）。平台用了這個型別而建置目錄沒有它時，Run Performance Experiment 與 `vp-run --perf` 會直接說明，不會等到模擬器啟動才失敗。
  - **參數**：`config`（DRAMSys 的設定檔，或它隨附範例的檔名，例如 `lpddr4-example.json`）、`memspec`、`addressmapping`，以及取代設定檔內容的 `scheduler`、`page_policy`、`refresh_policy`、`arbiter`、`request_buffer_size`、`max_active_transactions`、`mcconfig`。這些都可以放進效能掃描。
  - **Performance 面板**：Memory 表在名稱下方以小字標出模型（例如 `DRAMSys 5.7.0 LPDDR4`），有被拒絕的存取時多一欄 Rejected；表格下方列出實際跑的記憶體型號、設定檔、容量與上限頻寬（含用了上限的幾成）；失敗訊息寫出記憶體模型拒絕的原因。匯流排上每個 master 的頻寬只算成功的存取（以前連被拒絕的也算），有失敗時 Masters 表多一欄 Failed；各表的表頭不再固定在頂端（捲動時會蓋住資料列）。DRAMSys 不區分「列未開啟」與「列衝突」，兩者都算在 Misses。長度不是 2 的次方、位址未對齊或超出記憶體大小的存取，DRAMSys 不能處理，會以錯誤回應並計入 rejected。

### 修正

- **`construction_priority` 不再被當成未知參數**：這是 QBox 的 Container 讀的設定（數字小的先建構，同一值依名稱順序），每個模組都可以設，和 `log_level` 一樣。以前依元件目錄檢查會警告「has no parameter construction_priority」，vp-run 也會印出。需要它的例子：QEMU 的 `riscv_aclint_mtimer` 要在 CPU 之後建構，否則不會為該 hart 建立計時器。

## 0.2.12（2026-11-29）

### 變更

- **QBox 改用 VP Studio 分支，VP Studio 不再帶模擬器程式碼**：VP Studio 需要的 QBox 修正與元件改成 QBox 上的一個分支（分支 `vp-studio`，以上游 tag `v7.4.5` 為基礎，tag `v7.4.5-vp1`）：MTTCG 多 CPU 開機修正、`probes`、`debug_dap`、`perf` 元件、sim agent（`systemc-components/sim_agent`，0.16.1），以及存檔與還原需要的 libqemu 修補（QBox 下載 libqemu 後以 `PATCH_COMMAND` 套用，重新設定時不會重複套用）。分支另有 `vp-studio/README.md` 說明加了哪些 commit、`vp-studio/UPSTREAM.md` 是給上游的報告草稿。QBox 自己的建置就會產生 `build/sim_agent.so`（與 `sim_agent.json`），放在 `build/platforms-vp` 旁邊。分支尚未公開，目前要從拿到的分支副本 clone；日後改成公開的 fork。
- **分支的 git bundle**：分支公開前，發布資料夾附 `qbox-vp-v7.4.5-vp2.bundle`（分支與 tag 打包成一個檔案），以 `git clone -b vp-studio qbox-vp-v7.4.5-vp2.bundle ~/qbox` 取得。
- **要做的事**：把你的 QBox 換成 VP Studio 分支（以前套用過修補的 QBox 不算；另外 clone 一份，或 checkout 這個分支），再以 **Build QBox** 重建（INSTALL.md 第 3 節）。遠端主機與容器裡的 QBox 也一樣（INSTALL.md 第 9、11、12、13 節）。
- **`qbox.pin.json` 改為 `pinVersion` 2**：記錄上游（`upstream`、`base`）、分支、tag 與 commit，`repository` 在分支公開前為 `null`；不再有 `patches`。交付套件（Export Kit）的 `kit.json` 與 README 也改為寫出分支、tag 與 commit，不再附修補檔。
- **sim agent 的位置**：依序找設定 `vpStudio.simAgent.library`、模擬器旁的 `sim_agent.so`、以前版本 VP Studio 自己建置的位置（擴充套件使用者資料夾的 `build/sim-agent/`），vp-run 相同。遠端模擬先找 `vpStudio.remote.executable` 旁的 `sim_agent.so`，再找 `~/.vp-studio/build/sim-agent/`；Check Remote Host 改為列出模擬器旁的 agent 與遠端 QBox 是否為 VP Studio 分支。
- **Check QBox Version**：多列出模擬器的 QBox 是否為 VP Studio 分支，不是時警告「QBox at … is not the VP Studio branch (no systemc-components/sim_agent)」；不再檢查修補。
- **Build QBox 檢視**：拿掉修補的選項與狀態、拿掉「Build the sim agent」（QBox 的建置會產生它，建完檢查 `build/sim_agent.so`）。資料夾不是 VP Studio 分支時以錯誤說明怎麼做；空資料夾只有在釘選有 `repository` 時才會 clone。缺 agent、agent 太舊時的提示改為提供「Build QBox」（遠端時說明要在主機上以該分支重建 QBox）。
- **`tools/qbox-pin/build-qbox.sh`**：不再套用修補、不再另外建 sim agent；不是 VP Studio 分支時拒絕建置（`--force` 照樣建，但沒有 sim agent）；`--no-agent`、`--no-patches` 仍接受但不做任何事。元件目錄改寫到 `<QBox>/build/vp-studio/`（以前是 `<QBox>/vp-studio/`，與分支的說明資料夾同名），不在 QBox 原始碼樹留下檔案。
- **內附的元件目錄**：由 `v7.4.5-vp1` 重新產生（多了 `sim_agent`）。**Add Module** 不再列出 VP Studio 自己加入的 `sim_agent`、`tracer`、`signal_tracer`、`debug_dap`。
- 容器映像（`tools/container`）：`build-image.sh` 新增 `--qbox DIR`（分支公開前必填），sim agent 從 `/opt/qbox/build/` 取出。
- **QBox 釘選改為 v7.4.5**（commit `1dd01f4b`，2026-11-25；以前是 v7.4.3 之後的 `adfde798`）。libqemu 隨之由 libqemu-v11.0-v0.17 升為 v0.21。三個 QBox 修補與 libqemu 修補不需修改即可套用；內附的元件目錄由這版重新產生（新增 `qemu_pcie`、`clic_riscv`，`qemu_rciep_pci` 已從 QBox 移除；並補上修補 0002 的 `tracer`、`signal_tracer`、`debug_dap`）。既有的 QBox 建置要換到這個 commit 重建（Build QBox 勾選 checkout 釘選 commit），sim agent 也要重建；Check QBox Version 在舊建置上會報與釘選不一致。
- **INSTALL.md 第 13 節**：實測通過的 Windows 11＋Ubuntu 22.04 工作站做法（QBox 與 sim agent 在工作站的容器中建置、模擬器在工作站上執行），與手冊第 3.1 節相同；第 1、12 節指向它。

### 移除

- 指令 **Build Sim Agent** 與 **Build Sim Agent on Remote Host**：sim agent 隨 QBox 的 VP Studio 分支一起建置。
- `patches/`（QBox 修補 0001–0003、libqemu 修補、`make-patches.js`、上游報告草稿）、`tools/sim-agent/`（sim agent 原始碼與建置腳本）、`tools/qbox-pin/apply-patch.sh`：都已移到 QBox 的 VP Studio 分支。

### 修正

依外部程式審查修正（每一項都先確認問題存在）：

- **sim agent 0.16.1**（要重新 Build Sim Agent）：
  - 暫停後繼續，接著很快又因 Run For／Run Until 到點、匯流排中斷點或例外攔截而停下時，模擬會立刻自己繼續。原因是 agent 把這次停下誤當成「除錯器讓 VM 繼續」。
  - 從存檔還原時，如果檔案系統不支援 `SEEK_DATA`（回傳 ENXIO 以外的錯誤），會把客體記憶體清成 0 並回報成功；現在改為整段讀取。
- **效能模型（修補 0003，要以 Build QBox 更新 QBox）**：`traffic_gen` 在 `max_outstanding` 大於 1、重播檔的長度又變大時，會讓進行中的存取指向已釋放的緩衝區。
- **產生的 Lua**：
  - 探針插在由接收端宣告的訊號線（例如 `gic_0.spi_in_N`）時，會產生 Lua 保留字 `in = {…}`，模擬器一啟動就報語法錯誤；保留字與含點的參數名稱現在寫成 `["…"] = …`。
  - 字串裡的換行等控制字元會被跳脫。
  - 匯流排探針保留埠的 `relative_addresses`。
  - 子系統內名稱的解析只把有 `count` 的模組當成複本。
  - `devicetree.output` 的檢查也看子系統裡的 loader。
- **Start Simulation**：
  - 啟動準備中再按一次 Start 會被忽略。
  - 已有模擬在跑時，先詢問「Stop and Start」，並等舊的模擬器放開磁碟映像。
  - 啟動失敗不會改到執行中模擬的狀態。
  - 從存檔啟動時，等待 agent 回應最多 300 秒（大的存檔載入超過 10 秒時，以前會放棄連線）。
- **重複使用的面板**：
  - Exceptions & Interrupts 面板在第二次模擬起不再更新的問題已修正；新的模擬也會清掉上一次的攔截紀錄與呼叫列表。
  - Transaction Trace 面板第二次模擬起一直顯示「Not connected」的問題已修正。
  - 一般的 Start Simulation 會清掉上一次的交易紀錄。
  - 新的模擬一開始就暫停時，Peripheral Registers 能正常讀取。
  - 函式追蹤的狀態列訊息在模擬結束時移除。
- **Connect to Sim Agent…**（手動連線）：不再沿用上一個平台的暫存器位址與遠端主機。
- **遠端模擬**：
  - 多個 QEMU instance 時，每個 instance 各有一個 gdb 埠。
  - 在主機上檢查 `probes.so`。
  - 本機轉發埠不會重複。
  - 遠端的埠改從 20000–32767 挑選，避開 Linux 的臨時埠區間。
  - 本機與遠端路徑互為前後綴時（例如 `/home/me/qbox` 與 `/srv/home/me/qbox`），路徑不會被替換兩次。
- **沒有開資料夾或多根工作區時寫設定**：Build QBox 的 Use This QBox、Map Kernel Sources、修正遠端模擬器路徑，改為寫到可用的設定層級，不再報錯。
- **交付套件（Open Kit／`--import-kit`）**：
  - 每個解開的檔案都以清理後的路徑比對 SHA256SUMS，以前 `./kit/…`、`kit//…` 這種路徑會跳過檢查；
  - 沒列在 SHA256SUMS、列了卻不存在的檔案，以及沒有 SHA256SUMS，都算失敗；
  - kit.json 裡的路徑不能跑出解開的資料夾；
  - 匯出時也帶上 libqemu 的修補；
  - 讀得懂 GNU tar 8 GiB 以上檔案的 base-256 大小欄位。
- **存檔與還原**：有多個磁碟複本（`count`）時，每個複本的磁碟各自還原，不再都套到第一個；也會看各複本的 `perIndex` 參數。
- **建模精靈產生的程式**：
  - `transport_dbg` 錯誤時回傳 0；
  - 除錯傳輸不再檢查 streaming width 與 byte enable；
  - 64 位元的預設值精確寫出（以前 `0xffffffffffffffff` 會變成無法編譯的數字）。
- **除錯**：
  - Jump to Cursor 對有多個位置的行（inline 函式、巨集）不再失敗，暫時中斷點也會刪掉。
  - Find in Memory 跨過讀不到的頁時位址正確，之後的頁仍會搜尋。
  - 符號檔路徑含 `\`（Windows）時，傳給 gdb 前會加引號並跳脫。
- **IP-XACT 匯入**：
  - 依 `addressUnitBits` 換算位址；
  - 多維 `dim` 先算總數再展開（上限 4096）；
  - 欄位的 reset 只取代該欄位的位元。
- **`vp-run --exec`**：
  - 腳本在自己的行程群組執行，逾時或中斷時整組結束（必要時 SIGKILL）；
  - 腳本成功、但模擬時間超過 `--sim-timeout` 或模擬器異常結束時，結果判為失敗。
- **Python 用戶端 `vpstudio.py` 0.5.0**：
  - `wait_for_pause()` 遇到中斷點、例外攔截或模擬結束也會返回；
  - `trace_read()` 讀出發起者；
  - 多執行緒送出時加鎖。
- **其他**：
  - UART 主控台在連線斷掉後寫入不再產生未處理的錯誤；
  - 關閉視窗時結束 UART 主控台與執行中的效能實驗；
  - GIC 檢視遇到非常數位址時說明原因；
  - Third-Party Debugger Setup 遇到非常數的 gdb_port 時報錯，不再寫成 0；
  - 平台檢視的錯誤頁加上 CSP。

## 0.2.11（2026-11-27）

### 新增

- **教學：Create Tutorial Workspace**：在 QBox 的 Ubuntu 平台旁建立一套完整演練（`vplogger-tutorial/TUTORIAL.md`）：一支會當掉、又很慢的客體程式 `vplogger`，從除錯（例外記錄、條件中斷點、MMU 轉換、程式符號）、剖析、函式追蹤、交易追蹤，到修正後的比較、CI 回歸測試與架構探索，每一步寫明用哪個工具、看到什麼、知道什麼。附三個版本的程式與原始碼、把程式寫進磁碟映像的 `install-vplogger.sh`（debugfs，不開機）、CI 腳本、架構探索的模型與掃描；建立時設定原始碼對應，並可立刻把程式寫進映像。
- **Export Trace as Replay…**（Transaction Trace 面板的 Replay…）：把記錄到的存取轉成效能模型 `traffic_gen` 的重播檔，照原樣或把某一種存取（例如 virtio 的 QueueNotify）當成一定大小的傳輸；可只取一段、加快時間。
- **Profile 的 Program…**：選一個以固定位址連結的使用者程式，使用者空間的樣本以它的函式名稱列出。
- **Start from Checkpoint…** 可同時打開目標除錯埠、剖析與函式追蹤（以前只能二選一：一般或除錯埠）。
- **vp-run**：`--fail-on REGEX`（主控台一出現就失敗，不等逾時）、`--exceptions`、`--profile`、`--ftrace`、`--probes`（和 Start Simulation 一樣打開 sim agent 的功能，給 `--exec` 的腳本用）。
- 函式追蹤摘要多一張「Functions by instructions with callees」表（含子函式的指令數），一個系統呼叫的整條路徑一眼可見。
- Load Symbol File at Address… 對以固定位址連結的程式自動填好 `.text` 位址。

### 修正

- **Add Conditional Breakpoint 不停**：函式宣告的那一行可能只對應到被 inline 的副本（Linux 的 `arm64_force_sig_fault`：265 行），中斷點永遠不會觸發。現在改用 gdb 對 `break <函式>` 選的那一行（267 行）。
- **從存檔啟動的模擬以同一名稱再存檔，會毀掉存檔**：取代存檔時先刪資料夾，連同模擬正在用的磁碟副本，存檔因此不完整。現在拒絕並說明。從存檔啟動時，若另一個從同一存檔啟動的模擬還在跑，也拒絕複製磁碟（以前會改到它的磁碟）。
- **Markdown 預覽沒有開**（函式追蹤摘要、第三方除錯器說明）：VS Code 的 Markdown 擴充套件還沒啟動時，`markdown.showPreview` 不在已註冊的指令清單裡，VP Studio 就改以文字開啟。現在直接呼叫，失敗才以文字開啟。
- **Add Debug Configurations 找不到平台的符號檔**：焦點在終端機或面板、工作區又有多個平台時，找不到平台，設定裡就沒有 vmlinux。現在改用正在執行的平台。

## 0.2.10（2026-11-23）

### 新增

- **OpenOCD 除錯埠的核心除錯（G-13 第二段）**：Start Simulation with OpenOCD Port 寫出的 OpenOCD 設定改為每顆核心一個 `aarch64` 目標（一個 SMP 群組，gdb server 在 3333 埠、每顆核心一個 thread）。OpenOCD 可以停住、單步、讀寫暫存器與記憶體、設硬體與軟體中斷點，gdb 可經 OpenOCD 除錯客體核心。需要更新 QBox 的修補 0002（Build QBox），模擬器的 `debug_dap` 才有這些功能。
- **Build QBox 先檢查主機的套件**：建置前檢查 QBox 需要的工具與開發套件（cmake 3.21 以上、編譯器、ninja、Python venv 與標頭檔、libelf、libzip、GLib、libfdt、asio，以及 libqemu 用到的 pixman、slirp、SDL2、epoxy、libjpeg、virglrenderer）。以前缺一個套件要等 CMake 或 libqemu 的 configure 跑到一半才失敗，而且一次只報一個。缺套件時 Build QBox 檢視列出缺的項目與 `sudo apt install` 指令（Copy install command、Check again；確定檢查不準時可 Build Anyway），`tools/qbox-pin/build-qbox.sh` 也在 clone 之前停下並印出同樣的清單（`--no-deps-check` 跳過）。單獨檢查：`bash tools/qbox-pin/check-deps.sh`。
- `vp-kaslr`（`tools/gdb/vp-linux.py` 0.3.1）在讀不到 VBAR_EL1 時（OpenOCD 的 gdb server），改由核心 CPU 的 PC 以 2 MiB 為單位找出 KASLR 位移。

### 變更

- OpenOCD 設定不再有 `vp_halt`、`vp_resume`、`vp_halt_all`、`vp_resume_all`：改用 OpenOCD 自己的 `halt`、`resume`。`vp_status` 保留。gdb 斷開時核心繼續執行。

## 0.2.9（2026-11-23）

### 修正

- 客體 `poweroff`（或在模擬器終端機按 Ctrl-\\）讓模擬器結束後，狀態列仍顯示「VP running」、要按 Stop 才恢復。現在 VP Studio 偵測到模擬器結束（VS Code 的 shell integration 回報指令結束，或 sim agent 的連線被另一端關閉）就自動恢復狀態、中斷 agent、關閉 UART 主控台，並在狀態列說明；模擬器的終端機留著，可以看最後的輸出。

## 0.2.8（2026-11-23）

### 新增

- **多個 UART 主控台**：平台中接 `char_backend_socket` 的 UART，Start Simulation 時各開一個終端機（「UART <模組>」），可雙向收發；埠被占用時自動換空閒埠，遠端模擬經 SSH 轉發。

## 0.2.7（2026-11-23）

### 新增

- **Linux pretty-printer**：「變數」「監看」中 `cpumask` 顯示為 `{0-7}`、`atomic_t` 與 `refcount_t` 顯示數值、`kuid_t`／`kgid_t` 顯示編號、`qstr` 顯示名稱（設定 `vpStudio.debug.prettyPrinters`，預設開）。

## 0.2.6（2026-11-23）

### 新增

- **Memory Layout…**：選記憶體分頁每列顯示幾個 word、word 多大（1 到 16 bytes）。

### 變更

- Memory Inspector 的預設改為每列 4 個 32 位元 word（16 bytes），不再是每列 4 bytes。

## 0.2.5（2026-11-23）

### 新增

- **Find in Memory…**：在虛擬（經除錯器）或實體（經 sim agent）位址範圍中找文字、位元組或數值，結果開在 Memory Inspector。
- **View Address as Type…**：把位址當成 C 型別（例如 `struct task_struct` at `$SP_EL0`）加到監看並展開。
- **Load Symbol File at Address…**：在指定位址載入 ELF 的符號（核心模組 `.ko` 等）。
- **CPU Stepping…**：切換單步時只讓選取的 CPU 前進（gdb 的 scheduler-locking step）。
- **跨視圖聯動**：每次停下（除錯器的停止或單步，或模擬暫停），Peripheral Registers 標出自上次停下以來改變的暫存器與欄位（● was 舊值），Transaction Trace 與 Transactions 分頁標出兩次停下之間的匯流排存取；點一筆存取會在 Peripheral Registers 選到它的暫存器。
- **Load Kernel Module Symbols**：讀出客體 Linux 已載入的模組，找到 `.ko`（`vpStudio.debug.moduleDirs`，或從平台的 ext4 磁碟映像複製出來）後以實際的 section 位址載入符號；每個除錯工作階段第一次停下時自動載入找得到的（`vpStudio.debug.moduleSymbols`）。gdb 指令 `vp-lsmod`。
- **多個 QEMU instance 的除錯**：Start Simulation with Target Debug Port 為每個 instance 開一個 gdb 埠，Add Debug Configurations 為每個 instance 寫一個設定，加上一次附加全部的「VP: attach to every QEMU instance」。
- **例外發生前的呼叫**：Exceptions & Interrupts 攔截停下時，列出那顆 CPU 最後的呼叫與返回、仍未返回的呼叫鏈（需以 Start Simulation with Function Trace 啟動並開始記錄；sim agent 0.16.0 的 `ftrace.tail`，要重建）。
- **Jump to Cursor (Set PC)**：原始碼編輯器右鍵（或 Debug 組），把選取 CPU 的 PC 移到游標所在行，只動 PC，其他 CPU 不會趁機執行。CDT 本身不支援跳到游標。
- **Translate Virtual Address…**：除錯暫停時把虛擬位址轉成實體位址，列出每一層頁表描述元、EL1／EL0 的讀寫執行權限、記憶體類型與 shareability，以及實體位址落在哪個模組；轉換失敗時寫出 fault 的種類與層級。CPU Registers 中 PC、SP、LR 旁的 **pa** 按鈕直接轉換該值。
- **QEMU Monitor…**：經 gdb 執行 QEMU monitor 指令（`info mtree -f`、`xp` 看實體記憶體等），輸出開在唯讀文件。
- **Exceptions & Interrupts**：SVC 可只攔特定系統呼叫（名稱或號碼，例如 `openat, ioctl`），事件也顯示系統呼叫名稱（sim agent 記錄 x8）。

### 修正

- 平台有多個 QEMU instance 時，從 VS Code 啟動模擬會 segfault：sim agent 用了第一個找到的 instance 註冊例外記錄（預設開），但 plugin id 屬於另一個。sim agent 0.16.0 新增參數 `plugin_qemu`，由 VP Studio 指定；較舊的 agent 遇到多個 instance 時不開例外記錄。

## 0.2.4（2026-11-23）

### 新增

- **Show Memory…**：除錯暫停時輸入位址或運算式（例如 `&jiffies`、`$sp`），以 Eclipse CDT 的 Memory Inspector 打開記憶體，以 hex 表格查看與修改，不必下 gdb 指令。CPU Registers 檢視中 PC、SP、LR 與像位址的暫存器旁有 **mem** 按鈕，標題列也有這個指令。
- 沒有安裝 Memory Inspector 時，附加除錯器或按 Show Memory 會詢問並直接安裝，不必到擴充功能面板搜尋；在除錯中途安裝時提供「Reattach」，重新附加後即可使用（模擬繼續執行）。
- 獨立版內建 Memory Inspector（`eclipse-cdt.memory-inspector` 1.3.0）。說明見 [docs/debugging.md](docs/debugging.md)。
- **Debug Layout**：一個指令排好除錯版面：Run and Debug 側欄，編輯區左邊原始碼、右上反組譯、右下記憶體；已開的窗格不會重複開。
- **Show Disassembly**：開 VS Code 的反組譯檢視；CPU Registers 中 PC 旁也有 **dis** 按鈕。第一次開時可選擇只顯示指令（混入原始碼時核心的指令會不依位址排列）。
- **Peripheral Registers** 也出現在 Run and Debug 側欄（與 VP Studio 側欄的相同），除錯時不必切換側欄。
- **Interrupt Controller (GIC)**：列出 GICv3 每個中斷由哪個裝置驅動、是否 enable／pending／active、優先權、觸發方式、群組與目標 CPU，並寫出送不到 CPU 的原因（沒 enable、群組關閉、優先權 0xFF、路由到不存在的 CPU、redistributor 睡眠等）。暫停或被除錯器停住時自動讀取，也可在執行中每秒讀取；只讀沒有副作用的暫存器。
- **Exceptions & Interrupts**：記錄 CPU 進入的每一次例外與中斷（種類、ESR 解讀、FAR、EL、PC、向量），並可在指定種類（Data abort、Undefined instruction、SVC、IRQ…，可限定來自 EL0 或 EL1）發生時停下：那顆 CPU 停在向量入口，處理程序還沒執行。不需要除錯器，也不限於 Linux。需要 sim agent 0.15.0（設定 `vpStudio.exceptions.record`，預設開）。
- sim agent 0.15.0：`exc.*` 方法與參數 `exceptions`；`mem.read`／`mem.write` 的 `width` 把一段讀寫拆成暫存器大小的存取；有除錯器時若由除錯器繼續被 agent 暫停的模擬，agent 也跟著繼續（以前 SystemC 會停著）。
- **Add Conditional Breakpoint…**：在函式上設帶條件與命中次數的中斷點。CDT 的函式中斷點會忽略條件與命中次數，這個指令改設在函式所在的原始碼行，本機沒有原始碼也可以。

## 0.2.3（2026-11-22）

### 修正

- **效能面板**：執行或掃描根本無法進行時（結果資料夾無法建立或寫入），面板不再一直停在「Running」，而是顯示「Failed」與原因。按 Stop 與正常結束的行為不變。
- **Build QBox**：VP Studio 更新後修補檔內容有變時，已經套用舊版修補的 QBox 不再建置失敗。`build-qbox.sh` 會逐檔把修補更新到目前版本，被取代的舊檔留在 QBox 的 `build/vp-studio-replaced/`；做不到時停止，不改動任何檔案。
- **Check QBox Version**：修補未套用的警告說明可能是套用了舊版，並建議以 Build QBox 處理。
- **Windows 簽出**：`patches/` 下的檔案一律使用 LF 換行。先前在 `core.autocrlf` 開啟時，修補檔會被轉成 CRLF 而無法套用。
- **元件目錄**（`catalog/qbox-catalog.json`）：不再含有產生它的那台機器的資料夾路徑；`tools/qbox-catalog` 寫檔時改以 `<qbox>`、`<libdir>`、`<qbox-catalog>`、`~` 表示。
- 修補 0002 加進 QBox 的 `debug_dap/README.md` 中，VP Studio 檔案的路徑已更正。
- **打包**：`package.json` 加上 `repository`（GitHub 的 PanKuoTsai/vp-dev）。README 與變更記錄改用相對連結後，沒有它 `npm run package` 會失敗。

### 變更

- **平台描述的 schema** 改為 JSON Schema draft-07，與其他三份一致；接受與拒絕的平台檔和之前相同。四份 schema 的 `$id` 統一為 `https://novatek.com.tw/vp-studio/schemas/<檔名>`。
- **獨立版的檔名跟著版本**：AppImage 為 `VP-Studio-0.2.3-x86_64.AppImage`（以前固定為 0.2.0）。
- **打包**：`tools/` 改為整個隨擴充套件出貨，只排除建置輸出；新增的工具檔不必再逐一登記。
- **README** 精簡為概觀、安裝與使用，其餘章節移到 `docs/`（功能說明、驗證狀態、除錯、命令列與 CI、設定、專案結構）。
- **原始碼的位置**（指令、設定與功能都不變）：
  - `extension.js` 只留啟動與註冊，其餘依功能分到 `src/`。
  - `lib/` 依主題分成 `platform`、`sim`、`analysis`、`debug`、`generate`、`setup`、`webview`。
  - 各 webview 頁面的樣式表與頁面腳本移到 `media/`。
  - Create Example 複製的範本由 `examples/` 移到 `templates/`；隨附的暫存器描述由 `catalog/registers/` 移到 `registers/`。
  - Windows 的 SSH 密碼輔助程式由 `lib/` 移到 `prebuilt/win32/`，並附 SHA-256。
  - 修補 0002、0003 的內容以原始碼存放在 `patches/qbox/src/`，修補檔由 `patches/make-patches.js` 產生。

### 新增

- **CI**（GitHub Actions）：推送到 `main` 與每個 pull request 時，在 Linux 上以 Node.js 18 與 22 執行測試，並執行 lint 與型別檢查。
- **開發工具**：`npm run lint`（ESLint）、`npm run typecheck`（以 TypeScript 檢查 JavaScript，既有的發現記在基準清單，只有新出現的才算失敗）。
- **測試**：依主題分成多個檔案，可單獨執行（`node test/run.js core view`）；新增 schema、修補檔、打包清單與元件目錄的檢查。
- 說明文件：`catalog/README.md`、`prebuilt/README.md`、`tools/README.md`，以及這份變更記錄。

## 0.2.2（2026-11-22）

匯入這個版本庫時的版本。這一版有哪些功能、還沒有哪些，見 [功能說明](docs/features.md)；更早版本的變更沒有記錄在這個版本庫裡。
