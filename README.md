# 果线分选带核验

包装站接收分选机的离线字节带，以站点和批次作为归属。来件可能乱序、混用两代格式或包含损坏记录。服务保留原字节和证据坐标，查询批次缺口，按封签和分选计划核对已收内容，并为包装线生成按序的单版本分选带。用站点工具可以制作新批次的分选带，或离线核验已收到的完整分选带。

## 运行

运行环境是 Linux、Node.js 22.12 至 22.x、npm 和锁定的 TypeScript 5.8.3。开发依赖由 package-lock.json 固定。编译后服务只使用 Node.js 内置模块。

```sh
npm run build
npm test
npm run acceptance
ORCHARD_DATA_DIR=./orchard-data PORT=8080 npm start
```

服务监听 IPv4 回环地址。工作库目录需允许创建普通文件、硬链接及同步目录项。用专用本地文件系统目录保存收件，使用者应限制该目录的写权限。损坏收件会阻止进程重新打开工作库，操作中的外部改写也可能使取证失败。应先停止服务，再从可信备份恢复整个工作库。临时文件名以 `.pending-` 开头，停机后可清理。当前库的保留策略是长期保留至容量上限，满库后可以查询或重试已收件，新的工作班次使用单独库。

## 站点工具

```sh
npm run station -- pack manifest.json lot.tape 2
npm run station -- verify lot.tape
curl -sS -H 'Content-Type: application/octet-stream' --data-binary @lot.tape http://127.0.0.1:8080/receipts
curl -sS http://127.0.0.1:8080/lots/LINE-02/CITRUS-06
```

分选清单如下。数组次序决定测量序号。重量单位为毫克，糖度单位为千分之一度 Brix，色级为 0 至 4。数值阈值与数据是合成分选场景的约定。

```json
{
  "station": "LINE-02",
  "lot": "CITRUS-06",
  "plan": "fresh",
  "samples": [
    {"massMg": 90000, "sugarMilli": 12000, "color": 3},
    {"massMg": 65000, "sugarMilli": 10000, "color": 2}
  ]
}
```

`pack` 拒绝覆盖已有文件，旧版遇到不能精确表达的记录会拒绝生成。 `verify` 接受单站单批、单一版本且从开批至封签依次排列的完整分选带。它报告版本、物理摘要、封签摘要和分级统计，错误给出第一处可判定问题的字节坐标。

## HTTP 接口

| 操作 | 输入与结果 |
| --- | --- |
| `POST /receipts` | 原始 `application/octet-stream`。返回 201 与收件，完全同字节重试返回 200 和原收件。 |
| `GET /receipts/{id}` | 读取收件编号、按出现顺序的帧结果、各状态计数及受影响批次。 |
| `GET /receipts/{id}/evidence?start=0&end=32` | 按起点含、终点不含的字节区间下载原样证据。每次最多 4,096 字节。 |
| `GET /lots?station=LINE-02&limit=20` | 站点可省略。按 ASCII 字典顺序分页，使用返回的 `next` 作为下一页的 `after`。 |
| `GET /lots/{station}/{lot}` | 读取开批计划对应的总槽位、缺失区间、冲突、异常槽位，以及经核验的摘要和分级统计。 |
| `GET /lots/{station}/{lot}/slots/{seq}?offset=0&limit=20` | 获取槽位的不同记录数、证据总数及逐页的版本、收件和字节坐标。 |
| `GET /lots/{station}/{lot}/tape?version=1` | 按指定版本出带。响应以 `X-Seal-Digest` 标明规范化摘要，以 `ETag` 标明当前字节摘要。 |
| `POST /claims` | 一次领取整组出带，JSON 体为 `{"lots":[{station,lot,version},…]}`，最多 64 项、32 KiB。返回领取记录与每项状态。 |
| `GET /claims/{id}` | 读取领取编号、每项状态、封签/出带摘要、已投递字节、作废范围与确认回执编号。 |
| `GET /claims/{id}/window[?cursor=…]` | 按 32 KiB 窗口下载出带。无游标从首批起点开始，窗口给 `nextCursor`；每个响应整包不超过 32 KiB，旧游标可任意重放。 |
| `POST /claims/{id}/acknowledgements` | JSON 体 `{station,lot,tapeDigest}`。确认一批出带，同摘要重试返回同一回执；资格已失或摘要不符返回 409。 |

HTTP 分页上限为 50。上传上限为 512 KiB，每笔最多 4,096 个有效或无效帧结果。空分隔符不计入结果，末尾未结束帧计入结果。超预算的上传整笔拒收。单库最多接受 64 笔不同收件及 8 MiB 原始数据。CRC 和封签用于核对完整性，接收来源由本地操作者管控。

同槽位的规范化记录一致时只计一次样本，每份上传证据仍可追溯。同槽位有不同记录时批次转为 `conflict`，包括此前已通过封签核验的批次。发现错误槽位或封签摘要不符时标为 `inconsistent`。缺开批记为 `awaiting-open`，有开批而有缺口记为 `incomplete`。这些状态下出带返回 409。可核验批次遇旧机精度不足时，旧版请求返回 422 及无法表示的槽位，新版仍可导出。工作库只追加收件，收件顺序与证据坐标重启后可复算。

## 整组领取

包装线用一次领取办理一轮清单里的多批出带，领取编号由规范化后的清单（站点/批/版本）哈希得到：同一份清单重发，即使次序不同，也只取回原领取，不重复占用名额。请求里结构非法（坏编号、坏版本、重复批、多余字段等）整笔拒绝，不产生领取；个别批不具资格时只隔离该批，其他独立批照常办理。

领取建立时，已核验批的出带字节按内容摘要封档保存在工作库 `claims/` 目录（与收件同样的原子落盘、目录同步和摘要校验，最多 64 个领取、共 8 MiB）。每个领取项有三种状态：

- `ready`：已封档、待确认。窗口下载时每次都按当前批次状态重核资格；同槽矛盾、封签变化或精度失效会使该项转为 `ineligible`。
- `confirmed`：接收端已凭出带摘要确认。确认冻结当时的字节与封签，之后即使原批次出现冲突也仍可按原封签重核、重放窗口。
- `ineligible`：建立时或重核时失去资格，附带 `reason`（`lot-not-found`、`lot-not-verified`、`seal-changed`、`precision-loss`）与 `voidedRange`。

窗口以 base64 携带出带字节并附封签摘要、出带摘要、偏移和 `final` 标记。游标是不透明的 base64url 令牌，可回退到任意旧位置重取：半截帧停机后，接收端保存已确认凭据与原字节，复工时用上次游标原样续传即可接成同一份可验材料；发现部分字节缺失或损坏时，按旧游标重新取得对应范围，不完整的帧或别批的字节都不会成为确认依据。作废范围只覆盖该领取项**实际已投递**的字节（`0..deliveredBytes-1`），从未投递的批 `voidedRange` 为 `null`，因此不受影响的已完整接收批不会被要求全量重传。

确认只对当前封档生效一次：相同 `tapeDigest` 的重试返回同一个 `ackId` 回执且不占新名额；拿别的字节确认返回 409 `ack-digest-mismatch`，对 `ineligible` 项确认返回 409 `claim-item-ineligible` 并附作废范围。所有领取记录、封档与回执在服务重开后仍然承认。

字节协议见 [分选带格式](WIRE.md)。`wire/` 负责边界解码与编码，`grading/` 维护批次和分级，`depot/` 保管原始收件，`receiving/` 连接收件与出库，`claiming/` 保管整组领取与封档，`service/` 提供 HTTP，`station/` 提供离线站点工具。
