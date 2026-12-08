# NextGen AI Institute – MS Word Online Examination Portal

Complete 100-marks MS Word Online Examination Portal with:
- **Section 1 – Shortcut Keys:** 20 randomized MCQs × 1 mark = **20 Marks**
- **Section 2 – MS Word Theory:** 20 randomized MCQs × 2 marks = **40 Marks**
- **Section 3 – Practical Examination:** 8 rubric tasks (5 marks each = **40 Marks**) + `.docx` upload
- **60-minute server-enforced timer**, automatic MCQ grading, Correct/Wrong Answer Report, Examiner DOCX inspection & grading, Student-wise History, Excel/CSV export, and Printable Result Card.

## Run Locally (SQLite + Local Uploads)
```bash
npm start
```
Open `http://localhost:3000`.
- Default Admin: `admin` / `nextgen2026`
- Demo Student: `Aarav Khan` / `NG-101` / `student123`

## Deploy on Vercel (Permanent Postgres Storage)
1. Push this folder to GitHub or deploy via Vercel CLI (`vercel --prod`).
2. Connect a free PostgreSQL database (**Neon**, **Supabase**, or **Vercel Postgres**) and set these **Environment Variables** in Vercel Project Settings:
   - `DATABASE_URL` (or `POSTGRES_URL`) — your PostgreSQL connection string
   - `SESSION_SECRET` — any long random secret string (recommended)
   - `ADMIN_PASSWORD` — your examiner/admin password (optional, defaults to `nextgen2026`)
3. Redeploy. Tables, 40 MCQs, admin account, student records, and uploaded `.docx` files are stored permanently in PostgreSQL.
