# 问题行

一个真实发生过的问题写成一行：哪个模块、什么输入、出来什么。`tests/rows.test.ts` 跑本目录的 `*.json`（每个文件是一个数组）；设了 `CIRCLE_REPLAY_ROWS=<目录>` 时，也跑那个目录里的 `*.json`。

```sh
npx tsx --test tests/rows.test.ts
npx tsx --test --test-name-pattern='<文件名>' tests/rows.test.ts
```

## 一行的字段

- `module`：仓库里的路径。`export`：函数名（可以写 `Name.method`）；命令行工具写 `cli`。
- `input`：函数的参数列表（一个参数也写成列表）。`cli` 是 `{argv, files?, stdin?, env?, hub?}`。
- `output`：默认逐项相等。`{"has": 部分}` 要包含，`{"lacks": 部分}` 不能包含，可以写在任何一层。`{"throws": "错误码或文字"}` 表示拒绝。
- `cell`：`领域 | 情况 | 结果`。`why`：简述这个行为以及回归时会出什么错。
- 大的值写 `{"$file": "<子目录>/<名字>"}`，路径相对于行文件所在目录。

## 适配器

参数不能直接写成数据时，在行里写 `"adapter": "<名字>"`，对应 `adapters/<名字>.ts` 的 `run(input, row)`。适配器尽量共用。
