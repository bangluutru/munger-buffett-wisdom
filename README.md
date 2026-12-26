# Munger & Buffett — Trí tuệ Song ngữ Anh–Việt

Ứng dụng web học tập **song ngữ Anh–Việt** trực quan, thẩm mỹ (phong cách *Poor Charlie's Almanack × Berkshire Letters*) giúp tiếp cận và áp dụng trí tuệ của **Charlie Munger** và **Warren Buffett** vào công việc, đầu tư và đời sống hằng ngày.

- **Trang web trực tuyến (Cloudflare Workers + D1 FTS5):** https://munger-buffett-wisdom.bangluutru.workers.dev
- **Kho mã nguồn:** https://github.com/bangluutru/munger-buffett-wisdom

## Quy mô tri thức

| Nội dung | Số lượng |
|---|---:|
| Mô hình tư duy & Chủ đề (phân vào 7 Trụ cột) | **153** (109 mô hình + 44 chủ đề) |
| Trích dẫn tinh hoa song ngữ (kèm *Ứng dụng thực tế*) | **400** |
| Nhân vật có ảnh hưởng (kèm vai trò tiếng Việt) | **178** |
| Từ điển thuật ngữ chuẩn hóa Anh–Việt | **48** |
| Hành trình áp dụng vào cuộc sống (checklist cá nhân) | **6** |
| Bản đồ khái niệm Việt → Anh cho Hỏi–Đáp Thông minh | **64** |
| Tài liệu gốc tiếng Anh tra cứu qua D1 / SQLite FTS5 | **1.090** (~7,39 triệu từ / 126.361 đoạn trích) |

## Tính năng nổi bật

- **3 chế độ ngôn ngữ tức thì:** `VI` / `VI·EN` (song ngữ song song) / `EN`.
- **Chế độ Sáng / Tối:** Nền giấy kem ấm & chế độ đọc tối dịu mắt (tuân thủ `color-scheme` & `light-dark()`).
- **Hỏi & Tra cứu thông minh (`#/ask`):**
  1. **Hỏi–Đáp Thông minh (Miễn phí):** Ánh xạ câu hỏi tiếng Việt (có dấu hoặc không dấu) và tiếng Anh sang mô hình tư duy, đối chiếu góc nhìn Munger vs Buffett, 3 bước hành động và dẫn chứng FTS5.
  2. **Tìm kiếm toàn văn 7,39M từ:** Truy vấn FTS5 trên toàn bộ 126.361 đoạn trích gốc.
  3. **Hỏi AI trực tiếp (RAG):** Tích hợp sẵn Gemini RAG kèm khiên bảo mật Mức 2 (Cloudflare Turnstile + rate-limit + trần `DAILY_AI_CAP` lưu D1). Kích hoạt bất kỳ lúc nào bằng `GEMINI_API_KEY`.
- **Trình đọc `<dialog>` gốc:** Mở nguyên văn từng lá thư cổ đông, phiên họp thường niên, bài giảng; tô sáng đúng đoạn trích dẫn; bật/tắt *Chỉ hiện lời Munger / Buffett*.

## Kiến trúc & Bảo mật (Mức 2)

- **Production:** Cloudflare Workers (`web/worker/index.mjs`) + Static Assets (`web/public/`) + Cloudflare D1 FTS5 (`munger-buffett-db`).
- **Local:** Node 24 zero-dependency (`web/server/*.mjs`) dùng `node:sqlite` FTS5.
- **Các lớp bảo mật `awf-shield` & Mức 2:**
  - Strict CSP ghim SHA-256 hash của inline script (0 `'unsafe-inline'` trong `script-src` và `style-src`).
  - `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, `X-Robots-Tag: noai, noimageai`.
  - `robots.txt` chặn AI Training/Scraper bots; allowlist Social Preview (`Facebook`/`Zalo`/`Telegram`…) **chỉ** trên `/` và ảnh OG.
  - Honeypot (`/wp-login.php`, `/.env`, `/api/dump`, …) và bộ lọc CLI/Headless bot tự động khóa IP leo thang trong D1 (`ip_bans`).
  - `Sec-Fetch-Site: cross-site` bị chặn `403`, kiểm tra `Origin` chặt qua `new URL()` (từ chối `"null"`).
  - Canonical Cloudflare Turnstile `siteverify` (kiểm tra đủ `success`, `action="ask_ai"`, `hostname`).
  - Quản trị gỡ ban IP (`GET /api/admin/bans`, `POST /api/admin/unban` với `Authorization: Bearer <ADMIN_SECRET>` dùng `timingSafeEqual`).

## Cấu trúc mã nguồn

```text
├── web/
│   ├── public/            # Frontend ESM + Editorial CSS + chân dung WebP + robots.txt
│   ├── worker/index.mjs   # Cloudflare Worker + Mức 2 Shield + D1 FTS5 + Turnstile + Gemini RAG
│   ├── server/            # Local Node 24 server (node:sqlite FTS5)
│   ├── data/knowledge.json# Dữ liệu biên dịch song ngữ (1,43 MB)
│   ├── scripts/unban_ip.mjs
│   ├── tests/server.test.mjs
│   ├── wrangler.jsonc
│   └── .env.example
└── scripts/
    ├── crawl_and_export.py
    ├── prepare_translation_batches.py
    ├── translate_workflow.py
    ├── build_knowledge_bundle.py
    └── export_d1_sql.py
```

## Chạy thử Local

```bash
cd web
cp .env.example .env
npm test
npm start
# Mở http://127.0.0.1:3456/
```

*(Lưu ý: để chạy tìm kiếm toàn văn & trình đọc 1.090 bài ở local, bạn cần tự crawl `exports/archive.sqlite` và `site/` bằng `python3 scripts/crawl_and_export.py`.)*

## Deploy trên Cloudflare Workers + D1

```bash
cd web

# 1. Kích hoạt Live Gemini AI RAG (tùy chọn — khi chưa set sẽ tự fallback về Hỏi-Đáp Thông minh)
npx wrangler secret put GEMINI_API_KEY

# 2. Deploy code Worker + static assets
npx wrangler deploy

# 3. Gỡ ban IP trên production (dùng ADMIN_SECRET đã cấu hình)
curl -X POST https://munger-buffett-wisdom.bangluutru.workers.dev/api/admin/unban \
  -H "Authorization: Bearer $ADMIN_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"all": true}'
```

### Nâng cấp lên Custom Domain (Khuyến nghị cho production dài hạn)
Trong `web/wrangler.jsonc`: gắn `routes` với custom domain, cập nhật `ALLOWED_ORIGINS` và `TURNSTILE_HOSTNAMES`, thêm domain vào Turnstile widget, rồi đặt `"workers_dev": false` và chạy `npx wrangler deploy`.

## Bản quyền & Nguồn gốc

Tất cả văn bản gốc (thư, phiên họp cổ đông, bài phát biểu, phỏng vấn) thuộc bản quyền của các tác giả và nhà xuất bản tương ứng; dữ liệu gốc được tham khảo từ *Advantageous Divergence* (`advantageousdivergence.com`). Repo này không chứa dữ liệu thô nguyên bản (chỉ chứa mã nguồn ứng dụng và dữ liệu biên soạn song ngữ tóm lược/học tập).
