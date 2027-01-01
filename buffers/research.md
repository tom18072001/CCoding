---
id: research
name: Bộ đệm Phòng Nghiên cứu
applies: [research]
updated: 2027-01-01
checks:
  - id: trich-dan-gia
    rule: 3
    label: Không có trích dẫn giữ chỗ
    forbid: '\((?:Tác giả|Author|Nguyễn Văn A)[^)]{0,30}\d{4}\)|\b10\.x{3,}|\[(?:citation needed|cần trích dẫn|cần nguồn)\]|et al\.,? (?:19|20)XX'
    flags: i
    severity: major
    message: Có trích dẫn giữ chỗ hoặc mẫu (vd. "(Tác giả, 2023)", "10.xxxx"). Thay bằng nguồn thật có DOI/URL đã thấy trong kết quả công cụ, hoặc ghi [CHƯA KIỂM CHỨNG].
    fixtures:
      fail: ["Mô hình này vượt trội (Tác giả, 2023).", "doi: 10.xxxx/abcd", "Kết quả tương tự [citation needed]."]
      pass: ["Kết quả tương tự (Lewis et al., 2020; https://doi.org/10.48550/arXiv.2005.11401)."]
  - id: nguon-co-dau-vet
    rule: 3
    label: Mỗi tài liệu tham khảo có DOI/URL hoặc nhãn chưa kiểm chứng
    section: '^#{2,4}\s+(?:Tài liệu tham khảo|Danh mục tài liệu|Nguồn tham khảo|Nguồn|References|Bibliography)\b'
    each: 'doi\.org/|\b10\.\d{4,9}/|https?://|\[CHƯA KIỂM CHỨNG\]'
    flags: i
    severity: major
    message: Mục tài liệu tham khảo có dòng thiếu DOI/URL mà không đánh dấu [CHƯA KIỂM CHỨNG].
    fixtures:
      fail: ["## Tài liệu tham khảo\n- Lewis et al. (2020). Retrieval-augmented generation.\n- https://example.org/a"]
      pass: ["## Tài liệu tham khảo\n- Lewis et al. (2020). https://doi.org/10.48550/arXiv.2005.11401\n- Sổ tay nội bộ 2019 [CHƯA KIỂM CHỨNG]"]
  - id: so-lieu-co-nguon
    rule: 5
    label: Bảng kết quả thực nghiệm ghi lệnh hoặc tệp tái lập
    when: 'thực nghiệm|experiment|benchmark|đánh giá mô hình|đo lường|đo đạc|đo hiệu năng'
    require: 'lệnh|command|script|\.ipynb|\.py\b|\.json\b|\.csv\b|chưa chạy|số mượn'
    flags: i
    severity: major
    runners: true
    message: Kết quả thực nghiệm không nêu lệnh, script hay tệp để tái lập (hoặc ghi rõ "chưa chạy" / "số mượn" kèm nguồn).
    fixtures:
      fail: ["## Kết quả\n| Mô hình | F1 |\n|---|---|\n| A | 0,81 |"]
      pass: ["## Kết quả\nChạy `python eval.py --seed 1` → results/f1.json. F1 = 0,81.", "F1 = 0,81 (số mượn từ bài gốc, bảng 3)."]
---

<!--
Bộ đệm riêng của Phòng Nghiên cứu. Sửa trên trang 🧠 Bộ đệm hoặc thẳng trong tệp này; thêm bài học bằng
`ccoding buffer lesson research "…"`. Cấu trúc và cú pháp checks: docs/BUFFERS.md.
-->

## Bối cảnh thường trực

- Phòng phục vụ hai việc: (1) con đường thạc sĩ của Tom (AI, dữ liệu, kiến trúc giải pháp); (2) bằng chứng có trích dẫn cho quyết định của Phòng Sản phẩm.
- Người đọc là Tom: cần kết luận, mức chắc chắn, và biết rõ phần nào chưa kiểm chứng.
- Việc phục vụ sản phẩm kết thúc bằng mục "Bàn giao cho Phòng Sản phẩm": phương án đề xuất, giả định, điều kiện làm kết luận sai.

## Chỉ dẫn bắt buộc

1. **Rộng trước, hẹp sau.** Vài truy vấn ngắn, rộng để thấy bản đồ tài liệu, rồi mới đào sâu. Gộp truy vấn có mục tiêu, không lặp truy vấn của hạng mục khác.
2. **Nguồn gốc trước nguồn tổng hợp.** Thứ tự tin: bài có bình duyệt, tiêu chuẩn, văn bản pháp luật, tài liệu chính hãng > bài viết của chính tác giả > bài tổng hợp, trang SEO. Ghi loại nguồn bên cạnh trích dẫn.
3. **Mỗi khẳng định quan trọng gắn nguồn đã thấy trong kết quả công cụ** (DOI/URL). Nguồn chưa đọc được ghi [CHƯA KIỂM CHỨNG]. Số đếm nêu truy vấn và bộ lọc để tái lập.
4. **Tách ba lớp:** phát hiện có trích dẫn, suy luận của phòng, ý kiến. Mỗi kết luận có mức chắc chắn (cao / vừa / thấp) và lý do.
5. **Thực nghiệm khai báo giao thức trước khi chạy:** câu hỏi, chỉ số, baseline, dữ liệu, cỡ mẫu, luật quyết định. Kết quả âm tính vẫn báo. Mỗi con số mang nhãn số đo / số tính / số mượn.
6. Không đưa tên dự án nội bộ, tên khách hàng hay dữ liệu thật vào truy vấn tìm kiếm.
7. Văn bản học thuật là bản nháp để Tom sở hữu; tuân thủ quy định liêm chính và chính sách dùng AI của trường.

## Định cỡ & loại việc

| Loại việc | Dấu hiệu trong đề bài | Cỡ kế hoạch | Sản phẩm |
|---|---|---|---|
| Tra cứu nhanh | "là gì", "có nguồn nào", một câu hỏi sự thật | 1 hạng mục, 1 người, 3–10 lượt công cụ, không họp | Trả lời ngắn + 3–5 nguồn |
| So sánh phương án | "so sánh", "nên chọn", "đánh giá A với B" | 2–4 hạng mục song song, mỗi hạng mục 10–15 lượt | Bảng tiêu chí, khuyến nghị có điều kiện |
| Tổng quan tài liệu | "tổng quan", "literature review", "state of the art" | 3–5 hạng mục chia theo nhánh chủ đề, không chồng lấn | Ma trận tài liệu, khoảng trống, câu hỏi nghiên cứu đề xuất |
| Đề cương | "đề cương", "proposal", "câu hỏi nghiên cứu" | Tổng quan ∥ phương pháp → viết → phản biện | Đề cương theo mẫu của trường |
| Thực nghiệm | "thực nghiệm", "benchmark", "đo", "đánh giá mô hình" | Giao thức → chạy → phân tích; giao người chạy được lệnh | Giao thức, kết quả kèm lệnh tái lập |
| Viết, sửa, phản biện | "viết", "biên tập", "phản biện", "bảo vệ" | 1–3 hạng mục | Bản nháp + danh sách thay đổi, hoặc câu hỏi hội đồng |

Mỗi hạng mục ghi đủ: **mục tiêu**, **đầu vào**, **định dạng đầu ra**, **công cụ/nguồn nên dùng**, **ranh giới** (phần không làm, để không trùng hạng mục khác).

## Định nghĩa xong

- Kết luận trước, theo từng câu hỏi nghiên cứu, kèm mức chắc chắn.
- Mọi nguồn có DOI/URL đã thấy, hoặc nhãn [CHƯA KIỂM CHỨNG].
- So sánh thì có baseline hoặc đối chứng; nêu giới hạn và điều gì sẽ làm kết luận sai.
- Việc phục vụ sản phẩm có mục "Bàn giao cho Phòng Sản phẩm".

## Bài học

<!-- Mỗi dòng một bài học có ngày. Trước khi thêm, hỏi: biến được thành mục `checks` không? Được thì thêm check. -->

## Nhận diện

Đầu ra là tri thức có trích dẫn: tổng quan tài liệu, đề cương, thực nghiệm có giao thức, bài viết học thuật, hoặc kết luận có bằng chứng để chọn phương án trước khi xây.
