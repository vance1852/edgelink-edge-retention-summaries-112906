# 边缘网关摘要改版的误差合约与原始补传

按测量序号（span）而不是按桶中心来做温升统计。旧网关只给直方图，新网关给
带上下界的区间摘要；中心把阈值从 70 改到 73 时，报告必须区分“可以精确回答”、
“只能给可证明范围”和“证据互相矛盾”。

## 目录

| 文件 | 作用 |
| --- | --- |
| `input.mjs` | 原有资料读取入口（清单校验） |
| `lib/records.mjs` | 摘要/事件规范化，拒绝不合法桶、越界计数 |
| `lib/evidence.mjs` | 关系分类、阈值上下界、矛盾检测、设备/代次汇总 |
| `lib/planner.mjs` | 预算内挑选能实质缩小未定的原始片、节点回执复核 |
| `lib/gateway.mjs` | 真实 TCP 接入（换行分隔 JSON） |
| `lib/workshop.mjs` | 运维门面：切阈值、换网关、新旧报告、待补范围、改正影响 |
| `ops.mjs` | 命令行运维入口 |

## 基本语义

- `span` 是设备内、校准代次内唯一的采样序号区间，左闭右开。
- 直方图桶 `[lo,hi,count]` 只表示“桶里有 count 个采样”。桶中心、均值都不是原值。
- bbox 的 `[lo,hi,count]` 表示“count 个采样落在 `[lo,hi)` 内”，不是原值。
- 阈值判断为 `>= threshold`，即报告里写“达到新线”包含恰好等于 73 的采样。

## 能回答什么

对固定阈值 t，每条摘要给出可证明的 `[lower, upper]`：

- 整桶/整区间落在 t 以上或以下 → 计数可精确累加。
- 跨 t 的桶/区间 → 只能给上下界；报告为 `exact: false`。
- 旧网关只保留一段直方图时，`span` 内没有计数说明的序号**不能默认没有采样**；
  它们可能各有一个值未知的采样，因此会放宽上界，并在 `unaccounted` 中单列。
- 原始值（source）逐条比较 t，只用于它覆盖的序号，绝不摊开到同摘要其他序号。
  若原值落在摘要声明的值域之外、而摘要计数已填满 `span`，说明证据无法同时成立，
  报告会标为矛盾而不是继续给精确值。

同一设备、同一校准代次的多个摘要按 span 并集处理，重叠部分只算一次：

- `lower`：在两两不重叠的摘要组合中，找可证明达标次数的最大和（区间调度），
  再加上窗口外原始值中达标的精确条数。
- `upper`：`span` 序号总数减去“两两不重叠组合中可证明未达标次数的最大和”，
  再扣掉窗口外原值证明未达标的条数。

不同校准代次不合并、不求和；出现矛盾证据时也不给总数。这两种情况
`totals.combinable` 为 `false`、`lower`/`upper` 为 `null`，不会伪装成一个精确数字。

## 关系分类

每次比较两条摘要，结果会落在以下之一：

- `duplicate`：同设备、同代次、同 span、同载荷 —— 同次采样重复上传，只计一次。
- `same-window-compatible`：同窗口、不同格式，且计数不违反任何可证条件。
- `same-window-conflict`：同窗口，但计数无法同时成立。
- `incomparable-format` / `partial-overlap`：span 部分交叠，只能分别给界，不能相加。
- `new-record`：span 不相交，确实是新增记录。
- `different-generation` / `different-device`：从不合并。

同窗口的一致性只使用在“摘要可能只描述部分采样”下仍然成立的条件：
内层行完全落在外层行内时其计数之和不得超过外层计数；任选一组两两不相交的行，
计数之和不得超过窗口序号数。这些检查不会因为某段数值范围没被描述而误报矛盾。

## 补传

预算按“本轮上传的总字节”计，不按每个 offer 各给一份；同一 offer 上多个摘要
共用的字节只收一次。候选片的可证明价值用鸽笼原理计算（见 `lib/planner.mjs` 顶部注释）：
只有能确定某个未定序号至少落入该片的片段才会被申请。买不起整段时，
会从较新端切出仍能证明有价值的子片，只办可证的一部分。

节点能力在规划阶段生效：

- `full`：请求什么返回什么。
- `newer-half`/`partial`：只按较新（较大序号）半段计算价值与成本，未返回部分
  留在 `unreturnedSpan` 与 `remaining.remainingSpan` 中，绝不算已找回。
- `ack-only`：只确认请求，不返回原始值，申请不会实质缩小不确定性。

补传回执只接受 `returnedSpan` 内的值；越权的值会进入 `rejected`，不会被写进台账。
`evicted` 的序号不会再被申请。没有 offer 覆盖的待补序号单列在
`remaining.unrequestableSpan` —— 它需要换来源或等新报价，不是预算问题。

## 命令行

```bash
node ops.mjs status
node ops.mjs report  --threshold 73
node ops.mjs compare --thresholds 70,73
node ops.mjs pending --node newer-half
node ops.mjs relations
node ops.mjs impact  --request req.json --payload values.json
# 直接从网关拉取：
node ops.mjs report --port 7000 --host 127.0.0.1 --connections 2
```

`report` 只输出可证明边界；`pending` 只列仍可查询且尚未申请的确切序号，
已确定原值与 evicted 的部分单列在 `unavailableSpan` 中。`impact` 会同时给出
总数、逐设备结论与逐摘要区间的改正前后差异。

## 测试

```bash
node --test
```

测试覆盖：直方图跨阈值只能给区间、bbox 分别给界、重复/部分交叠/新增、
同窗口互相印证与矛盾、旧网关只留一段直方图、原始值只改正对应序号、
预算内补传与切片、节点只确认或只返半段、越权回执拒收、切阈值与换网关后
旧报告可查、TCP 回环接入与截断处理、多代次不求和、矛盾不给精确值。
