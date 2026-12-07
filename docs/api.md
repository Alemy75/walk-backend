# Walk API v1 — контракт

Это источник правды для API. Копия лежит в iOS-репозитории (`ios/docs/api.md`); при изменении обновлять обе.

- База: `http://<host>:8080/v1`
- Формат: JSON, `camelCase`.
- Авторизация: `Authorization: Bearer <token>` (всё, кроме `/config`, `/auth/*`, `/health`).
- Даты дней: строка `YYYY-MM-DD` в **локальной** дате пользователя.
- Ошибки: `{ "error": { "code": "string", "message": "string" } }` с HTTP-статусом 4xx/5xx.
  Коды: `unauthorized`, `validation`, `not_found`, `insufficient_funds`, `already_owned`, `not_owned`, `already_claimed`, `username_taken`, `self_friend`, `already_friends`, `forbidden`. Неизвестный маршрут → 404 `not_found`.

## Общие типы

```ts
type Slot = "head" // пока только головные уборы; другие слоты → 400 validation
type Rarity = "common" | "rare" | "epic" | "legendary"
type Equipped = { head: string | null }

type Item = { id: string, slot: Slot, name: string, rarity: Rarity, price: number, exclusive: boolean }

type UserSummary = { id: string, username: string, equipped: Equipped }

type DailyRewardState = {
  claimedInCycle: number // сколько дней текущего 7-дневного цикла забрано (0..7); при следующем заборе после 7 цикл начинается заново
  claimedToday: boolean  // true, если забрано за эту дату или позже (после перелёта на запад локальная дата может отстать)
  rewards: number[]      // [5,5,10,10,15,15,25]
  exclusiveItemId: string
  exclusiveClaimed: boolean
}

type Me = {
  id: string, username: string, friendCode: string,
  balance: number, dailyGoal: number, timezone: string,
  hideFromGlobal: boolean, createdAt: string, registrationDate: string, // YYYY-MM-DD
  equipped: Equipped, inventory: string[],
  streak: number, todaySteps: number,
  dailyReward: DailyRewardState
}

type Award = { date: string, kind: "steps" | "goal" | "streak" | "daily_reward" | "signup" | "friend", coins: number }
```

## Эндпоинты

### `GET /health` → `{ ok: true }`

### `GET /v1/config`
```json
{
  "wolfThresholds": { "walk": 1000, "run": 5000, "sleepUntilHour": 11 },
  "economy": { "stepsPerCoin": 1000, "maxStepCoinsPerDay": 50, "goalBonus": 5, "streakBonusCap": 7,
               "signupBonus": 20, "friendBonus": 20, "friendBonusLimit": 5 },
  "dailyGoalOptions": [4000, 6000, 8000, 10000, 12000],
  "items": [Item]
}
```

### `POST /v1/auth/device`
Вход по идентификатору устройства (для разработки и MVP без платного аккаунта). Включается переменной `ALLOW_DEVICE_AUTH=true`.
Body: `{ deviceId: string (8..128), timezone?: string }` → `{ token, me: Me, isNew: boolean }`

### `POST /v1/auth/apple`
Body: `{ identityToken: string, timezone?: string }` → `{ token, me: Me, isNew: boolean }`
Токен проверяется по JWKS Apple, `aud` = `APPLE_BUNDLE_ID`.

### `GET /v1/me?date=YYYY-MM-DD` → `Me`
`date` — сегодняшняя локальная дата клиента (для `todaySteps`, `streak`, `dailyReward.claimedToday`).

### `PATCH /v1/me`
Body (всё опционально): `{ username?, dailyGoal?, timezone?, hideFromGlobal? }` → `Me`
`username`: 3–20 символов, буквы (лат/кир), цифры, `_`.

### `DELETE /v1/me` → `204`
Удаляет аккаунт и все данные.

### `POST /v1/steps/sync`
Body: `{ today: "YYYY-MM-DD", timezone: string, days: [{ date, steps }] }` (до 14 дней)
→ `{ awards: Award[], me: Me }`
Сервер: игнорирует даты до регистрации, позже `today` и старше 7 дней от `today`; шаги за день только растут; обрезает до 100 000 и помечает подозрительным; начисляет монеты идемпотентно.

### `POST /v1/rewards/daily/claim`
Body: `{ today: "YYYY-MM-DD" }` → `{ award: Award, grantedItemId: string | null, me: Me }`
Ошибка `already_claimed`, если за эту дату уже забрано.

### `POST /v1/shop/buy`
Body: `{ itemId }` → `{ me: Me }`. Ошибки: `not_found`, `already_owned`, `insufficient_funds`, `forbidden` (эксклюзив).

### `POST /v1/wardrobe/equip`
Body: `{ slot: Slot, itemId: string | null }` → `{ me: Me }`. Ошибки: `not_owned`, `validation` (неизвестный слот или предмет не из этого слота).

### `GET /v1/friends?date=YYYY-MM-DD`
```json
{ "friends":  [{ "user": UserSummary, "todaySteps": 0 }],
  "incoming": [UserSummary],
  "outgoing": [UserSummary] }
```

### `POST /v1/friends/request`
Body: `{ code: string }` → `{ status: "requested" | "accepted", awards: Award[], me: Me }`
Если встречная заявка уже есть — дружба принимается сразу. На пару пользователей хранится не больше одной заявки/дружбы.
Бонус за друга (`friendBonus`) — каждой стороне не больше `friendBonusLimit` раз и не больше одного раза за одного и того же друга (удалить и добавить снова — без бонуса). `Award.date` — локальная дата получателя.

### `POST /v1/friends/:userId/accept` → `{ awards: Award[], me: Me }`
### `POST /v1/friends/:userId/decline` → `204`
### `DELETE /v1/friends/:userId` → `204` (удалить друга или отменить заявку)

### `GET /v1/leaderboard?scope=friends|global&period=day|week|month|all&date=YYYY-MM-DD`
```json
{ "period": { "from": "YYYY-MM-DD", "to": "YYYY-MM-DD" },
  "entries": [{ "rank": 1, "user": UserSummary, "steps": 12345, "isMe": true }],
  "me": { "rank": 7, "steps": 8000 } | null }
```
- `week` — ISO-неделя (пн–вс), содержащая `date`; `month` — календарный месяц.
- `global` — топ-100 (без скрывших себя и подозрительных; сам пользователь всегда в `me`).
- В `friends` входит и сам пользователь.
