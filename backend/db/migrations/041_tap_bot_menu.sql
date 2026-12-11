-- The Tap bot's pinned menu message, so a restart can find and reuse it instead of posting another.
CREATE TABLE IF NOT EXISTS tap_bot_menu (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  chat_id BIGINT NOT NULL,
  message_id BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
