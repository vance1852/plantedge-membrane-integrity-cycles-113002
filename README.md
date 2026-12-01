# 循环用水膜柜的完整性测试与反洗续供

膜柜把清水园区模型中的回流水分给两个非生产用水点（共用洁净缓冲的共享点与独立低量支线 local）。
F1/F2 共用洁净缓冲 K，D 为独立低量支线，只使用合成水路。

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

normalizedFlux 为同基准抽象通量（已按压差与温度参考换算，见 `normalizeFlux`）。
reservePerTick 是刚性补水。pressure 的 loss 为测试窗泄降区间。
closed 表示实关。received 只确认收到，不代表实际水量。

试压合格要求：旁通实关，且完整覆盖连续 2 单位；带旁通的压力保持不能证实膜本体。
完整性测试只对其参加的膜组（fit）以及测试后未改变的连接生效。
试压日志只到半窗时，核定结论为 waiting，并给出还要等的连续试压段。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。
测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。
分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 `node --test` 核对输入及回环通信，运行 `node input.mjs` 查看输入摘要。
读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。

## 模块

- `wire.mjs`：分片重组（reassemble）、信封解析（parseEnvelopes）、多会话合并去重（mergeSessions）、
  按 channel 分组，以及仅限回环地址的报文读取（readLoopback/fetchEnvelopes）。
- `integrity.mjs`：逐膜组完整性核定（assessFit/assessDevice）。结论分 certified / waiting / rejected：
  旁通未实关或覆盖不足为 waiting 并给等待段；测试后再反洗或阀口动作使连接改变为 rejected。
  usableFlux 给出膜柜当前可用通量——反洗后流量恢复不证明膜本体完整，只有合格膜组可承接用水。
- `supply.mjs`：保供台账与计划。有效水位 = 账面水位 − 试压占用，跌破 buffer.min 即违约；
  反洗水量按窗逐刻度扣减，试压水量窗内占用、窗后释放；独立支线 D 单独核算不占 K；
  planSupply 枚举反洗安排并做逐刻度仿真，已承诺用水单是硬约束，支持先反洗后延长试压（extendHold）
  与共用缓冲反洗窗重叠的联动限制；acceptableVolume 给出某用水点当前可接水量及依据；
  actualOutflows 只认确认来水与缓冲罐实收，received 指令排除在实际水量账之外。
- `workbench.mjs`：值班员工作台。可更换柜型（changeFilterConfig）、调整联动限制（setInterlock）、
  增改撤销用水单、并入网关会话（ingestWireSessions）、办理下一轮测试与恢复（runNextRound），
  并通过 currentOffer 查看膜柜当前可接的用水量及相应检查依据。半窗核定期间保留能独立产水的柜 D
  与账上实际已流出的水。运行 `node workbench.mjs [资料目录]` 查看整轮核定报告。
