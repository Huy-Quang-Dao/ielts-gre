# IELTS Writing Lab

Trang luyện viết IELTS cá nhân, chạy trên GitHub Pages.

## Tính năng hiện có
- **Luyện viết câu**: dán danh sách câu tiếng Việt (đánh số hoặc mỗi dòng một câu, gợi ý từ để trong ngoặc), tự dịch sang tiếng Anh, Claude chấm và chữa: lỗi sai, câu đã sửa, phiên bản IELTS gợi ý, band ước lượng.
- **Lịch sử**: chuỗi ngày học, số câu, band trung bình; mở lại bài cũ; xuất/nhập JSON.
- **Lưu trữ GitHub (không bắt buộc)**: tự đồng bộ dữ liệu vào một file JSON trong repo private riêng.

## Cài đặt lần đầu
1. Lấy API key tại https://console.anthropic.com (cần nạp credit; gói Claude.ai Pro/Max không dùng cho API).
2. Mở trang → tab **Cài đặt** → dán key → Lưu.
3. (Nên làm) Dùng một repo **private** (VD `Huy-Quang-Dao/IELTS`) để chứa dữ liệu, tạo fine-grained token chỉ cho repo đó với quyền *Contents: Read and write*, rồi điền vào phần "Lưu trữ trên GitHub".

API key và token chỉ lưu trong trình duyệt (localStorage), không nằm trong repo.

## Cấu trúc
- `index.html`: giao diện
- `style.css`: giao diện
- `app.js`: logic (gọi Claude bằng `@anthropic-ai/sdk`, lưu trữ, đồng bộ GitHub)
