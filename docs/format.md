# BiliSeek 索引交换格式 v1

完整备份是一个普通 ZIP。所有条目使用 ZIP Store 方法，文本使用 UTF-8，不含 BOM。相同数据以固定条目顺序和时间打包，供 WebDAV 按内容复用。导入器支持最大 1 GiB 的单个包，先检查用户、文件名、大小、摘要、关系和向量，再把数据交给本地存储层。

开源版 0.3.0 沿用 v1 格式。视频的可选字段 `archived: true`，仅用于全局清理后需长期保留的失效记录，状态仍为 `invalid`。这类记录保留原有文本和向量，收藏夹编号表示已知的历史归属。旧包可直接导入。使用 WebDAV 的设备建议一并更新，以保留标记。

## 文件布局

| 文件 | 内容 |
| --- | --- |
| `manifest.json` | 格式版本、UID、更新时间、各模型矩阵索引与有效负载 SHA-256 |
| `manifest.sha256` | 对清单原始字节计算的 SHA-256，小写十六进制文本 |
| `folders.json` | 收藏夹数组，含字符串 `id`、名称 `title`、视频计数 `count` |
| `videos.jsonl` | 每行一个视频对象，按 BV 号排序 |
| `memberships.jsonl` | 与视频逐行对应，每行是 `[BV号, [收藏夹ID, ...]]` |
| `tombstones.json` | 已确认取消收藏的记录，数组元素为 `[BV号, 删除时间]` |
| `<模型标识>.f32` | 每个有向量的模型一份小端 Float32 矩阵，按行连续存储 |

时间使用 Unix 毫秒，时长使用秒。UID 和收藏夹 ID 是字符串。集合中一个视频只能出现一次，可以归属多个收藏夹。视频字段包含 `bvid`、`title`、`intro`、`cover`、`author`、`duration`、`favTime`、`updatedAt` 和 `status`。状态可为 `active`、`invalid`（失效）或 `trash`（已取消）。可选字段 `introPending` 表示简介待补全，`deletedAt` 是进入回收站的时间。

可选字段 `previousFolders` 是归档或进入回收站时记录的原收藏夹名称数组，仅供展示。筛选和批量取消收藏仍使用 `memberships.jsonl` 中的编号。旧包缺少该字段时，仍可通过保留的编号查找夹名。WebDAV 限定同步范围时，本机不会上传该字段。

清单字段 `format` 固定为 `BiliSeek`，`version` 为整数 1，`uid` 和 `updatedAt` 标记账号与数据时间。`files` 按文件名记录所有有效负载的摘要。每个 `models` 元素包含 64 位十六进制 `id`、向量维度 `dimension` 和行映射 `rows`。每个映射是 `[BV号, 标题输入指纹, 组合输入指纹]`。同一模型的两路向量维度一致。第 i 个视频在矩阵中的起始字节为 `i × 2 × dimension × 4`，从零计数。先放标题向量，再放标题与简介组合向量。无有效简介时两路复用同一文本，导出时仍写两行。

备份包含可直接读取的收藏信息和向量。API Key、WebDAV 凭据、B 站会话、查询向量缓存和运行中任务均不在包内。恢复后在新设备单独配置同一接口和模型，即可复用已保存的向量。

## 通过 Python 读取

示例只使用标准库，显示视频数量和每个模型的第一组标题向量前五维。

```python
import hashlib
import json
import struct
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1]) as archive:
    manifest = archive.read("manifest.json")
    assert hashlib.sha256(manifest).hexdigest() == archive.read("manifest.sha256").decode()
    meta = json.loads(manifest)
    assert meta["format"] == "BiliSeek" and meta["version"] == 1
    for name, expected in meta["files"].items():
        assert hashlib.sha256(archive.read(name)).hexdigest() == expected
    videos = [json.loads(line) for line in archive.read("videos.jsonl").splitlines()]
    print(meta["uid"], len(videos))
    for model in meta["models"]:
        matrix = archive.read(model["id"] + ".f32")
        dim = model["dimension"]
        assert len(matrix) == len(model["rows"]) * 8 * dim
        if model["rows"]:
            print(model["rows"][0][0], struct.unpack_from(f"<{dim}f", matrix)[:5])
```

## 本地轮转

所有本地 ZIP 备份直接保存到浏览器默认下载目录。插件按下载 ID 核对完成状态和文件大小。每个 UID 单独记录新版「立即备份」及自动备份，合计保留最近三份。下载记录、文件路径或扩展来源无法确认时跳过清理。旧版备份和手动导出不参与清理。

## WebDAV 同步协议

服务地址应指向已经存在且可写的集合。扩展使用 HTTP Basic 凭据，只访问所配置的地址，不跟随跨站跳转。远端需支持 MKCOL、PROPFIND（Depth 1）、GET 和 PUT。每个账号使用独立的 `BiliSeek-<uid>/` 目录。

1. 按 BV 号将视频及删除记录固定分配到 32 个桶。每个非空桶保存为 `<SHA-256>.zip`。分片复用上述包格式，收藏夹名称和统计保存在批次清单内，分片内只保留 ID。新增一条视频只改动所属分片。
2. 先写发生变化的分片，再写 `batch-<设备标识>-<递增序号>-<SHA-256>.json`。这份清单包括 UID、设备、序号、已合并的设备进度、收藏夹列表和所有有效分片的摘要。未完成发布的分片不会被读入。SHA-256 用于检查文件传输完整性。
3. 读取各设备最新清单，跳过已由更新版本合并的清单。仅下载本地摘要不匹配的分片。较新的视频记录优先，同一时刻的归属冲突保留并集并计入待复核数。删除标记阻止旧副本重新出现，只有新收藏时间晚于删除时间才允许恢复。下一次 B 站全量核对重新确认归属。
4. 本地与远端已一致时不写入新批次。远端采用不可变文件，旧清单与历史分片不会随本地备份轮转删除。同步包是多设备合并数据，单个分片不能替代完整备份。
