# 海冰观测流核对台

岸站把合成的观测条带和批次收尾记录交给值班员。工具在本地读取文件，标出缺测、状态冲突及需要查回的原始证据。样例坐标是虚构的整数，不能用于实际航行。

已安装 Node.js 22 或更高版本时，可从锁定的工具包构建。运行编译结果只需要 Node.js 的内置模块。

```sh
npm ci
npm run build
npm start -- --help
npm test
npm run acceptance
```

## 从样例开始

```sh
npm start -- encode --events samples/events.json --output /tmp/observation.ice
npm start -- inspect --file /tmp/observation.ice --chunk 7 --save /tmp/observation.cursor
npm start -- handoff --file /tmp/observation.ice --desk samples/desk.json
npm start -- evidence --file /tmp/observation.ice --batch first --strip band2
npm start -- certify --file /tmp/observation.ice --district north --sector east --from 2 --to 20 --save /tmp/observation.proof
npm start -- verify --file /tmp/observation.ice --proof /tmp/observation.proof
```

输出为 JSON。写报告、写游标和编码文件要求新路径。已存在时返回错误。命令返回码 2 表示输入或执行失败，错误从标准错误输出；使用 `--salvage yes` 则可以在成功返回的检查结果里看到已确认前缀和停止原因。

## 观测协议

一帧由 ASCII 标记 `@`、无前导零的正文 UTF-8 字节数、冒号、8 位小写 CRC32C、冒号、所声明长度的 JSON 正文和一个 LF 组成。载荷最多 65,536 字节，校验值用来发现数据损坏。所有范围用 [起点, 终点)，帧和载荷的原始字节偏移从 0 开始。读取边界与记录边界无关。

批次始于 `begin`，包含批次编号、区域编号、UTC 观测时刻和预计样本数量。每条 `sample` 有从 1 起的序号、唯一条带编号、扇区、范围、观测状态和简短说明。收尾是 `commit` 或 `cancel`，写出已收到的样本数，只有样本收齐时才能提交。当前协议每次接收一个开放批次。相同批次的等价重传有自己的收据，首次接受的原文仍保持原位。每区域的后续新结果需采用更晚的观测时刻。

覆盖状态有缺测（empty）、未知（unknown）、无浮冰（clear）、有浮冰（drift）和证据冲突（disputed）。未知表明有条带但观测无法判断；缺测表明该范围没有可用条带。重叠的有浮冰和无浮冰条带会标出冲突区域。交接单按区间分派复核或补测，引用固定大小的证据表并注明哪些引用因上限未列。

## 版本、能力与批次隔离

旧站点的 `begin` 不带版本字段，按 v1 严格解析：样本只允许九个核心字段，任何多余字段都会退回。v2 批次在 `begin` 声明 `"version":2` 和 `requires`（影响判读的必要能力编号清单，可空）。v2 的 `sample` 可以追加任意编号合法的附带字段，解析后收进 `extras` 留证；这些字段不参与覆盖、状态或冲突判读，也不会让交接员把不理解的数据当作已判读。v1 与 v2 的判读摘要算法一致，因此旧批次的摘要、收据、帧坐标和既有证明在升级后逐字节不变。

工具内置的能力清单之外的 `requires` 条目属于不支持的必要能力：该批次从 `begin` 到收尾被**整批隔离**，只做帧级留证（不解释样本语义，连无法识别的新字段也原样保留），开出 `quarantined` 收据后继续处理其后的兼容批次。隔离记录可通过 `quarantine` 命令按帧坐标回读并复核 CRC。线路层损坏和收尾批次不符仍然是致命错误，不会被隔离机制吞掉。

同一批次被两种版本重发时，按三层区分：

- 判读内容（批次身份、条带、范围、状态、说明）与证据都相同 → `replay`；
- 判读内容等价，只多了可保留的附带证据 → `supplemented`，新帧挂到已接受版本的 `supplements`，已接受原文保持原位；
- 新版改动了真实判读范围 → `conflicted`，整批留证但**不覆盖**已接受版本，流继续向后处理。v1 的旧身份冲突仍按致命的 `identity-conflict` 处理。

`receipts` 的 `--outcome` 支持 `published`、`replay`、`cancelled`、`supplemented`、`conflicted`、`quarantined`。`locate` 的出处结果额外列出 `supplements`、`quarantined` 和 `conflicts` 帧。

## 复核和恢复

`timeline` 按区域查询历史观测；`changes` 对比同一区域两个时刻的范围变化；`coverage` 查询指定批次和扇区；`locate` 从源字节反查；`areas` 用责任区域登记表统计不可判读的长度。`diagnose` 可在多种读入宽度下复算收据、覆盖、出处及错误位置，输出分项摘要。

可以用旧的 `--cursor` 再次检查已追加的同一文件。工具复算游标之前的完整前缀并核对摘要和收据链。截断或中途改写时返回原因。证明则固定到原先生成证明的位置，即使文件后来追加也可复核当时的覆盖。

`parts` 读取同目录下的分片清单。清单结构为 `{"version":1,"name":"incoming","parts":[{"name":"piece1","bytes":12,"hash":"小写 SHA-256"}]}`。索引内的范围用拼接后的逻辑字节坐标，返回命中的文件及文件内坐标。分片内容无法核实时整份清单退回。

`receipts` 按源收尾顺序查收据。`--after` 指定上一条已检查的序号，`--limit` 限制当前页数量，也可按 `--district` 或 `--outcome` 筛选。将返回的 `next` 作为下一页参数，空值表示已到结尾。

`quarantine` 不带筛选时列出全部隔离批次（`quarantined`）和真实冲突批次（`conflicts`）及其留证帧；带 `--batch` 和 `--frame` 时按记录的帧坐标回读该帧原始载荷，重新核对 CRC32C 与 SHA-256。
