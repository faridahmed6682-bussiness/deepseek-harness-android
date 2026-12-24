# Harness Agent (deepseek-harness-android)

DeepSeek Harness-এর মতো plugin-ভিত্তিক agent system — একই ভাষা (TypeScript/Node),
একই ধারণা (Cordis-স্টাইল: everything is a plugin, `ctx.llm` / `ctx.tools` /
`ctx.sessions`, turn/step agent loop), তার সঙ্গে Android app আর API যোগ করার সিস্টেম।
Clean-room reimplementation; DeepSeek-এর কোড কপি করা হয়নি।

## অংশ
- `server/` — TypeScript plugin harness: Context/plugin/inject, LLM adapter seam
  (OpenAI-compatible, key-pool rotation, failover before first token), tool registry
  (web_fetch SSRF-guarded, calculator, datetime), agent loop (max 8 steps), SSE `/chat`,
  `/lanes/test`, `/plugins`, `/health`. Stateless: API key ফোন থেকে প্রতি request-এ
  আসে, memory-তেই থাকে, log/persist হয় না। `APP_TOKEN` bearer auth (production-এ বাধ্যতামূলক)।
- `android/` — Kotlin app, বাংলা UI, ছোট APK (framework API only):
  - লেন যোগ: Groq/OpenRouter/Gemini/Cerebras/Mistral preset + Custom, base URL + key + model
  - key Android Keystore AES-256-GCM দিয়ে এনক্রিপ্ট, masked display, backup off
  - Direct mode: ফোন → provider (streaming, rotation, cooldown)
  - Agent mode: ফোন → plugin server (টুলসহ), সেটিংসে server URL + token

## চালানো
Server: `cd server && npm install && npm test && npm run build && APP_TOKEN=... npm start`
Render: `render.yaml` blueprint (free plan)। APP_TOKEN Render generate করবে;
সেই token app-এর সেটিংসে বসাতে হবে (chat-এ নয়)।

## সীমা
- ফ্রি লেন rate-limit/বন্ধ হতে পারে — rotation + cooldown সেটাই সামলায়।
- Green CI মানে phone proof নয়; A07-তে batch test বাকি।
- Developer-preview ধারণার উপর ভিত্তি; আসল dsh plugin চলার guarantee নেই।
