# 命令列與 CI（vp-run）

[VP Studio](../README.md) 的說明文件。

`bin/vp-run` 不開 IDE 就能啟動平台、看主控台（UART）輸出是否出現指定文字，並以結束碼回報結果，給 CI 與測試腳本用。需要 Node.js 18 以上：依序用 `VP_NODE`、`PATH` 上的 `node`、VS Code 內建的 Node（所以裝了 VS Code 就不必另裝 Node.js）；從 .vsix 解開的檔案沒有執行權限時用 `sh bin/vp-run`。平台檢查、Lua 產生、啟動前檢查與擴充套件相同（共用 `lib/`）。

```sh
bin/vp-run --qbox ~/qbox --snapshot --timeout 900 --junit boot.xml \
  --expect 'login:' --send root \
  --expect 'Password:' --send root \
  --expect '# $' --send poweroff --wait-exit \
  ~/qbox/platforms/ubuntu/ubuntu-aarch64.platform.json
```

| 選項 | 用途 |
|---|---|
| `--expect REGEX`、`--send TEXT` | 依序執行：等主控台輸出符合 REGEX（JavaScript 語法，每次從上一個符合處之後找）；送出 TEXT 加 Enter |
| `--send-env NAME` | 送出環境變數 NAME 的值加 Enter；報告只寫 `$NAME`，給密碼用（CI 的密碼變數） |
| `--qbox DIR`、`--exe PATH` | QBox 資料夾（模擬器的工作目錄，預設目前目錄）與模擬器（預設 `build/platforms-vp`） |
| `--timeout SEC` | 整次執行的實際時間上限，預設 600 秒 |
| `--sim-timeout TIME` | 模擬時間到 TIME（例如 `30 s`）就算失敗；需要 sim agent 0.4.0 以上 |
| `--wait-exit` | 步驟完成後等模擬器自己結束（例如送出 `poweroff` 之後），結束碼 0 才算通過；沒有任何步驟時也是如此 |
| `--exec CMD` | 步驟完成後執行 CMD（`sh -c`），以它的結束碼為準；環境變數有 `VP_AGENT_HOST`、`VP_AGENT_PORT`、`VP_PLATFORM` 與平台的主機轉發埠（`HOST_PORT_SSH` 對應 `VP_HOST_PORT_SSH`）。腳本在自己的行程群組執行：`--timeout`、`--sim-timeout`、中斷 vp-run 或模擬器異常結束時，整個群組收到 SIGTERM，5 秒後 SIGKILL；腳本結束後留下的子行程也會被結束。腳本結束碼為 0，但模擬時間超過 `--sim-timeout`（結束碼 1）或模擬器以非 0 結束碼或訊號結束（結束碼 3）時，結果仍是失敗；模擬器以 0 結束（例如腳本讓客體 poweroff）不算失敗 |
| `--snapshot` | 以 `snapshot=on` 開磁碟映像：客體的修改不寫回，每次都從同一份映像開始，也不會累積 `*.journal~`（K-11） |
| `--param INST.NAME=VALUE` | 這次執行改一個模組參數（VALUE 以 JSON 解析，失敗就當字串） |
| `--fail-on REGEX` | 主控台一出現符合 REGEX 的輸出（例如 `Segmentation fault\|Kernel panic`）就失敗，不必等 `--expect` 逾時；可重複 |
| `--exceptions`、`--profile`、`--ftrace` | 和 Start Simulation 一樣，讓 sim agent 記錄例外與中斷、取樣剖析、函式進出追蹤（`--exec` 的腳本以 `exc.*`、`profile.*`、`ftrace.*` 讀取；函式追蹤要以 `ftrace.setEnabled` 開始記錄）。需要 sim agent 0.15.0 以上（例外） |
| `--mem-traffic[=L1,LLC]`、`--mem-record`、`--save-mem-traffic FILE` | 記憶體流量（sim agent 0.18.0）：`--mem-traffic` 讓快取模型備妥（`L1,LLC` 是每顆 CPU 的第一級快取與共用末級快取的大小，例如 `64k,2M`，`0` 表示沒有；省略為 `32k,1M`）；`--mem-record` 是一個步驟，和 `--expect`、`--send` 一樣依序執行，從那裡開始錄製；`--save-mem-traffic FILE` 在步驟做完後停止錄製，寫出 `FILE`、`FILE.replay.csv`（`traffic_gen` 的重播檔）與 `FILE.md`（摘要），沒有 `--mem-record` 時從一開始就錄。要在客體 `poweroff` 之前存。例：`--expect 'root@' --mem-record --send 'make test; echo done=$?' --expect 'done=0' --save-mem-traffic out/test.memtraffic` |
| `--coverage`、`--cov-record`、`--save-coverage FILE`、`--coverage-elf FILE[+0xOFFSET]`、`--coverage-program FILE`、`--coverage-branches` | 程式碼覆蓋率（sim agent 0.20.0）：`--coverage` 讓 agent 備妥；`--cov-record` 是一個步驟，從那裡開始錄；`--save-coverage FILE` 在步驟做完後寫出 `FILE`（執行過的位址範圍）、`FILE.md`、`FILE.csv`，以及找得到行號表時的 `FILE.info`（LCOV）。沒有 `--cov-record` 時從第一道指令錄起。`--coverage-elf` 是對照的 ELF 檔（預設為平台 `debug.symbols` 的第一個）；arm64 Linux 核心開了 KASLR 時，位移由執行中的核心自動讀出，也可以用 `+0xOFFSET` 自己指定。`--coverage-program FILE` 只錄客體裡的一支程式（它的 ELF 檔，要連結在固定位址），並以它為對照。模擬自己結束（裸機程式）時，記錄在結束那一刻寫出。例：`vp-run --qbox . --save-coverage out/dma.vpcov --coverage-elf platforms/example-soc/sw/dma.elf --wait-exit platforms/example-soc/dma.platform.json` `--coverage-branches` 另外記錄每個條件分支往哪邊走（sim agent 0.24.0；錄製時較慢），報告多出分支結果的統計，`FILE.info` 多 `BRDA`。`--coverage-program` 的程式可以是位置無關的（PIE）或共用函式庫（sim agent 0.24.0） |
| `--probes` | 和 Start Simulation 一樣，在所有可插的位置放好探針、不記錄；`--exec` 的腳本以 `trace.setPoints` 開關、`trace.read` 讀取 |
| `--faults FILE` | 注入 `FILE`（`*.faults.json`）列的故障：存取回錯誤、資料位元翻轉、寫入被丟掉、訊號卡在某個電位。模擬一啟動就暫停，故障設好才繼續，所以第一次存取就算數；會像 `--probes` 一樣放好探針；有步驟或 `--exec` 時，結束前列出每個故障實際作用了幾次。需要 sim agent 0.17.0。檔案寫錯或探針名稱不存在時結束碼 3 |
| `--repeatable` | 可重複的時序：QEMU 改成單一執行緒，客體的時間由執行的指令數決定（每個指令 1 ns），不再跟著主機的快慢。兩次執行會接近很多，但不保證完全相同：單一 CPU、還沒讀磁碟之前，主控台輸出連核心的時間戳都相同；之後（磁碟由主機完成的時間、多顆 CPU 之間的切換）時間戳會差在毫秒以內到 0.1 秒。不能和 `--restore` 並用 |
| `--agent PATH` 或 `none` | sim agent 函式庫；預設依序找 `VP_SIM_AGENT`、模擬器旁的 `sim_agent.so`（QBox 的 VP Studio 分支建置時一起產生）、以前版本 VP Studio 自己建置的位置（VS Code／VSCodium／VP Studio 獨立版的使用者資料夾、擴充套件資料夾） |
| `--log FILE`、`--junit FILE`、`--quiet` | 主控台輸出另存檔案；JUnit XML 報告（每個步驟一個 testcase，附最後 64 KB 主控台輸出）；不把主控台輸出印到 stdout |

結束碼：0 通過、1 步驟失敗或逾時、2 模擬器異常結束、3 設定錯誤（找不到檔案、平台有錯誤、磁碟映像被占用等）。結束時以 SIGHUP 收掉模擬器，10 秒內沒結束就 SIGKILL，不留下行程。

Python 測試腳本用 `tools/vp-py/vpstudio.py`（只用標準函式庫）呼叫 sim agent：

```python
from vpstudio import SimAgent
with SimAgent() as sim:            # 由 vp-run --exec 設的 VP_AGENT_PORT 找到模擬
    sim.pause()
    sim.run_for("200 ms")
    status = sim.wait_for_pause(timeout=60)
    print(status["time"]["text"], sim.param("platform.quantum_ns"))
```

存檔與還原（CI 只開機一次，之後每個測試從存檔開始）：

```sh
bin/vp-run --qbox ~/qbox --expect 'login:' --send root --expect 'Password:' --send-env ROOT_PW \
  --expect '# $' --save-checkpoint ck/login platforms/ubuntu/ubuntu-aarch64.platform.json
bin/vp-run --qbox ~/qbox --restore ck/login --snapshot --send 'uname -a' --expect aarch64 \
  platforms/ubuntu/ubuntu-aarch64.platform.json
```

`--save-checkpoint DIR` 在步驟跑完後存檔（之後才執行 `--exec`、`--wait-exit`）。`--restore DIR` 從存檔啟動：磁碟先複製到 `DIR/run/`；加 `--snapshot` 則直接以 snapshot=on 開存檔裡的磁碟，不複製、也不保留客體的寫入（這時不能再存檔）。存檔載入失敗時立刻以結束碼 3 結束。實測從存檔到客體回應約 13 到 15 秒，冷開機約 240 秒。

交付套件（給別人開機用，見[功能說明](features.md)的交付套件）：

```sh
bin/vp-run --qbox ~/qbox --export-kit ubuntu-kit.tar.gz --omit image_ext4.img \
  --url image_ext4.img=https://example.com/image_ext4.img platforms/ubuntu/ubuntu-aarch64.platform.json
bin/vp-run --import-kit ubuntu-kit.tar.gz --into ~/kits     # 解開並比對 SHA256SUMS
```

`--omit PATH`（可重複；套件中的路徑或檔名）、`--omit-larger MB`、`--url PATH=URL`、`--allow-missing`（平台引用的檔案不存在時仍匯出）、`--overwrite`（解開到已存在的資料夾）。`--import-kit` 有損壞的檔案或缺少被省略的檔案時結束碼為 1。從解開的套件執行平台時，`vp-run` 也在套件內找建模精靈的模型。

效能實驗（平台由 `traffic_gen`、`at_bus`、`dram_ctrl` 或 `dramsys_ctrl`、`perf_stats` 組成；QBox 要有 `perf.so`，用 `dramsys_ctrl` 時還要有 `dramsys_ctrl.so`）：

```sh
bin/vp-run --qbox ~/qbox --perf templates/perf/ddr-contention.platform.json      # 一次，統計寫到 perf-results/
bin/vp-run --qbox ~/qbox --perf-sweep templates/perf/cpu-outstanding.perfsweep.json --junit perf.xml
```

`--perf` 另外印出每個 master 是否合格：`traffic_gen` 寫了 `rate_mbps`、`min_required_mbps`、`max_latency_ns` 或 `buffer_bytes` 時（QBox 的 perf 1.4.0），結果逐一列出 `PASS <名稱>` 或 `FAIL <名稱>: <原因>`，有任何一個不合格時結束碼為 1。perf 1.7.0 起，每個 `FAIL` 的下一行多一句話說明它的時間花在哪（例如等自己的 `max_outstanding`、在哪條匯流排等仲裁、在哪個 MAU 後面的記憶體）。

`--perf-sweep` 跑掃描檔中每一種參數組合，在 `--out DIR`（預設掃描檔旁的 `perf-results/<名稱>-<時間>/`）寫出 `results.json`、`results.csv` 與每次的 `run-<n>.json`，並在標準輸出印出各次的指標。掃描檔的 `checks`（`{"metric": …, "min": …, "max": …, "where": {…}}`）是 CI 門檻：任何一項不符或任何一次執行失敗，結束碼為 1；`--junit` 把每項檢查寫成一個 test case。掃描檔也可以寫 `scenarios`（使用情境）：`[{"name": "4K playback", "off": ["isp", "dma"], "set": {"vdec.rate_mbps": 1950}}, …]`，每個情境跑一次（同時有 `sweep` 時，每個情境對每一組掃描值各跑一次）；`off` 是這個情境裡關掉的 `traffic_gen`（需要 QBox 的 perf 1.8.0），`set` 是要改的參數。每個情境印一行 `PASS <名稱>` 或 `FAIL <名稱>`，附最忙的匯流排通道與記憶體，不合格的 master 各一行原因；情境中有 master 不合格就算一項檢查失敗，結束碼為 1。檢查的 `where` 可以用 `{"scenario": "<名稱>"}`。`--jobs N` 同時執行的模擬數（預設 CPU 數的一半）；`--timeout` 是每次執行的上限。

比較、報告、找門檻與匯流排 trace（都不需要 IDE）：

```sh
bin/vp-run --perf-compare before.perf.json after.perf.json          # 兩次結果的差異；原本合格的 master 變成不合格時結束碼 1
bin/vp-run --perf-report perf-results/soc.perf.json                 # 一次實驗（或掃描的 results.json）寫成 .md 與 .html
bin/vp-run --qbox ~/qbox --perf-find cpu.max_outstanding=4..64 soc.platform.json
bin/vp-run --qbox ~/qbox --perf-find mmu.tlb_entries=0..2048 --check 'initiators.gpu.bandwidthMBps>=2900' smmu.platform.json
bin/vp-run --bus-trace trace.csv --move 0x0,0x40000000 --out replay/
```

`--perf-find MODULE.PARAM=LOW..HIGH[:STEP]` 找出範圍內「每個 master 仍合格、每個 `--check` 都成立」的最後一個值：先跑兩端，再逐步縮小（`--jobs` 是同時跑幾個，預設 3）；標準輸出只印那個值，報告在 `--out DIR`（預設 `perf-results/<名稱>-limit-<參數>/`）的 `limit.md`、`limit.html`，每次執行的統計是 `run-<值>.json`。兩端都合格時結束碼 0（範圍內沒有門檻），兩端都不合格時 1。搜尋假設合格與否在範圍內只翻轉一次。

`--bus-trace FILE` 把文字的匯流排 trace 依 master 拆成 `<名稱>.<master>.replay.csv` 與摘要 `<名稱>.bus-trace.md`。欄位依標題辨認（time／dir、rw、rnw／addr／bytes、length 或 len＋size／id／master），辨認不出來時以 `--columns time=..,dir=..,address=..,bytes=..` 指定（標題名稱或從 1 起算的欄號）；`--time-unit`（ps、ns、us、ms、s、cycles，cycles 要 `--clock-mhz`）、`--data-bytes`（只有 len 沒有 size 時每拍的位元組數）、`--address-radix hex|dec`、`--move BASE[,SPAN[,ORIGIN]]`（把位址搬到效能平台的位址；不給就保持原樣）。有 AR／AW 列的 trace 只取這兩種列，R、W、B 的列略過。`FILE` 也可以是 RTL 模擬的 VCD 波形：同一個 scope 裡的 `awvalid`、`awready`、`awaddr`、`awlen`、`awsize`（與 `ar…`）是一個介面，握手還原成交易後寫在 `<名稱>.transactions.csv`，再照上面的方式拆檔；`--clock NAME` 指定時脈訊號的名稱（預設自己找 `aclk`、`clk` 等）。

基準線、校正與敏感度：

```sh
bin/vp-run --qbox ~/qbox --perf --save-baseline soc.perf-baseline.json soc.platform.json   # 存成基準線
bin/vp-run --qbox ~/qbox --perf --baseline soc.perf-baseline.json soc.platform.json        # 對照；偏離時結束碼 1
bin/vp-run --qbox ~/qbox --perf-calibrate ddr.tCL=10..40 --target memories.ddr.bandwidthMBps=15000 soc.platform.json
bin/vp-run --qbox ~/qbox --perf-sensitivity --percent 20 soc.platform.json
```

`--baseline FILE` 在 `--perf` 跑完後對照基準線：某個數字比基準線差、超過容許誤差，或原本合格的 master 變成不合格，結束碼 1（`--strict`：變好、或沒有好壞方向的數字變了也算）。容許誤差寫在基準線檔的 `tolerance`：`percent`（預設 5）、`points`（使用率與命中率，百分點，預設 5）、`metrics`（個別指標的完整路徑，或路徑的結尾如 `latencyNs.p99`）。對照的結果另寫成 `perf-results/<名稱>.baseline-check.md`、`.html`。

`--perf-calibrate MODULE.PARAM=LOW..HIGH[:STEP] --target METRIC=NUMBER` 找出讓指標等於量測值的參數值（`--tolerance` 百分比，預設 1）；標準輸出印那個值，報告是 `--out DIR`（預設 `perf-results/<名稱>-calibrate-<參數>/`）的 `calibration.md`。量測值不在範圍兩端的結果之間時結束碼 1。假設指標在範圍內單調。

`--perf-sensitivity` 把效能模型的數值參數各自上下調 `--percent`（預設 20）各跑一次（`--params a.b,c.d` 指定參數，預設是 master 自己的流量以外的全部；`--metrics` 指定指標，預設每個 master 的頻寬與延遲 p99），結果是 `--out DIR`（預設 `perf-results/<名稱>-sensitivity/`）的 `sensitivity.md`、`.html`、`.csv`。

不確定性、最省的組合與架構文件：

```sh
bin/vp-run --qbox ~/qbox --perf-uncertainty --runs 200 --percent 20 --range ddr.tCL=18..26 soc.platform.json
bin/vp-run --qbox ~/qbox --perf-minimize sysbus.clock_mhz=200..1000:50 --perf-minimize mau0.clock_mhz=200..1000:50 soc.platform.json
bin/vp-run --architecture soc.platform.json
```

`--perf-uncertainty` 抽 `--runs N`（預設 100）種參數組合：每個參數在自己的範圍內（`--range 模組.參數=下限..上限`，可重複；其餘是現值上下 `--percent`，預設 20），`--params`、`--metrics` 同 `--perf-sensitivity`，`--seed` 換一組抽樣。結果是 `--out DIR`（預設 `perf-results/<名稱>-uncertainty/`）的 `uncertainty.md`、`.html`、`.csv`（每種組合一列）。全部合格的比例低於 `--min-pass`（百分比，預設 100）時結束碼 1。

`--perf-minimize 模組.參數=下限..上限[:步距]`（可重複，依給的順序）把每個參數降到「每個 master 仍合格、每個 `--check` 都成立」的最低值，一輪一輪做到都不動；每個參數從平台的值開始（不在範圍內時從上限）。標準輸出印 `參數=值`，報告是 `minimum.md`；起點就不成立時結束碼 1。沒有需求的 master 不受保護，要用 `--check` 加條件。

`--architecture` 把平台寫成 `--out STEM`（預設平台旁的 `<名稱>.architecture`）的 `.md`、`.html`（自足的一頁）與 `.svg`（方塊圖）；平台旁有上一次效能結果時一併附上。

表格、評估流程與軟體流量：

```sh
bin/vp-run --to-table soc.platform.json                       # 平台的效能模型寫成 soc.table.csv
bin/vp-run --from-table soc.table.csv                         # 表格變成 soc.platform.json，並檢查
bin/vp-run --qbox ~/qbox --perf-study soc.perfstudy.json --junit study.xml
bin/vp-run --qbox ~/qbox --perf-with-traffic traces/boot.memtraffic --master cpu soc.platform.json
bin/vp-run --qbox ~/qbox --perf-sensitivity --pairs 4 soc.platform.json
```

`--from-table FILE` 的表格：第一列是欄名；`kind`（master、bus、memory、cache、translation，空白視為 master）、`name`、`to`（master 接到匯流排、快取或位址轉換；快取與位址轉換接到後面的匯流排；記憶體接到它所在的匯流排；匯流排接到它前面的匯流排，多條以空白分開）、`address`、`size`、`needs_mbps`、`bus_qos`（例如 `priority=3 min_mbps=6000`，或 `mau0: min_mbps=6000; sysbus: priority=3`）、`duration_us`（沒給時每個 master 跑 500 µs）、`model`（記憶體：`dram_ctrl` 或 `dramsys_ctrl`）、`description`；其他欄位是模型的參數。表格有錯時逐列列出、結束碼 3；平台有檢查錯誤時結束碼 1。`--to-table` 預設寫到平台旁的 `<名稱>.table.csv`。

`--perf-study FILE` 執行評估流程檔：`{ "platform": "...", "title"?: "...", "steps": [ { "run": true }, { "sweep": "x.perfsweep.json" }, { "limit": { "param", "from", "to", "step"?, "checks"? } }, { "sensitivity": { "percent"?, "params"?, "pairs"? } }, { "uncertainty": { "runs"?, "percent"?, "ranges"?: { "模組.參數": [下限, 上限] }, "minPass"? } }, { "architecture": true } ] }`，每一步可加 `"name"` 與 `"optional": true`。`run` 會對照平台旁的基準線（`{ "run": { "baseline": "檔案" } }` 指定別的，`false` 不對照）。結果是 `--out DIR`（預設流程檔旁的 `perf-results/<名稱>/`）的 `study.md`、`study.html` 與每一步的資料夾；有必要的步驟不成立時結束碼 1；`--junit` 每一步是一個測試。

`--perf-with-traffic FILE --master NAME` 把平台照原樣與「NAME 改送 FILE 的流量」各跑一次並比較（`traffic.md`、`.html`）。FILE 是 `.memtraffic`（`--mips`，預設 1000）或重播檔。流量比其他 master 執行的時間長時取最忙的一段（`--part start` 取開頭）。換上錄到的流量後，該 master 不再有頻寬需求。

`--perf-sensitivity --pairs N` 在敏感度之後把影響最大的 N 個參數兩個一組一起調（每組四次執行），報告多一節「Parameters together」。

方案比較與歷史：

```sh
bin/vp-run --qbox ~/qbox --perf-compare-platforms soc-ddr4.platform.json soc-lpddr4.platform.json
bin/vp-run --qbox ~/qbox --perf --history --note "wider system bus" soc.platform.json
bin/vp-run --perf-history soc.platform.json
```

`--perf-compare-platforms A B` 列出兩個平台結構上的差異，兩者各跑一次，再列出結果的差異（`--out STEM`，預設 B 旁的 `perf-results/<A>-vs-<B>.platforms.md`、`.html`）；A 合格而 B 不合格的 master 讓結束碼為 1。

`--perf --history` 把這次執行記進平台旁的 `<名稱>.perf-history.jsonl`（數字、合格與否、當時的平台）；平台與數字都和上一筆相同時不重複記，除非給了 `--note`。`--perf-history` 把歷史寫成報告（預設 `perf-results/<名稱>.history.md`、`.html` 與兩張趨勢圖）。

`--perf-report`、`--perf-sensitivity`、`--perf-uncertainty`、`--perf-study` 的報告現在都帶圖：SVG 檔寫在 Markdown 旁邊，HTML 把它們內嵌進去。






範例：`examples/ci/test_platform.py`（以 `--exec` 執行）、`examples/ci/.gitlab-ci.yml`、`examples/ci/Jenkinsfile`。Ubuntu 範例映像的帳號密碼是 root/root（QBox `fw/build_linux_dist_image.sh`）。

## 螢幕截圖與合一時間軸

平台有 `"screen"` 時，兩個步驟可以放在 `--expect`、`--send` 之間：

```sh
vp-run --qbox ~/qbox --expect 'screen: drawn' --screenshot out/screen.png platforms/example-soc/screen.platform.json
vp-run --qbox ~/qbox --expect 'login:' --screen-is ref/login.png,8 ubuntu.platform.json   # 每個色版最多差 8
```

`--screen-is` 不相同時結束碼 1，並把當時的畫面另存成 `<名稱>.actual.png`。

`--save-timeline FILE` 在步驟做完後，把 `--ftrace`、`--exceptions`、`--probes` 記到的內容寫成一份給 ui.perfetto.dev 的時間軸（函式名稱取自平台的 `debug.symbols`）：

```sh
vp-run --qbox ~/qbox --probes --exceptions --ftrace --expect 'login:' --save-timeline out/boot.timeline.json ubuntu.platform.json
```
