# Hissabeth Dashboard

Web dashboard cho bot **Hissabeth**. Chạy riêng, không cần build.

## Cách hoạt động
- Đăng nhập bằng Discord OAuth2, chỉ hiện server bạn có quyền Manage Server.
- Dùng **chung database** với bot (`DATABASE_URL` giống hệt). Dashboard ghi cài đặt, bot đọc lại (trong khoảng 30 giây).
- Dùng token của bot để lấy danh sách kênh và kiểm tra bot có trong server.

## Cài đặt
1. Copy `.env.example` thành `.env` rồi điền (hoặc đặt biến môi trường trên host).
2. Discord Developer Portal -> OAuth2: lấy Client Secret, thêm Redirect URI `<DASHBOARD_URL>/api/callback`.
3. `npm install` rồi `npm start` (cần Node 20+).
4. Mở `<DASHBOARD_URL>/`.

## Lưu ý
- Host phải mở port ra public (`PORT`), và `DASHBOARD_URL` phải đúng link đó (có `https://`).
- Đăng nhập lưu trong bộ nhớ, restart là phải đăng nhập lại.
- Có 4 tab: **Overview**, **Chat** (xem kênh, gửi tin/ảnh/emoji, reply tin nhắn và thả/gỡ reaction bằng bot), **Moderation** (bật/tắt từng luật, chỉnh thời gian mute cho từng server), **Giveaways** (kênh log; chủ bot chọn server được dùng `/giveaway`).
- Tab **Notice**: chỉnh tin nhắn "Content Removed" (mô tả với biến `{Username}` `{displayusername}` `{usermention}` `{channel}` `{Timeout}`, emoji theo ID, thumbnail/banner bằng link CDN hoặc ảnh từ máy, màu, nút bấm), có xem trước và nút Save.
- Tab **Welcome** / **Goodbye** (có banner mặc định Seraph Lumina, bot tự vẽ nameplate avatar + tên lên banner cho từng thành viên, giống bảng tên ZZZ): tin nhắn chào và tạm biệt (kênh, tiêu đề, mô tả với biến `{Username}` `{displayusername}` `{usermention}` `{userid}` `{server}` `{membercount}`, avatar, banner, màu). Tab **Join roles**: role tự cấp cho thành viên mới và cho bot mới (bot cần quyền Manage Roles và role của bot phải cao hơn).
- Tab **Moderation** cho đổi tên từng loại vi phạm; tên này hiện ở biến `{rule}` trong tab Notice.
- Điền `OWNER_USER_IDS` (ID Discord của bạn, mặc định đã là 1439638560897630353) để thấy phần chọn server được dùng giveaway.
- Bot cần quyền View Channel, Add Reactions, Read Message History, Send Messages, Attach Files, Use External Emojis để Chat hoạt động.
- Hiện có phần Giveaways (kênh log, giống lệnh `?givelog`). Thêm phần khác ở `server.js` và `public/index.html`.

- Tab **Welcome** / **Goodbye** có thêm: **Description position** (trong container, ngoài phía trên hoặc ngoài phía dưới container), **No color** (bỏ thanh màu của cả container) và bảng chọn màu (palette, color picker, hex). Nameplate trên banner vẫn dùng màu đã chọn.
- Giao diện responsive cho mobile (tab cuộn ngang, ô nhập không bị zoom trên iOS, nút to dễ bấm). Chat chỉ cập nhật tin mới thay vì vẽ lại toàn bộ nên không còn giật, nhảy scroll hay nhấp nháy ảnh.
- Tab **Welcome** / **Goodbye** giờ là trình dựng tin nhắn tự do (kiểu Discohook / Sapphire): thêm, xoá, đổi thứ tự các block **Text**, **Image** (có thể vẽ nameplate), **Text + thumbnail**, **Separator**, **Link buttons** và **Container** (có màu hoặc No color, chứa các block khác). Block nằm ngoài container thì là chữ/ảnh thường, nằm trong container thì có thanh màu. Giới hạn của Discord: tối đa 40 component và khoảng 3800 ký tự chữ cho một tin; dashboard hiện bộ đếm. Cấu hình cũ tự được đổi sang layout mới khi mở tab, bot vẫn đọc được cấu hình cũ nếu chưa lưu lại.
