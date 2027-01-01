# Benchtest biến thể (`ccoding bench`)

Đo trước khi đổi mặc định: chạy **cùng một đề bài** trên **cùng một dự án** với từng biến thể tùy chọn nhiệm vụ, xen kẽ, lặp ≥ 2 lần, chỉ khi máy không có nhiệm vụ thật — rồi so với biến thể gốc. Mặc định của CCoding chỉ đổi khi báo cáo cho thấy biến thể **tốt hơn rõ** mà **chất lượng không kém**.

## Vì sao có

Đo 7 gói ND57 chạy bằng claude-cli (1/11/2026): chi phí quy đổi chia ra đầu ra 38 % · ghi cache 34 % · đọc cache 28 %. Kết quả công cụ bị gửi lại ở mọi lượt sau trong cùng lượt gọi (29,9 triệu ký tự ≈ 9,3 triệu token trên 37,3 triệu token đọc cache); bản đồ repo bản đầy đủ (~18,5k ký tự) được đọc trọn rồi gửi lại (tệp `.ccoding/` gửi lại 3,5 triệu ký tự); pha họp 21 lượt ghi cache 303k nhưng chỉ đọc lại 54k. Các ý tối ưu (theo tài liệu tham khảo về tối ưu prompt/cache) đều có thể làm agent phải đọc lại nhiều hơn hoặc làm kém đi — nên đo bằng lượt chạy thật trước.

## Tùy chọn nhiệm vụ đo được

Đặt trong `options` khi giao việc (API `POST /api/tasks`) hoặc trong spec bench; bỏ trống = theo cấu hình (hành vi hiện tại).

| Tùy chọn | Ý nghĩa | Cấu hình toàn cục tương ứng |
|---|---|---|
| `bashMaxOutput` | claude-cli: cắt đầu ra lệnh shell ở N ký tự (`BASH_MAX_OUTPUT_LENGTH`; Claude Code mặc định 30.000). Kẹp 2.000–200.000 | `tools.bashMaxOutput` |
| `repoMapMode` | `full` (bản đồ cũ ≤ 28k ký tự, liệt kê hàm từng tệp) · `compact` (≤ 6k: thư mục theo số dòng, tệp lớn, tệp có route/schema + chỉ mục `.ccoding/<task>/repo-index.md` mỗi dòng `tệp:dòng  loại  tên` để tra bằng search) | `tools.repoMapMode` |
| `phaseModels` | Model theo pha cho riêng nhiệm vụ, vd. `{ "synthesize": "sonnet" }` — ưu tiên hơn model theo agent của dự án | `phases.models` |
| `discussionRounds` | Số vòng họp (0 = bỏ họp) | `defaults.discussionRounds` |
| `phaseRuntimes` | Runtime theo pha, vd. `{ "review": "codex-cli" }` — ưu tiên hơn `runtime` (reviewer thuộc họ model khác; ghép với `phaseModels`) | — |
| `reviewMode` | `machine` = **bỏ reviewer LLM**, chỉ cổng tất định quyết định duyệt: lệnh kiểm tra hồi quy, kiểm tra máy của bộ đệm (báo cáo và diff), DOI/URL không tồn tại. KPI không chấm reviewer cho lượt này | — (mặc định `llm`) |
| `replanOnReject` | Review cuối vẫn chưa duyệt sau hết vòng sửa → CCoding kích hoạt **một** lượt lập lại kế hoạch: trưởng phòng thêm 1–4 hạng mục khắc phục (đánh số tiếp), làm rồi review lại. Log `plan.replan` | — (mặc định tắt) |
| `acceptEvidence` | `false` = tắt luật "tiêu chí Đạt phải có bằng chứng máy" của nghiệm thu | — (mặc định bật) |
| `variant` | Nhãn lượt bench (CCoding tự đặt `<bench>/<biến thể>#<lần>`) | — |

**Nhiệm vụ có `variant` là lượt đo**: không nhận lịch sử dự án (mọi lượt cùng đầu vào), không vào lịch sử của nhiệm vụ khác, không tự xóa góp ý trong hồ sơ agent. Tiêu đề có tiền tố `[bench <tên> <lượt>]`.

## Spec

```json
{
  "name": "nd57-3d",
  "projectId": "bench-nd57",
  "title": "ND57 Gói 3d (bench)",
  "brief": "…đề bài nguyên văn…",
  "options": { "maxParallel": 3, "maxRevisions": 1, "budgetTokens": 5000000, "runtime": "claude-cli" },
  "variants": [
    { "id": "V0", "label": "Hiện tại", "options": {} },
    { "id": "V1", "label": "Cắt đầu ra shell 12k", "options": { "bashMaxOutput": 12000 } },
    { "id": "V2", "label": "Cắt 12k + bản đồ gọn", "options": { "bashMaxOutput": 12000, "repoMapMode": "compact" } }
  ],
  "repeats": 2,
  "accept": ["node C:/Users/admin/ccoding-bench/accept/run-accept.cjs C:/Users/admin/ccoding-bench/accept/goi3d.test.js app/server/src"],
  "idle": { "quietSec": 180, "pollSec": 20, "maxWaitMin": 720 },
  "runTimeoutMin": 60,
  "gapSec": 0,
  "quota": { "waitMin": 30, "marginMin": 2, "maxRetries": 3 }
}
```

- `variants[0]` là gốc. Mỗi lượt: `{ budgetMode: "complete", ...options, ...variant.options, variant }`.
- Thứ tự **xen kẽ, xoay mỗi lần lặp** (V0 V1 V2 · V1 V2 V0 · …) — bù trôi theo thời gian và cache ấm của lượt trước.
- `accept`: lệnh nghiệm thu chạy trong worktree của nhiệm vụ sau khi xong (do người soạn spec viết, coi là tin cậy) — vd. chép **test ẩn** (test của lời giải thật, agent không thấy) vào repo rồi chạy. Exit 0 = đạt.
- `idle.quietSec`: chỉ bắt đầu một lượt khi **không có nhiệm vụ thật nào** đang chạy/chờ trong ngần ấy giây liên tục; chờ quá `maxWaitMin` thì dừng (chạy tiếp bằng `resume`). Nhiệm vụ thật chen vào giữa một lượt → lượt đó ghi "chạy chồng" và không tính thời gian.
- `runTimeoutMin`: lượt quá thời gian bị hủy, ghi hỏng.
- `quota` — **chạm hạn mức của runtime**. claude-cli báo bằng câu "You've hit your 5-hour limit · resets 5:10pm (Asia/Bangkok)" (model `<synthetic>`); từ 01/01/2027 runtime trả câu đó thành lỗi `quota` kèm giờ mở lại, nên bộ điều phối **chuyển sang tài nguyên kế tiếp** (log `runtime.error` loại quota, sổ token không ghi lượt bị chặn) hoặc **tạm dừng** nhiệm vụ tới giờ mở lại nếu hết tài nguyên (trước đó câu này bị nhận như đầu ra: lượt gọi `model: "<synthetic>"`, 0 công cụ, nhiệm vụ hỏng sau ~1 phút). Sau mỗi lượt, bench gom dấu hiệu hạn mức từ ba nguồn: lượt gọi lỗi hạn mức trong `calls` (dữ liệu cũ), dòng `runtime.error` loại quota trong `data/runs/<id>/events.jsonl` (giờ mở lại lấy từ `data.until`), và nhiệm vụ tạm dừng vì `quota` (bench **hủy** nhiệm vụ đó — chờ nhiều giờ thì số đo không so được — và lấy `pause.resumeAt`). Lượt bench có `options.runtime` mà một lượt gọi chạy trên runtime khác (chuyển tài nguyên vì hạn mức hay lỗi mạng) là **lẫn runtime**: lượt đó cũng chạy lại (không chờ nếu không chạm hạn mức). Có dấu hiệu hạn mức thì:
  - ghi giờ mở lại vào `state.quotaUntil` = giờ đọc được từ thông báo (giờ treo tường theo múi giờ trong ngoặc, tính từ lúc lượt gọi lỗi; đã qua thì sang hôm sau) + `marginMin` (mặc định 2 phút); không đọc được giờ thì chờ `waitMin` (mặc định 30 phút). Lượt kế tiếp chờ tới giờ đó (trạng thái "chờ"); chờ quá `idle.maxWaitMin` thì dừng và gợi ý `ccoding bench resume`;
  - nhiệm vụ **không xong** → lượt về `pending` (bỏ `taskId`, số đo, bản lưu, ghi chú), lần giao hỏng ghi vào `retries` (nhánh lưu bundle `<lượt>-hanmuc<n>` nếu có), rồi **chạy lại chính lượt đó**. Quá `maxRetries` (mặc định 3) lần chạm hạn mức liên tiếp → bench `stopped`, chạy tiếp bằng `ccoding bench resume <id>`;
  - nhiệm vụ **vẫn xong** trên đúng runtime (dữ liệu cũ: chỉ pha CTO nghiệm thu chạm hạn mức) → giữ kết quả, số đo ghi `quota: { calls, phases }`; xong nhưng lẫn runtime khác → chạy lại như trên.
- `isolate` (mặc định bật): xong lượt (sau nghiệm thu) thì lưu nhánh nhiệm vụ thành `<lượt>.bundle` (`gốc..nhánh`) + `<lượt>.patch` trong thư mục bench rồi **gỡ worktree + nhánh** khỏi repo dự án. Nhánh không có commit (lượt hỏng sớm) thì không tạo bundle (git từ chối bundle rỗng), ghi `archived.empty`, vẫn gỡ nếu `git status --porcelain` sạch; còn thay đổi chưa commit thì giữ worktree để xem. Trước khi gỡ, bench tháo các junction/symlink trỏ ra ngoài worktree (vd. `node_modules` nối sang thư mục dùng chung) — trên Windows `git worktree remove --force` xóa xuyên junction; tháo không được thì không gỡ worktree — lượt sau không thấy lời giải của lượt trước qua `git log --all`/`git branch`. Xem lại: `git fetch <tệp .bundle> <nhánh>` trong repo dự án, hoặc đọc patch.

### Ablation (so kiến trúc cùng ngân sách)

Đặt `"ablation": true` để so **kiến trúc** chứ không so ngân sách: bắt buộc `options.budgetTokens` chung, biến thể **không được** đặt lại `budgetTokens`/`subtaskBudgetTokens`/`budgetMode` (spec bị từ chối), `budgetMode` ép `complete`. Mỗi biến thể có thể đặt `mode` riêng (`agent` + `agentId`, `department`). Bộ năm biến thể của lộ trình harness (báo cáo `reports/Đánh giá harness và MCP cho CCoding.md`, G2):

```json
{
  "name": "ab-nd57", "projectId": "bench-nd57", "brief": "…", "ablation": true,
  "options": { "budgetTokens": 5000000, "maxRevisions": 1, "runtime": "claude-cli" },
  "variants": [
    { "id": "B", "label": "Văn phòng đầy đủ", "options": {} },
    { "id": "A", "label": "Một agent, cùng công cụ và bộ đệm", "mode": "agent", "agentId": "backend-dev" },
    { "id": "C", "label": "Bỏ họp", "options": { "discussionRounds": 0 } },
    { "id": "D", "label": "Bỏ reviewer LLM, chỉ cổng tất định", "options": { "reviewMode": "machine" } },
    { "id": "E", "label": "Reviewer họ model khác", "options": { "phaseRuntimes": { "review": "codex-cli" }, "phaseModels": { "review": "gpt-5" } } }
  ],
  "repeats": 3
}
```

Luật quyết viết trước khi chạy: giữ tầng văn phòng cho loại việc này chỉ khi B thắng A **có ý nghĩa** ở cùng ngân sách (tỉ lệ đạt `accept` — kiểm định ghép cặp McNemar; chi phí — quy tắc ≥ 10% và dải không chồng ở mục *Kết luận sơ bộ*); không thì loại việc đó mặc định chạy A. Bỏ thành phần nào (C, D) mà không kém thì bỏ. Ba lần lặp là tối thiểu để thấy pass^3. Lượt ablation tốn token thật: chạy khi Tom đồng ý.

Dự án bench nên là **bản sao** repo (clone cục bộ, không `.env`, không remote, chỉ giữ lịch sử tới commit gốc — xóa nhánh/tag khác rồi `git gc --prune=now` để agent không tìm thấy lời giải thật; `baseRef` ghim vào commit đó) với cùng `setupCommands`/`checkCommands`/`denyCommands` như dự án thật — để lượt bench không đụng repo làm việc và mọi lượt cùng điểm xuất phát. Đề bài tốt: một gói đã làm thật (có lời giải để rút test ẩn), cỡ 3–5 hạng mục, ~10 phút.

## Lệnh

```bash
ccoding bench run spec.json --dry-run   # xem thứ tự lượt + tùy chọn từng lượt
ccoding bench run spec.json             # cần server đang chạy; chạy nền được (Start-Process / herdr pane)
ccoding bench ls
ccoding bench resume <id>               # chạy tiếp (lượt đang chạy dở thì theo dõi tiếp, không giao lại)
ccoding bench report <id> [--json]
```

Kết quả ở `data/bench/<id>/`: `spec.json`, `state.json` (ghi sau mỗi lượt), `report.md`, `report.json`.

## Số đo

- **Token quy đổi** = đầu vào + 1,25 × ghi cache + 0,1 × đọc cache + 5 × đầu ra (tỉ lệ giá API, đơn vị token đầu vào) — chỉ số chính, vì gói đăng ký không tính tiền theo token nhưng hạn mức tỉ lệ với khối lượng này. USD do runtime báo chỉ để so tương đối giữa model.
- **Thời gian**: `startedAt → finishedAt` của nhiệm vụ, chỉ lượt "sạch" (không chạy chồng, không tạm dừng).
- **Theo pha**: token quy đổi + giây gọi cộng dồn.
- **Công cụ**: tổng, đọc/tìm (kể cả git chỉ đọc, lệnh shell chỉ đọc), ghi/sửa, lệnh khác (test/build), lỗi; **ký tự gửi lại** ≈ Σ độ dài kết quả công cụ × số lượt còn lại trong lượt gọi.
- **Chất lượng**: hạng mục xong, review cuối duyệt, cờ "cần xem", lệnh kiểm tra của dự án sau cùng đạt, lệnh nghiệm thu đạt.
- **Lượt hỏng vì hạ tầng** (chạm hạn mức; hoặc mọi lượt gọi lỗi với 0 công cụ) không tính vào so chất lượng: bảng tách cột "Xong/lượt hợp lệ" và "Hỏng hạ tầng", báo cáo có mục riêng liệt kê chúng và các lần giao bị chạy lại.

## Kết luận sơ bộ trong báo cáo

- Chỉ so trên **lượt hợp lệ** (đã bỏ lượt hỏng vì hạ tầng). Thước đo chất lượng chính là **lệnh nghiệm thu** (`accept`, test ẩn).
- **Chất lượng kém hơn gốc** (tỉ lệ xong / lượt hợp lệ thấp hơn, tỉ lệ nghiệm thu / lệnh kiểm tra / review duyệt thấp hơn) → không đổi mặc định, dù rẻ hơn.
- Cờ **"cần xem"** chỉ là lý do "kém hơn" khi cả hai phía đều có pha CTO nghiệm thu (`mode: agent` không có) **và** không có lệnh nghiệm thu; có lệnh nghiệm thu thì chỉ ghi chú tham khảo.
- **Tốt hơn rõ**: token quy đổi giảm ≥ 10 % **và** dải min–max không chồng với gốc **và** mỗi bên có ≥ 2 lượt xong hợp lệ → có thể đổi mặc định. Rẻ hơn ≥ 10 % mà một bên chỉ có 0–1 lượt hợp lệ → "chưa đủ để đổi mặc định, cần thêm lượt lặp".
- Giảm nhưng dải chồng nhau → "nằm trong biên dao động", chạy thêm lượt.

Ít lượt lặp nên không dùng kiểm định thống kê; LLM dao động giữa các lượt — đọc thêm bảng từng lượt trước khi quyết.
