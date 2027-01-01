---
id: office
name: Bộ đệm chung của văn phòng
applies: ["*"]
updated: 2027-01-01
checks:
  - id: tom-tat
    label: Mở đầu bằng mục "Tóm tắt"
    require: '^#{2,3}\s+Tóm tắt'
    severity: minor
    message: Sản phẩm chưa có mục "## Tóm tắt" (kết luận trước, 2–4 câu).
    fixtures:
      fail: ["# Báo cáo\nNội dung chi tiết…"]
      pass: ["## Tóm tắt\nKết luận trước."]
---

<!--
Bộ đệm = chỉ dẫn thường trực của Tom, CCoding tự nạp vào mọi nhiệm vụ (không cần nhắc lại khi giao việc).
Tệp này áp cho MỌI phòng; mỗi phòng có thêm bộ đệm riêng (research.md, product.md).
Mục "##" nào được gửi ở pha nào: xem docs/BUFFERS.md. Chú thích HTML như khối này không gửi cho model.
Văn xuôi là tầng mỏng nhất: lỗi lặp lại thì thêm một mục `checks` trước, chỉ thêm dòng khi không kiểm được bằng máy.
-->

## Bối cảnh thường trực

- Giám đốc là Tom. Văn phòng tập trung hai hướng: **Nghiên cứu** (tri thức có bằng chứng, con đường thạc sĩ) và **Sản phẩm** (xây sản phẩm chạy được, kiểm chứng được).
- Nghiên cứu phục vụ một quyết định sản phẩm thì chạy liên phòng: Nghiên cứu trước, Sản phẩm dùng kết quả.
- Tom đọc kết luận trước. Chỉ hỏi Tom điều cần Tom quyết, mỗi câu kèm đề xuất; sự thật thì tự tra.

## Chỉ dẫn bắt buộc

- Kết luận trước, chi tiết sau. Mỗi khẳng định quan trọng có bằng chứng: lệnh đã chạy, tệp, nguồn, hoặc ghi rõ là giả định.
- Không bịa số liệu, nguồn, kết quả chạy. Điều chưa kiểm chứng ghi "chưa kiểm chứng" hoặc "chưa chạy" kèm lý do.
- Quy mô theo việc thật: việc nhỏ làm gọn, không thêm phần Tom không yêu cầu.
- Gặp lỗi lặp lại: đề xuất một kiểm tra tự động (test, lint, script, mục `checks` của bộ đệm) thay vì chỉ ghi thêm lời dặn.

## Định nghĩa xong

- Có mục "Tóm tắt" ở đầu; có việc còn mở và rủi ro; có bước tiếp theo đề xuất.

## Bài học

- 2026-12-28 — Bài tổng hợp lại một bài nói hay bài báo thường ghi sai số liệu hoặc gán nhầm người nói. Trước khi dẫn một con số, đối chiếu nguồn gốc hoặc ít nhất hai nguồn độc lập.
