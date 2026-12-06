# walk-backend

API для iOS-приложения Walk: аккаунты, шаги, монеты, магазин, друзья, рейтинги.
Node 22 · TypeScript · Fastify · Postgres (в разработке — встроенный PGlite).

## Запуск

```bash
pnpm install
pnpm dev          # http://0.0.0.0:8080, данные в ./.data/pglite
pnpm test         # тесты на in-memory Postgres
pnpm typecheck
```

С настоящим Postgres: `DATABASE_URL=postgres://… pnpm start` или `docker compose up`.

Переменные окружения — в `.env.example`.

## Тестирование с iPhone
Телефон и Mac в одной Wi‑Fi сети. В приложении: Профиль → Для разработчика → адрес сервера `http://<имя-мака>.local:8080`
(имя: `scutil --get LocalHostName`).

## Документация
- `docs/api.md` — контракт API (источник правды; копия в iOS-репозитории).
- `AGENTS.md` — правила для разработки.
