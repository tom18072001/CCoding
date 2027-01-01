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
  # Định nghĩa xong — máy kiểm báo cáo tổng hợp lúc nghiệm thu (on: final) và tự ghi tiêu chí này thay CTO
  - id: final-tom-tat
    on: final
    label: mục Tóm tắt
    require: '^#{2,3}\s+Tóm tắt'
    severity: major
    message: báo cáo tổng hợp thiếu mục "## Tóm tắt"
    fixtures:
      fail: ["# Gói 3d\n## Kết quả theo hạng mục\n| S1 | Bỏ nhánh role cũ | backend-dev | Đạt | npm test |"]
      pass: ["# Gói 3d\n## Tóm tắt\nĐã bỏ nhánh role cũ; npm test xanh."]
  - id: final-viec-mo-rui-ro
    on: final
    label: mục việc còn mở / rủi ro
    require: '^#{2,3}\s+[^\n]*(?:việc còn mở|rủi ro|giới hạn|hạn chế)'
    flags: i
    severity: major
    message: báo cáo tổng hợp thiếu mục việc còn mở / rủi ro (hoặc giới hạn)
    fixtures:
      fail: ["## Tóm tắt\nXong.\n## Quyết định\n- Giữ số truy vấn lô.\n## Bước tiếp theo\n- Tách gói 3e."]
      pass: ["## Tóm tắt\nXong.\n## Việc còn mở & rủi ro\n- Chưa kiểm trên cơ sở dữ liệu thật.", "## Tóm tắt\nKết luận trước.\n## Phương pháp & giới hạn\n- Chỉ tìm trên OpenAlex."]
  - id: final-buoc-tiep
    on: final
    label: mục bước tiếp theo
    require: '^#{2,3}\s+[^\n]*(?:bước tiếp theo|việc tiếp theo|đề xuất tiếp)'
    flags: i
    severity: major
    message: báo cáo tổng hợp thiếu mục bước tiếp theo đề xuất
    fixtures:
      fail: ["## Tóm tắt\nXong.\n## Việc còn mở & rủi ro\n- Chưa kiểm trên cơ sở dữ liệu thật."]
      pass: ["## Tóm tắt\nXong.\n## Bước tiếp theo\n- Tách gói 3e thành nhiệm vụ riêng."]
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
