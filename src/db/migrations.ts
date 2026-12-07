/**
 * Ordered, append-only migrations. Never edit an applied migration — add a new one.
 * Statements are split on `;` followed by a newline.
 */
export const MIGRATIONS: { id: number; sql: string }[] = [
  {
    id: 1,
    sql: `
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL,
  friend_code text NOT NULL UNIQUE,
  apple_sub text UNIQUE,
  device_id text UNIQUE,
  balance integer NOT NULL DEFAULT 0 CHECK (balance >= 0),
  daily_goal integer NOT NULL DEFAULT 6000,
  timezone text NOT NULL DEFAULT 'UTC',
  hide_from_global boolean NOT NULL DEFAULT false,
  is_suspicious boolean NOT NULL DEFAULT false,
  registration_date date NOT NULL,
  reward_progress integer NOT NULL DEFAULT 0,
  reward_last_date date,
  exclusive_claimed boolean NOT NULL DEFAULT false,
  friend_bonus_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_username_lower ON users (lower(username));

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE daily_steps (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date date NOT NULL,
  steps integer NOT NULL CHECK (steps >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, date)
);
CREATE INDEX daily_steps_date ON daily_steps (date);

CREATE TABLE daily_awards (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date date NOT NULL,
  step_coins integer NOT NULL DEFAULT 0,
  goal_met boolean NOT NULL DEFAULT false,
  goal_bonus integer NOT NULL DEFAULT 0,
  streak_bonus integer NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, date)
);

CREATE TABLE coin_ledger (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delta integer NOT NULL,
  reason text NOT NULL,
  ref text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX coin_ledger_user ON coin_ledger (user_id);

CREATE TABLE inventory (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id text NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, item_id)
);

CREATE TABLE equipped (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slot text NOT NULL,
  item_id text NOT NULL,
  PRIMARY KEY (user_id, slot)
);

CREATE TABLE friendships (
  requester_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addressee_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('pending', 'accepted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz,
  PRIMARY KEY (requester_id, addressee_id),
  CHECK (requester_id <> addressee_id)
);
CREATE INDEX friendships_addressee ON friendships (addressee_id);
`,
  },
  {
    // Product decision: only head items (hats) remain; the shirt and shoes slots are gone.
    // No real users exist yet, so removed items are deleted without refunds.
    id: 2,
    sql: `
DELETE FROM equipped WHERE slot <> 'head';
DELETE FROM inventory WHERE item_id NOT LIKE 'head\\_%';
`,
  },
  {
    // At most one friendship row per unordered pair: two crossing requests (A→B and B→A) must not
    // both be stored. Existing reverse duplicates are collapsed first, keeping 'accepted' over
    // 'pending' and otherwise the row with the smaller requester_id.
    id: 3,
    sql: `
DELETE FROM friendships f USING friendships g
  WHERE f.requester_id = g.addressee_id AND f.addressee_id = g.requester_id
    AND (f.status, f.requester_id) > (g.status, g.requester_id);
CREATE UNIQUE INDEX friendships_pair ON friendships (LEAST(requester_id, addressee_id), GREATEST(requester_id, addressee_id));
`,
  },
];
